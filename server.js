const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'polyvibe-data.json');

app.use(cors());
app.use(express.json({ limit: '6mb' }));
app.use(express.static(__dirname));

function loadStore() {
  try {
    if (fs.existsSync(DATA_FILE)) return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } catch {}
  return { rooms: {} };
}

function saveStore(store) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(store, null, 2), 'utf8');
}

function getRoom(store, roomId) {
  const key = String(roomId || 'polyvibe-global').replace(/[^A-Za-z0-9_-]/g, '') || 'polyvibe-global';
  if (!store.rooms[key]) store.rooms[key] = { communityChars: [], lobbyMessages: [], globalStats: {} };
  return { key, room: store.rooms[key] };
}

const sseClients = new Map();
function broadcastRoom(roomKey, payload) {
  const clients = sseClients.get(roomKey);
  if (!clients) return;
  const line = `data: ${JSON.stringify(payload)}\n\n`;
  for (const res of clients) { try { res.write(line); } catch {} }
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
  req.on('close', () => sseClients.get(key)?.delete(res));
});

app.post('/api/characters', (req, res) => {
  const { room: roomId, char } = req.body || {};
  if (!char?.id || !char?.name) return res.status(400).json({ error: 'Geçersiz karakter' });
  const store = loadStore();
  const { key, room } = getRoom(store, roomId);
  const pubChar = { ...char, isPublic: true, updatedAt: Date.now() };
  room.communityChars = [pubChar, ...room.communityChars.filter(c => c.id !== pubChar.id)].slice(0, 200);
  saveStore(store);
  broadcastRoom(key, { type: 'char_publish', char: pubChar });
  res.json({ ok: true, id: pubChar.id });
});

app.post('/api/lobby', (req, res) => {
  const { room: roomId, msg } = req.body || {};
  if (!msg?.id) return res.status(400).json({ error: 'Geçersiz mesaj' });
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

app.listen(PORT, () => console.log(`PolyVibe sunucusu: http://localhost:${PORT}`));