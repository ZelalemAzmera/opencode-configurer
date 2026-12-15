import { classifyBillingProbeResult, classifyRemoteModel } from './modelClassifier.mjs';

function normalizeBaseUrl(baseURL) {
  return String(baseURL ?? '').trim().replace(/\/+$/, '');
}

function buildAuthHeaders(apiKey) {
  const headers = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };
  if (apiKey && apiKey.trim()) {
    headers.Authorization = `Bearer ${apiKey.trim()}`;
  }
  return headers;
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
          const res = await fetchImpl(`${root}/chat/completions`, {
            method: 'POST',
            headers: buildAuthHeaders(apiKey),
            body: JSON.stringify({
              model: model.id,
              messages: [{ role: 'user', content: 'hi' }],
              max_tokens: 1,
            }),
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

  try {
    const res = await fetchImpl(`${root}/models`, {
      method: 'GET',
      headers: buildAuthHeaders(apiKey),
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
  timeoutMs = 15000,
  fetchImpl = globalThis.fetch,
}) {
  const modelsResult = await fetchRemoteModels({ baseURL, apiKey, timeoutMs, fetchImpl });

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
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetchImpl(`${root}/chat/completions`, {
      method: 'POST',
      headers: buildAuthHeaders(apiKey),
      body: JSON.stringify({
        model: modelId,
        messages: [{ role: 'user', content: 'Reply with OK' }],
        max_tokens: 16,
        temperature: 0,
      }),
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

    const content = parsed?.choices?.[0]?.message?.content ?? '';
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
