const $ = (id) => document.getElementById(id);
const enc = new TextEncoder();
const dec = new TextDecoder();
// Katta fayllar uchun bo‘lib-bo‘lib kodlanadi
function toB64(buf) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(s);
}
const FILE_MARK = '\u0001F'; // shifr ichidagi xabar fayl ekanini bildiradi
const MAX_FILE = 2 * 1024 * 1024;
const fileKey = (uid) => 'f:' + myName + ':' + uid;
const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const EC = { name: 'ECDH', namedCurve: 'P-256' };

let ws, myName, peerName, myKeys, myPub, aesKey;
let users = [];
let iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
const GROUP_MARK = '\u0001G'; // shifr ichidagi guruh xabari belgisi
const isGroup = (id) => String(id).startsWith('#');
function loadGroups() {
  try { return JSON.parse(localStorage.getItem('guruhlar:' + myName)) || {}; } catch { return {}; }
}
function saveGroup(id, group) {
  localStorage.setItem('guruhlar:' + myName, JSON.stringify({ ...loadGroups(), [id]: group }));
}
const SAVED = '~saved'; // foydalanuvchi ismida ~ bo‘lmaydi
const EMOJI_ONLY = /^(?:\p{Extended_Pictographic}[\p{Emoji_Modifier}\uFE0F\u200D\p{Extended_Pictographic}]*){1,3}$/u;
let me = {};
function setAvatar(el, name, avatar) {
  el.textContent = avatar ? '' : name[0].toUpperCase();
  el.style.backgroundImage = avatar ? `url("${avatar}")` : '';
}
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

async function showFile(li, h) {
  try {
    const blob = await keyStore('readonly', (s) => s.get(fileKey(h.uid)));
    if (!blob) return li.append('Fayl topilmadi.');
    const url = URL.createObjectURL(blob);
    let item;
    if (blob.type.startsWith('image/')) {
      const img = document.createElement('img');
      img.src = url;
      img.alt = h.file;
      item = document.createElement('button');
      item.type = 'button';
      item.className = 'thumb';
      item.onclick = () => openViewer(blob, h.file);
      item.append(img);
    } else {
      item = document.createElement('a');
      item.href = url;
      item.download = h.file;
      item.textContent = '📄 ' + h.file;
    }
    li.insertBefore(item, li.querySelector('time'));
    li.scrollIntoView();
  } catch { li.append('Faylni o‘qib bo‘lmadi.'); }
}

