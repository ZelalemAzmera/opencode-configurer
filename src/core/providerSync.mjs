import { buildModelsFromFetched } from './presets.mjs';
import { fetchRemoteModels, probeUnknownModelTiers } from './providerClient.mjs';

function mergeModelWithExisting(remoteModel, existing) {
  if (!existing) {
    return remoteModel;
  }

  // Preserve existing nature order first so repeated syncs never oscillate label strings.
  const combined = [
    ...(Array.isArray(existing.natures) ? existing.natures : []),
    ...(Array.isArray(remoteModel.natures) ? remoteModel.natures : []),
  ]
    .map((n) => String(n ?? '').trim().toLowerCase())
    .filter(Boolean);
  const nonText = Array.from(new Set(combined.filter((n) => n !== 'text')));
  const natures = nonText.length > 0 ? nonText : ['text'];

  const pricingTier =
    remoteModel.pricingTier && remoteModel.pricingTier !== 'unknown'
      ? remoteModel.pricingTier
      : existing.pricingTier && existing.pricingTier !== 'unknown'
        ? existing.pricingTier
        : 'unknown';

  const priceSummary =
    remoteModel.pricingTier && remoteModel.pricingTier !== 'unknown'
      ? remoteModel.priceSummary || ''
      : existing.priceSummary || remoteModel.priceSummary || '';

  return {
    ...remoteModel,
    pricingTier,
    priceSummary,
    costInput: Number.isFinite(remoteModel.costInput) ? remoteModel.costInput : existing.costInput ?? null,
    costOutput: Number.isFinite(remoteModel.costOutput) ? remoteModel.costOutput : existing.costOutput ?? null,
    natures,
    contextLimit: remoteModel.contextLimit ?? existing.limit?.context ?? 128000,
    outputLimit: remoteModel.outputLimit ?? existing.limit?.output ?? 16384,
    tools: remoteModel.tools !== null && remoteModel.tools !== undefined ? remoteModel.tools : existing.tools ?? true,
    reasoning: Boolean(remoteModel.reasoning || existing.reasoning || natures.includes('thinking')),
  };
}

export async function syncProvider({
  store,
  providerId,
  cachedProvider = null,
  cachedApiKey = undefined,
  fetchImpl = globalThis.fetch,
  probeUnknown = true,
  maxProbe = 15,
  timeoutMs = 8000,
} = {}) {
  const provider = cachedProvider ?? (await store.loadState())?.providers?.[providerId];
  if (!provider) {
    return {
      providerId,
      ok: false,
      skipped: true,
      changed: false,
      added: 0,
      removed: 0,
      updated: 0,
      addedIds: [],
      removedIds: [],
      error: `Provider "${providerId}" not found.`,
    };
  }
  if (!provider.baseURL) {
    return {
      providerId,
      ok: true,
      skipped: true,
      changed: false,
      added: 0,
      removed: 0,
      updated: 0,
      addedIds: [],
      removedIds: [],
      error: null,
    };
  }

  const apiKey =
    cachedApiKey !== undefined ? cachedApiKey : await store.getResolvedApiKey(providerId);
  const remote = await fetchRemoteModels({
    baseURL: provider.baseURL,
    apiKey,
    apiFormat: provider.apiFormat || 'openai',
    timeoutMs,
    probeUnknown: false,
    fetchImpl,
  });

  if (!remote.ok || remote.models.length === 0) {
    return {
      providerId,
      ok: false,
      skipped: false,
      changed: false,
      added: 0,
      removed: 0,
      updated: 0,
      addedIds: [],
      removedIds: [],
      error: remote.error || 'Provider returned no models; existing models left intact.',
    };
  }

  const existingModels = Object.values(provider.models ?? {});
  const existingByModelId = new Map();
  for (const m of existingModels) {
    if (m?.modelID && !existingByModelId.has(m.modelID)) {
      existingByModelId.set(m.modelID, m);
    }
  }

  let mergedRemote = remote.models.map((rm) => mergeModelWithExisting(rm, existingByModelId.get(rm.id)));

  // Probe unknown pricing tiers only on newly added models (plus up to a few unknown existing ones)
  if (probeUnknown && maxProbe > 0) {
    const newUnknown = mergedRemote.filter((m) => !existingByModelId.has(m.id) && m.pricingTier === 'unknown');
    if (newUnknown.length > 0) {
      const probeRes = await probeUnknownModelTiers({
        baseURL: provider.baseURL,
        apiKey,
        apiFormat: provider.apiFormat || 'openai',
        models: newUnknown,
        maxProbe,
        timeoutMs: Math.min(timeoutMs, 6000),
        fetchImpl,
      });
      const probedById = new Map(probeRes.models.map((m) => [m.id, m]));
      mergedRemote = mergedRemote.map((m) => probedById.get(m.id) ?? m);
    }
  }

  const remoteById = new Map(mergedRemote.map((m) => [m.id, m]));
  const removeAliases = [];
  const removedIds = [];
  const survivingSeedModels = {};

  for (const [alias, existing] of Object.entries(provider.models ?? {})) {
    if (!remoteById.has(existing.modelID)) {
      removeAliases.push(alias);
      removedIds.push(existing.modelID);
    } else {
      survivingSeedModels[alias] = existing;
    }
  }

  const upsertModels = [];
  const newRemoteModels = [];
  const addedIds = [];

  for (const rm of mergedRemote) {
    const existing = existingByModelId.get(rm.id);
    if (!existing) {
      newRemoteModels.push(rm);
      addedIds.push(rm.id);
      continue;
    }
    upsertModels.push({
      alias: existing.alias,
      name: existing.displayName || rm.name || rm.id,
      modelID: existing.modelID,
      contextLimit: existing.limit?.context ?? rm.contextLimit,
      outputLimit: existing.limit?.output ?? rm.outputLimit,
      tools: existing.tools ?? rm.tools,
      reasoning: Boolean(existing.reasoning || rm.reasoning),
      reasoningField:
        existing.reasoningField || existing.raw?.compatibility?.reasoningField || 'reasoning_content',
      enableThinkingParam: Boolean(
        existing.enableThinkingParam ?? existing.raw?.body?.chat_template_kwargs?.enable_thinking
      ),
      meta: {
        pricingTier: rm.pricingTier,
        priceSummary: rm.priceSummary,
        costInput: rm.costInput,
        costOutput: rm.costOutput,
        natures: rm.natures,
      },
    });
  }

  if (newRemoteModels.length > 0) {
    const newEntries = buildModelsFromFetched(newRemoteModels, {
      existingAliases: Object.keys(survivingSeedModels),
    });
    upsertModels.push(...newEntries);
  }

  const reconcileRes = await store.reconcileProviderModels(providerId, {
    upsertModels,
    removeAliases,
    pruneMetadataIds: removedIds,
    reason: `auto-sync-${providerId}`,
  });

  return {
    providerId,
    ok: true,
    skipped: false,
    changed: reconcileRes.changed,
    added: reconcileRes.added,
    updated: reconcileRes.updated,
    removed: reconcileRes.removed,
    activeChanged: reconcileRes.activeChanged ?? 0,
    addedIds,
    removedIds,
    error: null,
  };
}

