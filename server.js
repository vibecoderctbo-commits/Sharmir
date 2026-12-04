// Сервер ШарМира. Дополнительные пакеты не нужны: node server.js
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const PORT = process.env.PORT || 3000;
const PASSWORD = process.env.PASSWORD || '';          // необязательный пароль для друзей
const GAMES_FILE = path.join(__dirname, 'games.json');
const MAX_PLAYERS = 40, MAX_MSG = 300 * 1024;
const TOPICS = new Set(['chat', 'hit', 'ko', 'shot']);

let games = {};
try { games = JSON.parse(fs.readFileSync(GAMES_FILE, 'utf8')); } catch (e) {}
const clients = new Map();

// ---------- админ (мод-меню). Код задаётся переменной ADMIN_KEY на хостинге, в файлах его нет ----------
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const BANS_FILE = path.join(__dirname, 'bans.json');
const FLAGS = new Set(['fly', 'nograv', 'noclip', 'speed', 'jump', 'god', 'spin', 'rainbow', 'fire', 'sparks', 'ghost', 'freeze', 'zombie', 'skel', 'demon', 'blood']);
const ACTS = new Set(['launch', 'kick', 'tp', 'respawn', 'kill', 'scare', 'burn']);
const EVENTS = new Set(['disco', 'winter', 'floorlava', 'moon', 'turbo']);
let ev = null, evTimer = null;
function setEvent(name, dur) {
  clearTimeout(evTimer);
  if (name) {
    ev = { name, end: Date.now() + dur * 1000, total: dur };
    evTimer = setTimeout(() => setEvent(null), dur * 1000);
    broadcast({ type: 'event', name, left: dur, total: dur });
  } else { ev = null; broadcast({ type: 'event', name: null }); }
}
const mods = new Map(), fails = new Map();   // эффекты по игрокам, неудачные попытки входа по IP
let bans = [];
try { const v = JSON.parse(fs.readFileSync(BANS_FILE, 'utf8')); if (Array.isArray(v)) bans = v.map(b => ({ uid: b.uid, name: b.name })); } catch (e) {}
const saveBans = () => fs.writeFile(BANS_FILE, JSON.stringify(bans), err => err && console.error(err.message));
const hash = s => crypto.createHash('sha256').update(String(s)).digest();
const sendBans = () => { for (const c of clients.values()) if (c.admin) send(c, { type: 'bans', list: bans.map(b => ({ uid: b.uid, name: b.name })) }); };

function applyMod(c, mod) {
  if (Object.keys(mod).length) mods.set(c.uid, mod); else mods.delete(c.uid);
  for (const o of clients.values()) if (o.uid === c.uid) {
    o.presence = { ...o.presence, mod };
    send(o, { type: 'mod', mod });
    broadcast({ type: 'presence', peer: o.id, data: o.presence }, o);
  }
}

function adminLogin(c, key) {
  if (ADMIN_KEY.length < 6) return send(c, { type: 'admin', ok: false, reason: 'off' });
  const now = Date.now(), f = fails.get(c.ip);
  if (f && f.n >= 5 && now - f.t < 600000) return send(c, { type: 'admin', ok: false, reason: 'wait' });
  if (typeof key !== 'string' || !crypto.timingSafeEqual(hash(key), hash(ADMIN_KEY))) {
    fails.set(c.ip, { n: f && now - f.t < 600000 ? f.n + 1 : 1, t: now });
    return send(c, { type: 'admin', ok: false, reason: 'wrong' });
  }
  fails.delete(c.ip);
  c.admin = true;
  send(c, { type: 'admin', ok: true });
  sendBans();
}

