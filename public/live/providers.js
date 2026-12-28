// Multi-provider browser-native streaming AI client for tunl.ac/live
// Supports: Gemini, OpenAI, OpenRouter, Anthropic Claude (all verified browser CORS for https://tunl.ac)

export const PROVIDERS = {
  gemini: {
    id: 'gemini',
    name: 'Google Gemini',
    shortName: 'Gemini',
    defaultModel: 'gemini-flash-latest',
    models: ['gemini-flash-latest', 'gemini-pro-latest'],
    keyPlaceholder: 'AIza...',
    keyUrl: 'https://aistudio.google.com/apikey',
    keyHint: 'Free tier available at Google AI Studio',
  },
  openai: {
    id: 'openai',
    name: 'OpenAI',
    shortName: 'OpenAI',
    defaultModel: 'gpt-4.1-mini',
    models: ['gpt-4.1-mini', 'gpt-4o-mini', 'gpt-4.1', 'gpt-4o'],
    keyPlaceholder: 'sk-...',
    keyUrl: 'https://platform.openai.com/api-keys',
    keyHint: 'Works with GPT-4.1 / GPT-4o models',
  },
  openrouter: {
    id: 'openrouter',
    name: 'OpenRouter (Any Model)',
    shortName: 'OpenRouter',
    defaultModel: 'google/gemini-2.5-flash',
    models: [
      'google/gemini-2.5-flash',
      'anthropic/claude-sonnet-4',
      'openai/gpt-4.1-mini',
      'deepseek/deepseek-chat-v3-0324',
    ],
    keyPlaceholder: 'sk-or-v1-...',
    keyUrl: 'https://openrouter.ai/keys',
    keyHint: 'One key for Claude, Gemini, GPT, DeepSeek & free models',
  },
  anthropic: {
    id: 'anthropic',
    name: 'Anthropic Claude',
    shortName: 'Claude',
    defaultModel: 'claude-sonnet-4-20250514',
    models: ['claude-sonnet-4-20250514', 'claude-3-5-haiku-latest'],
    keyPlaceholder: 'sk-ant-...',
    keyUrl: 'https://console.anthropic.com/settings/keys',
    keyHint: 'Direct browser access via Anthropic API',
  },
};

const API_KEY_PATTERNS = [
  { provider: 'openrouter', re: /(?:^|[^A-Za-z0-9_-])(sk-or-(?:v1-)?[A-Za-z0-9_-]{24,})(?=$|[^A-Za-z0-9_-])/ },
  { provider: 'anthropic', re: /(?:^|[^A-Za-z0-9_-])(sk-ant-[A-Za-z0-9_-]{24,})(?=$|[^A-Za-z0-9_-])/ },
  { provider: 'gemini', re: /(?:^|[^A-Za-z0-9_-])(AIza[0-9A-Za-z_-]{30,})(?=$|[^A-Za-z0-9_-])/ },
  { provider: 'openai', re: /(?:^|[^A-Za-z0-9_-])(sk-(?:(?:proj|svcacct|admin|live|none)-[A-Za-z0-9_-]{30,}|[A-Za-z0-9]{32,}))(?=$|[^A-Za-z0-9_-])/ },
];

export function detectApiKey(raw) {
  const text = String(raw || '').trim();
  if (!text || text.length < 30) return null;
  for (const { provider, re } of API_KEY_PATTERNS) {
    const m = text.match(re);
    if (!m) continue;
    const key = m[1];
    // Require random-key entropy (digit or mixed case) to avoid matching lowercase slugs
    if (!/[0-9]/.test(key) && !(/[A-Z]/.test(key) && /[a-z]/.test(key))) continue;
    return { provider, apiKey: key };
  }
  return null;
}

export function maskApiKey(key) {
  const s = String(key || '').trim();
  if (s.length <= 10) return '••••••••';
  return `${s.slice(0, 4)}•••${s.slice(-4)}`;
}

export function getProviderMeta(id) {
  return PROVIDERS[id] || PROVIDERS.gemini;
}

