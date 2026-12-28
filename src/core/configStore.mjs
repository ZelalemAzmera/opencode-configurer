import fs from 'node:fs/promises';
import path from 'node:path';
import { parseJsonc } from './jsonc.mjs';
import {
  detectHostDefaultTier,
  detectModelNatures,
  detectPricingTier,
  extractCostValues,
  extractModalitiesFromNatures,
  formatDesktopModelName,
  normalizeDesktopLabelStyle,
  stripDesktopLabels,
} from './modelClassifier.mjs';
import { createLiveAuthBridge } from './opencodeCli.mjs';
import { resolveOpenCodePaths } from './paths.mjs';
import { inferApiFormat } from './presets.mjs';

export class ConfigStoreError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigStoreError';
  }
}

export function maskSecret(secret) {
  if (!secret || typeof secret !== 'string') return '';
  if (secret.length <= 8) return '*'.repeat(secret.length);
  return `${secret.slice(0, 4)}...${secret.slice(-4)}`;
}

export function isCatalogDedupTombstone(modelObj) {
  if (!modelObj || typeof modelObj !== 'object' || Array.isArray(modelObj)) return false;
  if (modelObj.disabled !== true) return false;
  const keys = Object.keys(modelObj);
  return keys.length === 1 && keys[0] === 'disabled';
}

export function syncCatalogDedupTombstones(rawProvider, isV2 = true, extraCatalogKeys = null) {
  if (!rawProvider || typeof rawProvider !== 'object') {
    return { changed: false, added: 0, removed: 0 };
  }
  rawProvider.models =
    rawProvider.models && typeof rawProvider.models === 'object' ? rawProvider.models : {};
  const configuredAliases = new Set();
  const hideIds = new Set();

  for (const [alias, rawModel] of Object.entries(rawProvider.models)) {
    if (!rawModel || typeof rawModel !== 'object' || isCatalogDedupTombstone(rawModel)) continue;
    configuredAliases.add(alias);
    const modelID = rawModel.modelID ?? rawModel.id ?? alias;
    if (modelID && modelID !== alias) {
      hideIds.add(modelID);
    }
  }

  if (extraCatalogKeys) {
    for (const cid of extraCatalogKeys) {
      if (cid && typeof cid === 'string' && !configuredAliases.has(cid)) {
        hideIds.add(cid);
      }
    }
  }

  let added = 0;

  if (isV2) {
    for (const id of hideIds) {
      if (configuredAliases.has(id)) continue;
      if (!isCatalogDedupTombstone(rawProvider.models[id])) {
        rawProvider.models[id] = { disabled: true };
        added++;
      }
    }
  } else {
    const nextBlacklist = new Set(Array.isArray(rawProvider.blacklist) ? rawProvider.blacklist : []);
    const prevSize = nextBlacklist.size;
    for (const id of hideIds) {
      if (!configuredAliases.has(id)) {
        nextBlacklist.add(id);
      }
    }
    if (nextBlacklist.size !== prevSize) {
      rawProvider.blacklist = Array.from(nextBlacklist);
      added += nextBlacklist.size - prevSize;
    }
  }

  return { changed: added > 0, added, removed: 0 };
}

async function readFileIfExists(filePath) {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

async function cleanupStaleTempFiles(dirPath, { maxAgeMs = 60_000, nowMs = Date.now() } = {}) {
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !/\.tmp-\d+-\d+/.test(entry.name)) continue;
      const fullPath = path.join(dirPath, entry.name);
      const st = await fs.stat(fullPath).catch(() => null);
      if (st && (st.size === 0 || nowMs - st.mtimeMs > maxAgeMs) && nowMs - st.mtimeMs > 15_000) {
        await fs.rm(fullPath, { force: true }).catch(() => {});
      }
    }
  } catch {
    // Best-effort cleanup of orphaned temp files only.
  }
}

async function writeJsonPretty(filePath, data) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  let wrote = false;
  try {
    await fs.writeFile(tempPath, serialized, 'utf8');
    wrote = true;
    const retryCodes = new Set(['EPERM', 'EBUSY', 'EACCES']);
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        await fs.rename(tempPath, filePath);
        return;
      } catch (err) {
        if (!retryCodes.has(err?.code) || attempt === 5) {
          if (retryCodes.has(err?.code)) {
            await fs.writeFile(filePath, serialized, 'utf8');
            return;
          }
          throw err;
        }
        await new Promise((r) => setTimeout(r, 40 * (attempt + 1)));
      }
    }
  } catch (err) {
    if (!wrote) {
      await fs.rm(tempPath, { force: true }).catch(() => {});
    }
    throw err;
  } finally {
    await fs.rm(tempPath, { force: true }).catch(() => {});
  }
}

function normalizeProviderRecord(id, raw, sourceFile, authStore, providerMeta = {}) {
  const settings = raw.settings ?? raw.options ?? {};
  const packageName =
    raw.package ?? (raw.npm ? `aisdk:${raw.npm}` : '@opencode/ai/providers/openai-compatible');
  const rawModels = raw.models ?? {};
  const blacklistSet = new Set(Array.isArray(raw.blacklist) ? raw.blacklist : []);
  const models = {};

  for (const [alias, m] of Object.entries(rawModels)) {
    if (isCatalogDedupTombstone(m)) continue;
    const modelObj = m ?? {};
    const modelID = modelObj.modelID ?? alias;
    const cached = providerMeta[modelID] ?? providerMeta[alias] ?? null;
    const inferredNatures = detectModelNatures({
      id: modelID,
      name: stripDesktopLabels(modelObj.name ?? alias),
      capabilities: modelObj.capabilities,
      compatibility: modelObj.compatibility,
      architecture: modelObj.modalities
        ? {
            input_modalities: modelObj.modalities.input,
            output_modalities: modelObj.modalities.output,
          }
        : undefined,
      reasoning: modelObj.reasoning === true ? true : undefined,
      type: modelObj.type,
    });
    const natures =
      Array.isArray(cached?.natures) && cached.natures.length > 0
        ? Array.from(new Set([...cached.natures, ...inferredNatures.filter((n) => n !== 'text')]))
        : inferredNatures;
    const rawCost = Array.isArray(modelObj.cost) ? modelObj.cost[0] : modelObj.cost;
    const rawCostTier =
      rawCost && typeof rawCost.input === 'number' && typeof rawCost.output === 'number'
        ? rawCost.input === 0 && rawCost.output === 0
          ? 'free'
          : 'paid'
        : 'unknown';
    const hostOrIdTier = detectPricingTier(modelID, settings.baseURL);
    const pricingTier =
      cached?.pricingTier && cached.pricingTier !== 'unknown'
        ? cached.pricingTier
        : rawCostTier !== 'unknown'
          ? rawCostTier
          : hostOrIdTier;
    const hostFallback = detectHostDefaultTier(settings.baseURL);
    const priceSummary =
      cached?.priceSummary ||
      (pricingTier === 'free'
        ? hostFallback?.priceSummary || 'Free'
        : pricingTier === 'paid'
          ? hostFallback?.priceSummary || 'Paid'
          : '');

    models[alias] = {
      alias,
      name: modelObj.name ?? cached?.displayName ?? alias,
      displayName: stripDesktopLabels(modelObj.name ?? cached?.displayName ?? alias),
      modelID,
      limit: {
        context: modelObj.limit?.context ?? cached?.contextLimit ?? null,
        output: modelObj.limit?.output ?? cached?.outputLimit ?? null,
      },
      tools: modelObj.capabilities?.tools ?? modelObj.tool_call ?? cached?.tools ?? null,
      reasoning: Boolean(
        modelObj.reasoning === true ||
          modelObj.capabilities?.reasoning?.supported ||
          modelObj.compatibility?.reasoningField ||
          modelObj.body?.chat_template_kwargs?.enable_thinking ||
          cached?.reasoning ||
          natures.includes('thinking')
      ),
      reasoningField:
        modelObj.compatibility?.reasoningField ?? cached?.reasoningField ?? 'reasoning_content',
      enableThinkingParam: Boolean(
        modelObj.body?.chat_template_kwargs?.enable_thinking ?? cached?.enableThinkingParam
      ),
      pricingTier,
      priceSummary,
      costInput: cached?.costInput ?? rawCost?.input ?? null,
      costOutput: cached?.costOutput ?? rawCost?.output ?? null,
      natures,
      healthStatus: cached?.healthStatus ?? null,
      healthError: cached?.healthError ?? null,
      healthCheckedAt: cached?.healthCheckedAt ?? null,
      disabled: Boolean(modelObj.disabled) || blacklistSet.has(alias),
      raw: modelObj,
    };
  }

  const inlineApiKey = typeof settings.apiKey === 'string' ? settings.apiKey : null;
  const authEntry = authStore?.[id] ?? null;

  let authSource = 'none';
  let maskedKey = '';
  let envVarName = null;

  if (inlineApiKey) {
    const envMatch = inlineApiKey.match(/^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/);
    if (envMatch) {
      envVarName = envMatch[1];
      authSource = 'env-ref';
      const envVal = process.env[envVarName];
      maskedKey = envVal ? `${envVarName} (${maskSecret(envVal)})` : `${envVarName} (unset)`;
    } else {
      authSource = 'inline';
      maskedKey = maskSecret(inlineApiKey);
    }
  } else if (authEntry?.key) {
    authSource = authEntry.source === 'opencode-db' ? authEntry.label || 'API key' : 'auth.json';
    maskedKey = maskSecret(authEntry.key);
  }

  return {
    id,
    name: raw.name ?? id,
    sourceFile,
    schemaStyle: raw.providers || raw.settings || raw.package ? 'v2' : 'v1',
    packageName,
    apiFormat: inferApiFormat(packageName),
    baseURL: settings.baseURL ?? '',
    authSource,
    maskedKey,
    envVarName,
    models,
  };
}

