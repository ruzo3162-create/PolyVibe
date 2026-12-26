app.post('/api/chat', async (req, res) => {
  try {
    const { systemInstruction, contents, model } = req.body || {};
    const apiKey = process.env.GEMINI_API_KEY || '';
    if (!apiKey) {
      return res.status(503).json({ error: 'GEMINI_API_KEY tanımlı değil' });
    }

    const models = [
      model,
      'gemini-2.5-flash',
      'gemini-2.0-flash'
    ].filter(Boolean);

    let lastErr = 'Gemini yanıt vermedi';
    for (const m of models) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(m)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: systemInstruction ? { parts: [{ text: String(systemInstruction) }] } : undefined,
          contents: Array.isArray(contents) ? contents : [],
          generationConfig: {
            temperature: 0.92,
            topP: 0.95,
            maxOutputTokens: 900
          }
        })
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) {
        lastErr = data?.error?.message || `HTTP ${r.status}`;
        continue;
      }
      const text = (data?.candidates?.[0]?.content?.parts || [])
        .filter(p => typeof p?.text === 'string' && !p.thought)
        .map(p => p.text)
        .join('')
        .trim();
      if (text) return res.json({ text });
    }

    return res.status(502).json({ error: lastErr });
  } catch (err) {
    return res.status(500).json({ error: err?.message || 'Sunucu hatası' });
  }
});
