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

function resolveHealthEndpoint(root, apiFormat, model) {
  const proto = resolveProtocolPaths(root, apiFormat);
  const natures = Array.isArray(model?.natures) ? model.natures : [];
  const isEmbeddingOnly =
    natures.includes('embedding') &&
    !natures.includes('text') &&
    !natures.includes('code') &&
    !natures.includes('thinking');
  if (isEmbeddingOnly && apiFormat !== 'anthropic') {
    return {
      url: `${root}/embeddings`,
      body: { model: model.modelID, input: 'ok' },
    };
  }
  const chatBody = proto.makeChatBody(model.modelID, 'Say ok', 1);
  if (apiFormat !== 'anthropic') {
    chatBody.stream = true;
  }
  return { url: proto.chatUrl, body: chatBody };
}

export async function probeProviderModelsHealth({
  baseURL,
  apiKey = '',
  apiFormat = 'openai',
  models = [],
  concurrency = 5,
  timeoutMs = 8000,
  fetchImpl = globalThis.fetch,
} = {}) {
  const root = normalizeBaseUrl(baseURL);
  if (!root || !Array.isArray(models) || models.length === 0) {
    return {
      ok: true,
      results: [],
      summary: { total: 0, healthy: 0, timeout: 0, dead: 0, billing: 0, error: 0 },
    };
  }

  const results = new Array(models.length);
  for (let i = 0; i < models.length; i += concurrency) {
    const slice = models.slice(i, i + concurrency);
    await Promise.all(
      slice.map(async (model, offset) => {
        const idx = i + offset;
        const modelID = model.modelID || model.id || model.alias;
        const alias = model.alias || modelID;
        const ep = resolveHealthEndpoint(root, apiFormat, { ...model, modelID });
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        const startedAt = Date.now();

        try {
          const res = await fetchImpl(ep.url, {
            method: 'POST',
            headers: buildAuthHeaders(apiKey, apiFormat),
            body: JSON.stringify(ep.body),
            signal: controller.signal,
          });
          const latencyMs = Date.now() - startedAt;

          if (res.ok) {
            await res.body?.cancel?.().catch(() => {});
            results[idx] = {
              alias,
              modelID,
              status: 'healthy',
              httpStatus: res.status,
              latencyMs,
              error: null,
            };
            return;
          }

          const rawText = await res.text().catch(() => '');
          let parsed = null;
          try {
            parsed = rawText ? JSON.parse(rawText) : null;
          } catch {
            parsed = null;
          }
          const detail =
            parsed?.error?.message ||
            parsed?.detail ||
            parsed?.message ||
            rawText.slice(0, 140).replace(/\s+/g, ' ').trim();

          let status = 'error';
          if (
            res.status === 404 ||
            res.status === 410 ||
            (res.status === 400 && /model_not_found|does not exist|not supported when using|unknown model/i.test(detail))
          ) {
            status = 'dead';
          } else if (
            res.status === 402 ||
            (res.status === 403 && /bill|credit|payment|quota|balance|tier/i.test(detail))
          ) {
            status = 'billing';
          }

          results[idx] = {
            alias,
            modelID,
            status,
            httpStatus: res.status,
            latencyMs,
            error: `HTTP ${res.status}${detail ? `: ${detail}` : ''}`,
          };
        } catch (err) {
          const latencyMs = Date.now() - startedAt;
          const isTimeout = err?.name === 'AbortError' || /timeout|aborted/i.test(String(err?.message));
          results[idx] = {
            alias,
            modelID,
            status: isTimeout ? 'timeout' : 'error',
            httpStatus: 0,
            latencyMs,
            error: isTimeout ? `Timed out after ${timeoutMs}ms` : err?.message || 'Request failed',
          };
        } finally {
          clearTimeout(timer);
        }
      })
    );
  }

  const summary = { total: results.length, healthy: 0, timeout: 0, dead: 0, billing: 0, error: 0 };
  for (const r of results) {
    if (r && summary[r.status] !== undefined) summary[r.status]++;
  }
  return { ok: true, results, summary };
}
