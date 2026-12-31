const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
// Hostingda baza o‘chmaydigan diskda turadi
const DATA_DIR = process.env.DATA_DIR || __dirname;
// Taklif kodi faqat ro‘yxatdan o‘tishda so‘raladi
const CODE = process.env.INVITE_CODE || crypto.randomBytes(4).toString('hex');
let db;
try {
  const { DatabaseSync } = require('node:sqlite');
  db = new DatabaseSync(path.join(DATA_DIR, 'messenjer.db'));
  db.exec('CREATE TABLE IF NOT EXISTS users (name TEXT PRIMARY KEY, salt TEXT NOT NULL, hash TEXT NOT NULL)');
} catch (e) {
  console.log('Baza ochilmadi. Node.js 24 kerak (tekshirish: node -v).', e.message);
  process.exit(1);
}
try { db.exec('ALTER TABLE users ADD COLUMN pub TEXT'); } catch { /* ustun allaqachon bor */ }
db.exec('CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, sender TEXT, recipient TEXT, uid TEXT, iv TEXT, data TEXT, spub TEXT)');
try { db.exec('ALTER TABLE messages ADD COLUMN ts INTEGER'); } catch { /* ustun allaqachon bor */ }
db.exec('CREATE TABLE IF NOT EXISTS reads (sender TEXT, reader TEXT, uid TEXT, PRIMARY KEY (sender, reader, uid))');
for (const col of ['avatar', 'about']) {
  try { db.exec(`ALTER TABLE users ADD COLUMN ${col} TEXT`); } catch { /* ustun allaqachon bor */ }
}
for (const col of ['hide_online', 'no_reads']) {
  try { db.exec(`ALTER TABLE users ADD COLUMN ${col} INTEGER DEFAULT 0`); } catch { /* ustun allaqachon bor */ }
}
const findUser = (name) => db.prepare('SELECT * FROM users WHERE name = ?').get(name);
const addUser = (name, salt, hash) => db.prepare('INSERT OR IGNORE INTO users (name, salt, hash) VALUES (?, ?, ?)').run(name, salt, hash);

// Eski users.json dagi hisoblar bazaga ko‘chiriladi (fayl o‘chirilmaydi)
const OLD = path.join(__dirname, 'users.json');
try {
  if (fs.existsSync(OLD)) {
    for (const [name, u] of Object.entries(JSON.parse(fs.readFileSync(OLD, 'utf8')))) addUser(name, u.salt, u.hash);
  }
} catch (e) { console.log('users.json ko‘chirilmadi:', e.message); }
// TURN: ikki qurilma to‘g‘ridan-to‘g‘ri ulana olmasa, ovoz va video shu vositachi orqali o‘tadi
let ICE = [{ urls: 'stun:stun.l.google.com:19302' }];
try {
  const { username, credential } = JSON.parse(fs.readFileSync(path.join(__dirname, 'turn.json'), 'utf8'));
  if (!username || !credential) throw new Error('username yoki credential yo‘q');
  ICE.push({ urls: ['turn:standard.relay.metered.ca:80', 'turn:standard.relay.metered.ca:443', 'turns:standard.relay.metered.ca:443?transport=tcp'], username, credential });
  console.log('TURN sozlandi.');
} catch (e) {
  console.log(e.code === 'ENOENT' ? 'TURN yo‘q (turn.json topilmadi).' : 'turn.json xato: ' + e.message);
}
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

const wss = new WebSocketServer({ server, maxPayload: 4 * 1024 * 1024 });
const online = new Map(); // ism -> ulanish
const send = (ws, obj) => ws.send(JSON.stringify(obj));
function sendUsers() {
  const all = db.prepare('SELECT name, pub, avatar, about, hide_online, no_reads FROM users ORDER BY name').all();
  online.forEach((ws, me) => send(ws, {
    type: 'users',
    me: all.find((u) => u.name === me),
    list: all.filter((u) => u.name !== me).map((u) => ({ name: u.name, pub: u.pub, avatar: u.avatar, about: u.about, online: !u.hide_online && online.has(u.name) })),
  }));
}
const deliver = (ws, r) => send(ws, { type: 'msg', id: r.id, from: r.sender, uid: r.uid, iv: r.iv, data: r.data, spub: r.spub, ts: r.ts });
const isText = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;

