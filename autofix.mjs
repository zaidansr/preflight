/**
 * Multimodal AI Bug Patcher (zero external deps — native fetch)
 * Auto-detects provider from the API key:
 *   - sk-ant-... -> Anthropic Claude Sonnet (vision + code)
 *   - sk-...     -> OpenAI GPT-4o-mini (vision + code)
 *   - otherwise  -> Google Gemini 2.5 Flash (vision + code)
 */

export async function generateAIPatches({ bugs = [], files = [], llmKey = '' }) {
  const key = (
    llmKey ||
    process.env.ANTHROPIC_API_KEY ||
    process.env.OPENAI_API_KEY ||
    process.env.GEMINI_API_KEY ||
    ''
  ).trim();

  if (!key) {
    throw new Error('Add an AI API key (Gemini, OpenAI, or Anthropic) in Settings to auto-fix repositories.');
  }

  // Up to 2 captured failure screenshots so the AI can visually see the bugs
  const screenshots = bugs
    .map((b) => b.screenshot)
    .filter((s) => typeof s === 'string' && s.length > 100)
    .slice(0, 2);

  const bugReport = bugs.slice(0, 12).map((b) => ({
    category: b.category || 'bug',
    workflow: b.workflow || b.workflowName || 'Workflow',
    persona: b.persona || 'User',
    error: b.error,
    steps: Array.isArray(b.steps) ? b.steps.slice(0, 8) : [],
  }));

  const fileBundle = files
    .map((f) => `--- FILE: ${f.path} ---\n${f.content.slice(0, 12000)}`)
    .join('\n\n');

  const prompt = [
    'You are an autonomous QA & software engineer fixing bugs caught by a live 9-browser test swarm.',
    'Inspect the captured bugs, reproduction steps, screenshots (if attached), and source files below.',
    'Return ONLY valid JSON with this exact shape:',
    '{ "summary": "concise 1-line summary of fixes", "edits": [ { "file": "relative/path", "find": "exact substring to replace", "replace": "fixed replacement", "reason": "why this fixes the bug" } ] }',
    'Rules:',
    '- Each "find" MUST match an exact substring in that file.',
    '- Keep edits minimal, safe, and directly targeted at the captured errors (including atomic locks for race conditions).',
    '- Return raw JSON only (no markdown fences).',
    '',
    'CAPTURED BUGS:',
    JSON.stringify(bugReport, null, 2),
    '',
    'SOURCE FILES:',
    fileBundle,
  ].join('\n');

  let rawText = '';
  let provider = 'gemini';

  if (key.startsWith('sk-ant-')) {
    provider = 'anthropic';
    const content = [{ type: 'text', text: prompt }];
    for (const b64 of screenshots) {
      content.push({
        type: 'image',
        source: { type: 'base64', media_type: 'image/jpeg', data: b64 },
      });
    }
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-20250514',
        max_tokens: 4096,
        temperature: 0.1,
        messages: [{ role: 'user', content }],
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error?.message || `Anthropic HTTP ${res.status}`);
    rawText = data.content?.find((c) => c.type === 'text')?.text || '';
  } else if (key.startsWith('sk-')) {
    provider = 'openai';
    const content = [{ type: 'text', text: prompt }];
    for (const b64 of screenshots) {
      content.push({
        type: 'image_url',
        image_url: { url: `data:image/jpeg;base64,${b64}`, detail: 'low' },
      });
    }
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        temperature: 0.1,
        response_format: { type: 'json_object' },
        messages: [{ role: 'user', content }],
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error?.message || `OpenAI HTTP ${res.status}`);
    rawText = data.choices?.[0]?.message?.content || '';
  } else {
    provider = 'gemini';
    const parts = [{ text: prompt }];
    for (const b64 of screenshots) {
      parts.push({ inline_data: { mime_type: 'image/jpeg', data: b64 } });
    }
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(key)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts }],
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
