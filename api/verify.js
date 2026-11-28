// Vercel serverless function. Keys live in env vars only: TAVILY_API_KEY, GEMINI_API_KEY (optional GEMINI_MODEL)
const MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
const MED = /\b(medicine|medication|drug|dose|dosage|tablet|pill|antibiotic|prescription|diagnos\w*|treatment|cure|cancer|vaccine|symptom\w*|therapy)\b|دواء|أدوية|جرعة|علاج|حبوب|مضاد حيوي|تشخيص|سرطان|لقاح|أعراض/i;
const S = (type, extra = {}) => ({ type, ...extra });

const MODELS = [...new Set([MODEL, 'gemini-3.5-flash', 'gemini-3.5-flash-lite'])];
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function gemini(prompt, schema) {
  const errs = [];
  for (const m of MODELS) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.1, responseMimeType: 'application/json', responseSchema: schema },
        }),
      });
      if (r.ok) {
        const d = await r.json();
        const t = d?.candidates?.[0]?.content?.parts?.map(p => p.text).join('') || '';
        return JSON.parse(t.replace(/```json|```/g, '').trim());
      }
      let msg = '';
      try { msg = ((await r.json()).error?.message || '').slice(0, 140); } catch {}
      errs.push(`${m}: ${r.status} ${msg}`);
      if (![429, 500, 503].includes(r.status)) break; // 404/400/403: try next model
      await sleep(1200); // overloaded: retry once, then next model
    }
  }
  throw new Error('Gemini failed. ' + errs.join(' | '));
}

async function tavily(query) {
  const r = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.TAVILY_API_KEY },
    body: JSON.stringify({ query, search_depth: 'advanced', max_results: 6, chunks_per_source: 3, include_answer: false }),
  });
  if (!r.ok) throw new Error('Tavily API error ' + r.status);
  return (await r.json()).results || [];
}

const tier = h =>
  /\.gov(\.|$)|\.gob\.|who\.int|europa\.eu|\.mil$|nasa\.gov|nih\.gov|cdc\.gov/.test(h) ? ['Official', 0]
  : /\.edu(\.|$)|\.ac\.|nature\.com|science\.org|sciencedirect|pubmed|springer|thelancet|nejm|cell\.com|\.int$/.test(h) ? ['Academic / Research', 1]
  : /snopes|politifact|factcheck|fullfact|reuters\.com|apnews|afp\.com|misbar|fatabyyano/.test(h) ? ['Fact-checker / Wire', 2]
  : /bbc\.|nytimes|theguardian|washingtonpost|aljazeera|britannica|scientificamerican|nationalgeographic/.test(h) ? ['Reputable media', 3]
  : /wikipedia\.org/.test(h) ? ['Wikipedia (supplementary)', 5]
  : ['Other', 4];