function adminCommand(c, m) {
  if (m.cmd === 'logout') { c.admin = false; return; }
  if (m.cmd === 'unban') { bans = bans.filter(b => b.uid !== m.uid); saveBans(); return sendBans(); }
  if (m.cmd === 'event') {
    if (m.name === null || m.name === 'stop') setEvent(null);
    else if (EVENTS.has(m.name)) setEvent(m.name, 90);
    return;
  }
  if (m.cmd === 'abuse') {
    const k = m.kind;
    if (k === 'disco' || k === 'all') setEvent('disco', 90);
    if (k === 'coins' || k === 'super' || k === 'all') broadcast({ type: 'abuse', kind: k === 'all' ? 'both' : k });
    return;
  }
  if (m.cmd === 'announce') {
    const text = String(m.text || '').slice(0, 120);
    if (text) broadcast({ type: 'announce', text });
    return;
  }
  let list;
  if (m.target === 'me') list = [c];
  else if (m.target === 'all') list = [...clients.values()].filter(o => !o.admin && o.uid !== c.uid);
  else { const o = clients.get(m.target); list = o && !o.admin && o.uid !== c.uid ? [o] : []; }
  for (const o of list) {
    if (m.cmd === 'set') {
      const mod = { ...mods.get(o.uid) };
      if (FLAGS.has(m.key)) { if (m.value) mod[m.key] = 1; else delete mod[m.key]; }
      else if (m.key === 'size' && [0, 1, 2].includes(m.value)) { if (m.value) mod.size = m.value; else delete mod.size; }
      else return;
      applyMod(o, mod);
    } else if (m.cmd === 'clear') applyMod(o, {});
    else if (m.cmd === 'act' && ACTS.has(m.act)) {
      const pos = Array.isArray(m.pos) && m.pos.length === 3 && m.pos.every(Number.isFinite) ? m.pos : null;
      send(o, { type: 'act', act: m.act, pos, game: typeof m.game === 'string' ? m.game.slice(0, 80) : null });
    } else if (m.cmd === 'ban') {
      bans = bans.filter(b => b.uid !== o.uid);
      bans.push({ uid: o.uid, name: String(o.presence.n || 'Игрок').slice(0, 18) });
      saveBans();
      for (const x of [...clients.values()]) if (!x.admin && x.uid === o.uid) kickBanned(x);
      sendBans();
    }
  }
}
function kickBanned(c) {
  send(c, { type: 'banned' });
  clients.delete(c.id);
  broadcast({ type: 'left', peer: c.id });
  c.socket.end(frame(8, Buffer.alloc(0)));
}

const zlib = require('zlib');
let page = null;   // страница хранится в памяти уже сжатой (gzip): 158 КБ превращаются примерно в 58 КБ
function loadPage(cb) {
  const file = path.join(__dirname, 'index.html');
  fs.stat(file, (err, st) => {
    if (err) return cb(err);
    if (page && page.m === st.mtimeMs) return cb(null, page);
    fs.readFile(file, (err2, raw) => {
      if (err2) return cb(err2);
      page = { m: st.mtimeMs, raw, gz: zlib.gzipSync(raw, { level: 9 }) };
      cb(null, page);
    });
  });
}
const server = http.createServer((req, res) => {
  if (req.url.split('?')[0] !== '/') { res.writeHead(404); return res.end('Not found'); }
  loadPage((err, p) => {
    if (err) { res.writeHead(500); return res.end('index.html not found'); }
    const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
    const head = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'Vary': 'Accept-Encoding' };
    if (gz) head['Content-Encoding'] = 'gzip';
    res.writeHead(200, head);
    res.end(gz ? p.gz : p.raw);
  });
});

function frame(op, payload) {
  const n = payload.length;
  let head;
  if (n < 126) head = Buffer.from([0x80 | op, n]);
  else if (n < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | op; head[1] = 126; head.writeUInt16BE(n, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x80 | op; head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2); }
  return Buffer.concat([head, payload]);
}
function send(c, obj) {
  if (c.socket.destroyed) return;
  if (c.socket.writableLength > 4e6) return c.socket.destroy();   // клиент не успевает читать
  c.socket.write(frame(1, Buffer.from(JSON.stringify(obj))));
}
function broadcast(obj, except) { for (const c of clients.values()) if (c !== except) send(c, obj); }
const isObject = v => v && typeof v === 'object' && !Array.isArray(v);

function handle(c, m) {
  // не больше 60 сообщений в секунду от одного игрока
  const now = Date.now();
  if (now - c.windowStart > 1000) { c.windowStart = now; c.count = 0; }
  if (++c.count > 60) return;
  if (m.type === 'presence' && isObject(m.data) && JSON.stringify(m.data).length <= 4096) {
    // эффекты назначает только сервер, игрок не может выдать их себе сам
    c.presence = { ...m.data, mod: mods.get(c.uid) || {} };
    broadcast({ type: 'presence', peer: c.id, data: c.presence }, c);
  } else if (m.type === 'admin-login') {
    adminLogin(c, m.key);
  } else if (m.type === 'admin' && c.admin) {
    adminCommand(c, m);
  } else if (m.type === 'emit' && TOPICS.has(m.topic) && JSON.stringify(m.data || {}).length <= 4096) {
    if (m.topic === 'chat') { if (now - c.lastChat < 600) return; c.lastChat = now; }
    broadcast({ type: 'event', topic: m.topic, peer: c.id, data: m.data }, c);
  } else if (m.type === 'save' && isObject(m.data) && Array.isArray(m.data.list)) {
    // каждый игрок может менять только свои игры
    const ok = m.data.list.length <= 6 && (games[c.uid] || Object.keys(games).length < 200);
    if (ok) {
      games[c.uid] = { list: m.data.list };
      fs.writeFile(GAMES_FILE, JSON.stringify(games), err => err && console.error(err.message));
      broadcast({ type: 'games', games });
    }
    send(c, { type: 'saved', req: m.req, ok: !!ok });
  }
}

