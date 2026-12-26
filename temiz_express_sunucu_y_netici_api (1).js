const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'polyvibe-data.json');
const ADMIN_PASS = process.env.ADMIN_PASS || 'polyvibe-admin';

app.use(cors());
app.use(express.json({ limit: '6mb' }));
app.use(express.static(__dirname));

function requireAdmin(req, res, next) {
  const token = String(req.headers['x-admin-token'] || req.query.token || '');
  if (!token || token !== ADMIN_PASS) {
    return res.status(401).json({ error: 'Yetkisiz yönetici erişimi' });
  }
  next();
}

function loadStore() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    }
  } catch (err) {
    console.error('Veri okuma hatası:', err.message);
  }
  return { rooms: {} };
}

function saveStore(store) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(store, null, 2), 'utf8');
}

function getRoom(store, roomId) {
  const key = String(roomId || 'polyvibe-global').replace(/[^A-Za-z0-9_-]/g, '') || 'polyvibe-global';
  if (!store.rooms[key]) {
    store.rooms[key] = {
      communityChars: [],
      lobbyMessages: [],
      globalStats: {}
    };
  }
  return { key, room: store.rooms[key] };
}

const sseClients = new Map();

function broadcastRoom(roomKey, payload) {
  const clients = sseClients.get(roomKey);
  if (!clients) return;
  const line = `data: ${JSON.stringify(payload)}\n\n`;
  for (const res of clients) {
    try { res.write(line); } catch {}
  }
}

app.get('/api/bootstrap', (req, res) => {
  const store = loadStore();
  const { room } = getRoom(store, req.query.room);
  res.json({
    communityChars: room.communityChars,
    lobbyMessages: room.lobbyMessages.slice(-80),
    globalStats: room.globalStats,
    onlineUsersCount: Math.max(1, (sseClients.get(req.query.room || 'polyvibe-global') || new Set()).size)
  });
});

app.get('/api/stream', (req, res) => {
  const store = loadStore();
  const { key } = getRoom(store, req.query.room);

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  if (!sseClients.has(key)) sseClients.set(key, new Set());
  sseClients.get(key).add(res);

  req.on('close', () => {
    sseClients.get(key)?.delete(res);
  });
});

app.post('/api/characters', (req, res) => {
  const { room: roomId, char } = req.body || {};
  if (!char || !char.id || !char.name) {
    return res.status(400).json({ error: 'Geçersiz karakter verisi' });
  }
  const store = loadStore();
  const { key, room } = getRoom(store, roomId);
  const pubChar = { ...char, isPublic: true, updatedAt: Date.now() };
  room.communityChars = [
    pubChar,
    ...room.communityChars.filter(c => c.id !== pubChar.id)
  ].slice(0, 200);
  saveStore(store);
  broadcastRoom(key, { type: 'char_publish', char: pubChar });
  res.json({ ok: true, id: pubChar.id });
});

app.post('/api/lobby', (req, res) => {
  const { room: roomId, msg } = req.body || {};
  if (!msg || !msg.id) {
    return res.status(400).json({ error: 'Geçersiz mesaj' });
  }
  const store = loadStore();
  const { key, room } = getRoom(store, roomId);
  if (!room.lobbyMessages.some(m => m.id === msg.id)) {
    room.lobbyMessages.push({ ...msg, createdAt: msg.createdAt || Date.now() });
    room.lobbyMessages = room.lobbyMessages.slice(-120);
    saveStore(store);
  }
  broadcastRoom(key, { type: 'lobby_msg', msg });
  res.json({ ok: true });
});

/* ==================== ADMIN API & DASHBOARD ==================== */
app.post('/api/admin/login', (req, res) => {
  const { password } = req.body || {};
  if (String(password || '') !== ADMIN_PASS) {
    return res.status(401).json({ error: 'Yönetici şifresi hatalı' });
  }
  res.json({ ok: true, token: ADMIN_PASS });
});

app.get('/api/admin/overview', requireAdmin, (req, res) => {
  const store = loadStore();
  const roomKey = String(req.query.room || 'polyvibe-global').replace(/[^A-Za-z0-9_-]/g, '') || 'polyvibe-global';
  const rooms = Object.keys(store.rooms || {});
  const { room } = getRoom(store, roomKey);
  res.json({
    room: roomKey,
    rooms,
    communityChars: room.communityChars || [],
    lobbyMessages: room.lobbyMessages || [],
    onlineClients: (sseClients.get(roomKey) || new Set()).size
  });
});