const unreadKey = (peer) => 'yangi:' + myName + ':' + peer;
const unread = (peer) => Number(localStorage.getItem(unreadKey(peer))) || 0;
const timeText = (ts) => new Date(ts).toLocaleString('uz-UZ', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

function showMessage(h) {
  const li = document.createElement('li');
  const emoji = !h.file && EMOJI_ONLY.test(h.text);
  li.textContent = (h.mine || h.from ? '' : peerName + ': ') + (h.file || emoji ? '' : h.text); // matn kod sifatida ishlamaydi
  if (emoji) li.append(span('emoji' + (/[❤💙💚💛💜🧡🖤]/u.test(h.text) ? ' beat' : /[😂🤣😡]/u.test(h.text) ? ' shake' : ''), h.text));
  if (h.mine) li.className = 'mine';
  // Guruhda ism bosilsa, shu odam bilan shaxsiy suhbat ochiladi
  if (h.from && !h.mine) {
    const who = makeButton(h.from, () => openChat(h.from).catch(() => setStatus('Suhbatni ochib bo‘lmadi.')));
    who.className = 'sender';
    li.prepend(who);
  }
  li.dataset.uid = h.uid;
  $('messages').append(li);
  if (h.ts) {
    const time = document.createElement('time');
    time.textContent = timeText(h.ts) + (h.mine && peerName !== SAVED && !isGroup(peerName) ? (h.read ? ' ✓✓' : ' ✓') : '');
    li.append(time);
  }
  if (h.file) showFile(li, h);
  li.scrollIntoView();
}

// Ochiq suhbatda ko‘rilgan xabarlar uchun "o‘qildi" yuboradi
function markRead() {
  if (document.hidden || !peerName || isGroup(peerName) || peerName === SAVED || ws?.readyState !== WebSocket.OPEN) return;
  const list = loadHistory(peerName);
  const fresh = list.filter((h) => !h.mine && h.read === false);
  if (!fresh.length) return;
  fresh.forEach((h) => { h.read = true; ws.send(JSON.stringify({ type: 'read', to: peerName, uid: h.uid })); });
  localStorage.setItem(storeKey(peerName), JSON.stringify(list));
}
document.addEventListener('visibilitychange', markRead);

// Matn yoki faylni tarixga yozadi
async function saveMessage(peer, uid, mine, plain, ts, from) {
  if (loadHistory(peer).some((h) => h.uid === uid)) return; // takror
  let entry = { uid, mine, text: plain };
  if (plain.startsWith(FILE_MARK)) {
    const f = JSON.parse(plain.slice(FILE_MARK.length));
    // Faqat oddiy rasm turlari sahifada ochiladi, qolgani yuklab olinadi
    const type = /^image\/(png|jpeg|gif|webp)$/.test(f.type) ? f.type : 'application/octet-stream';
    await keyStore('readwrite', (s) => s.put(new Blob([fromB64(f.data)], { type }), fileKey(uid)));
    entry = { uid, mine, file: String(f.name).slice(0, 100) };
  }
  entry.ts = ts;
  entry.from = from;
  entry.read = false;
  localStorage.setItem(storeKey(peer), JSON.stringify([...loadHistory(peer), entry].slice(-500)));
  if (peer === peerName) { showMessage(entry); if (!mine) markRead(); }
  else if (!mine) localStorage.setItem(unreadKey(peer), unread(peer) + 1);
  showUsers();
}

// Suhbatdoshning kaliti o‘zgargan bo‘lsa, ogohlantiradi
function keyChanged(peer, pub) {
  const id = 'kalit:' + myName + ':' + peer;
  const old = localStorage.getItem(id);
  localStorage.setItem(id, pub);
  return old !== null && old !== pub;
}

function setChat(on) {
  $('sendForm').hidden = !on;
  $('text').disabled = $('sendBtn').disabled = $('fileBtn').disabled = !on;
  $('safety').hidden = !on;
}

async function openChat(name) {
  peerName = name;
  $('callBar').hidden = true;
  document.body.classList.add('chat-open');
  menuBtn.hidden = true;
  backBtn.hidden = false;
  clearBtn.textContent = 'Tarixni o‘chirish';
  clearBtn.hidden = false;
  localStorage.removeItem(unreadKey(name));
  aesKey = null;
  setChat(false);
  $('messages').replaceChildren();
  loadHistory(name).forEach(showMessage);
  markRead();
  showUsers();
  if (name === SAVED) {
    aesKey = true; // shifr kaliti kerak emas: hech qayerga yuborilmaydi
    setChat(true);
    $('safety').hidden = true;
    return setStatus('Saqlangan xabarlar. Faqat shu brauzerda turadi.');
  }
  if (isGroup(name)) {
    const g = loadGroups()[name.slice(1)];
    if (!g) return;
    aesKey = true; // har bir a’zo uchun kalit yuborish paytida olinadi
    const readOnly = g.channel && g.members[0] !== myName;
    aesKey = readOnly ? null : true;
    setChat(!readOnly);
    $('safety').hidden = true;
    return setStatus(readOnly ? g.title + ' kanali. Faqat ' + g.members[0] + ' yozadi.' : g.title + ': ' + g.members.join(', '));
  }
  const user = users.find((u) => u.name === name);
  if (!user?.pub) return setStatus(name + ' hali yangi versiyaga kirmagan. Bir marta kirishi kerak.');
  const key = await sharedKey(user.pub);
  const hash = await crypto.subtle.digest('SHA-256', enc.encode([myPub, user.pub].sort().join('|')));
  const hex = [...new Uint8Array(hash)].slice(0, 16).map((b) => b.toString(16).padStart(2, '0')).join('');
  if (peerName !== name) return;
  aesKey = key;
  $('callBar').hidden = false;
  $('safetyCode').textContent = hex.match(/.{4}/g).join(' ');
  setChat(true);
  setStatus(keyChanged(name, user.pub)
    ? 'DIQQAT: ' + name + ' kaliti o‘zgargan. Xavfsizlik kodini qayta solishtiring.'
    : name + ' bilan yozishma.' + (user.online ? '' : ' U oflayn, xabar kutib turadi.'));
}

function span(className, text) {
  const el = document.createElement('span');
  el.className = className;
  el.textContent = text;
  return el;
}

// Oxirgi xabari yangi suhbat tepada turadi
function showUsers() {
  const list = [...users, ...Object.entries(loadGroups()).map(([id, g]) => ({ name: '#' + id, title: g.title, channel: g.channel }))];
  const rows = list.map((u) => ({ u, last: loadHistory(u.name).at(-1) }));
  rows.sort((a, b) => (b.last?.ts || 0) - (a.last?.ts || 0) || a.u.name.localeCompare(b.u.name));
  $('users').replaceChildren(...rows.map(({ u, last }) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chat';
    const preview = !last ? (u.about || 'Hali xabar yo‘q') : (last.mine ? 'Siz: ' : '') + (last.file ? '📎 ' + last.file : last.text);
    b.append(
      span('avatar' + (u.online ? ' online' : ''), ''),
      span('name', u.title ? (u.channel ? '📢 ' : '👥 ') + u.title : u.name),
      span('when', last?.ts ? timeText(last.ts) : ''),
      span('preview', preview),
      span(unread(u.name) ? 'badge' : '', unread(u.name) || ''),
    );
    setAvatar(b.firstChild, u.title || u.name, u.avatar);
    b.onclick = () => openChat(u.name).catch(() => setStatus('Suhbatni ochib bo‘lmadi.'));
    return b;
  }));
}

