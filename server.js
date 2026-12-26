const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'polyvibe-data.json');
const ADMIN_PASS = process.env.ADMIN_PASS || 'polyvibe-admin';
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const GOOGLE_CSE_API_KEY = process.env.GOOGLE_CSE_API_KEY || '';
const GOOGLE_CSE_CX = process.env.GOOGLE_CSE_CX || '';
const GOOGLE_CLIENT_ID = String(process.env.GOOGLE_CLIENT_ID || '').trim();
const GEMINI_TEXT_MODELS = ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-1.5-flash'];

app.use(cors());
app.use(express.json({ limit: '6mb' }));
app.use(express.static(__dirname));

async function fetchWithTimeout(url, options = {}, timeoutMs = 14000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

function extractGeminiText(data) {
  const parts = data?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return '';
  return parts
    .filter(p => typeof p?.text === 'string' && !p.thought)
    .map(p => p.text)
    .join('')
    .trim();
}

function requireAdmin(req, res, next) {
  const token = String(req.headers['x-admin-token'] || '');
  if (!token || token !== ADMIN_PASS) {
    return res.status(401).json({ error: 'Yetkisiz erişim' });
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
  const { key, room } = getRoom(store, req.query.room);
  res.json({
    communityChars: room.communityChars,
    lobbyMessages: room.lobbyMessages.slice(-80),
    globalStats: room.globalStats,
    onlineUsersCount: Math.max(1, (sseClients.get(key) || new Set()).size),
    aiConfigured: Boolean(GEMINI_API_KEY),
    googleClientId: GOOGLE_CLIENT_ID
  });
});

/* ==================== REAL GOOGLE OAUTH (GIS ID TOKEN VERIFY) ==================== */
app.get('/api/auth/config', (req, res) => {
  res.json({
    googleClientId: GOOGLE_CLIENT_ID,
    googleAuthEnabled: Boolean(GOOGLE_CLIENT_ID)
  });
});

app.post('/api/auth/google', async (req, res) => {
  const credential = String(req.body?.credential || '').trim();
  if (!credential) {
    return res.status(400).json({ error: 'Google oturum bileti (credential) eksik' });
  }
  try {
    const verifyRes = await fetchWithTimeout(
      `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`,
      {},
      10000
    );
    const info = await verifyRes.json().catch(() => ({}));
    if (!verifyRes.ok || !info?.sub) {
      return res.status(401).json({ error: 'Google kimliği doğrulanamadı' });
    }
    if (GOOGLE_CLIENT_ID && info.aud !== GOOGLE_CLIENT_ID) {
      return res.status(401).json({ error: 'Google Client ID uyuşmuyor' });
    }
    const user = {
      uid: 'google_' + String(info.sub),
      googleSub: String(info.sub),
      name: String(info.name || info.given_name || (info.email ? info.email.split('@')[0] : 'Kullanıcı')).trim(),
      email: String(info.email || '').toLowerCase(),
      picture: String(info.picture || ''),
      emailVerified: info.email_verified === 'true' || info.email_verified === true,
      provider: 'google'
    };
    res.json({ ok: true, user });
  } catch (err) {
    res.status(502).json({ error: 'Google doğrulama servisine ulaşılamadı: ' + (err?.message || 'Hata') });
  }
});

app.get('/api/stream', (req, res) => {
  const store = loadStore();
  const { key } = getRoom(store, req.query.room);

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  if (!sseClients.has(key)) sseClients.set(key, new Set());
  sseClients.get(key).add(res);
  broadcastRoom(key, { type: 'online_count', count: sseClients.get(key).size });

  // Railway/proxy bağlantıyı kesmesin diye periyodik ping gönder
  const keepAlive = setInterval(() => {
    try { res.write(': ping\n\n'); } catch {}
  }, 25000);

  req.on('close', () => {
    clearInterval(keepAlive);
    sseClients.get(key)?.delete(res);
    broadcastRoom(key, { type: 'online_count', count: Math.max(1, (sseClients.get(key) || new Set()).size) });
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

app.delete('/api/characters/:id', (req, res) => {
  const charId = String(req.params.id || '');
  const creatorUid = String(req.query.uid || '');
  const store = loadStore();
  const { key, room } = getRoom(store, req.query.room);
  const target = (room.communityChars || []).find(c => c.id === charId);
  if (!target) return res.json({ ok: true });
  if (target.creatorUid && creatorUid && target.creatorUid !== creatorUid) {
    return res.status(403).json({ error: 'Sadece kendi oluşturduğun karakteri silebilirsin' });
  }
  room.communityChars = (room.communityChars || []).filter(c => c.id !== charId);
  saveStore(store);
  broadcastRoom(key, { type: 'char_delete', charId });
  res.json({ ok: true });
});

app.post('/api/stats', (req, res) => {
  const { room: roomId, charId, field, delta } = req.body || {};
  if (!charId || !['messages', 'likes'].includes(field) || typeof delta !== 'number') {
    return res.status(400).json({ error: 'Geçersiz istatistik verisi' });
  }
  const store = loadStore();
  const { key, room } = getRoom(store, roomId);
  const cur = room.globalStats[charId] || { messages: 0, likes: 0 };
  cur[field] = Math.max(0, Number(cur[field] || 0) + delta);
  room.globalStats[charId] = cur;
  saveStore(store);
  broadcastRoom(key, { type: 'stats', charId, stats: cur });
  res.json({ ok: true, stats: cur });
});

/* ==================== SERVER-SIDE GEMINI AI PROXY ==================== */
app.post('/api/ai/chat', async (req, res) => {
  const apiKey = String(req.headers['x-gemini-key'] || GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    return res.status(503).json({ error: 'Sunucuda GEMINI_API_KEY tanımlı değil' });
  }
  const { systemInstruction, contents, maxOutputTokens } = req.body || {};
  if (!Array.isArray(contents) || contents.length === 0) {
    return res.status(400).json({ error: 'Geçersiz sohbet içeriği' });
  }
  const safeMaxTokens = Math.min(1600, Math.max(180, Number(maxOutputTokens) || 900));

  let lastError = 'Gemini yanıt vermedi';
  for (const model of GEMINI_TEXT_MODELS) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const r = await fetchWithTimeout(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: String(systemInstruction || '') }] },
          contents,
          generationConfig: {
            temperature: 0.92,
            topP: 0.95,
            maxOutputTokens: safeMaxTokens
          }
        })
      }, 14000);

      if (!r.ok) {
        const errBody = await r.json().catch(() => ({}));
        lastError = errBody?.error?.message || `HTTP ${r.status}`;
        continue;
      }
      const data = await r.json();
      const text = extractGeminiText(data);
      if (text) return res.json({ text, model });
    } catch (err) {
      lastError = err?.name === 'AbortError' ? 'AI zaman aşımı' : (err?.message || 'Bağlantı hatası');
    }
  }
  res.status(502).json({ error: lastError });
});

