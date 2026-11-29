/* Bağımlılık gerektirmeyen mantık testi: sahte Socket.IO ile iki oyunculu maçı baştan sona çalıştırır. (npm test) */
process.env.TURN_MS = "250"; process.env.ROUND_PAUSE_MS = "40"; process.env.GRACE_MS = "120";
const { EventEmitter } = require("events"), assert = require("assert");
const { createGame, loadData } = require("./server.js");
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
  s.recv = (ev, d) => { s.log.push([ev, d]); if (ev === "room:state") s.state = d; };
  s.call = (ev, m) => new Promise(res => { let done = false; const cb = r => { done = true; res(r); }; s.emit(ev, m, cb); if (!done && ev !== "game:guess" && ev !== "room:create" && ev !== "room:join" && ev !== "room:resume") res(); });
  return s;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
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
  console.log("TÜM TESTLER GEÇTİ"); process.exit(0);
})().catch(e => { console.error("TEST HATASI", e); process.exit(1); });