function showList() {
  if ($('callBar')) $('callBar').hidden = true;
  const bar = $('emojiBar');
  if (bar) bar.hidden = true;
  menuBtn.hidden = !myName || !$('joinForm').hidden;
  document.body.classList.remove('chat-open');
  peerName = aesKey = null;
  setChat(false);
  clearBtn.hidden = backBtn.hidden = true;
  $('messages').replaceChildren();
}

async function handle(m) {
  if (m.type === 'error') {
    setStatus(m.text);
  } else if (m.type === 'ok') {
    iceServers = m.ice || iceServers;
    $('joinForm').hidden = true;
    showList();
    myKeys = await loadKeys();
    myPub = toB64(await crypto.subtle.exportKey('raw', myKeys.publicKey));
    setStatus(myName + ', suhbatdoshni tanlang.');
    ws.send(JSON.stringify({ type: 'pubkey', key: myPub }));
  } else if (m.type === 'call') {
    handleCall(m).catch(() => endCall('Qo‘ng‘iroqda xato yuz berdi.', true));
  } else if (m.type === 'notice') {
    setStatus(m.text);
  } else if (m.type === 'users') {
    const before = users.find((u) => u.name === peerName)?.pub;
    users = m.list;
    me = m.me || {};
    showUsers();
    if (peerName && users.find((u) => u.name === peerName)?.pub !== before) await openChat(peerName);
  } else if (m.type === 'sent') {
    const p = pending.get(m.uid);
    if (p) { pending.delete(m.uid); await saveMessage(p.peer, m.uid, true, p.plain, m.ts); }
  } else if (m.type === 'read') {
    const list = loadHistory(m.from);
    const h = list.find((x) => x.mine && x.uid === m.uid);
    if (h) {
      h.read = true;
      localStorage.setItem(storeKey(m.from), JSON.stringify(list));
      const time = m.from === peerName && document.querySelector(`li[data-uid="${CSS.escape(m.uid)}"] time`);
      if (time) time.textContent = timeText(h.ts) + ' ✓✓';
    }
    ws.send(JSON.stringify({ type: 'readack', from: m.from, uid: m.uid }));
  } else if (m.type === 'msg') {
    try {
      const plain = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: fromB64(m.iv), additionalData: enc.encode(m.from + '>' + myName + ':' + m.uid) },
        await sharedKey(m.spub), fromB64(m.data));
      const changed = keyChanged(m.from, m.spub);
      const text = dec.decode(plain);
      if (text.startsWith(GROUP_MARK)) {
        const g = JSON.parse(text.slice(GROUP_MARK.length));
        let group = loadGroups()[g.id];
        if (!group && /^[0-9a-f-]{36}$/.test(g.id) && Array.isArray(g.members)) {
          group = { title: String(g.title).slice(0, 40), members: g.members.map(String).slice(0, 20), channel: !!g.channel };
          if (group.members.includes(m.from) && group.members.includes(myName) && (!group.channel || group.members[0] === m.from)) saveGroup(g.id, group);
        }
        // A’zo bo‘lmagan odamning xabari qabul qilinmaydi
        if (group?.members.includes(m.from) && group.members.includes(myName) && (!group.channel || group.members[0] === m.from)) {
          await saveMessage('#' + g.id, String(g.mid), false, String(g.body), m.ts, m.from);
        }
      } else {
        await saveMessage(m.from, m.uid, false, text, m.ts);
      }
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
    endCall();
    setChat(false);
    $('joinForm').hidden = false;
    showList();
    $('users').replaceChildren();
    setStatus('Server bilan aloqa uzildi. Qayta "Kirish"ni bosing.');
  };
});

