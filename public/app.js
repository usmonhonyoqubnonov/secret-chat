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

let myName, peerName, STORE; // har bir suhbatning tarixi alohida

function loadHistory() {
  try {
    const list = JSON.parse(localStorage.getItem(STORE));
    return Array.isArray(list) ? list : [];
  } catch { return []; }
}

function showMessage(text, mine) {
  const li = document.createElement('li');
  li.textContent = mine ? text : peerName + ': ' + text; // matn kod sifatida ishlamaydi
  if (mine) li.className = 'mine';
  $('messages').append(li);
  li.scrollIntoView();
}

function addMessage(text, mine) {
  showMessage(text, mine);
  try {
    localStorage.setItem(STORE, JSON.stringify([...loadHistory(), { text, mine }].slice(-500)));
  } catch { setStatus('Xabar saqlanmadi: brauzer xotirasi yopiq yoki to‘lgan.'); }
}

const clearBtn = document.createElement('button');
clearBtn.type = 'button';
clearBtn.textContent = 'Tarixni o‘chirish';
clearBtn.onclick = () => {
  if (!STORE) return;
  if (clearBtn.textContent !== 'Rostdan o‘chirilsinmi?') {
    clearBtn.textContent = 'Rostdan o‘chirilsinmi?';
    return;
  }
  localStorage.removeItem(STORE);
  $('messages').replaceChildren();
  clearBtn.textContent = 'Tarixni o‘chirish';
};
document.querySelector('header').append(clearBtn);

function resetChat() {
  aesKey = null;
  setChat(false);
  $('messages').replaceChildren();
}

function openChat(name) {
  peerName = name;
  STORE = 'tarix:' + myName + ':' + name;
  resetChat();
  loadHistory().forEach((h) => showMessage(h.text, h.mine));
  setStatus(name + ' kutilmoqda. U ham sizni tanlashi kerak.');
  ws.send(JSON.stringify({ type: 'open', to: name }));
}

function showUsers(list) {
  $('users').replaceChildren(...list.map((u) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = u.name + (u.waiting ? ' (sizni kutyapti)' : u.online ? ' (onlayn)' : ' (oflayn)');
    b.setAttribute('aria-pressed', u.name === peerName);
    b.onclick = () => { openChat(u.name); showUsers(list); };
    return b;
  }));
}

async function handle(m) {
  if (['ready', 'key', 'msg', 'left'].includes(m.type) && (m.from || m.peer) !== peerName) return;
  if (m.type === 'error') {
    setStatus(m.text);
  } else if (m.type === 'ok') {
    $('joinForm').hidden = true;
    peerName = STORE = null;
    resetChat();
    setStatus(myName + ', suhbatdoshni tanlang.');
  } else if (m.type === 'users') {
    showUsers(m.list);
  } else if (m.type === 'ready') {
    // Har suhbat uchun yangi kalit juftligi; maxfiy kalit brauzerdan chiqmaydi
    keys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveKey']);
    myPub = toB64(await crypto.subtle.exportKey('raw', keys.publicKey));
    sent = 0; received = 0;
    ws.send(JSON.stringify({ type: 'key', to: peerName, key: myPub }));
  } else if (m.type === 'key') {
    peerPub = m.key;
    const pub = await crypto.subtle.importKey('raw', fromB64(peerPub), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    aesKey = await crypto.subtle.deriveKey({ name: 'ECDH', public: pub }, keys.privateKey,
      { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const hash = await crypto.subtle.digest('SHA-256', enc.encode([myPub, peerPub].sort().join('|')));
    const hex = [...new Uint8Array(hash)].slice(0, 16).map((b) => b.toString(16).padStart(2, '0')).join('');
    $('safetyCode').textContent = hex.match(/.{4}/g).join(' ');
    setChat(true);
    setStatus(peerName + ' bilan ulandi. Avval xavfsizlik kodini solishtiring.');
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
    setStatus(peerName + ' chiqib ketdi. Kutilmoqda...');
  }
}

$('joinForm').addEventListener('submit', (e) => {
  e.preventDefault();
  if (!window.crypto || !crypto.subtle) return setStatus('Shifrlash ishlamaydi. HTTPS yoki localhost manzilidan oching.');
  if (ws) ws.close();
  const mode = e.submitter?.value || 'login';
  const name = $('name').value.trim().toLowerCase();
  const socket = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host);
  ws = socket;
  socket.onopen = () => {
    myName = name;
    socket.send(JSON.stringify({ type: 'join', mode, name, password: $('password').value, code: $('code').value.trim() }));
  };
  socket.onmessage = (ev) => {
    inbox = inbox.then(() => handle(JSON.parse(ev.data)))
      .catch(() => setStatus('Xabarni ochib bo‘lmadi. Ikkalangiz sahifani yangilang.'));
  };
  socket.onclose = () => {
    if (socket !== ws) return;
    setChat(false);
    $('joinForm').hidden = false;
    $('users').replaceChildren();
    setStatus('Server bilan aloqa uzildi. Qayta "Kirish"ni bosing.');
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
    ws.send(JSON.stringify({ type: 'msg', to: peerName, n, iv: toB64(iv), data: toB64(data) }));
    addMessage(text, true);
  }).catch(() => setStatus('Xabar yuborilmadi. Qayta urinib ko‘ring.'));
});
