"use strict";
/* Kim Bu Futbolcu? – "Arkadaşınla Oyna" sunucusu (Express + Socket.IO)
   Sunucu yetkilidir: gizli oyuncu, sıra, 30 sn süre, karşılaştırma, ipucu ve puan yalnızca burada hesaplanır.
   Veri kaynağı: public/index.html içindeki yerleşik RAW listesi + public/players.json (istemciyle aynı birleştirme mantığı). */
const fs = require("fs"), path = require("path"), vm = require("vm"), crypto = require("crypto");
const CFG = {
  PORT: +process.env.PORT || 3000,
  TURN_MS: +process.env.TURN_MS || 30000,      // tahmin süresi
  WIN: +process.env.WIN_SCORE || 3,            // maçı kazandıran puan
  PAUSE: +process.env.ROUND_PAUSE_MS || 4000,  // tur sonu bekleme
  GRACE: +process.env.GRACE_MS || 40000,       // bağlantı kopunca geri dönüş süresi
  MAX_GUESS: 16,                               // bir turda en fazla tahmin (aşılırsa tur puansız biter)
  PUB: path.join(__dirname, "public"), YEAR: 2026,
};

/* ---------------- Oyuncu verisi (istemci mantığının sunucu karşılığı) ---------------- */
const nrm = s => String(s).normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/ı/g, "i").toLowerCase();
const mkey = s => nrm(s).replace(/[^a-z0-9]/g, "");
const POSKOD = { KL: "Kaleci", DF: "Defans", OS: "Orta Saha", FV: "Forvet" };
const POZ2 = { "Kaleci": "KL", "Stoper": "DF", "Sağ Bek": "DF", "Sol Bek": "DF", "Defans": "DF", "Ön Libero": "OS", "Orta Saha": "OS", "On Numara": "OS", "Forvet": "FV", "Sağ Kanat": "FV", "Sol Kanat": "FV" };