async function encryptFor(to, pub, plain) {
  const uid = crypto.randomUUID();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: enc.encode(myName + '>' + to + ':' + uid) }, await sharedKey(pub), enc.encode(plain));
  return { type: 'msg', to, uid, iv: toB64(iv), data: toB64(data) };
}

function sendGroup(id, plain, onFail) {
  outbox = outbox.then(async () => {
    const g = loadGroups()[id];
    if (ws.readyState !== WebSocket.OPEN) throw new Error('uzilgan');
    const mid = crypto.randomUUID();
    const body = GROUP_MARK + JSON.stringify({ id, title: g.title, channel: g.channel, members: g.members, mid, body: plain });
    const missed = [];
    for (const name of g.members.filter((n) => n !== myName)) {
      const pub = users.find((u) => u.name === name)?.pub;
      if (pub) ws.send(JSON.stringify(await encryptFor(name, pub, body)));
      else missed.push(name);
    }
    await saveMessage('#' + id, mid, true, plain, Date.now());
    if (missed.length) setStatus('Bularga yetmadi (hali kirmagan): ' + missed.join(', '));
  }).catch(() => { onFail?.(); setStatus('Yuborilmadi. Qayta urinib ko‘ring.'); });
}

function sendPlain(plain, onFail) {
  const to = peerName;
  const key = aesKey;
  if (!key) return;
  if (isGroup(to)) return sendGroup(to.slice(1), plain, onFail);
  if (to === SAVED) {
    saveMessage(SAVED, crypto.randomUUID(), true, plain, Date.now())
      .catch(() => { onFail?.(); setStatus('Saqlanmadi: brauzer xotirasi to‘lgan yoki yopiq.'); });
    return;
  }
  outbox = outbox.then(async () => {
    const uid = crypto.randomUUID();
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: enc.encode(myName + '>' + to + ':' + uid) }, key, enc.encode(plain));
    if (ws.readyState !== WebSocket.OPEN) throw new Error('uzilgan');
    pending.set(uid, { peer: to, plain });
    ws.send(JSON.stringify({ type: 'msg', to, uid, iv: toB64(iv), data: toB64(data) }));
  }).catch(() => { onFail?.(); setStatus('Yuborilmadi. Qayta urinib ko‘ring.'); });
}

$('sendForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('text').value.trim();
  if (!text || !aesKey) return;
  $('text').value = '';
  sendPlain(text, () => { $('text').value = text; });
});

$('fileBtn').onclick = () => $('file').click();
async function sendFile(file, peer) {
  if (file.size > MAX_FILE) return setStatus('Fayl 2 MB dan katta. Kichikrog‘ini tanlang.');
  try {
    const data = toB64(await file.arrayBuffer());
    if (peer !== peerName) return; // suhbat almashgan bo‘lsa, yuborilmaydi
    sendPlain(FILE_MARK + JSON.stringify({ name: file.name, type: file.type, data }));
  } catch { setStatus('Faylni o‘qib bo‘lmadi.'); }
}
$('file').onchange = () => {
  const file = $('file').files[0];
  $('file').value = '';
  if (file) sendFile(file, peerName);
};

// Rasm oynasi: katta ko‘rish, nusxalash, yuklab olish, yuborishdan oldin tekshirish
const viewer = document.createElement('dialog');
document.body.append(viewer);

function makeButton(text, action) {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = text;
  b.onclick = action;
  return b;
}

async function copyImage(blob, button) {
  try {
    // Brauzer xotirasiga rasm PNG ko‘rinishida qo‘yiladi
    const png = (async () => {
      const bitmap = await createImageBitmap(blob);
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      canvas.getContext('2d').drawImage(bitmap, 0, 0);
      return new Promise((ok) => canvas.toBlob(ok, 'image/png'));
    })();
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
    button.textContent = 'Nusxalandi ✓';
  } catch { button.textContent = 'Nusxalab bo‘lmadi'; }
}

