import { classifyBillingProbeResult, classifyRemoteModel } from './modelClassifier.mjs';

function normalizeBaseUrl(baseURL) {
  return String(baseURL ?? '').trim().replace(/\/+$/, '');
}

function buildAuthHeaders(apiKey, apiFormat = 'openai') {
  const headers = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };
  if (apiFormat === 'anthropic') {
    headers['anthropic-version'] = '2023-06-01';
    if (apiKey && apiKey.trim()) {
      headers['x-api-key'] = apiKey.trim();
    }
    return headers;
  }
  if (apiKey && apiKey.trim()) {
    headers.Authorization = `Bearer ${apiKey.trim()}`;
  }
  return headers;
}

function resolveProtocolPaths(root, apiFormat = 'openai') {
  const hasV1 = /\/v\d+$/i.test(root);
  if (apiFormat === 'anthropic') {
    return {
      modelsUrls: hasV1 ? [`${root}/models`] : [`${root}/v1/models`, `${root}/models`],
      chatUrl: hasV1 ? `${root}/messages` : `${root}/v1/messages`,
      makeChatBody: (modelId, content, maxTokens) => ({
        model: modelId,
        max_tokens: maxTokens,
        messages: [{ role: 'user', content }],
      }),
      extractReply: (parsed) => {
        if (Array.isArray(parsed?.content)) {
          return parsed.content.find((c) => c?.type === 'text')?.text ?? '';
        }
        return parsed?.choices?.[0]?.message?.content ?? '';
      },
    };
  }
  return {
    modelsUrls: [`${root}/models`],
    chatUrl: `${root}/chat/completions`,
    makeChatBody: (modelId, content, maxTokens) => ({
      model: modelId,
      messages: [{ role: 'user', content }],
      max_tokens: maxTokens,
      temperature: 0,
    }),
    extractReply: (parsed) => parsed?.choices?.[0]?.message?.content ?? '',
  };
}

function extractModelsList(payload, baseURL = '') {
  const items = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.data)
      ? payload.data
      : Array.isArray(payload?.models)
        ? payload.models
        : [];

  return items
    .map((item) => {
      if (!item || (typeof item !== 'string' && typeof item !== 'object')) return null;
      const classified = classifyRemoteModel(item, baseURL);
      return classified.id ? classified : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.id.localeCompare(b.id));
}

export async function probeUnknownModelTiers({
  baseURL,
  apiKey = '',
  apiFormat = 'openai',
  models = [],
  concurrency = 6,
  maxProbe = 60,
  timeoutMs = 8000,
  fetchImpl = globalThis.fetch,
}) {
  const root = normalizeBaseUrl(baseURL);
  if (!root || !Array.isArray(models) || models.length === 0) {
    return { models, probedCount: 0 };
  }
  const proto = resolveProtocolPaths(root, apiFormat);

  const unknownIndices = [];
  for (let i = 0; i < models.length; i++) {
    if (models[i].pricingTier === 'unknown') {
      unknownIndices.push(i);
    }
  }
  if (unknownIndices.length === 0) {
    return { models, probedCount: 0 };
  }

  const updated = models.map((m) => ({ ...m, natures: [...(m.natures ?? [])] }));
  const targetIndices = unknownIndices.slice(0, maxProbe);
  let anyBillingLocked = false;
  let anyProbedFree = false;

  for (let i = 0; i < targetIndices.length; i += concurrency) {
    const batch = targetIndices.slice(i, i + concurrency);
    await Promise.all(
      batch.map(async (idx) => {
        const model = updated[idx];
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const res = await fetchImpl(proto.chatUrl, {
            method: 'POST',
            headers: buildAuthHeaders(apiKey, apiFormat),
            body: JSON.stringify(proto.makeChatBody(model.id, 'hi', 1)),
            signal: controller.signal,
          });
          const text = await res.text();
          const probe = classifyBillingProbeResult(res.status, text, model.natures);
          model.natures = probe.natures;
          if (probe.pricingTier) {
            model.pricingTier = probe.pricingTier;
            model.priceSummary = probe.priceSummary;
            if (probe.billingLocked) anyBillingLocked = true;
            if (probe.pricingTier === 'free') anyProbedFree = true;
          }
        } catch {
          // Leave unknown if probe times out or network fails.
        } finally {
          clearTimeout(timer);
        }
      })
    );
  }

  // If this account has billing-locked models and zero free probed models,
  // remaining untagged non-chat/audio/image models on the same host are also paid.
  if (anyBillingLocked && !anyProbedFree) {
    for (const idx of unknownIndices) {
      if (updated[idx].pricingTier === 'unknown') {
        updated[idx].pricingTier = 'paid';
        updated[idx].priceSummary = 'Paid (billing account)';
      }
    }
  }

  return { models: updated, probedCount: targetIndices.length };
}

