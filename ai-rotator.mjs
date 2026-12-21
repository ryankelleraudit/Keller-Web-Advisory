import 'dotenv/config';
import { createHash } from 'node:crypto';

const PROVIDER_ORDER = ['gemini', 'groq', 'mistral', 'cohere', 'cloudflare'];

const API_KEY_ENV = {
  gemini: 'GEMINI_API_KEYS',
  groq: 'GROQ_API_KEYS',
  mistral: 'MISTRAL_API_KEYS',
  cohere: 'COHERE_API_KEYS',
};

function parseKeys(value) {
  return (value ?? '')
    .split(',')
    .map((key) => key.trim())
    .filter(Boolean);
}

function getCredentials(providers) {
  const credentials = [];
  const configurationErrors = [];

  for (const provider of providers) {
    if (provider === 'cloudflare') {
      const apiKey = process.env.CLOUDFLARE_API_TOKEN?.trim();
      const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();

      if (Boolean(apiKey) !== Boolean(accountId)) {
        configurationErrors.push(new Error(
          'CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID must both be configured.',
        ));
        continue;
      }

      if (apiKey && accountId) {
        credentials.push({ provider, apiKey, accountId });
      }

      continue;
    }

    const envName = API_KEY_ENV[provider];
    if (!envName) {
      throw new Error(`Unknown AI provider: ${provider}`);
    }

    for (const apiKey of parseKeys(process.env[envName])) {
      credentials.push({ provider, apiKey });
    }
  }

  return { credentials, configurationErrors };
}

/**
 * Calls the supplied provider adapter with each configured credential until it succeeds.
 * The adapter should throw on failure or return a successful Fetch Response.
 *
 * @param {(credential: { provider: string, apiKey: string, accountId?: string }) => Promise<unknown>} request
 * @param {{ providers?: string[] }} options
 * @returns {Promise<unknown>}
 */
export async function callWithAIKeyRotation(request, { providers = PROVIDER_ORDER } = {}) {
  if (typeof request !== 'function') {
    throw new TypeError('request must be a function.');
  }

  if (!Array.isArray(providers)) {
    throw new TypeError('providers must be an array.');
  }

  const orderedProviders = [...new Set(providers)];
  const { credentials, configurationErrors } = getCredentials(orderedProviders);

  if (credentials.length === 0) {
    if (configurationErrors.length > 0) {
      throw new AggregateError(
        configurationErrors,
        'No usable AI provider credentials are configured.',
      );
    }

    throw new Error('No AI provider credentials are configured.');
  }

  const failures = [];

  for (let index = 0; index < credentials.length; index += 1) {
    const credential = credentials[index];

    try {
      const result = await request(credential);
      if (result && typeof result === 'object' && result.ok === false) {
        const status = typeof result.status === 'number' ? ` (HTTP ${result.status})` : '';
        failures.push(
          new Error(`${credential.provider} credential ${index + 1} failed${status}.`),
        );
        continue;
      }

      return result;
    } catch (error) {
      failures.push(
        new Error(`${credential.provider} credential ${index + 1} failed.`, {
          cause: error,
        }),
      );
    }
  }

  throw new AggregateError(
    [...failures, ...configurationErrors],
    'All configured AI provider credentials failed.',
  );
}

const PROVIDER_MODELS = {
  gemini: 'gemini-2.5-flash',
  groq: 'llama-3.3-70b-versatile',
  mistral: 'mistral-small-latest',
  cohere: 'command-r-08-2024',
  cloudflare: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
};

const MODEL_FALLBACKS = {
  gemini: ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-flash-latest'],
  groq: ['llama-3.1-8b-instant', 'llama-3.3-70b-versatile', 'openai/gpt-oss-20b'],
};
const MODEL_CACHE_TTL_MS = 5 * 60 * 1000;
const modelCache = new Map();

class ProviderHttpError extends Error {
  constructor(provider, status) {
    super(`${provider} returned HTTP ${status}.`);
    this.status = status;
  }
}

function modelCacheKey(provider, apiKey) {
  const keyHash = createHash('sha256').update(apiKey).digest('hex');
  return `${provider}:${keyHash}`;
}

function prioritizeModels(models, preferredModels) {
  const uniqueModels = [...new Set(models)];
  const available = new Set(uniqueModels);
  return [
    ...preferredModels.filter((model) => available.has(model)),
    ...uniqueModels.filter((model) => !preferredModels.includes(model)),
  ];
}