const host = u => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
const norm = s => (s || '').replace(/\s+/g, ' ').trim().toLowerCase();

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'GET') { // diagnostic: open /api/verify in the browser to list usable models
    try {
      const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', { headers: { 'x-goog-api-key': process.env.GEMINI_API_KEY || '' } });
      const d = await r.json();
      return res.json({ status: r.status, configured_model: MODEL, keys_set: { gemini: !!process.env.GEMINI_API_KEY, tavily: !!process.env.TAVILY_API_KEY },
        usable: (d.models || []).filter(m => (m.supportedGenerationMethods || []).includes('generateContent') && /flash/.test(m.name)).map(m => m.name.replace('models/', '')), error: d.error?.message });
    } catch (e) { return res.json({ error: e.message }); }
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST.' });
  if (!process.env.GEMINI_API_KEY || !process.env.TAVILY_API_KEY)
    return res.status(503).json({ code: 'NO_KEYS', error: 'Server is not configured. Set GEMINI_API_KEY and TAVILY_API_KEY as environment variables. No verification was performed.' });

  const text = String((req.body && req.body.text) || '').trim().slice(0, 1500);
  if (text.length < 8) return res.status(400).json({ error: 'Please paste a longer statement (at least a few words).' });

  try {
    // 1) Extract claims + search queries
    const plan = await gemini(
      `Extract the factual claims from the text below. Do not judge whether they are true.\nText: """${text}"""\n` +
      `Return: main_claim (one self-contained, searchable sentence, same language as the text), sub_claims (separate checkable factual statements, max 4), ` +
      `queries (2-3 web search queries in English, specific to the claim; include one with "fact check" or "debunked/myth" wording), is_medical (boolean).`,
      S('OBJECT', { properties: { main_claim: S('STRING'), sub_claims: S('ARRAY', { items: S('STRING') }), queries: S('ARRAY', { items: S('STRING') }), is_medical: S('BOOLEAN') }, required: ['main_claim', 'sub_claims', 'queries', 'is_medical'] })
    );
    const medical = !!plan.is_medical || MED.test(text);

    // 2) Retrieve real sources
    const batches = await Promise.all((plan.queries || []).slice(0, 3).map(q => tavily(q).catch(() => [])));
    const seen = new Set();
    let found = batches.flat().filter(x => x.url && x.content && !seen.has(x.url) && seen.add(x.url));
    found = found.map(x => ({ ...x, host: host(x.url), tier: tier(host(x.url)) })).sort((a, b) => a.tier[1] - b.tier[1] || (b.score || 0) - (a.score || 0)).slice(0, 8);

    const base = { claim: text, main_claim: plan.main_claim, medical, searched_queries: plan.queries };
    if (!found.length)
      return res.json({ ...base, verdict: 'UNCERTAIN', confidence: 'LOW', explanation: 'No relevant sources were retrieved, so this claim cannot be confirmed or refuted. This is not evidence that it is false.', why: 'Absence of sources is treated as insufficient evidence, never as FALSE.', sub_claims: [], sources: [] });

    // 3) Evaluate the retrieved evidence only
    const ev = found.map((x, i) => `[${i}] ${x.host} (${x.tier[0]}) | ${x.title}${x.published_date ? ' | ' + x.published_date : ''}\n${x.content}`).join('\n\n');
    const out = await gemini(
      `You are a careful fact-checker. Judge the CLAIM using ONLY the numbered EVIDENCE below, not your own memory. Reply in the same language as the claim.\n` +
      `CLAIM: ${plan.main_claim}\nSUB-CLAIMS: ${JSON.stringify(plan.sub_claims)}\n\nEVIDENCE:\n${ev}\n\n` +
      `Rules: TRUE only if reliable evidence supports the claim; FALSE only if reliable evidence contradicts it; UNCERTAIN if evidence is insufficient, conflicting, outdated, off-topic, or the claim is absolute/exaggerated without strong support. ` +
      `Never use FALSE merely because evidence is missing; never use TRUE because a single weak page mentions it. Prefer official, academic, fact-checker and reputable sources; Wikipedia alone is not enough. ` +
      `For each USED source give its index, relationship (SUPPORTS, CONTRADICTS or CONTEXT) and an excerpt copied VERBATIM (max 250 chars) from that source's text. ` +
      `explanation: 1-2 plain sentences. why: how the evidence supports/contradicts. confidence: HIGH only if multiple reliable sources agree. sub_claims: verdict for each.`,
      S('OBJECT', { properties: {
        verdict: S('STRING', { enum: ['TRUE', 'FALSE', 'UNCERTAIN'] }), confidence: S('STRING', { enum: ['HIGH', 'MEDIUM', 'LOW'] }),
        explanation: S('STRING'), why: S('STRING'),
        sub_claims: S('ARRAY', { items: S('OBJECT', { properties: { claim: S('STRING'), verdict: S('STRING', { enum: ['TRUE', 'FALSE', 'UNCERTAIN'] }) }, required: ['claim', 'verdict'] }) }),
        sources: S('ARRAY', { items: S('OBJECT', { properties: { index: S('INTEGER'), relationship: S('STRING', { enum: ['SUPPORTS', 'CONTRADICTS', 'CONTEXT'] }), excerpt: S('STRING') }, required: ['index', 'relationship', 'excerpt'] }) }),
      }, required: ['verdict', 'confidence', 'explanation', 'why', 'sources'] })
    );

    // 4) Validate: only real retrieved sources, verbatim excerpts, no unsupported TRUE/FALSE
    const used = new Set();
    const sources = (out.sources || []).filter(s => Number.isInteger(s.index) && found[s.index] && !used.has(s.index) && used.add(s.index)).map(s => {
      const f = found[s.index];
      const ok = s.excerpt && norm(f.content).includes(norm(s.excerpt));
      return { publisher: f.host, type: f.tier[0], title: f.title, url: f.url, date: f.published_date || null,
        excerpt: ok ? s.excerpt : f.content.replace(/\s+/g, ' ').slice(0, 280) + (f.content.length > 280 ? '…' : ''), relationship: s.relationship };
    });
    let { verdict, confidence } = out, note = '';
    if (!['TRUE', 'FALSE', 'UNCERTAIN'].includes(verdict)) verdict = 'UNCERTAIN';
    if (!['HIGH', 'MEDIUM', 'LOW'].includes(confidence)) confidence = 'LOW';
    const need = { TRUE: 'SUPPORTS', FALSE: 'CONTRADICTS' }[verdict];
    if (need && !sources.some(s => s.relationship === need)) { verdict = 'UNCERTAIN'; confidence = 'LOW'; note = ' (Downgraded: no retrieved source directly backed the verdict.)'; }
    if (verdict !== 'UNCERTAIN' && sources.length < 2 && confidence === 'HIGH') confidence = 'MEDIUM';
    if (verdict !== 'UNCERTAIN' && sources.every(s => s.type.startsWith('Wikipedia'))) { verdict = 'UNCERTAIN'; confidence = 'LOW'; note = ' (Downgraded: Wikipedia alone is not enough.)'; }
    if (!sources.length) sources.push(...found.slice(0, 3).map(f => ({ publisher: f.host, type: f.tier[0], title: f.title, url: f.url, date: f.published_date || null, excerpt: f.content.replace(/\s+/g, ' ').slice(0, 280), relationship: 'CONTEXT' })));

    res.json({ ...base, verdict, confidence, explanation: String(out.explanation || '') + note, why: String(out.why || ''), sub_claims: (out.sub_claims || []).slice(0, 4), sources });
  } catch (e) {
    res.status(502).json({ error: 'Verification failed: ' + e.message });
  }
}