function openViewer(blob, name, onSend) {
  const url = URL.createObjectURL(blob);
  const img = document.createElement('img');
  img.src = url;
  img.alt = name;
  const bar = document.createElement('div');
  if (onSend) {
    bar.append(makeButton('Yuborish', () => { viewer.close(); onSend(); }));
  } else {
    const copy = makeButton('Nusxalash', () => copyImage(blob, copy));
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    link.textContent = 'Yuklab olish';
    bar.append(copy, link);
  }
  bar.append(makeButton(onSend ? 'Bekor qilish' : 'Yopish', () => viewer.close()));
  viewer.replaceChildren(img, bar);
  viewer.onclose = () => URL.revokeObjectURL(url);
  viewer.showModal();
}

// Ctrl+V bilan rasm: avval ko‘rsatiladi, tasdiqlansa yuboriladi
document.addEventListener('paste', (e) => {
  const file = [...(e.clipboardData?.files || [])].find((f) => f.type.startsWith('image/'));
  if (!file || !aesKey || viewer.open) return;
  e.preventDefault();
  const peer = peerName;
  openViewer(file, file.name || 'rasm.png', () => sendFile(file, peer));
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
  loadHistory(peerName).filter((h) => h.file).forEach((h) => {
    keyStore('readwrite', (s) => s.delete(fileKey(h.uid))).catch(() => setStatus('Fayl o‘chirilmadi.'));
  });
  localStorage.removeItem(storeKey(peerName));
  $('messages').replaceChildren();
  clearBtn.textContent = 'Tarixni o‘chirish';
  showUsers();
};
const backBtn = document.createElement('button');
backBtn.type = 'button';
backBtn.textContent = '← Suhbatlar';
backBtn.onclick = () => { showList(); showUsers(); setStatus(myName + ', suhbatdoshni tanlang.'); };
clearBtn.hidden = backBtn.hidden = true;
document.querySelector('header').append(backBtn, ' ', clearBtn);
setChat(false);

// Tungi rejim: tanlov shu brauzerda eslab qolinadi
const darkNow = () => (document.documentElement.dataset.theme
  || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')) === 'dark';
try { document.documentElement.dataset.theme = localStorage.getItem('tema') || ''; } catch { /* xotira yopiq */ }

function panel(className) {
  const d = document.createElement('dialog');
  d.className = 'panel ' + className;
  document.body.append(d);
  return d;
}
const menu = panel('drawer');
const profile = panel('profile');

function openMenu() {
  const face = span('avatar', '');
  setAvatar(face, myName, me.avatar);
  const theme = makeButton('', () => {
    const next = darkNow() ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('tema', next);
    theme.textContent = label();
  });
  const label = () => (darkNow() ? '☀️ Yorug‘ rejim' : '🌙 Tungi rejim');
  theme.textContent = label();
  menu.replaceChildren(face, span('name', myName),
    makeButton('👤 Mening profilim', () => { menu.close(); openProfile(); }),
    theme,
    makeButton('👥 Yangi guruh', () => { menu.close(); openNewGroup(false); }),
    makeButton('📢 Yangi kanal', () => { menu.close(); openNewGroup(true); }),
    makeButton('🔖 Saqlangan xabarlar', () => { menu.close(); openChat(SAVED); }),
    makeButton('⚙️ Sozlamalar va maxfiylik', () => { menu.close(); openSettings(); }),
    makeButton('🚪 Chiqish', logout),
    makeButton('✕ Yopish', () => menu.close()));
  menu.showModal();
}

function logout() {
  endCall('', true);
  const socket = ws;
  ws = null;
  socket?.close();
  menu.close();
  $('joinForm').hidden = false;
  $('password').value = '';
  $('users').replaceChildren();
  showList();
  setStatus('Hisobdan chiqdingiz.');
}

// Rasm kvadrat qilib kichraytiriladi (160×160)
async function smallPhoto(file) {
  const bitmap = await createImageBitmap(file);
  const side = Math.min(bitmap.width, bitmap.height);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 160;
  canvas.getContext('2d').drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, 160, 160);
  return canvas.toDataURL('image/jpeg', 0.8);
}

function openProfile() {
  let photo = null;
  const face = span('avatar big', '');
  setAvatar(face, myName, me.avatar);
  const picker = document.createElement('input');
  picker.type = 'file';
  picker.accept = 'image/*';
  picker.hidden = true;
  const note = span('note', 'Rasm va yozuvni barcha foydalanuvchilar ko‘radi.');
  picker.onchange = async () => {
    try {
      photo = await smallPhoto(picker.files[0]);
      setAvatar(face, myName, photo);
    } catch { note.textContent = 'Bu rasmni ochib bo‘lmadi.'; }
  };
  const about = document.createElement('input');
  about.maxLength = 140;
  about.placeholder = 'Men haqimda';
  about.value = me.about || '';
  profile.replaceChildren(face, span('name', myName), picker,
    makeButton('📷 Rasm tanlash', () => picker.click()), about, note,
    makeButton('Saqlash', () => {
      if (ws?.readyState !== WebSocket.OPEN) { note.textContent = 'Aloqa uzilgan.'; return; }
      ws.send(JSON.stringify({ type: 'profile', about: about.value.trim(), avatar: photo }));
      profile.close();
    }),
    makeButton('Bekor qilish', () => profile.close()));
  profile.showModal();
}

const menuBtn = makeButton('☰ Menyu', openMenu);
menuBtn.hidden = true;
document.querySelector('header').append(menuBtn);

const settings = panel('settings');

function field(type, placeholder) {
  const i = document.createElement('input');
  i.type = type;
  i.placeholder = placeholder;
  return i;
}

function toggle(text, checked) {
  const label = document.createElement('label');
  const box = field('checkbox', '');
  box.checked = checked;
  label.append(box, ' ' + text);
  return { label, box };
}

function openSettings() {
  const hide = toggle('Onlayn holatimni yashirish', !!me.hide_online);
  const reads = toggle('“O‘qildi” belgisini o‘chirish', !!me.no_reads);
  const oldPass = field('password', 'Eski parol');
  const newPass = field('password', 'Yangi parol (kamida 8 belgi)');
  const send = (data) => {
    if (ws?.readyState !== WebSocket.OPEN) return setStatus('Aloqa uzilgan.');
    ws.send(JSON.stringify(data));
    settings.close();
  };
  settings.replaceChildren(
    span('name', 'Maxfiylik'), hide.label, reads.label,
    span('note', 'Belgini o‘chirsangiz, boshqalarnikini ham ko‘rmaysiz.'),
    makeButton('Saqlash', () => send({ type: 'settings', hideOnline: hide.box.checked, noReads: reads.box.checked })),
    span('name', 'Parolni almashtirish'), oldPass, newPass,
    makeButton('Parolni almashtirish', () => send({ type: 'password', old: oldPass.value, next: newPass.value })),
    makeButton('✕ Yopish', () => settings.close()));
  settings.showModal();
}

// Emoji paneli: tanlangan emoji matn maydoniga qo‘shiladi
const emojiBar = document.createElement('div');
emojiBar.id = 'emojiBar';
emojiBar.hidden = true;
emojiBar.append(...['😀', '😂', '😍', '😎', '😢', '😡', '👍', '🙏', '🔥', '🎉', '❤️', '🤝'].map((e) => makeButton(e, () => {
  $('text').value += e;
  emojiBar.hidden = true;
  $('text').focus();
})));
$('sendForm').before(emojiBar);
const emojiBtn = makeButton('😊', () => { emojiBar.hidden = !emojiBar.hidden; });
emojiBtn.setAttribute('aria-label', 'Emoji tanlash');
$('text').before(emojiBtn);
$('sendForm').addEventListener('submit', () => { emojiBar.hidden = true; });

const newGroup = panel('group');
function openNewGroup(channel) {
  const kind = channel ? 'Kanal' : 'Guruh';
  const min = channel ? 1 : 2;
  const title = field('text', kind + ' nomi');
  title.maxLength = 40;
  const members = users.filter((u) => u.pub).map((u) => ({ name: u.name, ...toggle(u.name, false) }));
  const note = span('note', 'Kamida ' + min + ' kishini belgilang.');
  newGroup.replaceChildren(span('name', 'Yangi ' + kind.toLowerCase()), title, ...members.map((m) => m.label), note,
    makeButton('Yaratish', () => {
      const chosen = members.filter((m) => m.box.checked).map((m) => m.name);
      if (!title.value.trim() || chosen.length < min) { note.textContent = 'Nom yozing va kamida ' + min + ' kishini belgilang.'; return; }
      if (ws?.readyState !== WebSocket.OPEN) { note.textContent = 'Aloqa uzilgan.'; return; }
      const id = crypto.randomUUID();
      saveGroup(id, { title: title.value.trim(), members: [myName, ...chosen], channel });
      newGroup.close();
      openChat('#' + id).then(() => sendGroup(id, kind + ' yaratildi 👋'));
    }),
    makeButton('✕ Yopish', () => newGroup.close()));
  newGroup.showModal();
}

// Qo‘ng‘iroq (WebRTC): ovoz va video qurilmalar orasida shifrlangan holda o‘tadi
let call = null;
const callBox = panel('call');
const callText = span('name', '');
const remoteVideo = document.createElement('video');
const localVideo = document.createElement('video');
remoteVideo.autoplay = localVideo.autoplay = true;
remoteVideo.playsInline = localVideo.playsInline = true;
localVideo.muted = true;
localVideo.className = 'mini';
const answerBtn = makeButton('✅ Qabul qilish', () => answerCall().catch((e) => endCall(mediaError(e), true)));
const hangBtn = makeButton('⛔ Tugatish', () => endCall('Qo‘ng‘iroq tugadi.', true));
callBox.append(callText, remoteVideo, localVideo, answerBtn, hangBtn);
callBox.addEventListener('cancel', () => endCall('Qo‘ng‘iroq tugadi.', true));

const mediaError = (e) => (e?.name === 'NotAllowedError' ? 'Mikrofon yoki kameraga ruxsat berilmadi.'
  : e?.name === 'NotFoundError' ? 'Mikrofon yoki kamera topilmadi.' : 'Qo‘ng‘iroqni boshlab bo‘lmadi.');

async function signal(to, data) {
  const pub = users.find((u) => u.name === to)?.pub;
  if (!pub || ws?.readyState !== WebSocket.OPEN) return;
  const socket = ws;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode('call:' + myName + '>' + to) },
    await sharedKey(pub), enc.encode(JSON.stringify(data)));
  socket.send(JSON.stringify({ type: 'call', to, iv: toB64(iv), data: toB64(sealed) }));
}

