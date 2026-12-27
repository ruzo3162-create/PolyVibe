const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_DIR = (process.env.DATA_DIR || '').trim() || (fs.existsSync('/data') ? '/data' : __dirname);
const DATA_FILE = path.join(DATA_DIR, 'polyvibe-data.json');

app.use(cors());
app.use(express.json({ limit: '12mb' }));
app.use(express.static(__dirname));

// ==================== ROOM & STORAGE ====================
function loadStore() {
  try {
    if (fs.existsSync(DATA_FILE)) return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } catch (err) {
    console.error('[PolyVibe Store] Okuma hatası:', err?.message || err);
  }
  return { rooms: {} };
}

function saveStore(store) {
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify(store, null, 2), 'utf8');
  } catch (err) {
    console.error('[PolyVibe Store] Yazma hatası:', err?.message || err);
  }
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

// ==================== POLYVIBE AI ENGINE (FROM SCRATCH) ====================
const AI_STATE = {
  activeModel: '',
  discoveredModels: [],
  discoveredAt: 0,
  badModels: new Map(),       // model -> expiresAt (for 404 / deprecated)
  cooldownModels: new Map()   // model -> expiresAt (for 429 rate limit)
};

const SAFETY_SETTINGS = [
  { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' },
  { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' },
  { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_NONE' },
  { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_NONE' }
];

const CLICHE_PATTERNS = [
  'gözlerinin içine bak',
  'derin bir nefes al',
  'hafifçe gülümse',
  'samimi bir gülümseme',
  'dürüst olayım',
  'bunu söylemeni beklemiyordum',
  'bunu beklemiyordum',
  'anlıyorum',
  'çok ilginç',
  'ilginç bir bakış açısı',
  'lafı dolandırmayayım',
  'kısa bir sessizliğin ardından'
];

const NARRATIVE_BEATS = [
  'Bu turda kullanıcının son sözündeki tek bir ayrıntıya odaklan; kendi doğal tepkini ver ve sohbeti yeni bir hamle veya soruyla aç.',
  'Bu turda dolaylı konuşma; karakterinin gerçek hissini, sitemini ya da merakını doğrudan yansıt ve ortamdan taze bir detay ekle.',
  'Bu turda ritmi değiştir: daha canlı, spontane ve beklenmedik bir tepki ver; eski cümle düzenini kırma konusunda cesur ol.',
  'Bu turda karakterinin aklından geçen kişisel bir anıyı, küçük bir sırrı ya da net bir isteği konuşmaya dahil et.',
  'Bu turda pasif kalma: konuyu ya bir adım derinleştir ya da sohbeti ileri taşıyacak somut bir teklif/karar ortaya koy.'
];

const CONTINUE_CUES = [
  '(Sessizlik kısa sürer; sahneyi yeni bir hareket, tepki veya beklenmedik bir detayla ileri taşı.)',
  '(Kullanıcıyı beklemeden konuşmayı yeni bir düşünce, soru ya da ortam değişikliğiyle canlandır.)',
  '(Önceki cümleni tekrarlamadan karakterin bir sonraki doğal tepkisini veya hamlesini göster.)',
  '(Sahneye taze bir duygu veya yeni bir ayrıntı ekleyerek akışı bir adım öteye götür.)'
];

function normalizeTr(text) {
  return String(text || '')
    .toLocaleLowerCase('tr-TR')
    .replace(/\*\*[^*:\n]{1,36}:\*\*/g, ' ')
    .replace(/[*_`~"'.,!?;:()\[\]{}…—–-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function getTokens(text) {
  return normalizeTr(text).split(' ').filter(w => w.length > 1);
}

function getNgrams(tokens, n) {
  const set = new Set();
  if (tokens.length < n) {
    if (tokens.length) set.add(tokens.join(' '));
    return set;
  }
  for (let i = 0; i <= tokens.length - n; i++) {
    set.add(tokens.slice(i, i + n).join(' '));
  }
  return set;
}

function jaccard(setA, setB) {
  if (!setA.size || !setB.size) return 0;
  let inter = 0;
  for (const item of setA) {
    if (setB.has(item)) inter++;
  }
  const union = setA.size + setB.size - inter;
  return union > 0 ? inter / union : 0;
}

function extractLeadingAction(text) {
  const m = String(text || '').trim().match(/^\*([^*]{3,90})\*/);
  return m ? normalizeTr(m[1]) : '';
}

function splitSentences(text) {
  return String(text || '')
    .split(/[.!?\n]+/)
    .map(s => normalizeTr(s))
    .filter(s => s.length >= 20);
}

function analyzeRepetition(candidate, recentReplies, avoidText) {
  const candNorm = normalizeTr(candidate);
  const candTokens = getTokens(candidate);
  const candBigrams = getNgrams(candTokens, 2);
  const candTrigrams = getNgrams(candTokens, 3);
  const candOpening = candTokens.slice(0, 4).join(' ');
  const candAction = extractLeadingAction(candidate);
  const candSentences = splitSentences(candidate);

  const refs = [...(recentReplies || []).slice(-6)];
  if (avoidText && String(avoidText).trim()) refs.push(String(avoidText).trim());

  let maxScore = 0;
  const reasons = [];

  for (let i = 0; i < refs.length; i++) {
    const ref = refs[i];
    const refNorm = normalizeTr(ref);
    if (!refNorm) continue;

    if (candNorm === refNorm) {
      return { repetitive: true, score: 1, reasons: ['birebir aynı yanıt'] };
    }

    const refTokens = getTokens(ref);
    const biSim = jaccard(candBigrams, getNgrams(refTokens, 2));
    const triSim = jaccard(candTrigrams, getNgrams(refTokens, 3));
    const score = Math.max(biSim, triSim * 1.15);
    if (score > maxScore) maxScore = score;

    if (biSim >= 0.36 || triSim >= 0.25) {
      reasons.push(`önceki yanıtla yüksek kelime tekrarı (${Math.round(score * 100)}%)`);
    }

    // Check opening phrase repeat against last 3 replies or avoidText
    const isRecentOrAvoid = i >= refs.length - 3;
    const refOpening = refTokens.slice(0, 4).join(' ');
    if (isRecentOrAvoid && candOpening.length >= 10 && refOpening && candOpening === refOpening) {
      maxScore = Math.max(maxScore, 0.72);
      reasons.push(`aynı başlangıç ("${candOpening}")`);
    }

    // Check leading *action* repeat
    const refAction = extractLeadingAction(ref);
    if (candAction && refAction) {
      const actSim = jaccard(getNgrams(candAction.split(' '), 2), getNgrams(refAction.split(' '), 2));
      if (actSim >= 0.45) {
        maxScore = Math.max(maxScore, 0.68);
        reasons.push(`tekrar eden aksiyon ("*${candAction.slice(0, 35)}*")`);
      }
    }

    // Check duplicated sentence inside reply
    const refSentences = splitSentences(ref);
    for (const cs of candSentences) {
      const csSet = new Set(cs.split(' '));
      for (const rs of refSentences) {
        if (jaccard(csSet, new Set(rs.split(' '))) >= 0.65) {
          maxScore = Math.max(maxScore, 0.75);
          reasons.push('önceki bir cümle tekrarlandı');
          break;
        }
      }
    }
  }

  // Check overused cliché phrases if any appeared in recent 3 replies
  const recentJoined = (recentReplies || []).slice(-3).map(normalizeTr).join(' | ');
  for (const cliché of CLICHE_PATTERNS) {
    if (candNorm.includes(cliché) && recentJoined.includes(cliché)) {
      maxScore = Math.max(maxScore, 0.65);
      reasons.push(`klişe tekrarı ("${cliché}")`);
    }
  }

  return {
    repetitive: reasons.length > 0 || maxScore >= 0.42,
    score: maxScore,
    reasons: Array.from(new Set(reasons)).slice(0, 3)
  };
}

function scoreModelName(name) {
  const n = name.toLowerCase();
  let score = 0;
  // Extract major.minor version if present (e.g. gemini-3.8-flash -> 3.8, gemini-2.5-flash -> 2.5)
  const vm = n.match(/gemini-(\d+)(?:\.(\d+))?/);
  if (vm) {
    const major = parseInt(vm[1], 10) || 0;
    const minor = parseInt(vm[2] || '0', 10) || 0;
    score += major * 100 + minor * 10;
  }
  if (n.includes('flash')) score += 60;
  if (n.includes('flash-lite')) score -= 5; // prefer standard flash over lite slightly, still keep lite high
  if (n.includes('pro')) score += 20;
  if (n.includes('latest')) score += 15;
  if (n.includes('preview') || n.includes('exp')) score -= 12;
  if (n.includes('thinking')) score -= 35;
  return score;
}

async function getCandidateModels(apiKey, requestedModel) {
  const now = Date.now();
  const isAvailable = (m) => {
    const badUntil = AI_STATE.badModels.get(m) || 0;
    const coolUntil = AI_STATE.cooldownModels.get(m) || 0;
    return badUntil <= now && coolUntil <= now;
  };

  // Refresh live model list every 10 minutes
  if (!AI_STATE.discoveredModels.length || now - AI_STATE.discoveredAt > 600000) {
    try {
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), 7000);
      const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models', {
        headers: { 'x-goog-api-key': apiKey },
        signal: controller.signal
      });
      clearTimeout(t);
      if (r.ok) {
        const data = await r.json().catch(() => ({}));
        const filtered = (data?.models || [])
          .filter(m => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
          .map(m => String(m.name || '').replace(/^models\//, ''))
          .filter(name =>
            /^gemini-/i.test(name) &&
            !/^gemini-(1\.|2\.0)/i.test(name) &&
            !/(embedding|tts|image|audio|vision|aqa|robotics|computer-use|deep-research)/i.test(name)
          );
        filtered.sort((a, b) => scoreModelName(b) - scoreModelName(a));
        if (filtered.length) {
          AI_STATE.discoveredModels = filtered.slice(0, 8);
          AI_STATE.discoveredAt = now;
        }
      }
    } catch (e) {
      console.error('[PolyVibe AI] Model keşif uyarısı:', e?.message || e);
    }
  }

  const ordered = [];
  const pushUnique = (m) => {
    if (!m || ordered.includes(m)) return;
    ordered.push(m);
  };

  if (requestedModel && !/^gemini-(1\.|2\.0)/i.test(requestedModel)) pushUnique(requestedModel);
  if (AI_STATE.activeModel) pushUnique(AI_STATE.activeModel);
  for (const m of AI_STATE.discoveredModels) pushUnique(m);

  // Safe fallbacks if discovery failed
  for (const fallback of ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-3.0-flash', 'gemini-3.8-flash']) {
    pushUnique(fallback);
  }

  const ready = ordered.filter(isAvailable);
  // If all models are on short cooldown, allow cooldown models back (still skip known-bad 404s)
  if (!ready.length) {
    return ordered.filter(m => (AI_STATE.badModels.get(m) || 0) <= now);
  }
  return ready;
}

function buildStructuredPrompt(payload) {
  const char = payload.character || {};
  const story = payload.story || {};
  const persona = payload.persona || {};
  const memories = Array.isArray(payload.memories) ? payload.memories.filter(Boolean) : [];
  const mode = payload.mode || 'standard';
  const candidAI = payload.candidAI !== false;
  const isContinue = Boolean(payload.isContinue);
  const forcedSpeaker = payload.forcedSpeaker || null;
  const rawHistory = Array.isArray(payload.history) ? payload.history : [];

  const userName = (persona.name || 'Gezgin').trim() || 'Gezgin';
  const userBio = (persona.bio || '').trim();
  const cast = Array.isArray(story.cast)
    ? story.cast.filter(c => c && ((c.name || '').trim() || (c.personality || '').trim()))
    : [];

  const applyUser = (txt) => String(txt || '').replace(/\{\{\s*user\s*\}\}/gi, userName);

  const modeRule = mode === 'standard'
    ? 'Doğal, akıcı ve gerçekçi günlük Türkçe diyalog kur (1-3 cümle). Gereksiz uzun betimleme yapma.'
    : mode === 'immersive'
    ? 'Kısa jest ve sahne hareketlerini *yıldız içinde* vererek canlı rol yap (2-4 cümle). Her turda farklı fiziksel hareket ve ortam detayı kullan.'
    : 'Atmosferik, duygu ve gerilim yüklü ama akıcı bir sahne anlatımı yap (3-5 cümle).';

  const toneRule = candidAI
    ? 'Açık sözlü, gerçekçi, zeki ve dobra ol. Yapay asistan kibarlığı veya basmakalıp dolgu cümleleri kullanma; karakterin gerçek duygusunu, mizahını, sitemini veya çekiciliğini doğrudan hissettir.'
    : 'Karakterin doğal kişiliğine sadık kal, samimi ve klişesiz konuş.';

  const turnCount = rawHistory.filter(m => !m.isScene && !m.isError && m.text).length;
  const beat = NARRATIVE_BEATS[turnCount % NARRATIVE_BEATS.length];

  let castBlock = '';
  if (cast.length > 0) {
    const castLines = cast.map((ec, i) => {
      const nm = (ec.name || `Karakter ${i + 2}`).trim();
      const role = ec.role ? ` (${ec.role})` : '';
      return `- ${nm}${role}: ${ec.personality || 'Sahnede aktif karakter'}`;
    }).join('\n');

    if (forcedSpeaker && forcedSpeaker !== '__ALL__') {
      castBlock = `SAHNEDEKİ DİĞER KARAKTERLER:\n${castLines}\nBu turda özellikle **${forcedSpeaker}:** ön planda konuşsun (satırı "**${forcedSpeaker}:** " ile başlat).`;
    } else {
      castBlock = `SAHNEDEKİ DİĞER KARAKTERLER:\n${castLines}\nBirden fazla karakter aktif olabilir. Her konuşmacıyı yeni satırda "**Adı:** " etiketiyle başlat.`;
    }
  }

  const systemInstruction = [
    `Sen "${char.name || 'Karakter'}" karakterini (ve varsa sahnedeki diğer karakterleri) Türkçe olarak canlandırıyorsun.`,
    char.tagline ? `Kısa Tanım: ${char.tagline}` : '',
    char.personality ? `Kişilik: ${char.personality}` : '',
    story.plot ? `HİKAYE / SENARYO:\n${story.plot}` : '',
    castBlock,
    `Karşındaki kişinin adı: ${userName}.${userBio ? ` Hakkında: ${userBio}` : ''}`,
    memories.length ? `KALICI HAFIZA (asla unutma):\n- ${memories.join('\n- ')}` : '',
    `MOD VE ÜSLUP:\n- ${modeRule}\n- ${toneRule}\n- ${beat}`,
    'DOĞALLIK KURALLARI:\n- Kullanıcının son mesajındaki konuya doğrudan yanıt ver ve konuşmayı yeni bir detay, duygu veya soruyla ileri taşı.\n- Her mesajda kullanıcının adını tekrarlama.\n- Aynı jesti, aynı cümle başlangıcını veya klişe tepkileri üst üste kullanma.\n- Kullanıcının yerine konuşma ve yapay zeka olduğunu asla söyleme.'
  ].filter(Boolean).join('\n\n');

  // Clean & normalize conversation history
  const cleaned = rawHistory
    .filter(m => !m.isScene && !m.isError && m.text && String(m.text).trim())
    .slice(-24)
    .map(m => ({
      role: m.role === 'user' ? 'user' : 'model',
      text: applyUser(String(m.text).trim())
    }));

  const recentModelReplies = cleaned.filter(m => m.role === 'model').map(m => m.text).slice(-6);

  const merged = [];
  for (const item of cleaned) {
    if (merged.length && merged[merged.length - 1].role === item.role) {
      merged[merged.length - 1].text += '\n' + item.text;
    } else {
      merged.push({ ...item });
    }
  }

  if (!merged.length || merged[0].role !== 'user') {
    merged.unshift({ role: 'user', text: '(Sohbet başlıyor.)' });
  }

  if (isContinue || merged[merged.length - 1].role !== 'user') {
    const cue = forcedSpeaker && forcedSpeaker !== '__ALL__'
      ? `(Şimdi sahnede özellikle ${forcedSpeaker} konuşsun; taze ve doğal bir tepki ver.)`
      : CONTINUE_CUES[turnCount % CONTINUE_CUES.length];
    if (merged[merged.length - 1].role === 'user') {
      merged[merged.length - 1].text += '\n' + cue;
    } else {
      merged.push({ role: 'user', text: cue });
    }
  }

  const contents = merged.map(m => ({ role: m.role, parts: [{ text: m.text }] }));
  return { systemInstruction, contents, recentModelReplies };
}

async function callGeminiOnce(modelName, apiKey, systemInstruction, contents, opts = {}) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:generateContent`;

  const makeBody = (minimal) => {
    const generationConfig = {
      temperature: opts.temperature ?? 0.98,
      topP: opts.topP ?? 0.95,
      topK: 48,
      maxOutputTokens: opts.maxOutputTokens ?? 900
    };
    if (!minimal && modelName.includes('2.5')) {
      generationConfig.thinkingConfig = { thinkingBudget: 0 };
    }
    const body = {
      systemInstruction: systemInstruction ? { parts: [{ text: String(systemInstruction) }] } : undefined,
      contents,
      generationConfig
    };
    if (!minimal) {
      body.safetySettings = SAFETY_SETTINGS;
    }
    return body;
  };

  for (const minimal of [false, true]) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 14000);
    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey
        },
        body: JSON.stringify(makeBody(minimal)),
        signal: controller.signal
      });
      const data = await r.json().catch(() => ({}));
      clearTimeout(timer);

      if (!r.ok) {
        const errMsg = data?.error?.message || `HTTP ${r.status}`;
        // If HTTP 400 happened with extra config fields, retry once cleanly with minimal config
        if (r.status === 400 && !minimal && /thinking|safety|unknown|invalid|field|config/i.test(errMsg)) {
          continue;
        }
        return { ok: false, status: r.status, error: errMsg };
      }

      const text = (data?.candidates?.[0]?.content?.parts || [])
        .filter(p => typeof p?.text === 'string' && !p.thought)
        .map(p => p.text)
        .join('')
        .trim();

      if (text) return { ok: true, text };
      const reason = data?.candidates?.[0]?.finishReason || data?.promptFeedback?.blockReason || 'Boş yanıt';
      return { ok: false, status: 502, error: `Boş yanıt (${reason})` };
    } catch (err) {
      clearTimeout(timer);
      return {
        ok: false,
        status: 504,
        error: err?.name === 'AbortError' ? 'Zaman aşımı' : (err?.message || 'Bağlantı hatası')
      };
    }
  }
  return { ok: false, status: 502, error: 'Model yanıt vermedi' };
}