function loadData() {
  const html = fs.readFileSync(path.join(CFG.PUB, "index.html"), "utf8");
  const RAW = JSON.parse("[" + html.match(/const RAW=\[([\s\S]*?)\n\];/)[1] + "]");
  const LEAGUES = vm.runInNewContext("(" + html.match(/const LEAGUES=(\{[\s\S]*?\});\s*\nconst leagueOf/)[1] + ")");
  const leagueOf = {};
  for (const l in LEAGUES) LEAGUES[l].forEach(c => leagueOf[c] = l);
  const finish = p => { p.mk = mkey(p.name); if (!p.sk) p.sk = p.mk; return p; };
  function parse(x) {
    if (x && typeof x === "object") {
      const name = String(x.oyun_ad || x.ad || "").trim(), club = String(x.kulup_oyun || x.kulup || "").trim(), age = Number(x.yas);
      let nats = Array.isArray(x.uyruk_tr) ? x.uyruk_tr : Array.isArray(x.uyruk) ? x.uyruk : (typeof x.uyruk === "string" ? [x.uyruk] : []);
      nats = nats.map(n => String(n).trim()).filter(Boolean);
      const poz = String(x.pozisyon || "").trim(), pos = POSKOD[x.mevki] ? x.mevki : POZ2[poz];
      if (!name || !club || !nats.length || !pos || !(age >= 14 && age <= 50)) return null;
      const f = x.forma !== undefined ? x.forma : x.num, n = (f === null || f === undefined || f === "") ? NaN : Number(f);
      return finish({ id: String(x.id || mkey(name)), name, ad: String(x.ad || name).trim(), club, nats, pos, pozisyon: poz || POSKOD[pos], age,
        by: CFG.YEAR - age, num: (Number.isFinite(n) && n >= 0 && n <= 99) ? n : null, h: [], league: String(x.lig || leagueOf[club] || "Diğer"), ext: true });
    }
    const a = String(x).split("|"); if (a.length < 7) return null;
    const by = +a[4], num = +a[5], club = a[1].trim();
    if (!a[0].trim() || !club || !a[2].trim() || !POSKOD[a[3]] || !(by > 1960 && by < 2012) || !(num >= 0 && num <= 99) || !a[6].trim()) return null;
    const name = a[0].trim();
    return finish({ id: mkey(name), name, ad: name, club, nats: [a[2].trim()], pos: a[3], pozisyon: POSKOD[a[3]], by, age: CFG.YEAR - by, num,
      h: [a[6], a[7]].filter(Boolean), league: leagueOf[club] || "Diğer" });
  }
  const list = arr => { const seen = new Set(), out = []; arr.forEach(x => { const p = parse(x); if (p && !seen.has(p.name)) { seen.add(p.name); out.push(p); } }); return out; };
  const map = new Map(list(RAW).map(p => [p.mk, p]));
  let targetSet = null, searchSet = null;
  try {
    const d = JSON.parse(fs.readFileSync(path.join(CFG.PUB, "players.json"), "utf8"));
    list(Array.isArray(d) ? d : (d.oyuncular || [])).forEach(p => {
      const old = map.get(p.mk);
      if (!old) { map.set(p.mk, p); return; }
      if (!old.ext && Math.abs(old.age - p.age) <= 2) { map.set(p.mk, finish({ ...p, name: old.name, num: p.num !== null ? p.num : old.num, h: old.h.length ? old.h : p.h, ext: false })); return; }
      p.name = p.name + " (" + p.club + ")"; p.mk = mkey(p.name); if (!map.has(p.mk)) map.set(p.mk, p);
    });
    if (d && !Array.isArray(d)) {
      (d.kaldir || []).forEach(n => map.delete(mkey(n)));
      if (Array.isArray(d.targetPool) && d.targetPool.length) targetSet = new Set(d.targetPool.map(mkey));
      if (Array.isArray(d.searchPool) && d.searchPool.length) searchSet = new Set(d.searchPool.map(mkey));
    }
  } catch (e) { console.warn("players.json okunamadı, yalnızca yerleşik liste kullanılacak:", e.message); }
  const all = [...map.values()], byMk = new Map(all.map(p => [p.mk, p]));
  let targets = all.filter(p => !targetSet || targetSet.has(p.mk));
  if (!targets.length) targets = all;
  const allowed = p => !searchSet || searchSet.has(p.sk) || (targetSet && targetSet.has(p.mk));
  return { all, targets, byMk, allowed };
}

function buildHints(p) {
  const parts = p.ad.split(" ").filter(Boolean), last = parts[parts.length - 1], dec = Math.floor(p.by / 10) * 10;
  return [...p.h,
    "Adı soyadı boşluklar hariç " + p.ad.replace(/\s/g, "").length + " harften oluşuyor.",
    "Soyadı “" + last[0].toUpperCase() + "” harfiyle başlıyor.",
    "Doğum yılı " + dec + "–" + (dec + 9) + " aralığında.",
    "Oynadığı lig: " + p.league + ".",
    "Baş harfleri: " + parts.map(w => w[0].toUpperCase() + ".").join(" "),
    "Uyruğunun adı “" + p.nats[0][0].toUpperCase() + "” harfiyle başlıyor.",
    "Ayrıntılı mevkisi: " + p.pozisyon + "."];
}
const pub = p => ({ name: p.name, club: p.club, league: p.league, nats: p.nats, pozisyon: p.pozisyon, age: p.age, num: p.num });
function compare(g, s) {
  const arr = (a, b) => a === b ? "" : b > a ? "↑" : "↓";
  const common = g.nats.filter(n => s.nats.includes(n)).length, both = g.num !== null && s.num !== null;
  return {
    club: g.club === s.club ? "g" : g.league === s.league ? "a" : "x",
    nat: !common ? "x" : (common === g.nats.length && common === s.nats.length ? "g" : "a"),
    pos: g.pozisyon === s.pozisyon ? "g" : g.pos === s.pos ? "a" : "x",
    age: g.age === s.age ? "g" : "x", ageA: arr(g.age, s.age),
    num: both ? (g.num === s.num ? "g" : "x") : "x", numA: both ? arr(g.num, s.num) : "",
  };
}

