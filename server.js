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

function start() {
  const express = require("express"), http = require("http"), { Server } = require("socket.io");
  let compression = null; try { compression = require("compression"); } catch (e) { /* isteğe bağlı */ }
  const app = express(); app.disable("x-powered-by");
  if (compression) app.use(compression());
  const server = http.createServer(app);
  const io = new Server(server, { cors: process.env.CORS_ORIGIN ? { origin: process.env.CORS_ORIGIN.split(",") } : undefined, pingInterval: 10000, pingTimeout: 8000 });
  const game = createGame(io, loadData());
  io.on("connection", sock => { try { game.onConnection(sock); } catch (e) { console.error("bağlantı hatası:", e); } });
  app.get("/health", (q, s) => s.json({ ok: true, rooms: game.rooms.size }));
  app.use(express.static(CFG.PUB, { maxAge: "5m" }));
  process.on("uncaughtException", e => console.error("uncaughtException:", e));
  process.on("unhandledRejection", e => console.error("unhandledRejection:", e));
  process.on("SIGTERM", () => server.close(() => process.exit(0)));
  server.listen(CFG.PORT, () => console.log("Kim Bu Futbolcu sunucusu http://localhost:" + CFG.PORT));
}

module.exports = { createGame, loadData, CFG };
if (require.main === module) start();