function resolveModelEnrichment({ alias, name, modelID, reasoning = false, meta = null, baseURL = '' }) {
  const baseName = stripDesktopLabels(name?.trim() || alias);
  const inferred = detectModelNatures({
    id: modelID || alias,
    name: baseName,
    reasoning: reasoning ? true : undefined,
  });
  const baseNatures =
    Array.isArray(meta?.natures) && meta.natures.length > 0
      ? Array.from(new Set([...meta.natures, ...inferred.filter((n) => n !== 'text')]))
      : inferred;
  const natures =
    reasoning && !baseNatures.includes('thinking')
      ? Array.from(new Set([...baseNatures.filter((n) => n !== 'text'), 'thinking']))
      : baseNatures;

  const fallbackTier = detectPricingTier(modelID || alias, baseURL);
  const pricingTier =
    meta?.pricingTier && meta.pricingTier !== 'unknown' ? meta.pricingTier : fallbackTier;

  const cost =
    Number.isFinite(meta?.costInput) && Number.isFinite(meta?.costOutput)
      ? { input: Number(meta.costInput), output: Number(meta.costOutput) }
      : extractCostValues(null, pricingTier);

  const modalities = extractModalitiesFromNatures(natures);
  return { baseName, natures, pricingTier, cost, modalities };
}

export function buildV2ModelEntry({
  alias,
  name,
  modelID,
  contextLimit,
  outputLimit,
  tools = true,
  reasoning = false,
  reasoningField = 'reasoning_content',
  enableThinkingParam = false,
  meta = null,
  desktopLabels = false,
  baseURL = '',
  disabled = false,
}) {
  const { baseName, natures, pricingTier, cost, modalities } = resolveModelEnrichment({
    alias,
    name,
    modelID,
    reasoning,
    meta,
    baseURL,
  });

  const formattedName = formatDesktopModelName(baseName, { pricingTier, natures }, desktopLabels);
  if (disabled) {
    const compact = { name: formattedName, disabled: true };
    if (modelID && modelID.trim() && modelID.trim() !== alias) {
      compact.modelID = modelID.trim();
    }
    return compact;
  }

  const entry = {
    name: formattedName,
  };

  if (modelID && modelID.trim() && modelID.trim() !== alias) {
    entry.modelID = modelID.trim();
  }

  const limit = {};
  if (Number.isFinite(contextLimit) && contextLimit > 0) limit.context = Math.floor(contextLimit);
  if (Number.isFinite(outputLimit) && outputLimit > 0) limit.output = Math.floor(outputLimit);
  if (Object.keys(limit).length > 0) {
    entry.limit = limit;
  }

  if (reasoning) {
    entry.compatibility = {
      reasoningField: reasoningField || 'reasoning_content',
    };
    entry.capabilities = {
      tools: Boolean(tools),
      reasoning: {
        supported: true,
        toggle: true,
      },
      input: modalities.input,
      output: modalities.output,
    };
    if (enableThinkingParam) {
      entry.body = {
        chat_template_kwargs: {
          enable_thinking: true,
          force_nonempty_content: true,
        },
      };
    }
  } else if (tools !== null && tools !== undefined) {
    entry.capabilities = {
      tools: Boolean(tools),
      input: modalities.input,
      output: modalities.output,
    };
  } else if (modalities.input.length > 1 || modalities.output.length > 1) {
    entry.capabilities = {
      input: modalities.input,
      output: modalities.output,
    };
  }

  if (cost) {
    entry.cost = cost;
  }
  if (disabled) {
    entry.disabled = true;
  }

  return entry;
}

export function buildV1ModelEntry({
  alias,
  name,
  modelID,
  contextLimit,
  outputLimit,
  tools = null,
  reasoning = false,
  meta = null,
  desktopLabels = false,
  baseURL = '',
  disabled = false,
}) {
  const { baseName, natures, pricingTier, cost, modalities } = resolveModelEnrichment({
    alias,
    name,
    modelID,
    reasoning,
    meta,
    baseURL,
  });

  const entry = {
    name: formatDesktopModelName(baseName, { pricingTier, natures }, desktopLabels),
  };
  if (modelID && modelID.trim() && modelID.trim() !== alias) {
    entry.id = modelID.trim();
  }
  const hasCtx = Number.isFinite(contextLimit) && contextLimit > 0;
  const hasOut = Number.isFinite(outputLimit) && outputLimit > 0;
  if (hasCtx || hasOut) {
    entry.limit = {
      context: hasCtx ? Math.floor(contextLimit) : 128000,
      output: hasOut ? Math.floor(outputLimit) : 16384,
    };
  }
  if (tools !== null && tools !== undefined) {
    entry.tool_call = Boolean(tools);
  }
  if (reasoning) {
    entry.reasoning = true;
  }
  if (modalities.attachment) {
    entry.attachment = true;
  }
  if (modalities.input.length > 1 || modalities.output.length > 1) {
    entry.modalities = {
      input: modalities.input,
      output: modalities.output,
    };
  }
  if (cost) {
    entry.cost = cost;
  }
  return entry;
}