async function generateWithFallback(apiKey, requestedModel, systemInstruction, contents, opts = {}) {
  const models = await getCandidateModels(apiKey, requestedModel);
  const errors = [];
  let rateLimited = false;

  for (const m of models) {
    const out = await callGeminiOnce(m, apiKey, systemInstruction, contents, opts);
    if (out.ok) {
      AI_STATE.activeModel = m;
      return { ok: true, text: out.text, model: m };
    }

    errors.push(`${m}: ${out.error}`);
    console.error('[PolyVibe AI]', m, out.status, out.error);

    if (out.status === 404 || /no longer available|not found|deprecated|unsupported/i.test(out.error)) {
      AI_STATE.badModels.set(m, Date.now() + 600000);
      if (AI_STATE.activeModel === m) AI_STATE.activeModel = '';
    } else if (out.status === 429) {
      rateLimited = true;
      AI_STATE.cooldownModels.set(m, Date.now() + 20000);
      if (AI_STATE.activeModel === m) AI_STATE.activeModel = '';
    } else if (out.status === 401 || out.status === 403) {
      // Auth/key error won't be fixed by trying other models
      return { ok: false, status: out.status, error: `API Anahtarı Hatası: ${out.error}` };
    }
  }

  if (rateLimited) {
    return {
      ok: false,
      status: 429,
      error: 'API hız sınırına takıldı (429). 10 saniye bekleyip tekrar dene.'
    };
  }

  return {
    ok: false,
    status: 502,
    error: errors[0] || 'Gemini yanıt vermedi'
  };
}

