const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = 3000;
// Taklif kodi faqat ro‘yxatdan o‘tishda so‘raladi
const CODE = crypto.randomBytes(4).toString('hex');
let db;
try {
  const { DatabaseSync } = require('node:sqlite');
  db = new DatabaseSync(path.join(__dirname, 'messenjer.db'));
  db.exec('CREATE TABLE IF NOT EXISTS users (name TEXT PRIMARY KEY, salt TEXT NOT NULL, hash TEXT NOT NULL)');
} catch (e) {
  console.log('Baza ochilmadi. Node.js 24 kerak (tekshirish: node -v).', e.message);
  process.exit(1);
}
const findUser = (name) => db.prepare('SELECT * FROM users WHERE name = ?').get(name);
const addUser = (name, salt, hash) => db.prepare('INSERT OR IGNORE INTO users VALUES (?, ?, ?)').run(name, salt, hash);

// Eski users.json dagi hisoblar bazaga ko‘chiriladi (fayl o‘chirilmaydi)
const OLD = path.join(__dirname, 'users.json');
try {
  if (fs.existsSync(OLD)) {
    for (const [name, u] of Object.entries(JSON.parse(fs.readFileSync(OLD, 'utf8')))) addUser(name, u.salt, u.hash);
  }
} catch (e) { console.log('users.json ko‘chirilmadi:', e.message); }
const hashOf = (password, salt) => crypto.scryptSync(password, salt, 32);
const fails = new Map(); // xato urinishlar soni
function blocked(key) {
  const f = fails.get(key);
  if (f && Date.now() > f.until) fails.delete(key);
  return (fails.get(key)?.count || 0) >= 5;
}
function fail(key) {
  fails.set(key, { count: (fails.get(key)?.count || 0) + 1, until: Date.now() + 5 * 60000 });
}

// Muvaffaqiyatda ismni, aks holda xato matnini qaytaradi
function auth(m) {
  const name = String(m.name || '').toLowerCase();
  const password = String(m.password || '');
  if (!/^[a-z0-9_]{3,20}$/.test(name)) return { error: 'Ism: 3–20 ta lotin harfi, raqam yoki _' };
  if (password.length < 8 || password.length > 64) return { error: 'Parol 8–64 belgidan iborat bo‘lsin.' };
  if (m.mode === 'register') {
    if (blocked('taklif')) return { error: 'Ko‘p xato urinish. 5 daqiqa kuting.' };
    if (m.code !== CODE) { fail('taklif'); return { error: 'Taklif kodi noto‘g‘ri.' }; }
    if (findUser(name)) return { error: 'Bu ism band.' };
    const salt = crypto.randomBytes(16).toString('hex');
    addUser(name, salt, hashOf(password, salt).toString('hex'));
    return { name };
  }
  if (blocked('u:' + name)) return { error: 'Ko‘p xato urinish. 5 daqiqa kuting.' };
  const u = findUser(name);
  if (!u || !crypto.timingSafeEqual(hashOf(password, u.salt), Buffer.from(u.hash, 'hex'))) {
    fail('u:' + name);
    return { error: 'Ism yoki parol noto‘g‘ri.' };
  }
  fails.delete('u:' + name);
  return { name };
}

const FILES = {
  '/': ['index.html', 'text/html'],
  '/style.css': ['style.css', 'text/css'],
  '/app.js': ['app.js', 'text/javascript'],
};

const server = http.createServer((req, res) => {
  const file = FILES[req.url.split('?')[0]];
  if (!file) { res.writeHead(404); return res.end('Topilmadi'); }
  fs.readFile(path.join(__dirname, 'public', file[0]), (err, data) => {
    if (err) { res.writeHead(500); return res.end('Fayl o‘qilmadi: ' + file[0]); }
    res.writeHead(200, { 'Content-Type': file[1] + '; charset=utf-8' });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server, maxPayload: 16 * 1024 });
const online = new Map(); // ism -> ulanish
const send = (ws, obj) => ws.send(JSON.stringify(obj));
// Ikkalasi bir-birini tanlagan bo‘lsagina sherik hisoblanadi
const partner = (ws) => {
  const other = online.get(ws.to);
  return other && other.to === ws.name ? other : null;
};
function sendUsers() {
  const names = db.prepare('SELECT name FROM users ORDER BY name').all().map((u) => u.name);
  online.forEach((ws, me) => send(ws, {
    type: 'users',
    list: names.filter((n) => n !== me).map((n) => ({ name: n, online: online.has(n), waiting: online.get(n)?.to === me })),
  }));
}
function leave(ws) {
  const other = partner(ws);
  ws.to = null;
  if (other) send(other, { type: 'left', from: ws.name });
}

wss.on('connection', (ws) => {
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });
  ws.on('error', (e) => console.log('Ulanish xatosi:', e.message));

  ws.on('message', (raw) => {
    let m;
    try {
      m = JSON.parse(raw);
      if (!ws.name) {
        if (m.type !== 'join') return;
        const result = auth(m);
        if (result.error) return send(ws, { type: 'error', text: result.error });
        if (online.has(result.name)) return send(ws, { type: 'error', text: 'Bu hisob allaqachon ulangan.' });
        ws.name = result.name;
        online.set(ws.name, ws);
        send(ws, { type: 'ok' });
        return sendUsers();
      }
      if (m.type === 'open') {
        if (m.to === ws.name || !findUser(String(m.to))) return;
        leave(ws);
        ws.to = m.to;
        const other = partner(ws);
        if (other) {
          send(ws, { type: 'ready', peer: other.name });
          send(other, { type: 'ready', peer: ws.name });
        }
        return sendUsers();
      }
      // Server faqat uzatadi: ochiq kalit va shifrlangan xabar
      const other = partner(ws);
      if (other && m.to === ws.to && (m.type === 'key' || m.type === 'msg')) send(other, { ...m, from: ws.name });
    } catch (e) {
      console.log('Xabarni qayta ishlashda xato:', e.message);
    }
  });

  ws.on('close', () => {
    if (!ws.name) return;
    leave(ws);
    online.delete(ws.name);
    sendUsers();
  });
});

// Uzilib qolgan telefon joyni band qilib turmasin
setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.alive) return ws.terminate();
    ws.alive = false;
    ws.ping();
  });
}, 30000);

server.on('error', (e) => {
  console.log(e.code === 'EADDRINUSE'
    ? `${PORT}-port band. Eski terminalda Ctrl+C bosing.`
    : 'Server xatosi: ' + e.message);
  process.exit(1);
});

server.listen(PORT, () => {
  console.log(`Server ishlayapti: http://localhost:${PORT}`);
  console.log(`Taklif kodi: ${CODE}`);
});