export async function fetchRemoteModels({
  baseURL,
  apiKey = '',
  apiFormat = 'openai',
  timeoutMs = 15000,
  probeUnknown = false,
  maxProbe = 60,
  fetchImpl = globalThis.fetch,
}) {
  const root = normalizeBaseUrl(baseURL);
  if (!root) {
    return { ok: false, status: 0, models: [], error: 'Base URL is empty.' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const proto = resolveProtocolPaths(root, apiFormat);

  try {
    let res = null;
    let text = '';
    for (const candidateUrl of proto.modelsUrls) {
      res = await fetchImpl(candidateUrl, {
        method: 'GET',
        headers: buildAuthHeaders(apiKey, apiFormat),
        signal: controller.signal,
      });
      text = await res.text();
      if (res.ok || res.status !== 404) break;
    }
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }

    if (!res.ok) {
      const apiMsg = parsed?.error?.message ?? parsed?.message ?? text.slice(0, 200);
      return {
        ok: false,
        status: res.status,
        models: [],
        error: `HTTP ${res.status}${apiMsg ? `: ${apiMsg}` : ''}`,
      };
    }

    let models = extractModelsList(parsed, root);
    let probedCount = 0;
    if (probeUnknown) {
      const probeRes = await probeUnknownModelTiers({
        baseURL: root,
        apiKey,
        apiFormat,
        models,
        maxProbe,
        fetchImpl,
      });
      models = probeRes.models;
      probedCount = probeRes.probedCount;
    }

    return { ok: true, status: res.status, models, probedCount, error: null };
  } catch (err) {
    const msg = err.name === 'AbortError' ? `Timed out after ${timeoutMs}ms` : err.message;
    return { ok: false, status: 0, models: [], error: msg };
  } finally {
    clearTimeout(timer);
  }
}

export async function testProviderConnection({
  baseURL,
  apiKey = '',
  modelId = '',
  apiFormat = 'openai',
  timeoutMs = 15000,
  fetchImpl = globalThis.fetch,
}) {
  const modelsResult = await fetchRemoteModels({ baseURL, apiKey, apiFormat, timeoutMs, fetchImpl });

  if (!modelId) {
    return {
      ok: modelsResult.ok,
      stage: 'models',
      status: modelsResult.status,
      modelCount: modelsResult.models.length,
      replyPreview: '',
      error: modelsResult.error,
    };
  }

  const root = normalizeBaseUrl(baseURL);
  const proto = resolveProtocolPaths(root, apiFormat);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetchImpl(proto.chatUrl, {
      method: 'POST',
      headers: buildAuthHeaders(apiKey, apiFormat),
      body: JSON.stringify(proto.makeChatBody(modelId, 'Reply with OK', 16)),
      signal: controller.signal,
    });

    const text = await res.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }

    if (!res.ok) {
      const apiMsg = parsed?.error?.message ?? parsed?.message ?? text.slice(0, 200);
      return {
        ok: false,
        stage: 'chat',
        status: res.status,
        modelCount: modelsResult.models.length,
        replyPreview: '',
        error: `HTTP ${res.status}${apiMsg ? `: ${apiMsg}` : ''}`,
      };
    }

    const content = proto.extractReply(parsed);
    return {
      ok: true,
      stage: 'chat',
      status: res.status,
      modelCount: modelsResult.models.length,
      replyPreview: String(content).trim().slice(0, 120),
      error: null,
    };
  } catch (err) {
    const msg = err.name === 'AbortError' ? `Timed out after ${timeoutMs}ms` : err.message;
    return {
      ok: false,
      stage: 'chat',
      status: 0,
      modelCount: modelsResult.models.length,
      replyPreview: '',
      error: msg,
    };
  } finally {
    clearTimeout(timer);
  }
}