app.post('/api/ai/image', async (req, res) => {
  const apiKey = String(req.headers['x-gemini-key'] || GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    return res.status(503).json({ error: 'Sunucuda GEMINI_API_KEY tanımlı değil' });
  }
  const { prompt, aspectRatio = '3:4' } = req.body || {};
  if (!prompt) return res.status(400).json({ error: 'Görsel açıklaması eksik' });

  try {
    const r1 = await fetchWithTimeout(
      `https://generativelanguage.googleapis.com/v1beta/models/imagen-3.0-generate-002:predict?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          instances: [{ prompt: String(prompt) }],
          parameters: { sampleCount: 1, aspectRatio }
        })
      },
      18000
    );
    if (r1.ok) {
      const d1 = await r1.json();
      const b64 = d1?.predictions?.[0]?.bytesBase64Encoded;
      if (b64) return res.json({ dataUrl: `data:image/png;base64,${b64}` });
    }
  } catch {}

  try {
    const r2 = await fetchWithTimeout(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image-preview:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: String(prompt) }] }],
          generationConfig: { responseModalities: ['IMAGE', 'TEXT'] }
        })
      },
      18000
    );
    if (r2.ok) {
      const d2 = await r2.json();
      const parts = d2?.candidates?.[0]?.content?.parts || [];
      const imgPart = parts.find(p => p?.inlineData?.data);
      if (imgPart) {
        const mime = imgPart.inlineData.mimeType || 'image/png';
        return res.json({ dataUrl: `data:${mime};base64,${imgPart.inlineData.data}` });
      }
    }
  } catch {}

  res.status(502).json({ error: 'Görsel üretilemedi' });
});

/* ==================== WEB / GOOGLE IMAGE SEARCH & PROXY ==================== */
function normalizeImageQuery(raw) {
  return String(raw || '')
    .replace(/[*_`#\[\]{}()<>"]/g, ' ')
    .replace(/\b(mevcut an|karakter|sahne|sahnede|birlikte|örn|ile|ve|bir|bu|şu|için|gibi)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

function buildSearchFallbackQueries(raw) {
  const clean = normalizeImageQuery(raw);
  if (!clean) return [];
  const words = clean.split(/\s+/).filter(w => w.length > 1);
  const queries = [clean];
  if (words.length > 4) queries.push(words.slice(0, 4).join(' '));
  if (words.length > 2) queries.push(words.slice(0, 2).join(' '));
  if (words.length > 1) queries.push(words[0]);
  return Array.from(new Set(queries.filter(Boolean)));
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function isSafeExternalImageUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (!['http:', 'https:'].includes(u.protocol)) return false;
    const h = u.hostname.toLowerCase();
    if (
      h === 'localhost' ||
      h === '127.0.0.1' ||
      h === '::1' ||
      h.startsWith('10.') ||
      h.startsWith('192.168.') ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(h)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function searchBingImages(query, limit = 12) {
  const out = [];
  try {
    const url = `https://www.bing.com/images/async?q=${encodeURIComponent(query)}&first=1&count=${limit}&adlt=moderate`;
    const r = await fetchWithTimeout(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7'
      }
    }, 8500);
    if (!r.ok) return out;
    const html = await r.text();
    const matches = html.matchAll(/m="(\{[^"]*?murl[^"]*?\})"/g);
    for (const match of matches) {
      try {
        const meta = JSON.parse(decodeHtmlEntities(match[1]));
        if (meta?.murl && isSafeExternalImageUrl(meta.murl)) {
          out.push({
            title: meta.t || query,
            url: meta.murl,
            thumb: meta.turl || meta.murl,
            source: 'Bing / Web'
          });
          if (out.length >= limit) break;
        }
      } catch {}
    }
  } catch {}
  return out;
}

async function searchDuckDuckGoImages(query, limit = 12) {
  const out = [];
  try {
    const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
    const r1 = await fetchWithTimeout(`https://duckduckgo.com/?q=${encodeURIComponent(query)}&iax=images&ia=images`, {
      headers: { 'User-Agent': ua }
    }, 7000);
    if (!r1.ok) return out;
    const html = await r1.text();
    const vqdMatch = html.match(/vqd=['"]([^'"]+)['"]/) || html.match(/vqd=([0-9a-zA-Z_-]+)/);
    if (!vqdMatch) return out;
    const vqd = vqdMatch[1];
    const r2 = await fetchWithTimeout(`https://duckduckgo.com/i.js?l=tr-tr&o=json&q=${encodeURIComponent(query)}&vqd=${encodeURIComponent(vqd)}&f=,,,&p=1`, {
      headers: { 'User-Agent': ua, 'Referer': 'https://duckduckgo.com/' }
    }, 7500);
    if (!r2.ok) return out;
    const d = await r2.json();
    for (const it of (d.results || [])) {
      if (!it?.image || !isSafeExternalImageUrl(it.image)) continue;
      out.push({
        title: it.title || query,
        url: it.image,
        thumb: it.thumbnail || it.image,
        source: it.source || 'DuckDuckGo'
      });
      if (out.length >= limit) break;
    }
  } catch {}
  return out;
}

async function searchWikipediaImages(query, lang = 'tr', limit = 8) {
  const out = [];
  try {
    const url = `https://${lang}.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(query)}&gsrlimit=${limit}&prop=pageimages&piprop=thumbnail|original&pithumbsize=720&format=json`;
    const r = await fetchWithTimeout(url, {
      headers: { 'User-Agent': 'PolyVibe/1.0' }
    }, 7500);
    if (!r.ok) return out;
    const d = await r.json();
    for (const p of Object.values(d?.query?.pages || {})) {
      const thumb = p?.thumbnail?.source;
      const orig = p?.original?.source || thumb;
      if (!orig || /\.svg(\?|$)/i.test(orig)) continue;
      out.push({
        title: p.title || query,
        url: thumb || orig,
        thumb: thumb || orig,
        source: lang === 'tr' ? 'Wikipedia TR' : 'Wikipedia EN'
      });
    }
  } catch {}
  return out;
}

app.get('/api/images/search', async (req, res) => {
  const rawQ = String(req.query.q || '').trim();
  const queries = buildSearchFallbackQueries(rawQ);
  const limit = Math.min(16, Math.max(4, Number(req.query.limit) || 12));
  if (!queries.length) return res.status(400).json({ error: 'Arama sorgusu boş' });

  const primaryQuery = queries[0];
  const results = [];
  const seen = new Set();
  const pushResult = (item) => {
    if (!item?.url || seen.has(item.url) || !isSafeExternalImageUrl(item.url)) return;
    seen.add(item.url);
    results.push(item);
  };

  // 1) Google Custom Search Image API (varsa doğrudan Google sonuçları)
  if (GOOGLE_CSE_API_KEY && GOOGLE_CSE_CX) {
    try {
      const gUrl = `https://www.googleapis.com/customsearch/v1?key=${encodeURIComponent(GOOGLE_CSE_API_KEY)}&cx=${encodeURIComponent(GOOGLE_CSE_CX)}&searchType=image&safe=medium&num=${Math.min(10, limit)}&q=${encodeURIComponent(primaryQuery)}`;
      const r = await fetchWithTimeout(gUrl, {}, 9000);
      if (r.ok) {
        const d = await r.json();
        for (const it of (d.items || [])) {
          pushResult({
            title: it.title || primaryQuery,
            url: it.link,
            thumb: it.image?.thumbnailLink || it.link,
            source: 'Google'
          });
        }
      }
    } catch {}
  }

  // 2) Bing & DuckDuckGo Web Görsel Araması (Türkçe ve İngilizce sorgular için en yüksek isabet)
  for (const q of queries.slice(0, 2)) {
    if (results.length >= limit) break;
    const [bingItems, ddgItems] = await Promise.all([
      searchBingImages(q, limit),
      results.length < 4 ? searchDuckDuckGoImages(q, limit) : Promise.resolve([])
    ]);
    bingItems.forEach(pushResult);
    ddgItems.forEach(pushResult);
    if (results.length >= 6) break;
  }

  // 3) Türkçe ve İngilizce Wikipedia Görselleri
  if (results.length < 6) {
    for (const q of queries.slice(0, 2)) {
      const [trWiki, enWiki] = await Promise.all([
        searchWikipediaImages(q, 'tr', 6),
        searchWikipediaImages(q, 'en', 6)
      ]);
      trWiki.forEach(pushResult);
      enWiki.forEach(pushResult);
      if (results.length >= 6) break;
    }
  }

  // 4) Openverse & Wikimedia Commons (kademeli kısaltılmış sorgu ile)
  for (const q of queries) {
    if (results.length >= limit) break;
    try {
      const ovUrl = `https://api.openverse.org/v1/images/?q=${encodeURIComponent(q)}&page_size=${limit}`;
      const r = await fetchWithTimeout(ovUrl, { headers: { 'User-Agent': 'PolyVibe/1.0' } }, 7000);
      if (r.ok) {
        const d = await r.json();
        for (const it of (d.results || [])) {
          if (!it?.url) continue;
          pushResult({ title: it.title || q, url: it.url, thumb: it.thumbnail || it.url, source: it.source || 'Openverse' });
        }
      }
    } catch {}

    if (results.length < limit) {
      try {
        const wmUrl = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrsearch=${encodeURIComponent(q)}&gsrlimit=${limit}&prop=imageinfo&iiprop=url|mime&iiurlwidth=720&format=json`;
        const r = await fetchWithTimeout(wmUrl, { headers: { 'User-Agent': 'PolyVibe/1.0' } }, 7000);
        if (r.ok) {
          const d = await r.json();
          for (const p of Object.values(d?.query?.pages || {})) {
            const info = p?.imageinfo?.[0];
            const mime = String(info?.mime || '').toLowerCase();
            if (!info?.url || !/^image\/(jpeg|jpg|png|webp)$/.test(mime)) continue;
            pushResult({
              title: String(p.title || q).replace(/^File:/i, ''),
              url: info.thumburl || info.url,
              thumb: info.thumburl || info.url,
              source: 'Wikimedia'
            });
          }
        }
      } catch {}
    }
    if (results.length >= 4) break;
  }

  res.json({ query: primaryQuery, results: results.slice(0, limit) });
});

app.get('/api/images/proxy', async (req, res) => {
  const target = String(req.query.url || '').trim();
  if (!isSafeExternalImageUrl(target)) {
    return res.status(400).json({ error: 'Geçersiz görsel adresi' });
  }
  try {
    const r = await fetchWithTimeout(target, {
      headers: { 'User-Agent': 'Mozilla/5.0 PolyVibe/1.0' }
    }, 10000);
    if (!r.ok) return res.status(502).json({ error: 'Görsel indirilemedi' });
    const ct = String(r.headers.get('content-type') || 'image/jpeg');
    if (!ct.toLowerCase().startsWith('image/')) {
      return res.status(400).json({ error: 'Hedef bir görsel değil' });
    }
    const buf = Buffer.from(await r.arrayBuffer());
    res.setHeader('Content-Type', ct);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.send(buf);
  } catch {
    res.status(502).json({ error: 'Görsel vekil hatası' });
  }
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
    onlineClients: (sseClients.get(roomKey) || new Set()).size,
    aiConfigured: Boolean(GEMINI_API_KEY),
    googleAuthConfigured: Boolean(GOOGLE_CLIENT_ID)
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
    const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    async function loadOverview() {
      const room = encodeURIComponent(document.getElementById('room').value || 'polyvibe-global');
      const r = await fetch('/api/admin/overview?room=' + room, { headers: { 'x-admin-token': token } });
      if (!r.ok) return;
      const d = await r.json();
      document.getElementById('stats').textContent = 'Bağlı SSE: ' + d.onlineClients + ' • Karakter: ' + d.communityChars.length + ' • Mesaj: ' + d.lobbyMessages.length + ' • Sunucu AI: ' + (d.aiConfigured ? 'Aktif' : 'Kapalı') + ' • Google Giriş: ' + (d.googleAuthConfigured ? 'Aktif' : 'Kapalı');
      document.getElementById('chars').innerHTML = d.communityChars.map(c =>
        '<div class="flex items-center justify-between gap-2 p-2.5 rounded-xl bg-black/40 border border-white/10 text-xs">' +
          '<div class="truncate"><b>' + esc(c.name) + '</b> <span class="text-gray-400">' + esc(c.creatorName) + '</span></div>' +
          '<button data-del-char="' + esc(c.id) + '" class="del-char-btn px-2.5 py-1 rounded-lg bg-rose-600 font-bold shrink-0">Sil</button>' +
        '</div>'
      ).join('') || '<div class="text-xs text-gray-500">Karakter yok</div>';
      document.getElementById('msgs').innerHTML = d.lobbyMessages.slice().reverse().map(m =>
        '<div class="flex items-start justify-between gap-2 p-2.5 rounded-xl bg-black/40 border border-white/10 text-xs">' +
          '<div class="min-w-0"><b>' + esc(m.author) + ':</b> <span class="text-gray-300 break-words">' + esc(m.text) + '</span></div>' +
          '<button data-del-msg="' + esc(m.id) + '" class="del-msg-btn px-2.5 py-1 rounded-lg bg-rose-600 font-bold shrink-0">Sil</button>' +
        '</div>'
      ).join('') || '<div class="text-xs text-gray-500">Mesaj yok</div>';

      document.querySelectorAll('.del-char-btn').forEach(b => { b.onclick = () => delChar(b.dataset.delChar); });
      document.querySelectorAll('.del-msg-btn').forEach(b => { b.onclick = () => delMsg(b.dataset.delMsg); });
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
    async function doLogin() {
      const password = document.getElementById('pass').value;
      const r = await fetch('/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
      const d = await r.json();
      if (!r.ok) { document.getElementById('err').textContent = d.error || 'Hata'; return; }
      token = d.token;
      document.getElementById('login-box').classList.add('hidden');
      document.getElementById('panel').classList.remove('hidden');
      loadOverview();
    }
    document.getElementById('login-btn').onclick = doLogin;
    document.getElementById('pass').onkeydown = (e) => { if (e.key === 'Enter') doLogin(); };
    document.getElementById('refresh').onclick = loadOverview;
    async function sendAnnouncement() {
      const text = document.getElementById('ann').value.trim();
      const room = document.getElementById('room').value || 'polyvibe-global';
      if (!text) return;
      await fetch('/api/admin/announcement', { method: 'POST', headers: hdr(), body: JSON.stringify({ room, text }) });
      document.getElementById('ann').value = '';
      loadOverview();
    }
    document.getElementById('ann-btn').onclick = sendAnnouncement;
    document.getElementById('ann').onkeydown = (e) => { if (e.key === 'Enter') sendAnnouncement(); };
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

app.listen(PORT, '0.0.0.0', () => {
  console.log(`PolyVibe sunucusu çalışıyor: http://0.0.0.0:${PORT}`);
});