function endCall(text, tell) {
  if (!call) return;
  const old = call;
  call = null;
  if (tell) signal(old.peer, { kind: 'end', id: old.id }).catch(() => {});
  clearTimeout(old.timer);
  ring(false);
  old.stream?.getTracks().forEach((t) => t.stop());
  old.pc?.close();
  remoteVideo.srcObject = localVideo.srcObject = null;
  callBox.close();
  if (text) setStatus(text);
}

// Jiringlash va vibratsiya (iPhone brauzerida vibratsiya ishlamaydi)
let audioCtx, ringTimer;
document.addEventListener('pointerdown', () => {
  audioCtx ||= new AudioContext();
  audioCtx.resume();
});
function beep() {
  navigator.vibrate?.([400, 200, 400]);
  if (!audioCtx) return;
  const osc = audioCtx.createOscillator();
  const gain = audioCtx.createGain();
  osc.frequency.value = 660;
  gain.gain.value = 0.15;
  osc.connect(gain).connect(audioCtx.destination);
  osc.start();
  osc.stop(audioCtx.currentTime + 0.8);
}
function ring(on) {
  clearInterval(ringTimer);
  navigator.vibrate?.(0);
  if (on) { beep(); ringTimer = setInterval(beep, 2000); }
}
const soundBtn = makeButton('🔊 Ovozni yoqish', () => remoteVideo.play().then(() => { soundBtn.hidden = true; }));
soundBtn.hidden = true;
callBox.append(soundBtn);