app.delete('/api/admin/characters/:id', requireAdmin, (req, res) => {
  const charId = String(req.params.id || '');
  const store = loadStore();
  const { key, room } = getRoom(store, req.query.room);
  room.communityChars = (room.communityChars || []).filter(c => c.id !== charId);
  saveStore(store);
  broadcastRoom(key, { type: 'char_delete', charId });
  res.json({ ok: true });
});

app.delete('/api/admin/lobby/:id', requireAdmin, (req, res) => {
  const msgId = String(req.params.id || '');
  const store = loadStore();
  const { key, room } = getRoom(store, req.query.room);
  room.lobbyMessages = (room.lobbyMessages || []).filter(m => m.id !== msgId);
  saveStore(store);
  broadcastRoom(key, { type: 'lobby_delete', msgId });
  res.json({ ok: true });
});

app.post('/api/admin/announcement', requireAdmin, (req, res) => {
  const text = String(req.body?.text || '').trim();
  if (!text) return res.status(400).json({ error: 'Duyuru metni boş olamaz' });
  const store = loadStore();
  const { key, room } = getRoom(store, req.body?.room);
  const msg = {
    id: 'sys_' + Date.now(),
    author: '🛡️ Yönetici',
    uid: 'admin',
    text,
    isSystem: true,
    createdAt: Date.now()
  };
  room.lobbyMessages.push(msg);
  room.lobbyMessages = room.lobbyMessages.slice(-120);
  saveStore(store);
  broadcastRoom(key, { type: 'lobby_msg', msg });
  res.json({ ok: true, msg });
});

app.get('/api/admin/backup', requireAdmin, (req, res) => {
  const store = loadStore();
  res.setHeader('Content-Disposition', 'attachment; filename="polyvibe-data-backup.json"');
  res.json(store);
});