// ==================== ROUTES ====================
app.get('/api/ai-status', async (req, res) => {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    return res.json({ ok: false, hasKey: false, activeModel: '', discoveredModels: [] });
  }
  const models = await getCandidateModels(apiKey, '');
  res.json({
    ok: true,
    hasKey: true,
    activeModel: AI_STATE.activeModel || models[0] || '',
    discoveredModels: models
  });
});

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
  const pubChar = { ...char, isPublic: true, updatedAt: char.updatedAt || Date.now() };
  room.communityChars = [pubChar, ...room.communityChars.filter(c => c.id !== pubChar.id)].slice(0, 200);
  saveStore(store);
  broadcastRoom(key, { type: 'char_publish', char: pubChar });
  res.json({ ok: true, id: pubChar.id });
});

app.delete('/api/characters/:id', (req, res) => {
  const charId = String(req.params.id || '').trim();
  if (!charId) return res.status(400).json({ error: 'Geçersiz karakter ID' });
  const store = loadStore();
  const { key, room } = getRoom(store, req.query.room);
  const before = room.communityChars.length;
  room.communityChars = room.communityChars.filter(c => c.id !== charId);
  if (room.communityChars.length !== before) {
    saveStore(store);
    broadcastRoom(key, { type: 'char_delete', id: charId });
  }
  res.json({ ok: true, id: charId });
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
    const apiKey = (process.env.GEMINI_API_KEY || '').trim();
    if (!apiKey) {
      return res.status(503).json({ error: 'GEMINI_API_KEY tanımlı değil' });
    }

    const body = req.body || {};
    const requestedModel = body.model || '';
    const avoidText = body.avoidText || '';

    let systemInstruction = '';
    let contents = [];
    let recentModelReplies = [];
    let checkRepetition = true;

    if (body.character) {
      const built = buildStructuredPrompt(body);
      systemInstruction = built.systemInstruction;
      contents = built.contents;
      recentModelReplies = built.recentModelReplies;
    } else {
      systemInstruction = body.systemInstruction ? String(body.systemInstruction) : '';
      contents = Array.isArray(body.contents) ? body.contents : [];
      recentModelReplies = contents
        .filter(c => c.role === 'model' && c.parts?.[0]?.text)
        .map(c => c.parts[0].text)
        .slice(-6);
      checkRepetition = body.skipRepetitionCheck !== true;
    }

    // Attempt 1
    const first = await generateWithFallback(apiKey, requestedModel, systemInstruction, contents, {
      temperature: avoidText ? 1.08 : 0.96,
      maxOutputTokens: body.maxOutputTokens || 900
    });

    if (!first.ok) {
      return res.status(first.status || 502).json({ error: first.error });
    }

    if (!checkRepetition || (!recentModelReplies.length && !avoidText)) {
      return res.json({ text: first.text, model: first.model, retried: false });
    }

    // Anti-repetition inspection
    const check1 = analyzeRepetition(first.text, recentModelReplies, avoidText);
    if (!check1.repetitive) {
      return res.json({ text: first.text, model: first.model, retried: false });
    }

    console.log('[PolyVibe AI] Tekrar yakalandı, yeniden üretiliyor:', check1.reasons.join('; '));

    // Attempt 2: Fresh rewrite with higher temperature & targeted anti-repeat cue
    const retryContents = contents.map(c => ({ role: c.role, parts: c.parts.map(p => ({ ...p })) }));
    const rejectedPreview = first.text.slice(0, 120).replace(/\s+/g, ' ');
    const antiRepeatNote = `\n\n[YÖNETMEN NOTU — TEKRARI KIR: Az önceki denemen önceki mesajlara çok benzedi (${check1.reasons.join(', ')}; kaçınılacak taslak: "${rejectedPreview}..."). Bu ifadeleri ve cümle açılışını kesinlikle kullanma. Tamamen farklı bir tepki, duygu veya sürpriz bir hamleyle yepyeni bir yanıt yaz.]`;

    const lastIdx = retryContents.length - 1;
    if (lastIdx >= 0 && retryContents[lastIdx].role === 'user') {
      retryContents[lastIdx].parts[0].text += antiRepeatNote;
    } else {
      retryContents.push({ role: 'user', parts: [{ text: antiRepeatNote.trim() }] });
    }

    const second = await generateWithFallback(apiKey, first.model, systemInstruction, retryContents, {
      temperature: 1.15,
      topP: 0.97,
      maxOutputTokens: body.maxOutputTokens || 900
    });

    if (second.ok) {
      const check2 = analyzeRepetition(second.text, recentModelReplies, avoidText);
      if (check2.score <= check1.score) {
        return res.json({ text: second.text, model: second.model, retried: true });
      }
    }

    return res.json({ text: first.text, model: first.model, retried: false });
  } catch (err) {
    console.error('[PolyVibe /api/chat] Kritik hata:', err);
    return res.status(500).json({ error: err?.message || 'Sunucu hatası' });
  }
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`PolyVibe sunucusu: http://localhost:${PORT} | Veri dosyası: ${DATA_FILE}`);
});
