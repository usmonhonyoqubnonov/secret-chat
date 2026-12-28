const $ = (id) => document.getElementById(id);
const enc = new TextEncoder();
const dec = new TextDecoder();
const toB64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

let ws, keys, myPub, peerPub, aesKey, sent, received;
let inbox = Promise.resolve();  // kelgan xabarlar navbati
let outbox = Promise.resolve(); // yuboriladigan xabarlar navbati

const setStatus = (t) => { $('status').textContent = t; };

function setChat(on) {
  $('text').disabled = $('sendBtn').disabled = !on;
  $('safety').hidden = !on;
}

function addMessage(text, mine) {
  const li = document.createElement('li');
  li.textContent = text; // matn kod sifatida ishlamaydi
  if (mine) li.className = 'mine';
  $('messages').append(li);
  li.scrollIntoView();
}

async function handle(m) {
  if (m.type === 'error') {
    setStatus(m.text);
  } else if (m.type === 'ready') {
    // Har suhbat uchun yangi kalit juftligi; maxfiy kalit brauzerdan chiqmaydi
    keys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveKey']);
    myPub = toB64(await crypto.subtle.exportKey('raw', keys.publicKey));
    sent = 0; received = 0;
    $('messages').replaceChildren();
    ws.send(JSON.stringify({ type: 'key', key: myPub }));
  } else if (m.type === 'key') {
    peerPub = m.key;
    const pub = await crypto.subtle.importKey('raw', fromB64(peerPub), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    aesKey = await crypto.subtle.deriveKey({ name: 'ECDH', public: pub }, keys.privateKey,
      { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const hash = await crypto.subtle.digest('SHA-256', enc.encode([myPub, peerPub].sort().join('|')));
    const hex = [...new Uint8Array(hash)].slice(0, 16).map((b) => b.toString(16).padStart(2, '0')).join('');
    $('safetyCode').textContent = hex.match(/.{4}/g).join(' ');
    setChat(true);
    setStatus('Ulandi. Avval xavfsizlik kodini solishtiring.');
  } else if (m.type === 'msg') {
    if (!(m.n > received)) return; // takror yuborilgan xabar rad etiladi
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromB64(m.iv), additionalData: enc.encode(peerPub + m.n) },
      aesKey, fromB64(m.data));
    received = m.n;
    addMessage(dec.decode(plain), false);
  } else if (m.type === 'left') {
    aesKey = null;
    setChat(false);
    setStatus('Suhbatdosh chiqib ketdi. Kutilmoqda...');
  }
}

$('joinForm').addEventListener('submit', (e) => {
  e.preventDefault();
  if (!window.crypto || !crypto.subtle) return setStatus('Shifrlash ishlamaydi. HTTPS yoki localhost manzilidan oching.');
  if (ws) ws.close();
  const socket = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host);
  ws = socket;
  socket.onopen = () => {
    socket.send(JSON.stringify({ type: 'join', code: $('code').value.trim() }));
    setStatus('Suhbatdosh kutilmoqda...');
  };
  socket.onmessage = (ev) => {
    inbox = inbox.then(() => handle(JSON.parse(ev.data)))
      .catch(() => setStatus('Xabarni ochib bo‘lmadi. Ikkalangiz sahifani yangilang.'));
  };
  socket.onclose = () => {
    if (socket !== ws) return;
    setChat(false);
    setStatus('Server bilan aloqa uzildi. Qayta "Ulanish"ni bosing.');
  };
});

$('sendForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('text').value.trim();
  if (!text || !aesKey) return;
  $('text').value = '';
  outbox = outbox.then(async () => {
    const n = ++sent;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: enc.encode(myPub + n) }, aesKey, enc.encode(text));
    ws.send(JSON.stringify({ type: 'msg', n, iv: toB64(iv), data: toB64(data) }));
    addMessage(text, true);
  }).catch(() => setStatus('Xabar yuborilmadi. Qayta urinib ko‘ring.'));
});
