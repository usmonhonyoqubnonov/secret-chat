const $ = (id) => document.getElementById(id);
const enc = new TextEncoder();
const dec = new TextDecoder();
const toB64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const EC = { name: 'ECDH', namedCurve: 'P-256' };

let ws, myName, peerName, myKeys, myPub, aesKey;
let users = [];
const pending = new Map(); // server hali tasdiqlamagan xabarlar
let inbox = Promise.resolve();
let outbox = Promise.resolve();
const setStatus = (t) => { $('status').textContent = t; };

// Doimiy kalit shu brauzer xotirasida (IndexedDB) turadi; maxfiy qismini chiqarib bo‘lmaydi
function keyStore(mode, action) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('messenjer-kalit', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('k');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction('k', mode);
      const req = action(tx.objectStore('k'));
      tx.oncomplete = () => { open.result.close(); resolve(req.result); };
      tx.onerror = () => reject(tx.error);
    };
  });
}

async function loadKeys() {
  let keys = await keyStore('readonly', (s) => s.get(myName));
  if (!keys) {
    keys = await crypto.subtle.generateKey(EC, false, ['deriveKey']);
    await keyStore('readwrite', (s) => s.put(keys, myName));
  }
  return keys;
}

async function sharedKey(otherPub) {
  const pub = await crypto.subtle.importKey('raw', fromB64(otherPub), EC, false, []);
  return crypto.subtle.deriveKey({ name: 'ECDH', public: pub }, myKeys.privateKey,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

const storeKey = (peer) => 'tarix:' + myName + ':' + peer;
function loadHistory(peer) {
  try {
    const list = JSON.parse(localStorage.getItem(storeKey(peer)));
    return Array.isArray(list) ? list : [];
  } catch { return []; }
}

function showMessage(h) {
  const li = document.createElement('li');
  li.textContent = h.mine ? h.text : peerName + ': ' + h.text; // matn kod sifatida ishlamaydi
  if (h.mine) li.className = 'mine';
  $('messages').append(li);
  li.scrollIntoView();
}

function saveMessage(peer, entry) {
  const list = loadHistory(peer);
  if (entry.uid && list.some((h) => h.uid === entry.uid)) return; // takror
  localStorage.setItem(storeKey(peer), JSON.stringify([...list, entry].slice(-500)));
  if (peer === peerName) showMessage(entry);
}

// Suhbatdoshning kaliti o‘zgargan bo‘lsa, ogohlantiradi
function keyChanged(peer, pub) {
  const id = 'kalit:' + myName + ':' + peer;
  const old = localStorage.getItem(id);
  localStorage.setItem(id, pub);
  return old !== null && old !== pub;
}

function setChat(on) {
  $('text').disabled = $('sendBtn').disabled = !on;
  $('safety').hidden = !on;
}

async function openChat(name) {
  peerName = name;
  aesKey = null;
  setChat(false);
  $('messages').replaceChildren();
  loadHistory(name).forEach(showMessage);
  showUsers();
  const user = users.find((u) => u.name === name);
  if (!user?.pub) return setStatus(name + ' hali yangi versiyaga kirmagan. Bir marta kirishi kerak.');
  const key = await sharedKey(user.pub);
  const hash = await crypto.subtle.digest('SHA-256', enc.encode([myPub, user.pub].sort().join('|')));
  const hex = [...new Uint8Array(hash)].slice(0, 16).map((b) => b.toString(16).padStart(2, '0')).join('');
  if (peerName !== name) return;
  aesKey = key;
  $('safetyCode').textContent = hex.match(/.{4}/g).join(' ');
  setChat(true);
  setStatus(keyChanged(name, user.pub)
    ? 'DIQQAT: ' + name + ' kaliti o‘zgargan. Xavfsizlik kodini qayta solishtiring.'
    : name + ' bilan yozishma.' + (user.online ? '' : ' U oflayn, xabar kutib turadi.'));
}

function showUsers() {
  $('users').replaceChildren(...users.map((u) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = u.name + (u.online ? ' (onlayn)' : ' (oflayn)');
    b.setAttribute('aria-pressed', u.name === peerName);
    b.onclick = () => openChat(u.name).catch(() => setStatus('Suhbatni ochib bo‘lmadi.'));
    return b;
  }));
}

async function handle(m) {
  if (m.type === 'error') {
    setStatus(m.text);
  } else if (m.type === 'ok') {
    $('joinForm').hidden = true;
    peerName = aesKey = null;
    $('messages').replaceChildren();
    setChat(false);
    myKeys = await loadKeys();
    myPub = toB64(await crypto.subtle.exportKey('raw', myKeys.publicKey));
    setStatus(myName + ', suhbatdoshni tanlang.');
    ws.send(JSON.stringify({ type: 'pubkey', key: myPub }));
  } else if (m.type === 'users') {
    const before = users.find((u) => u.name === peerName)?.pub;
    users = m.list;
    showUsers();
    if (peerName && users.find((u) => u.name === peerName)?.pub !== before) await openChat(peerName);
  } else if (m.type === 'sent') {
    const p = pending.get(m.uid);
    if (p) { pending.delete(m.uid); saveMessage(p.peer, { uid: m.uid, text: p.text, mine: true }); }
  } else if (m.type === 'msg') {
    try {
      const plain = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: fromB64(m.iv), additionalData: enc.encode(m.from + '>' + myName + ':' + m.uid) },
        await sharedKey(m.spub), fromB64(m.data));
      const changed = keyChanged(m.from, m.spub);
      saveMessage(m.from, { uid: m.uid, text: dec.decode(plain), mine: false });
      ws.send(JSON.stringify({ type: 'ack', id: m.id }));
      if (changed) setStatus('DIQQAT: ' + m.from + ' kaliti o‘zgargan. Xavfsizlik kodini solishtiring.');
      else if (m.from !== peerName) setStatus(m.from + 'dan yangi xabar bor.');
    } catch {
      setStatus(m.from + ' xabarini ochib bo‘lmadi. Boshqa qurilma yoki tozalangan brauzer bo‘lishi mumkin.');
    }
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
      .catch(() => setStatus('Xato yuz berdi. Sahifani yangilang.'));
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
  const to = peerName;
  const key = aesKey;
  if (!text || !key) return;
  $('text').value = '';
  outbox = outbox.then(async () => {
    const uid = crypto.randomUUID();
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: enc.encode(myName + '>' + to + ':' + uid) }, key, enc.encode(text));
    if (ws.readyState !== WebSocket.OPEN) throw new Error('uzilgan');
    pending.set(uid, { peer: to, text });
    ws.send(JSON.stringify({ type: 'msg', to, uid, iv: toB64(iv), data: toB64(data) }));
  }).catch(() => { $('text').value = text; setStatus('Xabar yuborilmadi. Qayta urinib ko‘ring.'); });
});

const clearBtn = document.createElement('button');
clearBtn.type = 'button';
clearBtn.textContent = 'Tarixni o‘chirish';
clearBtn.onclick = () => {
  if (!peerName) return;
  if (clearBtn.textContent !== 'Rostdan o‘chirilsinmi?') {
    clearBtn.textContent = 'Rostdan o‘chirilsinmi?';
    return;
  }
  localStorage.removeItem(storeKey(peerName));
  $('messages').replaceChildren();
  clearBtn.textContent = 'Tarixni o‘chirish';
};
document.querySelector('header').append(clearBtn);