wss.on('connection', (ws) => {
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });
  ws.on('error', (e) => console.log('Ulanish xatosi:', e.message));

  ws.on('message', (raw) => {
    try {
      const m = JSON.parse(raw);
      if (!ws.name) {
        if (m.type !== 'join') return;
        const result = auth(m);
        if (result.error) return send(ws, { type: 'error', text: result.error });
        if (online.has(result.name)) return send(ws, { type: 'error', text: 'Bu hisob allaqachon ulangan.' });
        ws.name = result.name;
        online.set(ws.name, ws);
        return send(ws, { type: 'ok', ice: ICE });
      }
      if (m.type === 'pubkey' && isText(m.key, 120)) {
        db.prepare('UPDATE users SET pub = ? WHERE name = ?').run(m.key, ws.name);
        sendUsers();
        db.prepare('SELECT * FROM messages WHERE recipient = ? ORDER BY id').all(ws.name).forEach((r) => deliver(ws, r));
        db.prepare('SELECT * FROM reads WHERE sender = ?').all(ws.name).forEach((r) => send(ws, { type: 'read', from: r.reader, uid: r.uid }));
      } else if (m.type === 'msg' && isText(m.to, 20) && isText(m.uid, 40) && isText(m.iv, 24) && isText(m.data, 3800000)) {
        const me = findUser(ws.name);
        if (!me.pub || m.to === ws.name || !findUser(m.to)) return;
        if (db.prepare('SELECT COUNT(*) AS n FROM messages WHERE recipient = ?').get(m.to).n >= 500
            || db.prepare('SELECT COALESCE(SUM(LENGTH(data)), 0) AS s FROM messages WHERE recipient = ?').get(m.to).s > 20000000) {
          return send(ws, { type: 'error', text: 'Suhbatdoshning navbati to‘lgan.' });
        }
        const ts = Date.now();
        const { lastInsertRowid } = db.prepare('INSERT INTO messages (sender, recipient, uid, iv, data, spub, ts) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(ws.name, m.to, m.uid, m.iv, m.data, me.pub, ts);
        send(ws, { type: 'sent', uid: m.uid, ts });
        const other = online.get(m.to);
        if (other) deliver(other, { id: Number(lastInsertRowid), sender: ws.name, uid: m.uid, iv: m.iv, data: m.data, spub: me.pub, ts });
      } else if (m.type === 'read' && isText(m.to, 20) && isText(m.uid, 40) && findUser(m.to)) {
        // Ikki tomondan biri o‘chirgan bo‘lsa, belgi uzatilmaydi
        if (findUser(ws.name).no_reads || findUser(m.to).no_reads) return;
        db.prepare('INSERT OR IGNORE INTO reads VALUES (?, ?, ?)').run(m.to, ws.name, m.uid);
        const other = online.get(m.to);
        if (other) send(other, { type: 'read', from: ws.name, uid: m.uid });
      } else if (m.type === 'readack' && isText(m.from, 20) && isText(m.uid, 40)) {
        db.prepare('DELETE FROM reads WHERE sender = ? AND reader = ? AND uid = ?').run(ws.name, m.from, m.uid);
      } else if (m.type === 'profile') {
        const avatar = typeof m.avatar === 'string' && m.avatar.length <= 60000
          && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(m.avatar) ? m.avatar : null;
        db.prepare('UPDATE users SET about = ?, avatar = COALESCE(?, avatar) WHERE name = ?')
          .run(String(m.about || '').slice(0, 140), avatar, ws.name);
        sendUsers();
      } else if (m.type === 'settings') {
        db.prepare('UPDATE users SET hide_online = ?, no_reads = ? WHERE name = ?').run(m.hideOnline ? 1 : 0, m.noReads ? 1 : 0, ws.name);
        sendUsers();
        send(ws, { type: 'notice', text: 'Sozlamalar saqlandi.' });
      } else if (m.type === 'password') {
        const notice = (text) => send(ws, { type: 'notice', text });
        const next = String(m.next || '');
        const u = findUser(ws.name);
        if (blocked('u:' + ws.name)) return notice('Ko‘p xato urinish. 5 daqiqa kuting.');
        if (next.length < 8 || next.length > 64) return notice('Yangi parol 8–64 belgidan iborat bo‘lsin.');
        if (!crypto.timingSafeEqual(hashOf(String(m.old || ''), u.salt), Buffer.from(u.hash, 'hex'))) {
          fail('u:' + ws.name);
          return notice('Eski parol noto‘g‘ri.');
        }
        const salt = crypto.randomBytes(16).toString('hex');
        db.prepare('UPDATE users SET salt = ?, hash = ? WHERE name = ?').run(salt, hashOf(next, salt).toString('hex'), ws.name);
        notice('Parol almashtirildi.');
      } else if (m.type === 'call' && isText(m.to, 20) && isText(m.iv, 24) && isText(m.data, 100000)) {
        // Qo‘ng‘iroq sozlamasi shifrlangan holda faqat uzatiladi, saqlanmaydi
        const other = online.get(m.to);
        if (other && m.to !== ws.name) send(other, { type: 'call', from: ws.name, iv: m.iv, data: m.data });
      } else if (m.type === 'ack') {
        // Qabul qiluvchi ochib bo‘lgach, xabar serverdan o‘chadi
        db.prepare('DELETE FROM messages WHERE id = ? AND recipient = ?').run(Number(m.id), ws.name);
      }
    } catch (e) {
      console.log('Xabarni qayta ishlashda xato:', e.message);
    }
  });

  ws.on('close', () => {
    if (!ws.name) return;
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

wss.on('error', () => {}); // xatoni quyidagi server.on ko‘rsatadi
server.on('error', (e) => {
  console.log(e.code === 'EADDRINUSE'
    ? `${PORT}-port band. Eski terminalda Ctrl+C bosing.`
    : 'Server xatosi: ' + e.message);
  process.exit(1);
});

server.listen(PORT, () => {
  console.log(`Server ishlayapti: http://localhost:${PORT}`);
  if (!process.env.INVITE_CODE) console.log(`Taklif kodi: ${CODE}`);
});