export async function syncAllProviders({
  store,
  fetchImpl = globalThis.fetch,
  probeUnknown = true,
  maxProbePerProvider = 12,
  timeoutMs = 8000,
  concurrency = 4,
  onlyIfEnabled = false,
} = {}) {
  const state = await store.loadState();
  if (onlyIfEnabled && state?.settings?.autoSyncProviders === false) {
    return {
      ok: true,
      skipped: true,
      reason: 'auto-sync-disabled',
      totalProviders: 0,
      syncedCount: 0,
      addedCount: 0,
      removedCount: 0,
      updatedCount: 0,
      results: [],
      timestamp: state.settings.lastAutoSyncAt ?? null,
    };
  }

  const targets = Object.values(state.providers ?? {}).filter((p) => Boolean(p?.baseURL));
  const results = [];

  for (let i = 0; i < targets.length; i += concurrency) {
    const batch = targets.slice(i, i + concurrency);
    const batchResults = await Promise.all(
      batch.map((provider) =>
        syncProvider({
          store,
          providerId: provider.id,
          cachedProvider: provider,
          fetchImpl,
          probeUnknown,
          maxProbe: maxProbePerProvider,
          timeoutMs,
        }).catch((err) => ({
          providerId: provider.id,
          ok: false,
          skipped: false,
          changed: false,
          added: 0,
          removed: 0,
          updated: 0,
          addedIds: [],
          removedIds: [],
          error: err.message,
        }))
      )
    );
    results.push(...batchResults);
  }

  const timestamp = new Date().toISOString();
  await store.recordAutoSyncTimestamp(timestamp).catch(() => {});

  const syncedCount = results.filter((r) => r.ok && !r.skipped).length;
  const addedCount = results.reduce((sum, r) => sum + (r.added ?? 0), 0);
  const removedCount = results.reduce((sum, r) => sum + (r.removed ?? 0), 0);
  const updatedCount = results.reduce((sum, r) => sum + (r.updated ?? 0), 0);
  const activeChangedCount = results.reduce(
    (sum, r) => sum + (r.activeChanged ?? 0),
    0
  );

  return {
    ok: true,
    skipped: false,
    totalProviders: targets.length,
    syncedCount,
    addedCount,
    removedCount,
    updatedCount,
    activeChangedCount,
    results,
    timestamp,
  };
}