app.get('/admin', (req, res) => {
  res.type('html').send(`<!DOCTYPE html>
<html lang="tr" class="dark">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>PolyVibe Yönetici Paneli</title>
  <script src="https://cdn.tailwindcss.com"></script>
</head>
<body class="bg-[#090912] text-gray-100 min-h-screen p-4 md:p-8">
  <div class="max-w-5xl mx-auto space-y-6">
    <div class="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 pb-4">
      <div>
        <h1 class="text-2xl font-black text-white">🛡️ PolyVibe Yönetici Paneli</h1>
        <p class="text-xs text-gray-400">Karakter moderasyonu, canlı lobi yönetimi ve yedekleme</p>
      </div>
      <a href="/" class="px-4 py-2 rounded-xl bg-white/10 hover:bg-white/20 text-xs font-bold">← Uygulamaya Dön</a>
    </div>
    <div id="login-box" class="max-w-md mx-auto rounded-3xl bg-[#121222] border border-white/10 p-6 space-y-3">
      <div class="text-sm font-extrabold text-white">Yönetici Girişi</div>
      <input id="pass" type="password" placeholder="Yönetici şifresi" class="w-full px-3.5 py-2.5 rounded-xl bg-black/50 border border-white/15 text-sm" />
      <button id="login-btn" class="w-full py-2.5 rounded-xl bg-violet-600 hover:bg-violet-500 text-sm font-extrabold">Giriş Yap</button>
      <div id="err" class="text-xs text-rose-400"></div>
    </div>
    <div id="panel" class="hidden space-y-5">
      <div class="flex flex-wrap items-center gap-2">
        <input id="room" value="polyvibe-global" class="px-3 py-2 rounded-xl bg-[#121222] border border-white/15 text-xs" />
        <button id="refresh" class="px-3.5 py-2 rounded-xl bg-violet-600 text-xs font-bold">Yenile</button>
        <button id="backup" class="px-3.5 py-2 rounded-xl bg-emerald-600 text-xs font-bold">Yedek İndir (.json)</button>
        <span id="stats" class="text-xs text-gray-400 ml-auto"></span>
      </div>
      <div class="rounded-2xl bg-[#121222] border border-white/10 p-4 flex gap-2">
        <input id="ann" placeholder="Canlı lobiye yönetici duyurusu gönder..." class="flex-1 px-3 py-2 rounded-xl bg-black/40 border border-white/15 text-xs" />
        <button id="ann-btn" class="px-4 py-2 rounded-xl bg-amber-600 text-xs font-extrabold">Duyur</button>
      </div>
      <div class="grid md:grid-cols-2 gap-4">
        <div class="rounded-2xl bg-[#121222] border border-white/10 p-4 space-y-2">
          <h2 class="text-sm font-extrabold text-violet-300">Topluluk Karakterleri</h2>
          <div id="chars" class="space-y-2 max-h-96 overflow-y-auto"></div>
        </div>
        <div class="rounded-2xl bg-[#121222] border border-white/10 p-4 space-y-2">
          <h2 class="text-sm font-extrabold text-cyan-300">Canlı Lobi Mesajları</h2>
          <div id="msgs" class="space-y-2 max-h-96 overflow-y-auto"></div>
        </div>
      </div>
    </div>
  </div>
  <script>
    let token = '';
    const hdr = () => ({ 'Content-Type': 'application/json', 'x-admin-token': token });
    async function loadOverview() {
      const room = encodeURIComponent(document.getElementById('room').value || 'polyvibe-global');
      const r = await fetch('/api/admin/overview?room=' + room, { headers: { 'x-admin-token': token } });
      if (!r.ok) return;
      const d = await r.json();
      document.getElementById('stats').textContent = 'Bağlı SSE: ' + d.onlineClients + ' • Karakter: ' + d.communityChars.length + ' • Mesaj: ' + d.lobbyMessages.length;
      document.getElementById('chars').innerHTML = d.communityChars.map(c =>
        '<div class="flex items-center justify-between gap-2 p-2.5 rounded-xl bg-black/40 border border-white/10 text-xs">' +
          '<div class="truncate"><b>' + (c.name || '') + '</b> <span class="text-gray-400">' + (c.creatorName || '') + '</span></div>' +
          '<button onclick="delChar(\\'' + c.id + '\\')" class="px-2.5 py-1 rounded-lg bg-rose-600 font-bold">Sil</button>' +
        '</div>'
      ).join('') || '<div class="text-xs text-gray-500">Karakter yok</div>';
      document.getElementById('msgs').innerHTML = d.lobbyMessages.slice().reverse().map(m =>
        '<div class="flex items-start justify-between gap-2 p-2.5 rounded-xl bg-black/40 border border-white/10 text-xs">' +
          '<div class="min-w-0"><b>' + (m.author || '') + ':</b> <span class="text-gray-300 break-words">' + (m.text || '') + '</span></div>' +
          '<button onclick="delMsg(\\'' + m.id + '\\')" class="px-2.5 py-1 rounded-lg bg-rose-600 font-bold shrink-0">Sil</button>' +
        '</div>'
      ).join('') || '<div class="text-xs text-gray-500">Mesaj yok</div>';
    }
    window.delChar = async (id) => {
      const room = encodeURIComponent(document.getElementById('room').value || 'polyvibe-global');
      await fetch('/api/admin/characters/' + encodeURIComponent(id) + '?room=' + room, { method: 'DELETE', headers: { 'x-admin-token': token } });
      loadOverview();
    };
    window.delMsg = async (id) => {
      const room = encodeURIComponent(document.getElementById('room').value || 'polyvibe-global');
      await fetch('/api/admin/lobby/' + encodeURIComponent(id) + '?room=' + room, { method: 'DELETE', headers: { 'x-admin-token': token } });
      loadOverview();
    };
    document.getElementById('login-btn').onclick = async () => {
      const password = document.getElementById('pass').value;
      const r = await fetch('/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
      const d = await r.json();
      if (!r.ok) { document.getElementById('err').textContent = d.error || 'Hata'; return; }
      token = d.token;
      document.getElementById('login-box').classList.add('hidden');
      document.getElementById('panel').classList.remove('hidden');
      loadOverview();
    };
    document.getElementById('refresh').onclick = loadOverview;
    document.getElementById('ann-btn').onclick = async () => {
      const text = document.getElementById('ann').value.trim();
      const room = document.getElementById('room').value || 'polyvibe-global';
      if (!text) return;
      await fetch('/api/admin/announcement', { method: 'POST', headers: hdr(), body: JSON.stringify({ room, text }) });
      document.getElementById('ann').value = '';
      loadOverview();
    };
    document.getElementById('backup').onclick = async () => {
      const r = await fetch('/api/admin/backup', { headers: { 'x-admin-token': token } });
      const b = await r.blob();
      const u = URL.createObjectURL(b);
      const a = document.createElement('a'); a.href = u; a.download = 'polyvibe-data-backup.json'; a.click();
    };
  </script>
</body>
</html>`);
});

app.listen(PORT, () => {
  console.log(`PolyVibe sunucusu çalışıyor: http://localhost:${PORT}`);
});