function showCall(text, video, incoming) {
  soundBtn.hidden = true;
  ring(incoming);
  callText.textContent = text;
  remoteVideo.hidden = localVideo.hidden = !video;
  // Ovozli qo‘ng‘iroqda video yashirin, lekin ovoz eshitiladi
  answerBtn.hidden = !incoming;
  if (!callBox.open) callBox.showModal();
}

// Qurilmada borini oladi: kamera bo‘lmasa faqat ovoz, mikrofon ham bo‘lmasa faqat tinglash
async function getMedia(video) {
  const tries = video ? [{ audio: true, video: true }, { audio: true }, { video: true }] : [{ audio: true }];
  for (const t of tries) {
    try { return await navigator.mediaDevices.getUserMedia(t); } catch (e) {
      if (e.name !== 'NotFoundError') throw e;
    }
  }
  return new MediaStream();
}

// Kamera va mikrofonni yoqib, ulanish tayyorlaydi
async function prepare(current) {
  const stream = await getMedia(current.video);
  if (call !== current) { stream.getTracks().forEach((t) => t.stop()); return false; }
  current.stream = stream;
  localVideo.srcObject = stream;
  current.pc = new RTCPeerConnection({ iceServers });
  stream.getTracks().forEach((t) => current.pc.addTrack(t, stream));
  if (!stream.getAudioTracks().length) setStatus('Mikrofon topilmadi: suhbatdosh sizni eshitmaydi.');
  current.pc.ontrack = (e) => {
    remoteVideo.srcObject = e.streams[0];
    remoteVideo.play().catch(() => { soundBtn.hidden = false; });
  };
  current.pc.oniceconnectionstatechange = () => {
    if (call === current && current.pc.iceConnectionState === 'checking') callText.textContent = 'Ulanmoqda…';
  };
  current.pc.onconnectionstatechange = () => {
    if (call !== current) return;
    if (current.pc.connectionState === 'connected') { clearTimeout(current.timer); callText.textContent = current.peer + ' bilan gaplashyapsiz' + (current.stream.getAudioTracks().length ? '' : ' (mikrofoningiz yo‘q)'); }
    if (current.pc.connectionState === 'failed') endCall('Ulanib bo‘lmadi. Tarmoq to‘sayotgan bo‘lishi mumkin.', true);
  };
  return true;
}

