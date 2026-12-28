const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = 3000;
// Har ishga tushganda yangi kirish kodi: begona odam ulanib olmasligi uchun
const CODE = crypto.randomBytes(4).toString('hex');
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
const room = new Set(); // ko‘pi bilan 2 kishi
const send = (ws, obj) => ws.send(JSON.stringify(obj));

wss.on('connection', (ws) => {
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });
  ws.on('error', (e) => console.log('Ulanish xatosi:', e.message));

  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m) return;

    if (!room.has(ws)) {
      if (m.type !== 'join') return;
      if (m.code !== CODE) return send(ws, { type: 'error', text: 'Kirish kodi noto‘g‘ri.' });
      if (room.size >= 2) return send(ws, { type: 'error', text: 'Xona band: ikki kishi ulangan.' });
      room.add(ws);
      if (room.size === 2) room.forEach((c) => send(c, { type: 'ready' }));
      return;
    }
    // Server faqat uzatadi: ochiq kalit va shifrlangan xabar
    if (m.type === 'key' || m.type === 'msg') {
      room.forEach((c) => { if (c !== ws) send(c, m); });
    }
  });

  ws.on('close', () => {
    if (room.delete(ws)) room.forEach((c) => send(c, { type: 'left' }));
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
  console.log(`Kirish kodi: ${CODE}`);
});
