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

const server = http.createServer((req, res) => {
  if (req.url.split('?')[0] !== '/') { res.writeHead(404); return res.end('Not found'); }
  fs.readFile(path.join(__dirname, 'index.html'), (err, data) => {
    if (err) { res.writeHead(500); return res.end('index.html not found'); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(data);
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
    c.presence = m.data;
    broadcast({ type: 'presence', peer: c.id, data: m.data }, c);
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
    uid: 'u_' + crypto.createHash('sha256').update(secret).digest('hex').slice(0, 20)
  };
  clients.set(c.id, c);
  send(c, { type: 'welcome', peer: c.id, uid: c.uid, games, peers: [...clients.values()].filter(o => o !== c).map(o => ({ peer: o.id, data: o.presence })) });
  broadcast({ type: 'presence', peer: c.id, data: {} }, c);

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
  socket.on('close', () => { clients.delete(c.id); broadcast({ type: 'left', peer: c.id }); });
});

// проверка, кто ещё на связи
setInterval(() => {
  for (const c of clients.values()) {
    if (Date.now() - c.seen > 60000) c.socket.destroy();
    else c.socket.write(frame(9, Buffer.alloc(0)));
  }
}, 20000);

server.listen(PORT, () => console.log('ШарМир запущен: http://localhost:' + PORT));