export function createConfigStore(pathOverrides = {}, options = {}) {
  const paths = resolveOpenCodePaths(pathOverrides);
  const hasOverrides = Object.keys(pathOverrides).length > 0;
  const authBridge =
    options.authBridge !== undefined ? options.authBridge : hasOverrides ? null : createLiveAuthBridge();
  const defaultLiveCacheTtl = options.authBridge !== undefined ? 0 : 30_000;
  const liveAuthCacheTtlMs = Number.isFinite(options.liveAuthCacheTtlMs)
    ? options.liveAuthCacheTtlMs
    : defaultLiveCacheTtl;
  let cachedLiveCreds = null;
  let cachedLiveCredsAt = 0;
  let pendingLiveCredsPromise = null;

  let writeQueue = Promise.resolve();
  function withWriteLock(fn) {
    const task = writeQueue.then(fn, fn);
    writeQueue = task.catch(() => {});
    return task;
  }

  function invalidateLiveAuthCache() {
    cachedLiveCreds = null;
    cachedLiveCredsAt = 0;
  }

  async function readLiveAuthCreds({ forceRefresh = false } = {}) {
    if (!authBridge?.listAuth) return [];
    const now = Date.now();
    if (!forceRefresh && cachedLiveCreds !== null && now - cachedLiveCredsAt < liveAuthCacheTtlMs) {
      return cachedLiveCreds;
    }
    if (!forceRefresh && pendingLiveCredsPromise) {
      return pendingLiveCredsPromise;
    }
    const run = Promise.resolve()
      .then(() => authBridge.listAuth())
      .then((creds) => {
        const normalized = Array.isArray(creds) ? creds : [];
        cachedLiveCreds = normalized;
        cachedLiveCredsAt = Date.now();
        return normalized;
      })
      .catch(() => cachedLiveCreds ?? [])
      .finally(() => {
        if (pendingLiveCredsPromise === run) {
          pendingLiveCredsPromise = null;
        }
      });
    pendingLiveCredsPromise = run;
    return run;
  }

  async function readDocuments() {
    void cleanupStaleTempFiles(paths.configDir);
    const [rawJson, rawJsonc, rawAuth, rawMeta] = await Promise.all([
      readFileIfExists(paths.opencodeJson),
      readFileIfExists(paths.opencodeJsonc),
      readFileIfExists(paths.authJson),
      readFileIfExists(paths.metadataJson),
    ]);

    const jsonDoc = rawJson ? JSON.parse(rawJson) : null;
    const jsoncDoc = rawJsonc ? parseJsonc(rawJsonc) : null;
    const authDoc = rawAuth ? JSON.parse(rawAuth) : {};
    let metaDoc = { providers: {} };
    if (rawMeta) {
      try {
        metaDoc = JSON.parse(rawMeta);
      } catch {
        metaDoc = { providers: {} };
      }
    }

    return {
      jsonDoc,
      jsoncDoc,
      authDoc,
      metaDoc,
      hasJson: rawJson !== null,
      hasJsonc: rawJsonc !== null,
    };
  }

function mergeRichModelMetadata(existing = {}, item = {}) {
  const meta = item?.meta ?? item ?? {};
  const contextLimit = Number.isFinite(item?.contextLimit)
    ? Number(item.contextLimit)
    : Number.isFinite(item?.limit?.context)
      ? Number(item.limit.context)
      : existing?.contextLimit ?? null;
  const outputLimit = Number.isFinite(item?.outputLimit)
    ? Number(item.outputLimit)
    : Number.isFinite(item?.limit?.output)
      ? Number(item.limit.output)
      : existing?.outputLimit ?? null;
  const toolsVal =
    typeof item?.tools === 'boolean'
      ? item.tools
      : typeof item?.capabilities?.tools === 'boolean'
        ? item.capabilities.tools
        : existing?.tools ?? null;
  const reasoningVal =
    typeof item?.reasoning === 'boolean'
      ? item.reasoning
      : item?.capabilities?.reasoning?.supported ||
          item?.compatibility?.reasoningField ||
          item?.body?.chat_template_kwargs?.enable_thinking
        ? true
        : existing?.reasoning ?? null;
  const reasoningFieldVal =
    item?.reasoningField ?? item?.compatibility?.reasoningField ?? existing?.reasoningField ?? null;
  const enableThinkingVal =
    typeof item?.enableThinkingParam === 'boolean'
      ? item.enableThinkingParam
      : typeof item?.body?.chat_template_kwargs?.enable_thinking === 'boolean'
        ? item.body.chat_template_kwargs.enable_thinking
        : existing?.enableThinkingParam ?? null;
  const displayNameVal = item?.name ? stripDesktopLabels(item.name) : existing?.displayName ?? null;
  const pricingTier =
    meta.pricingTier && meta.pricingTier !== 'unknown'
      ? meta.pricingTier
      : existing?.pricingTier ?? meta.pricingTier ?? 'unknown';

  return {
    pricingTier,
    priceSummary: meta.priceSummary ?? existing?.priceSummary ?? '',
    costInput: Number.isFinite(meta.costInput)
      ? Number(meta.costInput)
      : existing?.costInput ?? null,
    costOutput: Number.isFinite(meta.costOutput)
      ? Number(meta.costOutput)
      : existing?.costOutput ?? null,
    natures: Array.isArray(meta.natures) && meta.natures.length > 0 ? meta.natures : existing?.natures ?? [],
    ...(displayNameVal ? { displayName: displayNameVal } : {}),
    ...(contextLimit !== null ? { contextLimit } : {}),
    ...(outputLimit !== null ? { outputLimit } : {}),
    ...(toolsVal !== null ? { tools: toolsVal } : {}),
    ...(reasoningVal !== null ? { reasoning: reasoningVal } : {}),
    ...(reasoningFieldVal ? { reasoningField: reasoningFieldVal } : {}),
    ...(enableThinkingVal !== null ? { enableThinkingParam: enableThinkingVal } : {}),
    ...(meta.healthStatus !== undefined
      ? {
          healthStatus: meta.healthStatus,
          healthError: meta.healthError ?? null,
          healthCheckedAt: meta.healthCheckedAt ?? new Date().toISOString(),
        }
      : existing?.healthStatus !== undefined
        ? {
            healthStatus: existing.healthStatus,
            healthError: existing.healthError ?? null,
            healthCheckedAt: existing.healthCheckedAt ?? null,
          }
        : {}),
  };
}

  async function saveProviderModelsMetadataUnlocked(providerId, entries) {
    if (!providerId || !Array.isArray(entries) || entries.length === 0) return;
    const { metaDoc } = await readDocuments();
    const nextMeta = structuredClone(metaDoc ?? { providers: {} });
    nextMeta.providers = nextMeta.providers ?? {};
    nextMeta.providers[providerId] = nextMeta.providers[providerId] ?? {};

    for (const item of entries) {
      const modelID = item?.modelID ?? item?.id;
      if (!modelID) continue;
      const meta = item?.meta ?? item;
      const existing = nextMeta.providers[providerId][modelID] ?? {};
      const hasMeta =
        meta &&
        (meta.pricingTier ||
          Array.isArray(meta.natures) ||
          meta.healthStatus !== undefined ||
          Number.isFinite(item?.contextLimit) ||
          Number.isFinite(item?.limit?.context) ||
          Number.isFinite(item?.outputLimit) ||
          Number.isFinite(item?.limit?.output));
      if (!hasMeta) continue;
      nextMeta.providers[providerId][modelID] = mergeRichModelMetadata(existing, item);
    }

    await writeJsonPretty(paths.metadataJson, nextMeta);
  }

  function resolveDesktopLabelStyle(metaDoc, override = null) {
    if (
      override === 'pills' ||
      override === 'clean' ||
      override === 'icons' ||
      override === 'brackets' ||
      override === 'none'
    ) {
      return override;
    }
    if (typeof override === 'boolean') {
      return override ? 'brackets' : 'none';
    }
    const savedStyle = metaDoc?.settings?.desktopLabelStyle;
    if (
      savedStyle === 'pills' ||
      savedStyle === 'clean' ||
      savedStyle === 'icons' ||
      savedStyle === 'brackets' ||
      savedStyle === 'none'
    ) {
      return savedStyle;
    }
    return metaDoc?.settings?.desktopLabels === false ? 'none' : 'brackets';
  }

  function isDesktopLabelsEnabled(metaDoc, override = null) {
    return resolveDesktopLabelStyle(metaDoc, override) !== 'none';
  }

  async function saveDesktopLabelsPreference(styleOrEnabled) {
    const style =
      styleOrEnabled === 'pills' ||
      styleOrEnabled === 'clean' ||
      styleOrEnabled === 'icons' ||
      styleOrEnabled === 'brackets' ||
      styleOrEnabled === 'none'
        ? styleOrEnabled
        : normalizeDesktopLabelStyle(Boolean(styleOrEnabled));
    const { metaDoc } = await readDocuments();
    const nextMeta = structuredClone(metaDoc ?? { providers: {} });
    nextMeta.settings = {
      ...(nextMeta.settings ?? {}),
      desktopLabels: style !== 'none',
      desktopLabelStyle: style,
    };
    await writeJsonPretty(paths.metadataJson, nextMeta);
    return style;
  }

  async function setAutoSyncPreference(enabled) {
    const { metaDoc } = await readDocuments();
    const nextMeta = structuredClone(metaDoc ?? { providers: {} });
    nextMeta.settings = { ...(nextMeta.settings ?? {}), autoSyncProviders: Boolean(enabled) };
    await writeJsonPretty(paths.metadataJson, nextMeta);
    return nextMeta.settings.autoSyncProviders;
  }

  async function saveProviderVisibilityRule(providerId, ruleUpdate) {
    if (!providerId) {
      throw new ConfigStoreError('Provider ID is required.');
    }
    const { metaDoc } = await readDocuments();
    const nextMeta = structuredClone(metaDoc ?? { providers: {} });
    nextMeta.settings = nextMeta.settings ?? {};
    nextMeta.settings.providerRules = nextMeta.settings.providerRules ?? {};

    if (ruleUpdate === null) {
      delete nextMeta.settings.providerRules[providerId];
    } else {
      const prev = nextMeta.settings.providerRules[providerId] ?? {};
      const nextRule = { ...prev };
      for (const key of ['default', 'free', 'paid']) {
        if (ruleUpdate[key] === 'show' || ruleUpdate[key] === 'hide') {
          nextRule[key] = ruleUpdate[key];
        } else if (ruleUpdate[key] === null) {
          delete nextRule[key];
        }
      }
      nextRule.updatedAt = new Date().toISOString();
      nextMeta.settings.providerRules[providerId] = nextRule;
    }

    await writeJsonPretty(paths.metadataJson, nextMeta);
    return {
      providerRules: nextMeta.settings.providerRules,
      rule: nextMeta.settings.providerRules[providerId] ?? null,
    };
  }

function resolveModelDisabledByRule(rule, pricingTier) {
  if (!rule || typeof rule !== 'object') return null;
  if (pricingTier === 'free' && (rule.free === 'show' || rule.free === 'hide')) {
    return rule.free === 'hide';
  }
  if (pricingTier === 'paid' && (rule.paid === 'show' || rule.paid === 'hide')) {
    return rule.paid === 'hide';
  }
  if (rule.default === 'show' || rule.default === 'hide') {
    return rule.default === 'hide';
  }
  if (rule.free === 'show' && rule.paid === 'hide') return true;
  if (rule.paid === 'show' && rule.free === 'hide') return true;
  return null;
}

function buildRulePatchFromScope(scope, enabled) {
  if (scope === 'free-only') return { free: 'show', paid: 'hide', default: 'hide' };
  if (scope === 'paid-only') return { free: 'hide', paid: 'show', default: 'hide' };
  const action = enabled ? 'show' : 'hide';
  if (scope === 'free') return { free: action };
  if (scope === 'paid') return { paid: action };
  return { default: action, free: action, paid: action };
}

function convertV1ProviderToV2(rawV1) {
  const npmName = rawV1?.npm ?? '';
  const apiFormat = inferApiFormat(npmName, '');
  const packageName =
    rawV1?.package ??
    (apiFormat === 'anthropic'
      ? '@opencode/ai/providers/anthropic'
      : '@opencode/ai/providers/openai-compatible');
  const settings = { ...(rawV1?.options ?? rawV1?.settings ?? {}) };
  const blacklistSet = new Set(Array.isArray(rawV1?.blacklist) ? rawV1.blacklist : []);
  const models = {};

  for (const [alias, m] of Object.entries(rawV1?.models ?? {})) {
    if (!m || typeof m !== 'object') continue;
    if (isCatalogDedupTombstone(m)) {
      models[alias] = { disabled: true };
      continue;
    }
    const entry = {
      name: m.name ?? alias,
    };
    if (m.modelID && m.modelID !== alias) {
      entry.modelID = m.modelID;
    }
    if (m.limit && typeof m.limit === 'object') {
      entry.limit = structuredClone(m.limit);
    }
    const inputMods = Array.isArray(m.modalities?.input)
      ? m.modalities.input
      : Array.isArray(m.capabilities?.input)
        ? m.capabilities.input
        : null;
    const outputMods = Array.isArray(m.modalities?.output)
      ? m.modalities.output
      : Array.isArray(m.capabilities?.output)
        ? m.capabilities.output
        : null;
    const caps = {
      ...(m.capabilities && typeof m.capabilities === 'object' ? m.capabilities : {}),
      tools: m.capabilities?.tools ?? m.tool_call ?? true,
    };
    if (inputMods) caps.input = inputMods;
    if (outputMods) caps.output = outputMods;
    entry.capabilities = caps;
    if (m.cost !== undefined) entry.cost = structuredClone(m.cost);
    if (m.reasoning !== undefined) entry.reasoning = m.reasoning;
    if (m.compatibility !== undefined) entry.compatibility = structuredClone(m.compatibility);
    if (m.body !== undefined) entry.body = structuredClone(m.body);
    if (m.type !== undefined) entry.type = m.type;
    if (m.disabled === true || blacklistSet.has(alias)) {
      entry.disabled = true;
    }
    models[alias] = entry;
  }

  const v2Provider = {
    name: rawV1?.name ?? 'Provider',
    package: packageName,
    settings,
    models,
  };
  if (Array.isArray(rawV1?.env) && rawV1.env.length > 0) {
    v2Provider.env = rawV1.env;
  }
  syncCatalogDedupTombstones(v2Provider, true);
  return v2Provider;
}

  async function recordAutoSyncTimestamp(timestamp = new Date().toISOString()) {
    const { metaDoc } = await readDocuments();
    const nextMeta = structuredClone(metaDoc ?? { providers: {} });
    nextMeta.settings = { ...(nextMeta.settings ?? {}), lastAutoSyncAt: timestamp };
    await writeJsonPretty(paths.metadataJson, nextMeta);
    return timestamp;
  }

  async function pruneBackups({ keepAuto = 15, keepManual = 25 } = {}) {
    try {
      const entries = await fs.readdir(paths.backupsDir, { withFileTypes: true });
      const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name).sort().reverse();
      const autoDirs = dirs.filter((name) => name.includes('_auto-sync-'));
      const manualDirs = dirs.filter((name) => !name.includes('_auto-sync-'));
      for (const oldName of [...autoDirs.slice(keepAuto), ...manualDirs.slice(keepManual)]) {
        await fs.rm(path.join(paths.backupsDir, oldName), { recursive: true, force: true }).catch(() => {});
      }
    } catch {
      // Ignore pruning errors.
    }
  }

  async function pruneAutoSyncBackups(keepCount = 15) {
    return pruneBackups({ keepAuto: keepCount, keepManual: 25 });
  }

  async function mergeLiveAuth(authDoc, { skipLiveAuth = false, forceRefresh = false } = {}) {
    const merged = {};
    for (const [id, entry] of Object.entries(authDoc ?? {})) {
      if (entry && typeof entry === 'object') {
        merged[id] = { ...entry, source: 'auth.json' };
      }
    }

    if (!skipLiveAuth && authBridge?.listAuth) {
      const liveCreds = await readLiveAuthCreds({ forceRefresh });
      for (const cred of liveCreds) {
        const id = cred?.integrationID;
        if (!id) continue;
        if (cred.value?.type === 'key' && cred.value?.key) {
          if (!merged[id] || cred.active !== false || merged[id].source !== 'opencode-db') {
            merged[id] = {
              type: 'api',
              key: cred.value.key,
              label: cred.label || 'API key',
              source: 'opencode-db',
            };
          }
        } else if (cred.value?.type && !merged[id]) {
          merged[id] = {
            type: cred.value.type,
            label: cred.label || cred.value.type,
            source: 'opencode-db',
          };
        }
      }
    }

    return merged;
  }

  async function loadState() {
    const { jsonDoc, jsoncDoc, authDoc, metaDoc } = await readDocuments();
    const mergedAuth = await mergeLiveAuth(authDoc);
    const providers = {};

    if (jsoncDoc) {
      const jsoncMap = jsoncDoc.providers ?? jsoncDoc.provider ?? {};
      for (const [id, raw] of Object.entries(jsoncMap)) {
        providers[id] = normalizeProviderRecord(
          id,
          raw ?? {},
          'opencode.jsonc',
          mergedAuth,
          metaDoc?.providers?.[id] ?? {}
        );
      }
    }

    if (jsonDoc) {
      const jsonMap = jsonDoc.providers ?? jsonDoc.provider ?? {};
      for (const [id, raw] of Object.entries(jsonMap)) {
        providers[id] = normalizeProviderRecord(
          id,
          raw ?? {},
          'opencode.json',
          mergedAuth,
          metaDoc?.providers?.[id] ?? {}
        );
      }
    }

    const defaultModel = jsonDoc?.model ?? jsoncDoc?.model ?? null;
    const extraAuthProviders = Object.keys(mergedAuth).filter((id) => !providers[id]);

    return {
      paths,
      defaultModel: typeof defaultModel === 'string' ? defaultModel : null,
      providers,
      extraAuthProviders,
      authProviders: Object.keys(mergedAuth),
      settings: {
        desktopLabels: isDesktopLabelsEnabled(metaDoc),
        desktopLabelStyle: resolveDesktopLabelStyle(metaDoc),
        autoSyncProviders: metaDoc?.settings?.autoSyncProviders !== false,
        lastAutoSyncAt: metaDoc?.settings?.lastAutoSyncAt ?? null,
        providerRules: metaDoc?.settings?.providerRules ?? {},
      },
    };
  }

  async function createBackup(reason = 'edit') {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const safeReason = reason.replace(/[^a-z0-9_-]+/gi, '-').toLowerCase();
    const backupId = `${stamp}_${safeReason}`;
    const targetDir = path.join(paths.backupsDir, backupId);

    const files = [
      { name: 'opencode.json', src: paths.opencodeJson },
      { name: 'opencode.jsonc', src: paths.opencodeJsonc },
      { name: 'auth.json', src: paths.authJson },
    ];

    const existed = {};
    await fs.mkdir(targetDir, { recursive: true });
    for (const file of files) {
      const content = await readFileIfExists(file.src);
      existed[file.name] = content !== null;
      if (content !== null) {
        await fs.writeFile(path.join(targetDir, file.name), content, 'utf8');
      }
    }
    await fs.writeFile(
      path.join(targetDir, 'manifest.json'),
      `${JSON.stringify({ existed }, null, 2)}\n`,
      'utf8'
    );

    if (!reason.startsWith('auto-sync')) {
      await pruneBackups({ keepAuto: 15, keepManual: 25 });
    }

    return { backupId, path: targetDir };
  }

  async function listBackups() {
    try {
      const entries = await fs.readdir(paths.backupsDir, { withFileTypes: true });
      const dirs = entries
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort()
        .reverse();
      const results = [];
      for (const name of dirs) {
        const dirPath = path.join(paths.backupsDir, name);
        const files = (await fs.readdir(dirPath)).filter((f) => f !== 'manifest.json');
        results.push({ id: name, path: dirPath, files });
      }
      return results;
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
  }

  async function restoreBackup(backupId) {
    const sourceDir = path.join(paths.backupsDir, backupId);
    const files = await fs.readdir(sourceDir);
    if (files.length === 0) {
      throw new ConfigStoreError(`Backup "${backupId}" is empty.`);
    }

    await createBackup('pre-restore');

    const mapping = {
      'opencode.json': paths.opencodeJson,
      'opencode.jsonc': paths.opencodeJsonc,
      'auth.json': paths.authJson,
    };

    const manifestRaw = await readFileIfExists(path.join(sourceDir, 'manifest.json'));
    const manifest = manifestRaw ? JSON.parse(manifestRaw) : null;

    const restored = [];
    for (const [fileName, dest] of Object.entries(mapping)) {
      if (files.includes(fileName)) {
        const content = await fs.readFile(path.join(sourceDir, fileName), 'utf8');
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await fs.writeFile(dest, content, 'utf8');
        restored.push(fileName);
      } else if (manifest?.existed?.[fileName] === false) {
        await fs.rm(dest, { force: true });
        restored.push(`removed ${fileName}`);
      }
    }

    invalidateLiveAuthCache();
    return restored;
  }

  function ensureBaseJsonDoc(existingDoc) {
    if (existingDoc && typeof existingDoc === 'object') {
      const copy = structuredClone(existingDoc);
      if (!copy.$schema) copy.$schema = 'https://opencode.ai/config.json';
      if (!copy.providers) copy.providers = {};
      return copy;
    }
    return {
      $schema: 'https://opencode.ai/config.json',
      providers: {},
    };
  }

  async function upsertProvider({
    id,
    name,
    baseURL,
    packageName = '@opencode/ai/providers/openai-compatible',
    authMode = 'authJson', // 'authJson' | 'envVar' | 'none'
    apiKey = '',
    envVarName = '',
    models = [],
    setAsDefaultModelAlias = null,
    desktopLabels = null,
  }) {
    if (!id || !/^[a-z0-9][a-z0-9_-]*$/i.test(id)) {
      throw new ConfigStoreError('Provider ID must contain only letters, numbers, hyphens, or underscores.');
    }
    if (!baseURL || !/^https?:\/\/.+/i.test(baseURL.trim())) {
      throw new ConfigStoreError('Base URL must start with http:// or https://.');
    }

    const backup = await createBackup(`upsert-${id}`);
    const { jsonDoc, authDoc, metaDoc } = await readDocuments();
    const labelStyle = resolveDesktopLabelStyle(metaDoc, desktopLabels);
    const nextJson = ensureBaseJsonDoc(jsonDoc);
    const nextAuth = structuredClone(authDoc);

    const existingProvider = nextJson.providers[id] ?? {};
    const existingSettings = existingProvider.settings ?? {};
    const cleanBaseURL = baseURL.trim().replace(/\/+$/, '');
    const nextSettings = { ...existingSettings, baseURL: cleanBaseURL };

    const isApiKeyMode = authMode === 'authJson' || authMode === 'apiKey';
    if (authMode === 'envVar') {
      if (!envVarName || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(envVarName.trim())) {
        throw new ConfigStoreError('Environment variable name must be a valid identifier like MY_API_KEY.');
      }
      nextSettings.apiKey = `{env:${envVarName.trim()}}`;
      delete nextAuth[id];
    } else if (isApiKeyMode) {
      delete nextSettings.apiKey;
      if (apiKey && apiKey.trim()) {
        nextAuth[id] = { type: 'api', key: apiKey.trim() };
      }
    } else if (authMode === 'none') {
      delete nextSettings.apiKey;
    }

    const nextModels = { ...(existingProvider.models ?? {}) };
    for (const m of models) {
      const cachedMeta = metaDoc?.providers?.[id]?.[m.modelID ?? m.alias] ?? null;
      nextModels[m.alias] = buildV2ModelEntry({
        ...m,
        meta: m.meta ?? cachedMeta,
        desktopLabels: labelStyle,
        baseURL: cleanBaseURL,
      });
    }

    const providerEntry = {
      name: name?.trim() || id,
      package: packageName,
      settings: nextSettings,
      models: nextModels,
    };
    if (Array.isArray(existingProvider.env) && existingProvider.env.length > 0) {
      providerEntry.env = existingProvider.env;
    }
    syncCatalogDedupTombstones(providerEntry, true);
    nextJson.providers[id] = providerEntry;

    if (setAsDefaultModelAlias) {
      nextJson.model = `${id}/${setAsDefaultModelAlias}`;
    }

    await writeJsonPretty(paths.opencodeJson, nextJson);
    if (isApiKeyMode || authMode === 'envVar') {
      await writeJsonPretty(paths.authJson, nextAuth);
    }

    if (isApiKeyMode && apiKey && apiKey.trim() && authBridge?.setApiKey) {
      await authBridge.setApiKey({ integrationID: id, key: apiKey.trim(), label: 'API key' });
      invalidateLiveAuthCache();
    } else if (authMode === 'envVar' && authBridge?.removeAuth) {
      await authBridge.removeAuth(id);
      invalidateLiveAuthCache();
    }

    if (typeof desktopLabels === 'boolean' || typeof desktopLabels === 'string') {
      await saveDesktopLabelsPreference(labelStyle);
    }
    await saveProviderModelsMetadataUnlocked(id, models);

    return { backup, providerId: id, targetFile: paths.opencodeJson };
  }

  async function upsertModels(providerId, modelInputs, options = {}) {
    if (!Array.isArray(modelInputs) || modelInputs.length === 0) {
      throw new ConfigStoreError('At least one model is required.');
    }

    const backup = await createBackup(`models-${providerId}`);
    const { jsonDoc, jsoncDoc, metaDoc } = await readDocuments();
    const labelStyle = resolveDesktopLabelStyle(metaDoc, options.desktopLabels);

    if (jsonDoc?.providers?.[providerId] || (!jsoncDoc?.provider?.[providerId] && !jsoncDoc?.providers?.[providerId])) {
      const nextJson = ensureBaseJsonDoc(jsonDoc);
      if (!nextJson.providers[providerId]) {
        throw new ConfigStoreError(`Provider "${providerId}" not found in opencode.json.`);
      }
      const pBaseURL = nextJson.providers[providerId].settings?.baseURL ?? '';
      nextJson.providers[providerId].models = nextJson.providers[providerId].models ?? {};
      for (const modelInput of modelInputs) {
        const cachedMeta = metaDoc?.providers?.[providerId]?.[modelInput.modelID ?? modelInput.alias] ?? null;
        nextJson.providers[providerId].models[modelInput.alias] = buildV2ModelEntry({
          ...modelInput,
          meta: modelInput.meta ?? cachedMeta,
          desktopLabels: labelStyle,
          baseURL: pBaseURL,
        });
      }
      syncCatalogDedupTombstones(nextJson.providers[providerId], true);
      await writeJsonPretty(paths.opencodeJson, nextJson);
      await saveProviderModelsMetadataUnlocked(providerId, modelInputs);
      return { backup, targetFile: paths.opencodeJson, count: modelInputs.length };
    }

    // Provider is defined in opencode.jsonc (V1 or V2)
    const nextJsonc = structuredClone(jsoncDoc);
    const mapKey = nextJsonc.providers ? 'providers' : 'provider';
    const pBaseURL = nextJsonc[mapKey][providerId].settings?.baseURL ?? nextJsonc[mapKey][providerId].options?.baseURL ?? '';
    nextJsonc[mapKey][providerId].models = nextJsonc[mapKey][providerId].models ?? {};
    for (const modelInput of modelInputs) {
      const cachedMeta = metaDoc?.providers?.[providerId]?.[modelInput.modelID ?? modelInput.alias] ?? null;
      const entryOpts = {
        ...modelInput,
        meta: modelInput.meta ?? cachedMeta,
        desktopLabels: labelStyle,
        baseURL: pBaseURL,
      };
      nextJsonc[mapKey][providerId].models[modelInput.alias] =
        mapKey === 'providers' ? buildV2ModelEntry(entryOpts) : buildV1ModelEntry(entryOpts);
    }
    syncCatalogDedupTombstones(nextJsonc[mapKey][providerId], mapKey === 'providers');
    await writeJsonPretty(paths.opencodeJsonc, nextJsonc);
    await saveProviderModelsMetadataUnlocked(providerId, modelInputs);
    return { backup, targetFile: paths.opencodeJsonc, count: modelInputs.length };
  }

  async function syncDesktopLabels({
    providerId = null,
    enabled = null,
    labelStyle = null,
    catalogModelsByProvider = null,
  } = {}) {
    const { jsonDoc, jsoncDoc, metaDoc } = await readDocuments();
    const override = labelStyle ?? enabled;
    const targetStyle = resolveDesktopLabelStyle(metaDoc, override);
    const targetEnabled = targetStyle !== 'none';

    if (labelStyle !== null || typeof enabled === 'boolean') {
      await saveDesktopLabelsPreference(targetStyle);
    }

    let updatedModels = 0;
    let updatedProviders = 0;
    const updatedFiles = [];
    const nextMeta = structuredClone(metaDoc ?? { providers: {} });
    nextMeta.providers = nextMeta.providers ?? {};
    let metaChanged = false;

    const enrichMap = (docMap, isV2) => {
      let fileTouched = false;
      for (const [pid, rawProvider] of Object.entries(docMap ?? {})) {
        if (providerId && pid !== providerId) continue;
        if (!rawProvider?.models || typeof rawProvider.models !== 'object') continue;
        const pBaseURL = rawProvider.settings?.baseURL ?? rawProvider.options?.baseURL ?? '';
        nextMeta.providers[pid] = nextMeta.providers[pid] ?? {};
        const pMeta = nextMeta.providers[pid];
        updatedProviders++;

        for (const [alias, rawModel] of Object.entries(rawProvider.models)) {
          if (!rawModel || typeof rawModel !== 'object' || isCatalogDedupTombstone(rawModel)) continue;
          const prevSerialized = JSON.stringify(rawModel);
          const modelID = rawModel.modelID ?? rawModel.id ?? alias;
          const cached = pMeta[modelID] ?? pMeta[alias] ?? null;
          const baseName = stripDesktopLabels(rawModel.name ?? cached?.displayName ?? alias);
          const inferredNatures = detectModelNatures({
            id: modelID,
            name: baseName,
            capabilities: rawModel.capabilities,
            compatibility: rawModel.compatibility,
            architecture: rawModel.modalities
              ? {
                  input_modalities: rawModel.modalities.input,
                  output_modalities: rawModel.modalities.output,
                }
              : undefined,
            reasoning: rawModel.reasoning === true ? true : undefined,
            type: rawModel.type,
          });
          const natures =
            Array.isArray(cached?.natures) && cached.natures.length > 0
              ? Array.from(
                  new Set([...cached.natures, ...inferredNatures.filter((n) => n !== 'text')])
                )
              : inferredNatures;

          const rawCost = Array.isArray(rawModel.cost) ? rawModel.cost[0] : rawModel.cost;
          const rawCostTier =
            rawCost && typeof rawCost.input === 'number' && typeof rawCost.output === 'number'
              ? rawCost.input === 0 && rawCost.output === 0
                ? 'free'
                : 'paid'
              : 'unknown';
          const pricingTier =
            cached?.pricingTier && cached.pricingTier !== 'unknown'
              ? cached.pricingTier
              : rawCostTier !== 'unknown'
                ? rawCostTier
                : detectPricingTier(modelID, pBaseURL);

          const resolvedCost =
            Number.isFinite(cached?.costInput) && Number.isFinite(cached?.costOutput)
              ? { input: Number(cached.costInput), output: Number(cached.costOutput) }
              : extractCostValues(null, pricingTier);
          const modalities = extractModalitiesFromNatures(natures);
          const formattedName = formatDesktopModelName(baseName, { pricingTier, natures }, targetStyle);

          if (isV2 && rawModel.disabled === true) {
            const snapshotted = mergeRichModelMetadata(cached ?? {}, {
              ...rawModel,
              name: baseName,
              meta: {
                pricingTier,
                natures,
                costInput: resolvedCost?.input ?? cached?.costInput ?? null,
                costOutput: resolvedCost?.output ?? cached?.costOutput ?? null,
              },
            });
            if (JSON.stringify(cached) !== JSON.stringify(snapshotted)) {
              pMeta[modelID] = snapshotted;
              metaChanged = true;
            }
            const compact = { name: formattedName, disabled: true };
            if (rawModel.modelID && rawModel.modelID !== alias) {
              compact.modelID = rawModel.modelID;
            }
            rawProvider.models[alias] = compact;
            updatedModels++;
            if (JSON.stringify(compact) !== prevSerialized) {
              fileTouched = true;
            }
            continue;
          }

          rawModel.name = formattedName;

          if (isV2) {
            if (rawModel.capabilities || modalities.input.length > 1 || modalities.output.length > 1) {
              rawModel.capabilities = {
                ...(rawModel.capabilities ?? {}),
                input: modalities.input,
                output: modalities.output,
              };
            }
            if (!rawModel.cost && resolvedCost) {
              rawModel.cost = resolvedCost;
            }
          } else {
            if (modalities.attachment) {
              rawModel.attachment = true;
            }
            if (modalities.input.length > 1 || modalities.output.length > 1) {
              rawModel.modalities = {
                input: modalities.input,
                output: modalities.output,
              };
            }
            if (natures.includes('thinking') && rawModel.reasoning === undefined) {
              rawModel.reasoning = true;
            }
            if (!rawModel.cost && resolvedCost) {
              rawModel.cost = resolvedCost;
            }
          }

          updatedModels++;
          if (JSON.stringify(rawModel) !== prevSerialized) {
            fileTouched = true;
          }
        }
        const extraCatalogKeys =
          catalogModelsByProvider && Array.isArray(catalogModelsByProvider[pid])
            ? catalogModelsByProvider[pid]
            : null;
        const dedupRes = syncCatalogDedupTombstones(rawProvider, isV2, extraCatalogKeys);
        if (dedupRes.changed) {
          fileTouched = true;
        }
      }
      return fileTouched;
    };

    const nextJson = jsonDoc?.providers ? structuredClone(jsonDoc) : null;
    const jsonChanged = Boolean(nextJson?.providers && enrichMap(nextJson.providers, true));

    const nextJsonc = jsoncDoc ? structuredClone(jsoncDoc) : null;
    const jsoncMapKey = nextJsonc?.providers ? 'providers' : 'provider';
    const jsoncChanged = Boolean(
      nextJsonc?.[jsoncMapKey] && enrichMap(nextJsonc[jsoncMapKey], jsoncMapKey === 'providers')
    );

    if (providerId && updatedProviders === 0) {
      throw new ConfigStoreError(`Provider "${providerId}" was not found.`);
    }

    let backup = null;
    if (jsonChanged || jsoncChanged) {
      backup = await createBackup(`desktop-labels-${providerId || 'all'}`);
      if (jsonChanged) {
        await writeJsonPretty(paths.opencodeJson, nextJson);
        updatedFiles.push(paths.opencodeJson);
      }
      if (jsoncChanged) {
        await writeJsonPretty(paths.opencodeJsonc, nextJsonc);
        updatedFiles.push(paths.opencodeJsonc);
      }
    }
    if (metaChanged) {
      await writeJsonPretty(paths.metadataJson, nextMeta);
    }

    return {
      backup,
      enabled: targetEnabled,
      labelStyle: targetStyle,
      updatedModels,
      updatedProviders,
      updatedFiles,
    };
  }

  async function upsertModel(providerId, modelInput) {
    return upsertModels(providerId, [modelInput]);
  }

  async function reconcileProviderModels(
    providerId,
    {
      upsertModels: toUpsert = [],
      removeAliases = [],
      pruneMetadataIds = [],
      reason = `auto-sync-${providerId}`,
      keepAutoBackups = 15,
      desktopLabels = null,
    } = {}
  ) {
    const { jsonDoc, jsoncDoc, metaDoc } = await readDocuments();
    const labelStyle = resolveDesktopLabelStyle(metaDoc, desktopLabels);

    const inJson = Boolean(jsonDoc?.providers?.[providerId]);
    const jsoncMapKey = jsoncDoc?.providers?.[providerId]
      ? 'providers'
      : jsoncDoc?.provider?.[providerId]
        ? 'provider'
        : null;

    if (!inJson && !jsoncMapKey) {
      throw new ConfigStoreError(`Provider "${providerId}" not found.`);
    }

    const doc = structuredClone(inJson ? jsonDoc : jsoncDoc);
    const providerObj = inJson ? doc.providers[providerId] : doc[jsoncMapKey][providerId];
    const isV2 = inJson || jsoncMapKey === 'providers';
    const baseURL = providerObj.settings?.baseURL ?? providerObj.options?.baseURL ?? '';
    providerObj.models = providerObj.models ?? {};

    let added = 0;
    let updated = 0;
    let removed = 0;
    let activeChanged = 0;

    for (const alias of removeAliases) {
      if (Object.prototype.hasOwnProperty.call(providerObj.models, alias)) {
        const wasDisabled = isV2
          ? Boolean(providerObj.models[alias]?.disabled)
          : Array.isArray(providerObj.blacklist) && providerObj.blacklist.includes(alias);
        delete providerObj.models[alias];
        removed++;
        if (!wasDisabled) activeChanged++;
        if (doc.model === `${providerId}/${alias}`) {
          delete doc.model;
        }
      }
    }

    const providerRule = metaDoc?.settings?.providerRules?.[providerId] ?? null;

    for (const modelInput of toUpsert) {
      const existed = Object.prototype.hasOwnProperty.call(providerObj.models, modelInput.alias);
      const cachedMeta = metaDoc?.providers?.[providerId]?.[modelInput.modelID ?? modelInput.alias] ?? null;
      const effectiveMeta = modelInput.meta ?? cachedMeta;
      const resolvedTier =
        effectiveMeta?.pricingTier && effectiveMeta.pricingTier !== 'unknown'
          ? effectiveMeta.pricingTier
          : detectPricingTier(modelInput.modelID ?? modelInput.alias, baseURL);
      const existingDisabled = existed
        ? isV2
          ? Boolean(providerObj.models[modelInput.alias]?.disabled)
          : Array.isArray(providerObj.blacklist) && providerObj.blacklist.includes(modelInput.alias)
        : null;
      const tierChanged =
        existed && cachedMeta?.pricingTier && cachedMeta.pricingTier !== resolvedTier;
      const ruledForTier = resolveModelDisabledByRule(providerRule, resolvedTier);
      const prevDisabled = !existed
        ? ruledForTier ?? false
        : tierChanged && ruledForTier !== null
          ? ruledForTier
          : existingDisabled;
      const entryOpts = {
        ...modelInput,
        meta: effectiveMeta,
        desktopLabels: labelStyle,
        baseURL,
        disabled: prevDisabled,
      };
      const built = isV2 ? buildV2ModelEntry(entryOpts) : buildV1ModelEntry(entryOpts);
      if (!isV2 && (!existed || tierChanged)) {
        const nextBlacklist = new Set(Array.isArray(providerObj.blacklist) ? providerObj.blacklist : []);
        if (prevDisabled) nextBlacklist.add(modelInput.alias);
        else nextBlacklist.delete(modelInput.alias);
        if (nextBlacklist.size > 0) providerObj.blacklist = Array.from(nextBlacklist);
        else delete providerObj.blacklist;
      }
      const prevSerialized = existed ? JSON.stringify(providerObj.models[modelInput.alias]) : null;
      const nextSerialized = JSON.stringify(built);
      if (!existed) {
        providerObj.models[modelInput.alias] = built;
        added++;
        if (!prevDisabled) activeChanged++;
      } else if (prevSerialized !== nextSerialized) {
        providerObj.models[modelInput.alias] = built;
        updated++;
        if (!existingDisabled || !prevDisabled) activeChanged++;
      }
    }

    const dedupRes = syncCatalogDedupTombstones(providerObj, isV2);
    const configChanged = added > 0 || updated > 0 || removed > 0 || dedupRes.changed;
    let backup = null;
    if (configChanged) {
      backup = await createBackup(reason);
      await writeJsonPretty(inJson ? paths.opencodeJson : paths.opencodeJsonc, doc);
      if (reason.startsWith('auto-sync')) {
        await pruneAutoSyncBackups(keepAutoBackups);
      }
    }

    // Update cached metadata (add/update entries + prune removed model IDs)
    const nextMeta = structuredClone(metaDoc ?? { providers: {} });
    nextMeta.providers = nextMeta.providers ?? {};
    const prevProviderMeta = nextMeta.providers[providerId] ?? {};
    const nextProviderMeta = { ...prevProviderMeta };
    let metaChanged = false;

    for (const id of pruneMetadataIds) {
      if (Object.prototype.hasOwnProperty.call(nextProviderMeta, id)) {
        delete nextProviderMeta[id];
        metaChanged = true;
      }
    }

    for (const item of toUpsert) {
      const modelID = item?.modelID ?? item?.alias;
      const meta = item?.meta;
      if (!modelID || !meta || (!meta.pricingTier && !Array.isArray(meta.natures))) continue;
      const normalized = mergeRichModelMetadata(nextProviderMeta[modelID] ?? {}, item);
      if (JSON.stringify(nextProviderMeta[modelID]) !== JSON.stringify(normalized)) {
        nextProviderMeta[modelID] = normalized;
        metaChanged = true;
      }
    }

    if (metaChanged) {
      nextMeta.providers[providerId] = nextProviderMeta;
      await writeJsonPretty(paths.metadataJson, nextMeta);
    }

    return {
      changed: configChanged || metaChanged,
      configChanged,
      metaChanged,
      added,
      updated,
      removed,
      activeChanged,
      backup,
      targetFile: inJson ? paths.opencodeJson : paths.opencodeJsonc,
    };
  }

  async function removeModel(providerId, modelAlias) {
    const backup = await createBackup(`remove-model-${providerId}`);
    const { jsonDoc, jsoncDoc } = await readDocuments();

    if (jsonDoc?.providers?.[providerId]?.models?.[modelAlias]) {
      const nextJson = structuredClone(jsonDoc);
      delete nextJson.providers[providerId].models[modelAlias];
      if (nextJson.model === `${providerId}/${modelAlias}`) {
        delete nextJson.model;
      }
      syncCatalogDedupTombstones(nextJson.providers[providerId], true);
      await writeJsonPretty(paths.opencodeJson, nextJson);
      return { backup, targetFile: paths.opencodeJson };
    }

    const mapKey = jsoncDoc?.providers?.[providerId] ? 'providers' : 'provider';
    if (jsoncDoc?.[mapKey]?.[providerId]?.models?.[modelAlias]) {
      const nextJsonc = structuredClone(jsoncDoc);
      delete nextJsonc[mapKey][providerId].models[modelAlias];
      if (nextJsonc.model === `${providerId}/${modelAlias}`) {
        delete nextJsonc.model;
      }
      syncCatalogDedupTombstones(nextJsonc[mapKey][providerId], mapKey === 'providers');
      await writeJsonPretty(paths.opencodeJsonc, nextJsonc);
      return { backup, targetFile: paths.opencodeJsonc };
    }

    throw new ConfigStoreError(`Model "${providerId}/${modelAlias}" was not found.`);
  }

  async function removeProvider(providerId, { removeAuth = true } = {}) {
    const backup = await createBackup(`remove-provider-${providerId}`);
    const { jsonDoc, jsoncDoc, authDoc } = await readDocuments();
    let changed = false;

    if (jsonDoc?.providers?.[providerId]) {
      const nextJson = structuredClone(jsonDoc);
      delete nextJson.providers[providerId];
      if (typeof nextJson.model === 'string' && nextJson.model.startsWith(`${providerId}/`)) {
        delete nextJson.model;
      }
      await writeJsonPretty(paths.opencodeJson, nextJson);
      changed = true;
    }

    const mapKey = jsoncDoc?.providers?.[providerId] ? 'providers' : 'provider';
    if (jsoncDoc?.[mapKey]?.[providerId]) {
      const nextJsonc = structuredClone(jsoncDoc);
      delete nextJsonc[mapKey][providerId];
      if (typeof nextJsonc.model === 'string' && nextJsonc.model.startsWith(`${providerId}/`)) {
        delete nextJsonc.model;
      }
      await writeJsonPretty(paths.opencodeJsonc, nextJsonc);
      changed = true;
    }

    if (removeAuth && authDoc[providerId]) {
      const nextAuth = structuredClone(authDoc);
      delete nextAuth[providerId];
      await writeJsonPretty(paths.authJson, nextAuth);
      changed = true;
    }

    if (removeAuth && authBridge?.removeAuth) {
      const removed = await authBridge.removeAuth(providerId);
      if (removed?.removed > 0) changed = true;
      invalidateLiveAuthCache();
    }

    if (!changed) {
      throw new ConfigStoreError(`Provider "${providerId}" was not found.`);
    }

    return { backup };
  }

  async function setProviderAuth(providerId, { mode, apiKey = '', envVarName = '' }) {
    const backup = await createBackup(`auth-${providerId}`);
    const { jsonDoc, jsoncDoc, authDoc } = await readDocuments();
    const nextAuth = structuredClone(authDoc);

    if (mode === 'authJson' || mode === 'apiKey') {
      if (!apiKey.trim()) throw new ConfigStoreError('API key cannot be empty.');
      nextAuth[providerId] = { type: 'api', key: apiKey.trim() };
      await writeJsonPretty(paths.authJson, nextAuth);

      // Clear any {env:...} override in opencode.json if present
      if (jsonDoc?.providers?.[providerId]?.settings?.apiKey) {
        const nextJson = structuredClone(jsonDoc);
        delete nextJson.providers[providerId].settings.apiKey;
        await writeJsonPretty(paths.opencodeJson, nextJson);
      }

      if (authBridge?.setApiKey) {
        await authBridge.setApiKey({
          integrationID: providerId,
          key: apiKey.trim(),
          label: 'API key',
        });
      }
      invalidateLiveAuthCache();
      return { backup };
    }

    if (mode === 'envVar') {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(envVarName.trim())) {
        throw new ConfigStoreError('Invalid environment variable name.');
      }
      if (jsonDoc?.providers?.[providerId]) {
        const nextJson = structuredClone(jsonDoc);
        nextJson.providers[providerId].settings = nextJson.providers[providerId].settings ?? {};
        nextJson.providers[providerId].settings.apiKey = `{env:${envVarName.trim()}}`;
        await writeJsonPretty(paths.opencodeJson, nextJson);
      } else {
        const mapKey = jsoncDoc?.providers?.[providerId] ? 'providers' : 'provider';
        if (!jsoncDoc?.[mapKey]?.[providerId]) {
          throw new ConfigStoreError(`Provider "${providerId}" not found.`);
        }
        const nextJsonc = structuredClone(jsoncDoc);
        const optKey = mapKey === 'providers' ? 'settings' : 'options';
        nextJsonc[mapKey][providerId][optKey] = nextJsonc[mapKey][providerId][optKey] ?? {};
        nextJsonc[mapKey][providerId][optKey].apiKey = `{env:${envVarName.trim()}}`;
        await writeJsonPretty(paths.opencodeJsonc, nextJsonc);
      }
      if (nextAuth[providerId]) {
        delete nextAuth[providerId];
        await writeJsonPretty(paths.authJson, nextAuth);
      }
      if (authBridge?.removeAuth) {
        await authBridge.removeAuth(providerId);
      }
      invalidateLiveAuthCache();
      return { backup };
    }

    if (mode === 'clear') {
      delete nextAuth[providerId];
      await writeJsonPretty(paths.authJson, nextAuth);
      if (authBridge?.removeAuth) {
        await authBridge.removeAuth(providerId);
      }
      invalidateLiveAuthCache();
      return { backup };
    }

    throw new ConfigStoreError(`Unsupported auth mode: ${mode}`);
  }

  async function setDefaultModel(modelRef) {
    const backup = await createBackup('default-model');
    const { jsonDoc } = await readDocuments();
    const nextJson = ensureBaseJsonDoc(jsonDoc);
    if (modelRef) {
      nextJson.model = modelRef;
    } else {
      delete nextJson.model;
    }
    await writeJsonPretty(paths.opencodeJson, nextJson);
    return { backup };
  }

  async function getResolvedApiKey(providerId, { skipLiveAuth = false } = {}) {
    const { jsonDoc, jsoncDoc, authDoc } = await readDocuments();
    const raw =
      jsonDoc?.providers?.[providerId] ??
      jsoncDoc?.providers?.[providerId] ??
      jsoncDoc?.provider?.[providerId];
    const inline = raw?.settings?.apiKey ?? raw?.options?.apiKey;
    if (typeof inline === 'string') {
      const m = inline.match(/^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/);
      if (m) return process.env[m[1]] ?? '';
      return inline;
    }
    if (typeof authDoc?.[providerId]?.key === 'string' && authDoc[providerId].key.trim()) {
      return authDoc[providerId].key.trim();
    }
    const mergedAuth = await mergeLiveAuth(authDoc, { skipLiveAuth });
    return mergedAuth?.[providerId]?.key ?? '';
  }

  async function setModelsVisibility({
    providerId = null,
    scope = 'all',
    enabled = true,
    aliases = null,
    persistRule = true,
  } = {}) {
    const allowedScopes = new Set(['all', 'free', 'paid', 'free-only', 'paid-only', 'model']);
    if (!allowedScopes.has(scope)) {
      throw new ConfigStoreError(`Unsupported visibility scope: ${scope}`);
    }
    const aliasSet = Array.isArray(aliases) ? new Set(aliases) : null;
    const { jsonDoc, jsoncDoc, metaDoc } = await readDocuments();
    const backup = await createBackup(`visibility-${providerId || 'all'}-${scope}`);
    const nextMeta = structuredClone(metaDoc ?? { providers: {} });
    nextMeta.settings = nextMeta.settings ?? {};
    nextMeta.settings.providerRules = nextMeta.settings.providerRules ?? {};

    let updatedModels = 0;
    let updatedProviders = 0;
    const updatedFiles = [];
    const labelStyle = resolveDesktopLabelStyle(metaDoc);
    nextMeta.providers = nextMeta.providers ?? {};
    let metaChanged = false;

    const applyToMap = (docMap, isV2) => {
      let fileTouched = false;
      for (const [pid, rawProvider] of Object.entries(docMap ?? {})) {
        if (providerId && pid !== providerId) continue;
        if (!rawProvider?.models || typeof rawProvider.models !== 'object') continue;
        const pBaseURL = rawProvider.settings?.baseURL ?? rawProvider.options?.baseURL ?? '';
        nextMeta.providers[pid] = nextMeta.providers[pid] ?? {};
        const pMeta = nextMeta.providers[pid];
        const blacklistSet = new Set(Array.isArray(rawProvider.blacklist) ? rawProvider.blacklist : []);
        let providerChanged = false;
        updatedProviders++;

        for (const [alias, rawModel] of Object.entries(rawProvider.models)) {
          if (!rawModel || typeof rawModel !== 'object' || isCatalogDedupTombstone(rawModel)) continue;
          const modelID = rawModel.modelID ?? rawModel.id ?? alias;
          const cached = pMeta[modelID] ?? pMeta[alias] ?? null;
          const rawCost = Array.isArray(rawModel.cost) ? rawModel.cost[0] : rawModel.cost;
          const rawCostTier =
            rawCost && typeof rawCost.input === 'number' && typeof rawCost.output === 'number'
              ? rawCost.input === 0 && rawCost.output === 0
                ? 'free'
                : 'paid'
              : 'unknown';
          const pricingTier =
            cached?.pricingTier && cached.pricingTier !== 'unknown'
              ? cached.pricingTier
              : rawCostTier !== 'unknown'
                ? rawCostTier
                : detectPricingTier(modelID, pBaseURL);

          let matches = true;
          let targetEnabled = Boolean(enabled);
          if (scope === 'model') {
            matches = Boolean(aliasSet?.has(alias));
          } else if (scope === 'free') {
            matches = pricingTier === 'free';
          } else if (scope === 'paid') {
            matches = pricingTier === 'paid';
          } else if (scope === 'free-only') {
            matches = true;
            targetEnabled = pricingTier === 'free';
          } else if (scope === 'paid-only') {
            matches = true;
            targetEnabled = pricingTier === 'paid';
          }
          if (!matches) continue;

          if (isV2) {
            const wasDisabled = Boolean(rawModel.disabled);
            const prevSerialized = JSON.stringify(rawModel);
            const snapshotted = mergeRichModelMetadata(cached ?? {}, {
              ...rawModel,
              meta: {
                pricingTier,
                natures:
                  cached?.natures ??
                  detectModelNatures({
                    id: modelID,
                    name: stripDesktopLabels(rawModel.name ?? cached?.displayName ?? alias),
                    capabilities: rawModel.capabilities,
                    compatibility: rawModel.compatibility,
                  }),
                costInput: rawCost?.input ?? cached?.costInput ?? null,
                costOutput: rawCost?.output ?? cached?.costOutput ?? null,
              },
            });
            if (JSON.stringify(cached) !== JSON.stringify(snapshotted)) {
              pMeta[modelID] = snapshotted;
              metaChanged = true;
            }
            if (!targetEnabled) {
              const compact = {
                name: rawModel.name ?? formatDesktopModelName(cached?.displayName ?? alias, snapshotted, labelStyle),
                disabled: true,
              };
              if (rawModel.modelID && rawModel.modelID !== alias) {
                compact.modelID = rawModel.modelID;
              }
              rawProvider.models[alias] = compact;
              if (!wasDisabled) {
                updatedModels++;
                providerChanged = true;
              } else if (JSON.stringify(compact) !== prevSerialized) {
                providerChanged = true;
              }
            } else if (wasDisabled || Object.prototype.hasOwnProperty.call(rawModel, 'disabled')) {
              const rebuilt = buildV2ModelEntry({
                alias,
                name: stripDesktopLabels(rawModel.name ?? cached?.displayName ?? alias),
                modelID: rawModel.modelID ?? (modelID !== alias ? modelID : ''),
                contextLimit: rawModel.limit?.context ?? snapshotted.contextLimit,
                outputLimit: rawModel.limit?.output ?? snapshotted.outputLimit,
                tools: rawModel.capabilities?.tools ?? snapshotted.tools ?? true,
                reasoning: Boolean(
                  rawModel.capabilities?.reasoning?.supported ||
                    rawModel.compatibility?.reasoningField ||
                    snapshotted.reasoning ||
                    snapshotted.natures?.includes('thinking')
                ),
                reasoningField:
                  rawModel.compatibility?.reasoningField ??
                  snapshotted.reasoningField ??
                  'reasoning_content',
                enableThinkingParam: Boolean(
                  rawModel.body?.chat_template_kwargs?.enable_thinking ??
                    snapshotted.enableThinkingParam
                ),
                meta: snapshotted,
                desktopLabels: labelStyle,
                baseURL: pBaseURL,
                disabled: false,
              });
              rawProvider.models[alias] = rebuilt;
              updatedModels++;
              providerChanged = true;
            }
          } else {
            const wasBlacklisted = blacklistSet.has(alias);
            if (!targetEnabled) {
              blacklistSet.add(alias);
              if (!wasBlacklisted) {
                updatedModels++;
                providerChanged = true;
              }
            } else if (wasBlacklisted) {
              blacklistSet.delete(alias);
              updatedModels++;
              providerChanged = true;
            }
          }
        }

        if (!isV2 && providerChanged) {
          if (blacklistSet.size > 0) {
            rawProvider.blacklist = Array.from(blacklistSet);
          } else {
            delete rawProvider.blacklist;
          }
        }

        if (persistRule && scope !== 'model') {
          const prevRule = nextMeta.settings.providerRules[pid] ?? {};
          nextMeta.settings.providerRules[pid] = {
            ...prevRule,
            ...buildRulePatchFromScope(scope, Boolean(enabled)),
            updatedAt: new Date().toISOString(),
          };
        }

        if (providerChanged) {
          fileTouched = true;
        }
      }
      return fileTouched;
    };

    let nextJson = jsonDoc ? structuredClone(jsonDoc) : null;
    let jsonTouched = false;
    if (nextJson) {
      const mapKey = nextJson.providers ? 'providers' : 'provider';
      if (nextJson[mapKey] && applyToMap(nextJson[mapKey], mapKey === 'providers')) {
        jsonTouched = true;
      }
    }

    if (jsoncDoc) {
      const nextJsonc = structuredClone(jsoncDoc);
      const mapKey = nextJsonc.providers ? 'providers' : 'provider';
      let jsoncTouched = Boolean(nextJsonc[mapKey] && applyToMap(nextJsonc[mapKey], mapKey === 'providers'));

      // OpenCode v2.6+ ignores V1 `blacklist`; promote any V1 provider with disabled models to V2 `opencode.json`.
      if (mapKey === 'provider' && nextJsonc.provider) {
        for (const [pid, rawV1] of Object.entries(nextJsonc.provider)) {
          if (providerId && pid !== providerId) continue;
          const hasDisabled =
            (Array.isArray(rawV1?.blacklist) && rawV1.blacklist.length > 0) ||
            Object.values(rawV1?.models ?? {}).some((m) => m?.disabled === true);
          if (!hasDisabled) continue;
          nextJson = ensureBaseJsonDoc(nextJson);
          if (!nextJson.providers[pid]) {
            nextJson.providers[pid] = convertV1ProviderToV2(rawV1);
            jsonTouched = true;
          }
          delete nextJsonc.provider[pid];
          jsoncTouched = true;
        }
      }

      if (jsoncTouched) {
        await writeJsonPretty(paths.opencodeJsonc, nextJsonc);
        updatedFiles.push(paths.opencodeJsonc);
      }
    }

    if (jsonTouched && nextJson) {
      await writeJsonPretty(paths.opencodeJson, nextJson);
      updatedFiles.push(paths.opencodeJson);
    }

    if (providerId && updatedProviders === 0) {
      throw new ConfigStoreError(`Provider "${providerId}" was not found.`);
    }

    if (metaChanged || (persistRule && scope !== 'model')) {
      await writeJsonPretty(paths.metadataJson, nextMeta);
    }

    return {
      backup,
      scope,
      enabled: Boolean(enabled),
      updatedModels,
      updatedProviders,
      updatedFiles,
      providerRules: nextMeta.settings.providerRules,
    };
  }

  return {
    paths,
    loadState,
    createBackup,
    listBackups,
    restoreBackup: (...args) => withWriteLock(() => restoreBackup(...args)),
    upsertProvider: (...args) => withWriteLock(() => upsertProvider(...args)),
    upsertModel,
    upsertModels: (...args) => withWriteLock(() => upsertModels(...args)),
    removeModel: (...args) => withWriteLock(() => removeModel(...args)),
    removeProvider: (...args) => withWriteLock(() => removeProvider(...args)),
    setProviderAuth: (...args) => withWriteLock(() => setProviderAuth(...args)),
    setDefaultModel: (...args) => withWriteLock(() => setDefaultModel(...args)),
    getResolvedApiKey,
    saveProviderModelsMetadata: (...args) =>
      withWriteLock(() => saveProviderModelsMetadataUnlocked(...args)),
    syncDesktopLabels: (...args) => withWriteLock(() => syncDesktopLabels(...args)),
    setAutoSyncPreference: (...args) => withWriteLock(() => setAutoSyncPreference(...args)),
    saveProviderVisibilityRule: (...args) =>
      withWriteLock(() => saveProviderVisibilityRule(...args)),
    setModelsVisibility: (...args) => withWriteLock(() => setModelsVisibility(...args)),
    recordAutoSyncTimestamp: (...args) => withWriteLock(() => recordAutoSyncTimestamp(...args)),
    reconcileProviderModels: (...args) => withWriteLock(() => reconcileProviderModels(...args)),
  };
}
