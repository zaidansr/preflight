/**
 * AI Patch Generator (zero external deps — uses native fetch)
 * Priority:
 *   1. Nosana GPU Endpoint (nosanaUrl / NOSANA_API_URL) — OpenAI-compatible vLLM / Ollama on Nosana
 *   2. OpenAI (OPENAI_API_KEY, key starts with sk-)
 *   3. Gemini (GEMINI_API_KEY)
 */

export async function generateAIPatches({ bugs, files, llmKey = '', nosanaUrl = '', nosanaModel = '' }) {
  const endpoint = (nosanaUrl || process.env.NOSANA_API_URL || '').trim().replace(/\/+$/, '');
  const key = (llmKey || process.env.GEMINI_API_KEY || process.env.OPENAI_API_KEY || '').trim();

  if (!endpoint && !key) {
    throw new Error('Provide a Nosana GPU URL (NOSANA_API_URL) or a GEMINI_API_KEY / OPENAI_API_KEY to auto-fix external Daytona repos.');
  }

  const fileBundle = files
    .map((f) => `--- FILE: ${f.path} ---\n${f.content.slice(0, 12000)}`)
    .join('\n\n');

  const prompt = [
    'You are an autonomous QA & software engineer fixing bugs caught by a live browser swarm.',
    'Analyze the captured bugs and source files below, then return ONLY valid JSON with this exact shape:',
    '{ "summary": "short 1-line summary", "edits": [ { "file": "relative/path", "find": "exact substring to replace", "replace": "fixed replacement", "reason": "why this fixes the bug" } ] }',
    'Rules:',
    '- Each "find" MUST match an exact substring in that file.',
    '- Keep edits minimal, safe, and directly targeted at the captured errors.',
    '- Return raw JSON only (no markdown fences).',
    '',
    'CAPTURED BUGS:',
    JSON.stringify(bugs.slice(0, 12), null, 2),
    '',
    'SOURCE FILES:',
    fileBundle,
  ].join('\n');

  let rawText = '';
  let provider = 'gemini';

  if (endpoint) {
    // Nosana decentralized GPU (vLLM / Ollama OpenAI-compatible endpoint)
    provider = 'nosana';
    const chatUrl = endpoint.endsWith('/chat/completions')
      ? endpoint
      : `${endpoint.endsWith('/v1') ? endpoint : endpoint + '/v1'}/chat/completions`;
    const model = (nosanaModel || process.env.NOSANA_MODEL || 'Qwen/Qwen2.5-Coder-7B-Instruct').trim();
    const headers = { 'Content-Type': 'application/json' };
    if (key) headers.Authorization = `Bearer ${key}`;

    const res = await fetch(chatUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        temperature: 0.1,
        messages: [{ role: 'user', content: prompt }],
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error?.message || `Nosana GPU HTTP ${res.status}`);
    rawText = data.choices?.[0]?.message?.content || '';
  } else if (key.startsWith('sk-')) {
    provider = 'openai';
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        temperature: 0.1,
        response_format: { type: 'json_object' },
        messages: [{ role: 'user', content: prompt }],
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error?.message || `OpenAI HTTP ${res.status}`);
    rawText = data.choices?.[0]?.message?.content || '';
  } else {
    provider = 'gemini';
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(key)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.1, responseMimeType: 'application/json' },
        }),
      }
    );
    const data = await res.json();
    if (!res.ok) throw new Error(data.error?.message || `Gemini HTTP ${res.status}`);
    rawText = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
  }

  const cleaned = rawText.trim().replace(/^```json\s*/i, '').replace(/```$/, '').trim();
  const parsed = JSON.parse(cleaned);
  return {
    provider,
    summary: parsed.summary || 'Applied AI-generated bug fixes',
    edits: Array.isArray(parsed.edits) ? parsed.edits : [],
  };
}