export async function fetchProviderModels(providerId, apiKey) {
  const pid = PROVIDERS[providerId] ? providerId : 'gemini';
  if (!apiKey && pid !== 'openrouter') {
    throw new Error(`Enter your ${PROVIDERS[pid].name} API key first`);
  }

  if (pid === 'gemini') {
    const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=100', {
      headers: { 'x-goog-api-key': apiKey },
    });
    if (!res.ok) throw new Error(`Gemini API ${res.status}`);
    const data = await res.json();
    const list = (data.models || [])
      .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
      .map((m) => String(m.name || '').replace(/^models\//, ''))
      .filter((id) => id.startsWith('gemini'))
      .sort((a, b) => b.localeCompare(a));
    return ['gemini-flash-latest', 'gemini-pro-latest', ...list.filter((m) => !['gemini-flash-latest', 'gemini-pro-latest'].includes(m))];
  }

  if (pid === 'openai') {
    const res = await fetch('https://api.openai.com/v1/models', {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    if (!res.ok) throw new Error(`OpenAI API ${res.status}`);
    const data = await res.json();
    return (data.data || [])
      .map((m) => m.id)
      .filter((id) => /^(gpt-|o[134]|chatgpt)/i.test(id))
      .sort((a, b) => b.localeCompare(a))
      .slice(0, 60);
  }

  if (pid === 'openrouter') {
    const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
    const res = await fetch('https://openrouter.ai/api/v1/models', { headers });
    if (!res.ok) throw new Error(`OpenRouter API ${res.status}`);
    const data = await res.json();
    const popular = PROVIDERS.openrouter.models;
    const rest = (data.data || []).map((m) => m.id).filter((id) => !popular.includes(id)).slice(0, 80);
    return [...popular, ...rest];
  }

  if (pid === 'anthropic') {
    return [...PROVIDERS.anthropic.models];
  }

  return [];
}

function emitProgressHelper(fullText, onProgress) {
  const modeHint = /MODE:\s*PATCH/i.test(fullText) ? 'patch' : 'full';
  const sumMatch = fullText.match(/SUMMARY:\s*([^\n]+)/i);
  const preview = fullText.split('\n').slice(-4).join('\n').slice(-240);
  onProgress({
    chars: fullText.length,
    modeHint,
    summary: sumMatch ? sumMatch[1].trim() : '',
    preview,
  });
}

async function readSseStream(response, extractDelta, onProgress) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let fullText = '';
  let lastEmit = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() || '';

    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const jsonStr = line.slice(5).trim();
      if (!jsonStr || jsonStr === '[DONE]') continue;
      try {
        const chunk = JSON.parse(jsonStr);
        const delta = extractDelta(chunk);
        if (delta) fullText += delta;
      } catch {}
    }

    const now = Date.now();
    if (now - lastEmit > 110) {
      lastEmit = now;
      emitProgressHelper(fullText, onProgress);
    }
  }

  return fullText;
}

async function parseErrorMessage(res, label) {
  const txt = await res.text().catch(() => '');
  try {
    const j = JSON.parse(txt);
    if (j?.error?.message) return j.error.message;
  } catch {}
  return `${label} (${res.status})${txt ? ': ' + txt.slice(0, 180) : ''}`;
}

export async function streamProviderText({
  provider = 'gemini',
  apiKey,
  model,
  systemInstruction,
  userMessage,
  turboMode = true,
  signal,
  onProgress = () => {},
}) {
  const pid = PROVIDERS[provider] ? provider : 'gemini';
  const modelId = String(model || PROVIDERS[pid].defaultModel).replace(/^models\//, '');

  // 1. Google Gemini
  if (pid === 'gemini') {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelId)}:streamGenerateContent?alt=sse`;
    async function doGemini(withTurbo) {
      const generationConfig = { temperature: 0.85, maxOutputTokens: 8192 };
      if (withTurbo && /flash|2\.5|3\./i.test(modelId)) {
        generationConfig.thinkingConfig = { thinkingBudget: 0 };
      }
      return fetch(url, {
        method: 'POST',
        signal,
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemInstruction }] },
          contents: [{ role: 'user', parts: [{ text: userMessage }] }],
          generationConfig,
        }),
      });
    }

    let res = await doGemini(turboMode);
    if (res.status === 400 && turboMode) {
      const errTxt = await res.text().catch(() => '');
      if (/thinking/i.test(errTxt)) {
        res = await doGemini(false);
      } else {
        throw new Error(`Gemini 400: ${errTxt.slice(0, 180)}`);
      }
    }
    if (!res.ok) throw new Error(await parseErrorMessage(res, 'Gemini API'));

    return readSseStream(
      res,
      (chunk) => {
        const parts = chunk?.candidates?.[0]?.content?.parts || [];
        let out = '';
        for (const p of parts) {
          if (typeof p.text === 'string' && !p.thought) out += p.text;
        }
        return out;
      },
      onProgress,
    );
  }

  // 2. OpenAI or OpenRouter (OpenAI-compatible SSE)
  if (pid === 'openai' || pid === 'openrouter') {
    const endpoint =
      pid === 'openrouter'
        ? 'https://openrouter.ai/api/v1/chat/completions'
        : 'https://api.openai.com/v1/chat/completions';

    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    };
    if (pid === 'openrouter') {
      headers['HTTP-Referer'] = 'https://tunl.ac/';
      headers['X-Title'] = 'tunl.ac Live Twitch AI Builder';
    }

    const res = await fetch(endpoint, {
      method: 'POST',
      signal,
      headers,
      body: JSON.stringify({
        model: modelId,
        stream: true,
        temperature: 0.85,
        max_tokens: 6000,
        messages: [
          { role: 'system', content: systemInstruction },
          { role: 'user', content: userMessage },
        ],
      }),
    });
    if (!res.ok) throw new Error(await parseErrorMessage(res, PROVIDERS[pid].name));

    return readSseStream(
      res,
      (chunk) => chunk?.choices?.[0]?.delta?.content || '',
      onProgress,
    );
  }

  // 3. Anthropic Claude
  if (pid === 'anthropic') {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal,
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify({
        model: modelId,
        max_tokens: 6000,
        stream: true,
        system: systemInstruction,
        messages: [{ role: 'user', content: userMessage }],
      }),
    });
    if (!res.ok) throw new Error(await parseErrorMessage(res, 'Anthropic API'));

    return readSseStream(
      res,
      (chunk) => (chunk?.type === 'content_block_delta' && chunk?.delta?.type === 'text_delta' ? chunk.delta.text : ''),
      onProgress,
    );
  }

  throw new Error(`Unsupported provider: ${pid}`);
}
