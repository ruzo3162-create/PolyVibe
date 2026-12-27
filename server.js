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
  for (const res of clients) {
    try { res.write(line); } catch {}
  }
}

let cachedAutoModels = [];
let cachedAutoModelsAt = 0;

async function discoverFlashModels(apiKey) {
  if (cachedAutoModels.length && Date.now() - cachedAutoModelsAt < 300000) {
    return cachedAutoModels;
  }
  try {
    const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models', {
      headers: { 'x-goog-api-key': apiKey }
    });
    if (!r.ok) return [];
    const data = await r.json().catch(() => ({}));
    const list = (data?.models || [])
      .filter(m => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
      .map(m => String(m.name || '').replace(/^models\//, ''))
      .filter(name => /gemini/i.test(name) && !/(embedding|tts|image|audio|vision|aqa|robotics)/i.test(name));

    const flash = list.filter(n => /flash/i.test(n)).reverse();
    const others = list.filter(n => !/flash/i.test(n)).reverse();
    cachedAutoModels = [...flash, ...others].slice(0, 6);
    cachedAutoModelsAt = Date.now();
    return cachedAutoModels;
  } catch {
    return [];
  }
}

async function tryGeminiModel(modelName, apiKey, systemInstruction, contents) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:generateContent`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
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
        generationConfig: {
          temperature: 0.95,
          topP: 0.95,
          maxOutputTokens: 600
        }
      }),
      signal: controller.signal
    });

    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      return { ok: false, error: data?.error?.message || `HTTP ${r.status}` };
    }

    const text = (data?.candidates?.[0]?.content?.parts || [])
      .filter(p => typeof p?.text === 'string' && !p.thought)
      .map(p => p.text)
      .join('')
      .trim();

    if (text) return { ok: true, text };
    return { ok: false, error: 'Boş yanıt döndü' };
  } catch (err) {
    return { ok: false, error: err?.name === 'AbortError' ? 'Zaman aşımı' : (err?.message || 'Bağlantı hatası') };
  } finally {
    clearTimeout(timer);
  }
}

app.get('/api/bootstrap', (req, res) => {
  const store = loadStore();
  const { key, room } = getRoom(store, req.query.room);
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

    const tried = new Set();
    const primaryModels = [
      model,
      'gemini-3.8-flash',
      'gemini-3.0-flash',
      'gemini-2.5-flash',
      'gemini-2.5-flash-lite'
    ].filter(Boolean);

    const errors = [];
    for (const m of primaryModels) {
      if (tried.has(m)) continue;
      tried.add(m);
      const out = await tryGeminiModel(m, apiKey, systemInstruction, contents);
      if (out.ok) return res.json({ text: out.text, model: m });
      errors.push(`${m}: ${out.error}`);
      console.error('[PolyVibe /api/chat]', m, out.error);
    }

    // Sabit modeller çalışmazsa anahtarın desteklediği aktif modelleri otomatik keşfet
    const discovered = await discoverFlashModels(apiKey);
    for (const m of discovered) {
      if (tried.has(m)) continue;
      tried.add(m);
      const out = await tryGeminiModel(m, apiKey, systemInstruction, contents);
      if (out.ok) return res.json({ text: out.text, model: m });
      errors.push(`${m}: ${out.error}`);
      console.error('[PolyVibe /api/chat auto]', m, out.error);
    }

    return res.status(502).json({ error: errors[0] || 'Gemini yanıt vermedi' });
  } catch (err) {
    console.error('[PolyVibe /api/chat] Kritik hata:', err);
    return res.status(500).json({ error: err?.message || 'Sunucu hatası' });
  }
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`PolyVibe sunucusu: http://localhost:${PORT}`);
});
