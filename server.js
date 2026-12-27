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
    if (fs.existsSync(DATA_FILE)) {
      return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    }
  } catch {}
  return { rooms: {} };
}

function saveStore(store) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(store, null, 2), 'utf8');
}

function getRoom(store, roomId) {
  const key = String(roomId || 'polyvibe-global').replace(/[^A-Za-z0-9_-]/g, '') || 'polyvibe-global';
  if (!store.rooms[key]) {
    store.rooms[key] = { communityChars: [], lobbyMessages: [], globalStats: {} };
  }
  return { key, room: store.rooms[key] };
}

const sseClients = new Map();
function broadcastRoom(roomKey, payload) {
  const clients = sseClients.get(roomKey);
  if (!clients) return;
  const line = `data: ${JSON.stringify(payload)}\n\n`;
  for (const res of clients) {
    try {
      res.write(line);
    } catch {}
  }
}

app.get('/api/bootstrap', (req, res) => {
  const store = loadStore();
  const roomQuery = req.query.room || 'polyvibe-global';
  const { key, room } = getRoom(store, roomQuery);
  res.json({
    communityChars: room.communityChars,
    lobbyMessages: room.lobbyMessages.slice(-80),
    globalStats: room.globalStats,
    onlineUsersCount: Math.max(1, (sseClients.get(key) || new Set()).size)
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

app.post('/api/chat', async (req, res) => {
  try {
    const { systemInstruction, contents, model } = req.body || {};
    const apiKey = (process.env.GEMINI_API_KEY || '').trim();
    if (!apiKey) {
      return res.status(503).json({ error: 'GEMINI_API_KEY tanımlı değil' });
    }

    const models = [
      model,
      'gemini-2.5-flash',
      'gemini-2.5-flash-lite',
      'gemini-2.0-flash'
    ].filter(Boolean);

    let lastErr = 'Gemini yanıt vermedi';
    for (const m of models) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(m)}:generateContent`;
      const generationConfig = {
        temperature: 0.95,
        topP: 0.95,
        topK: 40,
        maxOutputTokens: 450
      };
      if (m.includes('2.5')) {
        generationConfig.thinkingConfig = { thinkingBudget: 0 };
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10000);
      try {
        const r = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey
          },
          body: JSON.stringify({
            systemInstruction: systemInstruction ? { parts: [{ text: String(systemInstruction) }] } : undefined,
            contents: Array.isArray(contents) ? contents : [],
            generationConfig
          }),
          signal: controller.signal
        });

        const data = await r.json().catch(() => ({}));
        if (!r.ok) {
          lastErr = data?.error?.message || `HTTP ${r.status}`;
          console.error('[PolyVibe /api/chat]', m, r.status, lastErr);
          continue;
        }

        const text = (data?.candidates?.[0]?.content?.parts || [])
          .filter(p => typeof p?.text === 'string' && !p.thought)
          .map(p => p.text)
          .join('')
          .trim();

        if (text) return res.json({ text, model: m });
      } catch (fetchErr) {
        lastErr = fetchErr?.name === 'AbortError' ? `${m} zaman aşımı` : (fetchErr?.message || 'Bağlantı hatası');
        console.error('[PolyVibe /api/chat]', m, lastErr);
      } finally {
        clearTimeout(timer);
      }
    }

    return res.status(502).json({ error: lastErr });
  } catch (err) {
    console.error('[PolyVibe /api/chat] Kritik hata:', err);
    return res.status(500).json({ error: err?.message || 'Sunucu hatası' });
  }
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`PolyVibe sunucusu: http://localhost:${PORT}`);
});
