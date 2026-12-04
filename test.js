/* Bağımlılık gerektirmeyen mantık testi: sahte Socket.IO ile iki oyunculu maçı baştan sona çalıştırır. (npm test) */
process.env.TURN_MS = "250"; process.env.ROUND_PAUSE_MS = "40"; process.env.GRACE_MS = "120"; process.env.FH_PAUSE_MS = "40"; process.env.FH_ANIM_MS = "0";
const { EventEmitter } = require("events"), assert = require("assert");
const { createGame, createFeud, loadData, loadQuestions } = require("./server.js");
const chans = new Map(); // oda -> soketler
const io = {
  to: c => ({ emit: (ev, d) => (chans.get(c) || new Set()).forEach(s => s.recv(ev, d)) }),
  in: c => ({ socketsLeave: () => chans.delete(c) }),
};
let n = 0;
function client() {
  const s = new EventEmitter(); s.id = "s" + ++n; s.log = []; s.state = null;
  s.join = c => { if (!chans.has(c)) chans.set(c, new Set()); chans.get(c).add(s); };
  s.leave = c => chans.get(c) && chans.get(c).delete(s);
  s.recv = (ev, d) => { s.log.push([ev, d]); if (ev === "room:state" || ev === "fh:state") s.state = d; };
  s.call = (ev, m) => new Promise(res => { let done = false; const cb = r => { done = true; res(r); }; s.emit(ev, m, cb); if (!done && !/^(game:guess|room:(create|join|resume)|fh:(create|join|resume|answer|pass))$/.test(ev)) res(); });
  return s;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------- Yüzde Avı online testleri ---------- */
async function feudTests() {
  const qs = loadQuestions(), feud = createFeud(io, qs), A = client(), B = client();
  feud.onConnection(A); feud.onConnection(B);
  console.log("--- Yüzde Avı online ---  soru:", qs.length);
  const c = await A.call("fh:create", { nick: "Ali" }); assert(c.ok && /^[A-Z2-9]{6}$/.test(c.code));
  assert((await B.call("fh:join", { code: "ZZZZZZ", nick: "x" })).ok === false);
  const j = await B.call("fh:join", { code: c.code.toLowerCase(), nick: "Veli" }); assert(j.ok && j.seat === 1);
  const room = feud.rooms.get(c.code), by = s => (s === 0 ? A : B);
  let st = A.state; assert.strictEqual(st.phase, "playing"); assert.strictEqual(st.q.n, 1); assert.strictEqual(st.q.total, 3); assert.strictEqual(room.list.length, 3);
  assert(st.board.length >= 2 && st.board.every(b => b.open === false && !("display" in b) && !("points" in b)), "gizli cevaplar sızdı");
  assert(!JSON.stringify(st).includes(room.q.answers[0].display) || room.q.question.includes(room.q.answers[0].display), "state cevabı içeriyor");
  // Oyun 1 odalarıyla çakışma yok: aynı kodla game odası aranmaz, olaylar ayrı
  assert.strictEqual(typeof createGame, "function");
  // sıra dışı cevap reddedilir
  const t0 = st.turnSeat; assert.strictEqual((await by(1 - t0).call("fh:answer", { text: room.q.answers[0].display })).ok, false);
  // yanlış cevap: can düşer, sıra geçer, iki ekrana aynı durum
  assert((await by(t0).call("fh:answer", { text: "kesinlikle yok bu cevap" })).ok);
  assert.strictEqual(A.state.players[t0].lives, 2); assert.strictEqual(A.state.turnSeat, 1 - t0); assert.strictEqual(A.state.last.hit, -1); assert.deepStrictEqual(A.state.board, B.state.board);
  // doğru cevap: Türkçe büyük harf + alias duyarlılığı, puan yüzdesi kadar
  await sleep(210); const a0 = room.q.answers[0], t1 = A.state.turnSeat;
  assert((await by(t1).call("fh:answer", { text: a0.display.toLocaleUpperCase("tr") })).ok);
  assert.strictEqual(A.state.players[t1].score, a0.points); assert(A.state.board[0].open && A.state.board[0].display === a0.display && A.state.board[0].by === t1);
  assert.strictEqual(A.state.last.hit, 0); assert.strictEqual(A.state.turnSeat, 1 - t1);
  // aynı cevap tekrar: ceza yok, sıra aynı
  const lv = A.state.players[1 - t1].lives; await sleep(210);
  const dup = await by(1 - t1).call("fh:answer", { text: a0.display }); assert.strictEqual(dup.ok, false); assert.strictEqual(A.state.players[1 - t1].lives, lv); assert.strictEqual(A.state.turnSeat, 1 - t1);
  // süre dolunca: can gider, sıra geçer, cevap açılmaz
  const to = A.state.turnSeat; await sleep(120); /* kalan ~40 ms: tek timeout, sonraki tur henüz bitmedi */
  assert.strictEqual(A.state.last.type, "timeout"); assert.strictEqual(A.state.turnSeat, 1 - to); assert(A.state.players[to].lives < lv + 1);
  // pas: o oyuncunun canı 0, rakip oynamaya devam eder
  await sleep(210); const ps = A.state.turnSeat; assert((await by(ps).call("fh:pass")).ok);
  assert.strictEqual(A.state.players[ps].lives, 0);
  // tüm sorular bitene kadar doğru cevaplar (sıra rakipte kalsa da sunucu ilerletir)
  let guard = 0; const seenN = new Set(), qEnds = [];
  while (A.state.phase !== "ended" && guard++ < 400) {
    if (A.state.q) seenN.add(A.state.q.n); if (A.state.phase === "qEnd") qEnds.push(A.state);
    if (A.state.phase !== "playing") { await sleep(20); continue; }
    const r = feud.rooms.get(c.code), seat = A.state.turnSeat, idx = r.q.answers.findIndex((a, i) => !r.found.has(i));
    await sleep(110); if (A.state.phase !== "playing" || A.state.turnSeat !== seat) continue;
    await by(seat).call("fh:answer", { text: r.q.answers[idx].display });
  }
  st = A.state; assert.strictEqual(st.phase, "ended"); assert.deepStrictEqual([...seenN].sort(), [1, 2, 3], "tam 3 soru oynanmalı");
  assert(qEnds.length >= 1 && qEnds.every(x => x.qPts.length === 2), "soru sonu özeti (qPts) yok"); assert.strictEqual(st.qlog.length, 3, "maç sonu özeti 3 soru içermeli");
  assert.strictEqual(st.players[0].score, st.qlog.reduce((t, x) => t + x.pts[0], 0)); assert.strictEqual(st.players[1].score, st.qlog.reduce((t, x) => t + x.pts[1], 0)); const [p0, p1] = st.players.map(p => p.score);
  assert.strictEqual(st.tie, p0 === p1); if (!st.tie) assert.strictEqual(st.winnerSeat, p0 > p1 ? 0 : 1);
  assert(st.board.every(b => b.open)); console.log("skor:", p0, "-", p1, "| kazanan:", st.tie ? "berabere" : st.players[st.winnerSeat].nick);
  // tekrar oyna: yeni 5 soru, skorlar sıfır, soru kimlikleri tekrar etmez
  const used0 = new Set(room.list.map(q => q.id)); A.emit("fh:rematch"); assert.strictEqual(A.state.phase, "ended"); B.emit("fh:rematch");
  assert.strictEqual(A.state.phase, "playing"); assert.deepStrictEqual(A.state.players.map(p => p.score), [0, 0]);
  assert(feud.rooms.get(c.code).list.every(q => !used0.has(q.id)), "aynı odada soru tekrarı");
  // kopma: süre içinde geri dön; kalıcı kopunca hükmen
  const B2 = client(); feud.onConnection(B2); B.emit("disconnect"); assert.strictEqual(A.state.players[1].connected, false);
  assert((await B2.call("fh:resume", { code: c.code, token: j.token })).ok); assert.strictEqual(A.state.players[1].connected, true);
  B2.emit("disconnect"); await sleep(200); assert.strictEqual(A.state.phase, "ended"); assert.strictEqual(A.state.winnerSeat, 0); console.log("hükmen galibiyet:", A.state.note);
  console.log("Yüzde Avı online testleri geçti");
}
(async () => {
  const data = loadData(); console.log("Oyuncu:", data.all.length, "| hedef:", data.targets.length);
  const game = createGame(io, data), A = client(), B = client();
  game.onConnection(A); game.onConnection(B);
  const c = await A.call("room:create", { nick: "Ali" }); assert(c.ok && /^[A-Z2-9]{6}$/.test(c.code)); console.log("oda kodu:", c.code);
  assert((await B.call("room:join", { code: "ZZZZZZ", nick: "x" })).ok === false);
  const j = await B.call("room:join", { code: c.code.toLowerCase(), nick: "Veli" }); assert(j.ok && j.seat === 1);
  let st = A.state; assert.strictEqual(st.phase, "playing"); assert(!("secret" in st) && st.reveal === null);
  const room = game.rooms.get(c.code), sockOf = seat => (seat === 0 ? A : B), other = s => 1 - s;
  // sıra dışı tahmin reddedilir
  const wrongSeat = other(st.turnSeat), pick = () => data.all.find(p => p !== room.secret && !room.rows.some(r => r.name === p.name));
  assert.strictEqual((await sockOf(wrongSeat).call("game:guess", { name: pick().name })).ok, false);
  // yanlış tahmin: sıra geçer, ipucu açılır, iki ekrana aynı durum gider
  const t0 = st.turnSeat; assert((await sockOf(t0).call("game:guess", { name: pick().name })).ok);
  assert.strictEqual(A.state.turnSeat, other(t0)); assert.strictEqual(A.state.hints.length, 1); assert.deepStrictEqual(A.state.guesses, B.state.guesses);
  const row = A.state.guesses[0]; assert(row.c && ["g", "a", "x"].includes(row.c.club));
  // 30 sn dolunca: aynı gizli oyuncu, sıra döner, yeni ipucu yok
  const secret0 = room.secret.name, tt = A.state.turnSeat; await sleep(330);
  assert.strictEqual(A.state.turnSeat, other(tt)); assert.strictEqual(room.secret.name, secret0); assert.strictEqual(A.state.hints.length, 1);
  assert(A.log.some(([e, d]) => e === "game:event" && d.type === "timeout"));
  // 3 puana kadar doğru tahminler
  let guard = 0;
  while (A.state.phase !== "ended" && guard++ < 10) {
    if (A.state.phase === "roundEnd") { await sleep(60); continue; }
    await sleep(110); /* aynı oyuncudan gelen tahminler arasında 200 ms hız sınırı var */
    const seat = A.state.turnSeat; await sockOf(seat).call("game:guess", { name: room.secret.name });
    await sleep(5);
  }
  st = A.state; assert.strictEqual(st.phase, "ended"); assert(st.players[st.winnerSeat].score >= 3); console.log("kazanan:", st.players[st.winnerSeat].nick, st.players.map(p => p.score).join("-"));
  // tekrar oyna
  A.emit("room:rematch"); B.emit("room:rematch"); assert.strictEqual(A.state.phase, "playing"); assert.deepStrictEqual(A.state.players.map(p => p.score), [0, 0]);
  // bağlantı kopması: süre içinde geri dönüş, sonra kalıcı kopuş = hükmen galibiyet
  const B2 = client(); game.onConnection(B2); B.emit("disconnect");
  assert.strictEqual(A.state.players[1].connected, false);
  assert((await B2.call("room:resume", { code: c.code, token: j.token })).ok); assert.strictEqual(A.state.players[1].connected, true);
  B2.emit("disconnect"); await sleep(200);
  assert.strictEqual(A.state.phase, "ended"); assert.strictEqual(A.state.winnerSeat, 0); console.log("hükmen galibiyet:", A.state.note);
  await feudTests();
  console.log("TÜM TESTLER GEÇTİ"); process.exit(0);
})().catch(e => { console.error("TEST HATASI", e); process.exit(1); });