async function fetchGeminiModels(apiKey) {
  const models = [];
  let pageToken;

  for (let page = 0; page < 5; page += 1) {
    const url = new URL('https://generativelanguage.googleapis.com/v1beta/models');
    if (pageToken) {
      url.searchParams.set('pageToken', pageToken);
    }

    const response = await fetch(url, {
      headers: { 'x-goog-api-key': apiKey },
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) {
      throw new ProviderHttpError('Gemini model discovery', response.status);
    }

    const data = await response.json();
    for (const model of data.models ?? []) {
      if (model.supportedGenerationMethods?.includes('generateContent')) {
        models.push(model.name?.replace(/^models\//, ''));
      }
    }

    pageToken = data.nextPageToken;
    if (!pageToken) {
      break;
    }
  }

  return models.filter(Boolean);
}

async function fetchGroqModels(apiKey) {
  const response = await fetch('https://api.groq.com/openai/v1/models', {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    throw new ProviderHttpError('Groq model discovery', response.status);
  }

  const data = await response.json();
  return (data.data ?? [])
    .filter((model) => model.id && model.active !== false)
    .filter((model) => model.capabilities?.chat_completion !== false)
    .map((model) => model.id);
}

async function getModelCandidates(provider, apiKey) {
  const cacheKey = modelCacheKey(provider, apiKey);
  const cached = modelCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.models;
  }

  const discover = provider === 'gemini' ? fetchGeminiModels : fetchGroqModels;
  try {
    const availableModels = await discover(apiKey);
    if (availableModels.length === 0) {
      throw new Error(`${provider} returned no chat-capable models.`);
    }

    const models = prioritizeModels(availableModels, MODEL_FALLBACKS[provider]);
    modelCache.set(cacheKey, { models, expiresAt: Date.now() + MODEL_CACHE_TTL_MS });
    return models;
  } catch {
    return MODEL_FALLBACKS[provider];
  }
}

function providerRequest(credential, systemPrompt, userPrompt, selectedModel) {
  const { provider, apiKey, accountId } = credential;
  const model = selectedModel ?? PROVIDER_MODELS[provider];
  let url;
  let headers = { 'Content-Type': 'application/json' };
  let body;

  if (provider === 'gemini') {
    url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    headers['x-goog-api-key'] = apiKey;
    body = {
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
    };
  } else if (provider === 'groq' || provider === 'mistral') {
    url = provider === 'groq'
      ? 'https://api.groq.com/openai/v1/chat/completions'
      : 'https://api.mistral.ai/v1/chat/completions';
    headers.Authorization = `Bearer ${apiKey}`;
    body = {
      model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
    };
  } else if (provider === 'cohere') {
    url = 'https://api.cohere.com/v2/chat';
    headers.Authorization = `Bearer ${apiKey}`;
    body = {
      model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
    };
  } else {
    url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${model}`;
    headers.Authorization = `Bearer ${apiKey}`;
    body = {
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
    };
  }

  return fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(45_000),
  }).then(async (response) => {
    if (!response.ok) {
      throw new ProviderHttpError(provider, response.status);
    }

    const data = await response.json();
    let text;

    if (provider === 'gemini') {
      text = data.candidates?.[0]?.content?.parts
        ?.map((part) => part.text ?? '')
        .join('');
    } else if (provider === 'groq' || provider === 'mistral') {
      text = data.choices?.[0]?.message?.content;
    } else if (provider === 'cohere') {
      text = data.message?.content?.map((part) => part.text ?? '').join('');
    } else {
      text = data.result?.response;
    }

    if (typeof text !== 'string' || text.trim() === '') {
      throw new Error(`${provider} returned no text content.`);
    }

    return text.trim();
  });
}

async function requestWithModelFallback(credential, systemPrompt, userPrompt) {
  if (credential.provider !== 'gemini' && credential.provider !== 'groq') {
    return providerRequest(credential, systemPrompt, userPrompt);
  }

  const models = await getModelCandidates(credential.provider, credential.apiKey);
  const failures = [];

  for (const model of models) {
    try {
      return await providerRequest(credential, systemPrompt, userPrompt, model);
    } catch (error) {
      if (error instanceof ProviderHttpError && error.status === 404) {
        failures.push(error);
        continue;
      }
      throw error;
    }
  }

  throw new AggregateError(
    failures,
    `No available ${credential.provider} model accepted the request.`,
  );
}

export async function askExpertAI(systemPrompt, userPrompt) {
  if (typeof systemPrompt !== 'string' || systemPrompt.trim() === '') {
    throw new TypeError('systemPrompt must be a non-empty string.');
  }
  if (typeof userPrompt !== 'string' || userPrompt.trim() === '') {
    throw new TypeError('userPrompt must be a non-empty string.');
  }

  return callWithAIKeyRotation(
    (credential) => requestWithModelFallback(credential, systemPrompt, userPrompt),
  );
}

export { PROVIDER_ORDER };