// Ulanish manzillari yig‘ilguncha kutadi (ko‘pi bilan 3 soniya)
async function localSdp(pc, description) {
  await pc.setLocalDescription(description);
  await new Promise((done) => {
    if (pc.iceGatheringState === 'complete') return done();
    pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') done(); });
    setTimeout(done, 3000);
  });
  return pc.localDescription.toJSON();
}

async function startCall(video) {
  if (call || !peerName) return;
  const current = call = { id: crypto.randomUUID(), peer: peerName, video };
  current.timer = setTimeout(() => endCall('Javob yo‘q.', true), 40000);
  showCall(current.peer + ' ga qo‘ng‘iroq qilinmoqda…', video, false);
  try {
    if (!(await prepare(current))) return;
    const has = current.pc.getSenders().map((x) => x.track?.kind);
    for (const kind of video ? ['audio', 'video'] : ['audio']) {
      if (!has.includes(kind)) current.pc.addTransceiver(kind, { direction: 'recvonly' });
    }
    const sdp = await localSdp(current.pc, await current.pc.createOffer());
    if (call === current) await signal(current.peer, { kind: 'offer', id: current.id, video, sdp });
  } catch (e) { if (call === current) endCall(mediaError(e), true); }
}

async function answerCall() {
  const current = call;
  answerBtn.hidden = true;
  ring(false);
  if (!current || !(await prepare(current))) return;
  await current.pc.setRemoteDescription(current.offer);
  const sdp = await localSdp(current.pc, await current.pc.createAnswer());
  if (call === current) await signal(current.peer, { kind: 'answer', id: current.id, sdp });
}

async function handleCall(m) {
  const pub = users.find((u) => u.name === m.from)?.pub;
  if (!pub) return;
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(m.iv), additionalData: enc.encode('call:' + m.from + '>' + myName) },
    await sharedKey(pub), fromB64(m.data));
  const d = JSON.parse(dec.decode(plain));
  if (d.kind === 'offer') {
    if (call) return signal(m.from, { kind: 'end', id: d.id });
    call = { id: d.id, peer: m.from, video: !!d.video, offer: d.sdp };
    call.timer = setTimeout(() => endCall('O‘tkazib yuborilgan qo‘ng‘iroq: ' + m.from, true), 40000);
    showCall((d.video ? '📹 ' : '📞 ') + m.from + ' qo‘ng‘iroq qilyapti', !!d.video, true);
  } else if (call?.id === d.id && call.peer === m.from) {
    if (d.kind === 'answer' && call.pc) await call.pc.setRemoteDescription(d.sdp);
    else if (d.kind === 'end') endCall('Qo‘ng‘iroq tugadi.');
  }
}

const callBar = document.createElement('span');
callBar.id = 'callBar';
callBar.hidden = true;
callBar.append(' ', makeButton('📞 Qo‘ng‘iroq', () => startCall(false)), ' ', makeButton('📹 Video', () => startCall(true)));
document.querySelector('header').append(callBar);