/* ---------------- Oyun / oda mantığı (io soyutlandığı için test edilebilir) ---------------- */
function createGame(io, data) {
  const rooms = new Map(), ALPHA = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const newCode = () => { let c; do { c = Array.from({ length: 6 }, () => ALPHA[crypto.randomInt(ALPHA.length)]).join(""); } while (rooms.has(c)); return c; };
  const nick = n => String(n || "").replace(/[<>&"'`]/g, "").trim().slice(0, 16) || "Oyuncu";
  const snap = r => ({
    code: r.code, phase: r.phase, round: r.round, target: CFG.WIN, turnSeat: r.turn, deadline: r.deadline, serverNow: Date.now(), turnMs: CFG.TURN_MS,
    players: r.players.map(p => p && { nick: p.nick, score: p.score, connected: p.connected }),
    guesses: r.rows, hints: r.hints, hintTotal: r.hintsAll.length, reveal: r.reveal, winnerSeat: r.winner, rematch: r.rematch, note: r.note,
  });
  const emit = r => io.to(r.code).emit("room:state", snap(r));
  const evt = (r, e) => io.to(r.code).emit("game:event", e);
  const clear = r => { clearTimeout(r.timer); clearTimeout(r.pause); r.timer = r.pause = null; };

  function startMatch(r, first) {
    r.players.forEach(p => { if (p) p.score = 0; });
    r.used = new Set(); r.round = 0; r.winner = null; r.rematch = [false, false]; r.note = "";
    startRound(r, first === undefined ? crypto.randomInt(2) : first);
  }
  function startRound(r, first) {
    let pool = data.targets.filter(p => !r.used.has(p.name));
    if (!pool.length) { r.used.clear(); pool = data.targets; }
    r.secret = pool[crypto.randomInt(pool.length)]; r.used.add(r.secret.name);
    r.hintsAll = buildHints(r.secret); r.hints = []; r.rows = []; r.reveal = null; r.round++; r.phase = "playing"; r.turn = first;
    startTurn(r); evt(r, { type: "roundStart", seat: first, round: r.round }); emit(r);
  }
  function startTurn(r) {
    clearTimeout(r.timer); r.deadline = Date.now() + CFG.TURN_MS;
    r.timer = setTimeout(() => onTimeout(r), CFG.TURN_MS);
  }
  function onTimeout(r) { // süre doldu: gizli oyuncu aynı, sıra rakibe, yeni ipucu yok
    if (r.phase !== "playing") return;
    const who = r.turn; r.turn = 1 - r.turn; startTurn(r);
    emit(r); evt(r, { type: "timeout", seat: who });
  }
  function endRound(r, winnerSeat) {
    clear(r); r.phase = "roundEnd"; r.deadline = null; r.reveal = pub(r.secret);
    const next = winnerSeat === null ? r.turn : 1 - winnerSeat; // puanı alan değil, kaybeden başlar
    r.pause = setTimeout(() => { if (r.phase === "roundEnd") startRound(r, next); }, CFG.PAUSE);
  }
  function endMatch(r, seat, note) {
    clear(r); r.phase = "ended"; r.deadline = null; r.winner = seat; r.note = note || ""; r.rematch = [false, false];
    if (r.secret && !r.reveal) r.reveal = pub(r.secret);
    emit(r); evt(r, { type: "matchEnd", seat });
  }
  function drop(r) { // odayı tamamen kapat
    clear(r); r.players.forEach(p => p && clearTimeout(p.grace));
    rooms.delete(r.code); io.in(r.code).socketsLeave(r.code);
  }
  function depart(r, seat) { // oyuncu kalıcı olarak ayrıldı (çıkış ya da süre aşımı)
    const p = r.players[seat]; if (!p) return;
    clearTimeout(p.grace); p.connected = false; p.left = true;
    if (r.phase === "lobby") {
      if (seat === 0) { io.to(r.code).emit("room:closed", { message: "Oda kurucusu ayrıldı, oda kapatıldı." }); return drop(r); }
      r.players[1] = null; return emit(r);
    }
    if (r.phase === "playing" || r.phase === "roundEnd") { return endMatch(r, 1 - seat, "Rakip odadan ayrıldı."); }
    if (!r.players.some(x => x && x.connected)) return drop(r);
    emit(r);
  }

  function onConnection(sock) {
    sock.data = {};
    const reply = cb => (typeof cb === "function" ? cb : () => {});
    const me = () => { const r = rooms.get(sock.data.code); return r ? { r, seat: sock.data.seat } : null; };
    const attach = (r, seat) => { sock.join(r.code); sock.data = { code: r.code, seat }; };
    const leave = () => { const m = me(); if (!m) return; sock.leave(m.r.code); sock.data = {}; depart(m.r, m.seat); };
    const mk = s => ({ nick: nick(s), score: 0, connected: true, left: false, token: crypto.randomBytes(12).toString("hex"), sid: sock.id, grace: null });

    sock.on("room:create", (m, cb) => {
      const ack = reply(cb); leave();
      const r = { code: newCode(), players: [mk(m && m.nick), null], phase: "lobby", round: 0, turn: 0, deadline: null, rows: [], hints: [], hintsAll: [], reveal: null, winner: null, rematch: [false, false], note: "", used: new Set(), secret: null, timer: null, pause: null };
      rooms.set(r.code, r); attach(r, 0); ack({ ok: true, seat: 0, code: r.code, token: r.players[0].token }); emit(r);
    });
    sock.on("room:join", (m, cb) => {
      const ack = reply(cb), code = String((m && m.code) || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
      const r = rooms.get(code);
      if (!r) return ack({ ok: false, error: "Oda bulunamadı. Kodu kontrol et." });
      if (r.phase !== "lobby" || r.players[1]) return ack({ ok: false, error: "Bu oda dolu veya maç başlamış." });
      leave(); r.players[1] = mk(m && m.nick); attach(r, 1);
      ack({ ok: true, seat: 1, code: r.code, token: r.players[1].token });
      startMatch(r);
    });
    sock.on("room:resume", (m, cb) => { // sayfa yenileme / bağlantı kopması sonrası geri dönüş
      const ack = reply(cb), r = rooms.get(String((m && m.code) || "").toUpperCase());
      const seat = r ? r.players.findIndex(p => p && !p.left && p.token === (m && m.token)) : -1;
      if (seat < 0) return ack({ ok: false, error: "Oda bulunamadı." });
      const p = r.players[seat]; clearTimeout(p.grace); p.sid = sock.id; p.connected = true; attach(r, seat);
      ack({ ok: true, seat, code: r.code, token: p.token }); emit(r); evt(r, { type: "playerBack", seat });
    });
    sock.on("room:leave", () => leave());
    sock.on("room:rematch", () => {
      const k = me(); if (!k || k.r.phase !== "ended") return;
      const { r, seat } = k; r.rematch[seat] = true;
      const other = r.players[1 - seat];
      if (r.rematch[0] && r.rematch[1] && other && other.connected) return startMatch(r);
      emit(r);
    });
    sock.on("game:guess", (m, cb) => {
      const ack = reply(cb), k = me();
      if (!k) return ack({ ok: false, error: "Bir odada değilsin." });
      const { r, seat } = k, now = Date.now();
      if (r.phase !== "playing") return ack({ ok: false, error: "Şu an tahmin edilemez." });
      if (r.turn !== seat) return ack({ ok: false, error: "Sıra rakipte." });
      if (now > r.deadline) return ack({ ok: false, error: "Süre doldu." });
      if (sock.data.last && now - sock.data.last < 200) return ack({ ok: false, error: "Çok hızlı." });
      sock.data.last = now;
      const g = data.byMk.get(mkey(String((m && m.name) || "").slice(0, 80)));
      if (!g || !data.allowed(g)) return ack({ ok: false, error: "Oyuncu bulunamadı." });
      if (r.rows.some(x => x.name === g.name)) return ack({ ok: false, error: "Bu oyuncu zaten tahmin edildi." });
      const ok = g === r.secret;
      r.rows.push({ ...pub(g), seat, ok, c: compare(g, r.secret) });
      ack({ ok: true });
      if (ok) {
        clearTimeout(r.timer); r.players[seat].score++; endRound(r, seat);
        if (r.players[seat].score >= CFG.WIN) { return endMatch(r, seat); }
        emit(r); return evt(r, { type: "roundWin", seat, name: r.secret.name });
      }
      if (r.hints.length < r.hintsAll.length) r.hints.push(r.hintsAll[r.hints.length]); // her yanlışta yeni ipucu
      if (r.rows.length >= CFG.MAX_GUESS) { endRound(r, null); emit(r); return evt(r, { type: "roundVoid", name: r.secret.name }); }
      r.turn = 1 - r.turn; startTurn(r); emit(r); evt(r, { type: "guess", seat, name: g.name });
    });
    sock.on("disconnect", () => {
      const m = me(); if (!m) return; const p = m.r.players[m.seat];
      if (!p || p.sid !== sock.id) return; // yeni bir soketle zaten geri dönmüş
      p.connected = false; clearTimeout(p.grace);
      p.grace = setTimeout(() => { if (!p.connected) depart(m.r, m.seat); }, CFG.GRACE);
      emit(m.r); evt(m.r, { type: "playerLeft", seat: m.seat });
    });
  }
  return { onConnection, rooms };
}


/* ---------------- Yüzde Avı (online) – Kim Bu Futbolcu? odalarından tamamen ayrı: "fh:" olayları, "fh:KOD" Socket.IO odaları ---------------- */
Object.assign(CFG, {
  FH_Q: +process.env.FH_QUESTIONS || 3, FH_LIVES: 3, // online kapışma 3 soru üzerinden
  FH_PAUSE: +process.env.FH_PAUSE_MS || 4500,   // soru sonu bekleme
  FH_ANIM: process.env.FH_ANIM_MS !== undefined ? +process.env.FH_ANIM_MS : 1800, // istemci satır kontrol animasyonu payı (süre haksızlığı olmasın)
});
function loadQuestions() {
  const d = JSON.parse(fs.readFileSync(path.join(CFG.PUB, "questions.json"), "utf8")), arr = Array.isArray(d) ? d : (d.questions || []);
  return arr.filter(q => q && q.id && q.question && Array.isArray(q.answers)).map(q => ({
    id: String(q.id), category: q.category || "", question: String(q.question),
    answers: q.answers.filter(a => a && a.display).map(a => ({ display: String(a.display), points: Number(a.points) || 0,
      keys: [...new Set([a.display].concat(a.aliases || []).map(mkey).filter(Boolean))] })),
  })).filter(q => q.answers.length >= 2);
}
function lev1(a, b) { // en fazla 1 düzenleme farkı (yazım hatası toleransı)
  if (a === b) return true; const d = a.length - b.length; if (Math.abs(d) > 1) return false;
  let i = 0, j = 0, e = 0;
  while (i < a.length && j < b.length) { if (a[i] === b[j]) { i++; j++; continue; } if (++e > 1) return false; if (d > 0) i++; else if (d < 0) j++; else { i++; j++; } }
  return e + (a.length - i) + (b.length - j) <= 1;
}
function matchAnswer(q, txt) { // eşleşen cevap sırası, yoksa -1 (aliases + Türkçe karakter/harf duyarsız)
  const k = mkey(txt); if (k.length < 2) return -1;
  let h = q.answers.findIndex(a => a.keys.includes(k));
  if (h < 0 && k.length >= 5) h = q.answers.findIndex(a => a.keys.some(x => x.length >= 5 && lev1(k, x)));
  return h;
}

function createFeud(io, qs) {
  const rooms = new Map(), ALPHA = "ABCDEFGHJKMNPQRSTUVWXYZ23456789", RN = c => "fh:" + c;
  const newCode = () => { let c; do { c = Array.from({ length: 6 }, () => ALPHA[crypto.randomInt(ALPHA.length)]).join(""); } while (rooms.has(c)); return c; };
  const nick = n => String(n || "").replace(/[<>&"'`]/g, "").trim().slice(0, 16) || "Oyuncu";
  const snap = r => { // gizli cevaplar yalnızca açılmışsa (bulundu / soru bitti) gönderilir
    const done = r.phase === "qEnd" || r.phase === "ended";
    return {
      code: r.code, phase: r.phase, q: r.q ? { n: r.qi + 1, total: r.list.length, category: r.q.category, question: r.q.question } : null,
      board: r.q ? r.q.answers.map((a, i) => { const by = r.found.has(i) ? r.found.get(i) : -1; return (by >= 0 || done) ? { open: true, by, display: a.display, points: a.points } : { open: false }; }) : [],
      turnSeat: r.turn, deadline: r.deadline, serverNow: Date.now(), turnMs: CFG.TURN_MS,
      players: r.players.map((p, i) => p && { nick: p.nick, score: p.score, lives: r.lives[i], connected: p.connected }),
      last: r.last, winnerSeat: r.winner, tie: r.tie, rematch: r.rematch, note: r.note,
      qPts: qPts(r), qlog: r.qlog, // bu sorudaki puanlar ve biten soruların özeti
    };
  };
  const qPts = r => [0, 1].map(s => r.q ? [...r.found].reduce((t, [i, by]) => t + (by === s ? r.q.answers[i].points : 0), 0) : 0);
  const emit = r => io.to(RN(r.code)).emit("fh:state", snap(r));
  const clear = r => { clearTimeout(r.timer); clearTimeout(r.pause); r.timer = r.pause = null; };

  function startMatch(r) {
    let pool = qs.filter(q => !r.used.has(q.id));
    if (pool.length < CFG.FH_Q) { r.used.clear(); pool = qs.slice(); }
    for (let i = pool.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [pool[i], pool[j]] = [pool[j], pool[i]]; }
    r.list = pool.slice(0, CFG.FH_Q); r.list.forEach(q => r.used.add(q.id));
    r.players.forEach(p => { if (p) p.score = 0; });
    r.qi = 0; r.qlog = []; r.first = crypto.randomInt(2); r.winner = null; r.tie = false; r.rematch = [false, false]; r.note = ""; r.last = null;
    startQuestion(r);
  }
  function startQuestion(r) {
    r.q = r.list[r.qi]; r.found = new Map(); r.lives = [CFG.FH_LIVES, CFG.FH_LIVES]; r.note = ""; r.last = null;
    if (r.qi > 0) r.first = 1 - r.first; // her soruda ilk cevap veren değişir
    r.phase = "playing"; r.turn = r.first; startTurn(r); emit(r);
  }
  function startTurn(r) {
    clearTimeout(r.timer); r.deadline = Date.now() + CFG.TURN_MS + CFG.FH_ANIM;
    r.timer = setTimeout(() => onTimeout(r), CFG.TURN_MS + CFG.FH_ANIM);
  }
  function onTimeout(r) { // süre doldu: 1 can gider, sıra rakibe geçer
    if (r.phase !== "playing") return;
    const seat = r.turn; r.lives[seat]--; r.last = { seq: ++r.seq, type: "timeout", seat }; afterTurn(r, seat);
  }
  function afterTurn(r, seat) {
    if (r.found.size === r.q.answers.length) return endQuestion(r, "Tüm cevaplar bulundu.");
    const o = 1 - seat, n = r.lives[o] > 0 ? o : (r.lives[seat] > 0 ? seat : -1);
    if (n < 0) return endQuestion(r, "Haklar bitti.");
    r.turn = n; startTurn(r); emit(r);
  }
  function endQuestion(r, why) { // kalan cevaplar açılır, kısa beklemeden sonra sonraki soru
    clear(r); r.phase = "qEnd"; r.deadline = null; r.note = why; r.qlog.push({ question: r.q.question, pts: qPts(r) });
    r.pause = setTimeout(() => { if (r.phase !== "qEnd") return; if (r.qi + 1 >= r.list.length) endMatch(r); else { r.qi++; startQuestion(r); } }, CFG.FH_PAUSE);
    emit(r);
  }
  function endMatch(r, seat, note) {
    clear(r); r.phase = "ended"; r.deadline = null;
    if (seat !== undefined) { r.winner = seat; r.tie = false; r.note = note || ""; }
    else { const [a, b] = r.players.map(p => p.score); r.tie = a === b; r.winner = r.tie ? null : (a > b ? 0 : 1); r.note = ""; }
    r.rematch = [false, false]; emit(r);
  }
  function drop(r) { clear(r); r.players.forEach(p => p && clearTimeout(p.grace)); rooms.delete(r.code); io.in(RN(r.code)).socketsLeave(RN(r.code)); }
  function depart(r, seat) {
    const p = r.players[seat]; if (!p) return;
    clearTimeout(p.grace); p.connected = false; p.left = true;
    if (r.phase === "lobby") { if (seat === 0) { io.to(RN(r.code)).emit("fh:closed", { message: "Oda kurucusu ayrıldı, oda kapatıldı." }); return drop(r); } r.players[1] = null; return emit(r); }
    if (r.phase === "playing" || r.phase === "qEnd") return endMatch(r, 1 - seat, "Rakip odadan ayrıldı.");
    if (!r.players.some(x => x && x.connected)) return drop(r);
    emit(r);
  }

  function onConnection(sock) {
    sock.fh = {};
    const reply = cb => (typeof cb === "function" ? cb : () => {});
    const me = () => { const r = rooms.get(sock.fh.code); return r ? { r, seat: sock.fh.seat } : null; };
    const attach = (r, seat) => { sock.join(RN(r.code)); sock.fh = { code: r.code, seat }; };
    const leave = () => { const m = me(); if (!m) return; sock.leave(RN(m.r.code)); sock.fh = {}; depart(m.r, m.seat); };
    const mk = s => ({ nick: nick(s), score: 0, connected: true, left: false, token: crypto.randomBytes(12).toString("hex"), sid: sock.id, grace: null });

    sock.on("fh:create", (m, cb) => {
      const ack = reply(cb); leave();
      const r = { code: newCode(), players: [mk(m && m.nick), null], phase: "lobby", list: [], qi: 0, q: null, found: new Map(), lives: [0, 0], turn: 0, first: 0, deadline: null, last: null, seq: 0, winner: null, tie: false, rematch: [false, false], note: "", used: new Set(), qlog: [], timer: null, pause: null };
      rooms.set(r.code, r); attach(r, 0); ack({ ok: true, seat: 0, code: r.code, token: r.players[0].token }); emit(r);
    });
    sock.on("fh:join", (m, cb) => {
      const ack = reply(cb), code = String((m && m.code) || "").toUpperCase().replace(/[^A-Z0-9]/g, ""), r = rooms.get(code);
      if (!r) return ack({ ok: false, error: "Oda bulunamadı. Kodu kontrol et." });
      if (r.phase !== "lobby" || r.players[1]) return ack({ ok: false, error: "Bu oda dolu veya maç başlamış." });
      leave(); r.players[1] = mk(m && m.nick); attach(r, 1);
      ack({ ok: true, seat: 1, code: r.code, token: r.players[1].token }); startMatch(r);
    });
    sock.on("fh:resume", (m, cb) => {
      const ack = reply(cb), r = rooms.get(String((m && m.code) || "").toUpperCase());
      const seat = r ? r.players.findIndex(p => p && !p.left && p.token === (m && m.token)) : -1;
      if (seat < 0) return ack({ ok: false, error: "Oda bulunamadı." });
      const p = r.players[seat]; clearTimeout(p.grace); p.sid = sock.id; p.connected = true; attach(r, seat);
      ack({ ok: true, seat, code: r.code, token: p.token }); emit(r);
    });
    sock.on("fh:leave", () => leave());
    sock.on("fh:rematch", () => {
      const k = me(); if (!k || k.r.phase !== "ended") return;
      const { r, seat } = k; r.rematch[seat] = true; const o = r.players[1 - seat];
      if (r.rematch[0] && r.rematch[1] && o && o.connected) return startMatch(r);
      emit(r);
    });
    const turnCheck = (k, ack) => { // ortak sıra/faz/süre kontrolü
      if (!k) { ack({ ok: false, error: "Bir odada değilsin." }); return false; }
      const { r, seat } = k, now = Date.now();
      if (r.phase !== "playing") { ack({ ok: false, error: "Şu an cevap verilemez." }); return false; }
      if (r.turn !== seat) { ack({ ok: false, error: "Sıra rakipte." }); return false; }
      if (now > r.deadline) { ack({ ok: false, error: "Süre doldu." }); return false; }
      if (sock.fh.last && now - sock.fh.last < 200) { ack({ ok: false, error: "Çok hızlı." }); return false; }
      sock.fh.last = now; return true;
    };
    sock.on("fh:answer", (m, cb) => {
      const ack = reply(cb), k = me(); if (!turnCheck(k, ack)) return;
      const { r, seat } = k, text = String((m && m.text) || "").trim().slice(0, 40);
      if (mkey(text).length < 2) return ack({ ok: false, error: "Cevap çok kısa." });
      const hit = matchAnswer(r.q, text);
      if (hit >= 0 && r.found.has(hit)) return ack({ ok: false, error: "Bu cevap zaten bulundu." }); // ceza yok, sıra değişmez
      clearTimeout(r.timer); ack({ ok: true });
      if (hit >= 0) { r.found.set(hit, seat); r.players[seat].score += r.q.answers[hit].points; } else r.lives[seat]--;
      r.last = { seq: ++r.seq, type: "answer", seat, text, hit, points: hit >= 0 ? r.q.answers[hit].points : 0 };
      afterTurn(r, seat);
    });
    sock.on("fh:pass", (m, cb) => { // pas: bu soruda kalan tüm canlarından vazgeçer
      const ack = reply(cb), k = me(); if (!turnCheck(k, ack)) return;
      const { r, seat } = k; clearTimeout(r.timer); ack({ ok: true });
      r.lives[seat] = 0; r.last = { seq: ++r.seq, type: "pass", seat }; afterTurn(r, seat);
    });
    sock.on("disconnect", () => {
      const m = me(); if (!m) return; const p = m.r.players[m.seat];
      if (!p || p.sid !== sock.id) return;
      p.connected = false; clearTimeout(p.grace);
      p.grace = setTimeout(() => { if (!p.connected) depart(m.r, m.seat); }, CFG.GRACE);
      emit(m.r);
    });
  }
  return { onConnection, rooms };
}

function start() {
  const express = require("express"), http = require("http"), { Server } = require("socket.io");
  let compression = null; try { compression = require("compression"); } catch (e) { /* isteğe bağlı */ }
  const app = express(); app.disable("x-powered-by");
  if (compression) app.use(compression());
  const server = http.createServer(app);
  const io = new Server(server, { cors: process.env.CORS_ORIGIN ? { origin: process.env.CORS_ORIGIN.split(",") } : undefined, pingInterval: 10000, pingTimeout: 8000 });
  const game = createGame(io, loadData()), feud = createFeud(io, loadQuestions());
  io.on("connection", sock => { try { game.onConnection(sock); feud.onConnection(sock); } catch (e) { console.error("bağlantı hatası:", e); } });
  app.get("/health", (q, s) => s.json({ ok: true, rooms: game.rooms.size, feudRooms: feud.rooms.size }));
  app.use(express.static(CFG.PUB, { maxAge: "5m" }));
  process.on("uncaughtException", e => console.error("uncaughtException:", e));
  process.on("unhandledRejection", e => console.error("unhandledRejection:", e));
  process.on("SIGTERM", () => server.close(() => process.exit(0)));
  server.listen(CFG.PORT, () => console.log("Kim Bu Futbolcu sunucusu http://localhost:" + CFG.PORT));
}

module.exports = { createGame, createFeud, loadData, loadQuestions, CFG };
if (require.main === module) start();