server.on('upgrade', (req, socket) => {
  const url = new URL(req.url, 'http://x'), key = req.headers['sec-websocket-key'];
  const secret = url.searchParams.get('secret') || '';
  const refuse = code => socket.end('HTTP/1.1 ' + code + '\r\nConnection: close\r\n\r\n');
  if (url.pathname !== '/ws' || !key || secret.length < 16) return refuse('400 Bad Request');
  if (PASSWORD && url.searchParams.get('key') !== PASSWORD) return refuse('403 Forbidden');
  if (clients.size >= MAX_PLAYERS) return refuse('503 Service Unavailable');
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  socket.setNoDelay(true);
  const c = {
    socket, id: crypto.randomBytes(8).toString('hex'), presence: {}, windowStart: 0, count: 0, lastChat: 0, seen: Date.now(),
    uid: 'u_' + crypto.createHash('sha256').update(secret).digest('hex').slice(0, 20),
    ip: String(req.headers['x-forwarded-for'] || socket.remoteAddress || '').split(',')[0].trim(), admin: false
  };
  if (bans.some(b => b.uid === c.uid)) {
    socket.on('error', () => {});
    send(c, { type: 'banned' });
    return socket.end(frame(8, Buffer.alloc(0)));
  }
  c.presence = { mod: mods.get(c.uid) || {} };
  clients.set(c.id, c);
  send(c, { type: 'welcome', peer: c.id, uid: c.uid, games, peers: [...clients.values()].filter(o => o !== c).map(o => ({ peer: o.id, data: o.presence })) });
  send(c, { type: 'mod', mod: c.presence.mod });
  if (ev) send(c, { type: 'event', name: ev.name, left: Math.max(1, Math.round((ev.end - Date.now()) / 1000)), total: ev.total });
  broadcast({ type: 'presence', peer: c.id, data: c.presence }, c);

  let buf = Buffer.alloc(0), parts = [], size = 0;
  socket.on('data', chunk => {
    c.seen = Date.now();
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const fin = buf[0] & 0x80, op = buf[0] & 0x0f, masked = buf[1] & 0x80;
      let n = buf[1] & 0x7f, off = 2;
      if (n === 126) { if (buf.length < 4) return; n = buf.readUInt16BE(2); off = 4; }
      else if (n === 127) { if (buf.length < 10) return; n = Number(buf.readBigUInt64BE(2)); off = 10; }
      if (!masked || n > MAX_MSG) return socket.destroy();
      if (buf.length < off + 4 + n) return;
      const mask = buf.subarray(off, off + 4), data = Buffer.from(buf.subarray(off + 4, off + 4 + n));
      for (let i = 0; i < n; i++) data[i] ^= mask[i & 3];
      buf = buf.subarray(off + 4 + n);
      if (op === 8) return socket.end(frame(8, Buffer.alloc(0)));
      if (op === 9) { socket.write(frame(10, data)); continue; }
      if (op === 10) continue;
      parts.push(data); size += n;
      if (size > MAX_MSG) return socket.destroy();
      if (!fin) continue;
      const text = Buffer.concat(parts).toString('utf8');
      parts = []; size = 0;
      try { const m = JSON.parse(text); if (isObject(m)) handle(c, m); } catch (e) {}
    }
  });
  socket.on('error', () => {});
  socket.on('close', () => { if (clients.delete(c.id)) broadcast({ type: 'left', peer: c.id }); });
});

// проверка, кто ещё на связи
setInterval(() => {
  for (const c of clients.values()) {
    if (Date.now() - c.seen > 60000) c.socket.destroy();
    else c.socket.write(frame(9, Buffer.alloc(0)));
  }
}, 20000);

server.listen(PORT, () => console.log('ШарМир запущен: http://localhost:' + PORT));
