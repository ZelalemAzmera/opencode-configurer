import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigStoreError, createConfigStore } from '../core/configStore.mjs';
import {
  getBadgeFontStatus,
  installColorPillFont,
  restoreColorPillFont,
} from '../core/badgeFont.mjs';
import {
  CODEX_DEFAULT_BRIDGE_HOST,
  disconnectCodexStandaloneProvider,
  getStandaloneCodexOAuthAttempt,
  getStandaloneCodexStatus,
  importCodexCliSession,
  startStandaloneCodexOAuth,
  syncCodexStandaloneProvider,
} from '../core/codexAuth.mjs';
import { ensureCodexBridgeRunning, resolveCodexBridgePort } from '../core/codexBridge.mjs';
import { isTcpPortOpen, syncBackgroundAutostart } from '../core/fccAutoStart.mjs';
import {
  ensureRuntimeOpenCodePlugin,
  inspectRuntimePluginStatus,
  removeRuntimeOpenCodePlugin,
} from '../core/runtimePlugin.mjs';
import {
  DesktopPatcherError,
  applyDesktopPatch,
  inspectDesktopPatch,
  restoreDesktopPatch,
} from '../core/desktopPatcher.mjs';
import {
  listOpenCodeCatalogModels,
  reloadOpenCodeConfig,
  validateOpenCodeConfig,
} from '../core/opencodeCli.mjs';
import { PROVIDER_PRESETS, buildModelsFromFetched, inferApiFormat } from '../core/presets.mjs';
import {
  fetchRemoteModels,
  probeProviderModelsHealth,
  testProviderConnection,
} from '../core/providerClient.mjs';
import { syncAllProviders, syncProvider } from '../core/providerSync.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PUBLIC_DIR = path.join(__dirname, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function readJsonBody(req, maxBytes = 1024 * 1024) {
  const chunks = [];
  let total = 0;

  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new HttpError(413, 'Request payload too large.');
    }
    chunks.push(chunk);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};

  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'Invalid JSON body.');
  }
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function serveStaticFile(res, publicDir, requestPathname) {
  const rel = requestPathname === '/' ? 'index.html' : requestPathname.replace(/^\/+/, '');
  const resolvedRoot = path.resolve(publicDir);
  const resolvedFile = path.resolve(resolvedRoot, rel);

  if (!resolvedFile.startsWith(resolvedRoot + path.sep) && resolvedFile !== resolvedRoot) {
    sendJson(res, 403, { error: 'Forbidden' });
    return;
  }

  try {
    const content = await fs.readFile(resolvedFile);
    const ext = path.extname(resolvedFile).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(content);
  } catch (err) {
    if (err.code === 'ENOENT') {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }
    throw err;
  }
}

export function createWebServer({
  store = createConfigStore(),
  validateConfig = validateOpenCodeConfig,
  reloadConfig = reloadOpenCodeConfig,
  listCatalogModels = listOpenCodeCatalogModels,
  codexOps = {},
  fetchImpl = globalThis.fetch,
  publicDir = DEFAULT_PUBLIC_DIR,
  autoValidate = true,
  desktopAsarPath = undefined,
  badgeFontOverrides = {},
} = {}) {
  const bridgePort = codexOps.bridgePort ?? resolveCodexBridgePort();
  const ensureBridgeFn =
    codexOps.ensureBridge ??
    (autoValidate
      ? () =>
          ensureCodexBridgeRunning({
            waitReadyMs: 4000,
            port: bridgePort,
            paths: codexOps.paths,
          })
      : async () => ({
          ok: true,
          alreadyRunning: true,
          started: false,
          ready: true,
          host: CODEX_DEFAULT_BRIDGE_HOST,
          port: bridgePort,
        }));
  const getCodexStatusFn =
    codexOps.getStatus ??
    (async (storeState = null) => {
      const st = storeState ?? (await store.loadState().catch(() => null));
      const bridgeRunning =
        codexOps.bridgeRunning ??
        (autoValidate
          ? await isTcpPortOpen(CODEX_DEFAULT_BRIDGE_HOST, bridgePort, 200).catch(() => false)
          : false);
      return getStandaloneCodexStatus({
        storeState: st,
        paths: codexOps.paths,
        bridgeRunning,
        bridgePort,
      });
    });
  async function runOptionalValidation(backup) {
    if (!autoValidate) {
      return { checked: false, ok: true, rolledBack: false };
    }
    const validation = await validateConfig();
    if (validation.ok) {
      return { checked: true, ok: true, documentCount: validation.documentCount, rolledBack: false };
    }
    let rolledBack = false;
    if (backup?.backupId) {
      await store.restoreBackup(backup.backupId);
      rolledBack = true;
    }
    return {
      checked: true,
      ok: false,
      error: validation.error,
      rolledBack,
    };
  }

  async function handleApi(req, res, pathname, parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1')) {
    const method = req.method ?? 'GET';

    if (method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, { ok: true, service: 'opencode-configurer', pid: process.pid });
      return;
    }

    if (method === 'GET' && pathname === '/api/state') {
      const runtimeOpts = codexOps?.paths ?? (store?.paths ? { configDir: store.paths.configDir } : {});
      const [state, backups, desktopPatch, badgeFont, runtimePlugin] = await Promise.all([
        store.loadState(),
        store.listBackups(),
        inspectDesktopPatch(desktopAsarPath).catch(() => ({
          supported: false,
          installed: false,
          patched: false,
          hasBackup: false,
        })),
        getBadgeFontStatus(badgeFontOverrides).catch(() => ({
          available: false,
          fontInstalled: false,
          desktopFontActive: false,
        })),
        inspectRuntimePluginStatus(runtimeOpts).catch(() => ({
          installed: false,
          autostartEnabled: false,
        })),
      ]);
      const codexStatus = await getCodexStatusFn(state).catch(() => null);
      sendJson(res, 200, {
        ...state,
        desktopPatch,
        badgeFont,
        runtimePlugin,
        codexStatus,
        presets: PROVIDER_PRESETS,
        backupsCount: backups.length,
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/runtime-plugin') {
      const body = await readJsonBody(req);
      const runtimeOpts = codexOps?.paths ?? (store?.paths ? { configDir: store.paths.configDir } : {});
      const enable = body.enable !== false;
      const pluginRes = enable
        ? await ensureRuntimeOpenCodePlugin({ bridgePort, paths: runtimeOpts })
        : await removeRuntimeOpenCodePlugin(runtimeOpts);
      let autostartRes = null;
      if (body.disableAutostart === true) {
        autostartRes = await syncBackgroundAutostart({ enable: false, ...runtimeOpts }).catch(() => null);
      }
      const runtimePlugin = await inspectRuntimePluginStatus(runtimeOpts).catch(() => null);
      sendJson(res, 200, { ok: true, pluginRes, autostartRes, runtimePlugin });
      return;
    }

    if (method === 'POST' && pathname === '/api/desktop-patch') {
      const desktopPatch = await applyDesktopPatch(desktopAsarPath);
      const sync = await store.syncDesktopLabels({ enabled: false });
      const validation = await runOptionalValidation(sync.backup);
      if (!validation.ok) {
        sendJson(res, 422, {
          error: `OpenCode config validation failed: ${validation.error}`,
          validation,
        });
        return;
      }
      sendJson(res, 200, { ok: true, desktopPatch, sync, validation });
      return;
    }

    if (method === 'POST' && pathname === '/api/desktop-patch/restore') {
      const desktopPatch = await restoreDesktopPatch(desktopAsarPath);
      sendJson(res, 200, { ok: true, desktopPatch });
      return;
    }

    if (method === 'POST' && pathname === '/api/auto-sync') {
      const body = await readJsonBody(req);
      const autoSyncProviders = await store.setAutoSyncPreference(Boolean(body.enabled));
      sendJson(res, 200, { ok: true, autoSyncProviders });
      return;
    }

    if (method === 'POST' && pathname === '/api/sync-providers') {
      const body = await readJsonBody(req);
      const result = await syncAllProviders({
        store,
        fetchImpl,
        probeUnknown: body.probeUnknown !== false,
        maxProbePerProvider: Number.isFinite(body.maxProbePerProvider) ? body.maxProbePerProvider : 15,
      });
      if ((result.addedCount > 0 || result.removedCount > 0 || result.updatedCount > 0) && autoValidate) {
        const validation = await validateConfig();
        if (validation.ok) {
          await reloadConfig().catch(() => {});
        }
      }
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    const syncOneMatch = pathname.match(/^\/api\/providers\/([^/]+)\/sync$/);
    if (method === 'POST' && syncOneMatch) {
      const providerId = decodeURIComponent(syncOneMatch[1]);
      const body = await readJsonBody(req);
      const result = await syncProvider({
        store,
        providerId,
        fetchImpl,
        probeUnknown: body.probeUnknown !== false,
      });
      if (!result.ok && result.skipped) {
        throw new HttpError(404, result.error || `Provider "${providerId}" not found.`);
      }
      if (result.changed && autoValidate) {
        const validation = await validateConfig();
        if (validation.ok) {
          await reloadConfig().catch(() => {});
        }
      }
      sendJson(res, result.ok ? 200 : 502, result);
      return;
    }

    const ruleMatch = pathname.match(/^\/api\/provider-rules\/([^/]+)$/);
    if (method === 'POST' && ruleMatch) {
      const providerId = decodeURIComponent(ruleMatch[1]);
      const body = await readJsonBody(req);
      const ruleUpdate =
        body.reset === true
          ? null
          : {
              default: body.default,
              free: body.free,
              paid: body.paid,
            };
      const saved = await store.saveProviderVisibilityRule(providerId, ruleUpdate);
      sendJson(res, 200, { ok: true, ...saved });
      return;
    }

    if (method === 'POST' && pathname === '/api/providers') {
      const body = await readJsonBody(req);
      const result = await store.upsertProvider({
        id: body.id,
        name: body.name,
        baseURL: body.baseURL,
        packageName: body.packageName || '@opencode/ai/providers/openai-compatible',
        authMode: body.authMode || 'authJson',
        apiKey: body.apiKey || '',
        envVarName: body.envVarName || '',
        models: Array.isArray(body.models) ? body.models : [],
        setAsDefaultModelAlias: body.setAsDefaultModelAlias || null,
        desktopLabels:
          body.labelStyle ?? (typeof body.desktopLabels === 'boolean' ? body.desktopLabels : null),
      });
      const validation = await runOptionalValidation(result.backup);
      if (!validation.ok) {
        sendJson(res, 422, {
          error: `OpenCode config validation failed: ${validation.error}`,
          validation,
        });
        return;
      }
      sendJson(res, 200, { ok: true, ...result, validation });
      return;
    }

    const providerModelMatch = pathname.match(/^\/api\/providers\/([^/]+)\/models$/);
    if (method === 'POST' && providerModelMatch) {
      const providerId = decodeURIComponent(providerModelMatch[1]);
      const body = await readJsonBody(req);
      const models = Array.isArray(body.models) ? body.models : [body];
      if (models.length === 0 || !models[0]?.alias) {
        throw new HttpError(400, 'At least one model with an alias is required.');
      }
      const resSave = await store.upsertModels(providerId, models, {
        desktopLabels: typeof body.desktopLabels === 'boolean' ? body.desktopLabels : null,
      });
      const validation = await runOptionalValidation(resSave.backup);
      if (!validation.ok) {
        sendJson(res, 422, {
          error: `OpenCode config validation failed: ${validation.error}`,
          validation,
        });
        return;
      }
      sendJson(res, 200, { ok: true, ...resSave, validation });
      return;
    }

    const fetchAddAllMatch = pathname.match(/^\/api\/providers\/([^/]+)\/fetch-and-add-all$/);
    if (method === 'POST' && fetchAddAllMatch) {
      const providerId = decodeURIComponent(fetchAddAllMatch[1]);
      const body = await readJsonBody(req);
      const current = await store.loadState();
      const provider = current.providers[providerId];
      if (!provider) {
        throw new HttpError(404, `Provider "${providerId}" not found.`);
      }
      if (!provider.baseURL) {
        throw new HttpError(400, `Provider "${providerId}" has no baseURL configured.`);
      }

      const apiKey = await store.getResolvedApiKey(providerId);
      const remote = await fetchRemoteModels({
        baseURL: provider.baseURL,
        apiKey,
        apiFormat: provider.apiFormat || 'openai',
        probeUnknown: body.probeUnknown !== false,
        fetchImpl,
      });
      if (!remote.ok) {
        sendJson(res, 502, { error: remote.error || 'Failed to fetch /models.' });
        return;
      }
      if (remote.models.length === 0) {
        throw new HttpError(404, `No models returned by ${provider.baseURL}/models.`);
      }

      await store.saveProviderModelsMetadata(providerId, remote.models);

      const filterTier = ['free', 'paid'].includes(body.filterTier) ? body.filterTier : 'all';
      const tierCandidates =
        filterTier === 'all'
          ? remote.models
          : remote.models.filter((m) => m.pricingTier === filterTier);

      if (tierCandidates.length === 0) {
        sendJson(res, 200, {
          ok: true,
          count: 0,
          noMatchingTier: true,
          filterTier,
          totalRemote: remote.models.length,
        });
        return;
      }

      const existingModels = Object.values(provider.models);
      const existingModelIds = new Set(existingModels.map((m) => m.modelID));
      const missingRemote = tierCandidates.filter((m) => !existingModelIds.has(m.id));
      if (missingRemote.length === 0) {
        sendJson(res, 200, {
          ok: true,
          count: 0,
          alreadyUpToDate: true,
          filterTier,
          totalMatching: tierCandidates.length,
          totalRemote: remote.models.length,
        });
        return;
      }

      const built = buildModelsFromFetched(missingRemote, {
        defaultContext: Number(body.defaultContext) || 128000,
        defaultOutput: Number(body.defaultOutput) || 16384,
        tools: body.tools ?? null,
        reasoning: body.reasoning ?? null,
        existingAliases: Object.keys(provider.models),
      });

      const resSave = await store.upsertModels(providerId, built, {
        desktopLabels: body.labelStyle ?? (typeof body.desktopLabels === 'boolean' ? body.desktopLabels : null),
      });
      const validation = await runOptionalValidation(resSave.backup);
      if (!validation.ok) {
        sendJson(res, 422, {
          error: `OpenCode config validation failed: ${validation.error}`,
          validation,
        });
        return;
      }

      sendJson(res, 200, {
        ok: true,
        count: built.length,
        filterTier,
        totalMatching: tierCandidates.length,
        totalRemote: remote.models.length,
        ...resSave,
        validation,
      });
      return;
    }

    const refreshMetaMatch = pathname.match(/^\/api\/providers\/([^/]+)\/refresh-metadata$/);
    if (method === 'POST' && refreshMetaMatch) {
      const providerId = decodeURIComponent(refreshMetaMatch[1]);
      const current = await store.loadState();
      const provider = current.providers[providerId];
      if (!provider) {
        throw new HttpError(404, `Provider "${providerId}" not found.`);
      }
      if (!provider.baseURL) {
        throw new HttpError(400, `Provider "${providerId}" has no baseURL configured.`);
      }
      const apiKey = await store.getResolvedApiKey(providerId);
      const remote = await fetchRemoteModels({
        baseURL: provider.baseURL,
        apiKey,
        apiFormat: provider.apiFormat || 'openai',
        probeUnknown: true,
        fetchImpl,
      });
      if (!remote.ok) {
        sendJson(res, 502, { error: remote.error || 'Failed to fetch /models.' });
        return;
      }
      await store.saveProviderModelsMetadata(providerId, remote.models);
      const latestState = await store.loadState();
      let syncResult = null;
      let validation = { checked: false, ok: true, rolledBack: false };
      if (latestState.settings?.desktopLabels !== false) {
        syncResult = await store.syncDesktopLabels({
          providerId,
          labelStyle: latestState.settings?.desktopLabelStyle || 'brackets',
        });
        validation = await runOptionalValidation(syncResult.backup);
        if (!validation.ok) {
          sendJson(res, 422, {
            error: `OpenCode config validation failed: ${validation.error}`,
            validation,
          });
          return;
        }
      }
      sendJson(res, 200, {
        ok: true,
        totalRemote: remote.models.length,
        freeCount: remote.models.filter((m) => m.pricingTier === 'free').length,
        paidCount: remote.models.filter((m) => m.pricingTier === 'paid').length,
        syncedModels: syncResult?.updatedModels ?? 0,
        validation,
      });
      return;
    }

    const healthCheckMatch = pathname.match(/^\/api\/providers\/([^/]+)\/health-check$/);
    if (method === 'POST' && healthCheckMatch) {
      const providerId = decodeURIComponent(healthCheckMatch[1]);
      const body = await readJsonBody(req);
      const current = await store.loadState();
      const provider = current.providers[providerId];
      if (!provider) {
        throw new HttpError(404, `Provider "${providerId}" not found.`);
      }
      if (!provider.baseURL) {
        throw new HttpError(400, `Provider "${providerId}" has no baseURL configured.`);
      }
      const allModels = Object.values(provider.models ?? {});
      const targets =
        body.includeDisabled === true ? allModels : allModels.filter((m) => !m.disabled);
      const apiKey = await store.getResolvedApiKey(providerId);
      const probe = await probeProviderModelsHealth({
        baseURL: provider.baseURL,
        apiKey,
        apiFormat: provider.apiFormat || 'openai',
        models: targets,
        timeoutMs: Number(body.timeoutMs) || 8000,
        concurrency: Number(body.concurrency) || 5,
        fetchImpl,
      });

      const checkedAt = new Date().toISOString();
      if (probe.results.length > 0) {
        await store.saveProviderModelsMetadata(
          providerId,
          probe.results.map((r) => ({
            modelID: r.modelID,
            healthStatus: r.status,
            healthError: r.error,
            healthCheckedAt: checkedAt,
          }))
        );
      }

      const brokenAliases = probe.results
        .filter((r) => r.status === 'timeout' || r.status === 'dead')
        .map((r) => r.alias);

      let disabledCount = 0;
      let validation = { checked: false, ok: true, rolledBack: false };
      if (body.disableUnhealthy === true && brokenAliases.length > 0) {
        const vis = await store.setModelsVisibility({
          providerId,
          scope: 'model',
          aliases: brokenAliases,
          enabled: false,
          persistRule: false,
        });
        disabledCount = vis.updatedModels ?? brokenAliases.length;
        validation = await runOptionalValidation(vis.backup);
        if (!validation.ok) {
          sendJson(res, 422, {
            error: `OpenCode config validation failed: ${validation.error}`,
            validation,
          });
          return;
        }
        await reloadConfig().catch(() => {});
      }

      sendJson(res, 200, {
        ok: true,
        providerId,
        ...probe,
        brokenAliases,
        disabledCount,
        validation,
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/desktop-labels') {
      const body = await readJsonBody(req);
      const prevState = await store.loadState();
      const prevStyle = prevState.settings?.desktopLabelStyle || 'brackets';
      const catalog =
        autoValidate && !body.skipCatalogDedup
          ? await listCatalogModels().catch(() => ({ byProvider: null }))
          : { byProvider: body.catalogModelsByProvider ?? null };
      const result = await store.syncDesktopLabels({
        providerId: body.providerId || null,
        labelStyle: body.labelStyle || null,
        enabled: typeof body.enabled === 'boolean' ? body.enabled : null,
        catalogModelsByProvider: catalog?.byProvider ?? null,
      });
      const validation = await runOptionalValidation(result.backup);
      if (!validation.ok) {
        sendJson(res, 422, {
          error: `OpenCode config validation failed: ${validation.error}`,
          validation,
        });
        return;
      }
      let badgeFont = null;
      if (result.labelStyle === 'pills') {
        badgeFont = await installColorPillFont(badgeFontOverrides).catch((err) => ({
          ok: false,
          error: err.message,
        }));
      } else if (prevStyle === 'pills' && result.labelStyle !== 'pills') {
        badgeFont = await restoreColorPillFont(badgeFontOverrides).catch((err) => ({
          ok: false,
          error: err.message,
        }));
      }
      await reloadConfig().catch(() => {});
      sendJson(res, 200, { ok: true, ...result, badgeFont, validation });
      return;
    }

    if (method === 'POST' && pathname === '/api/visibility') {
      const body = await readJsonBody(req);
      const result = await store.setModelsVisibility({
        scope: body.scope || 'all',
        enabled: body.enabled !== false,
        persistRule: body.persistRule !== false,
      });
      const validation = await runOptionalValidation(result.backup);
      if (!validation.ok) {
        sendJson(res, 422, {
          error: `OpenCode config validation failed: ${validation.error}`,
          validation,
        });
        return;
      }
      await reloadConfig().catch(() => {});
      sendJson(res, 200, { ok: true, ...result, validation });
      return;
    }

    const visibilityMatch = pathname.match(/^\/api\/providers\/([^/]+)\/visibility$/);
    if (method === 'POST' && visibilityMatch) {
      const providerId = decodeURIComponent(visibilityMatch[1]);
      const body = await readJsonBody(req);
      const result = await store.setModelsVisibility({
        providerId,
        scope: body.scope || 'all',
        enabled: body.enabled !== false,
        aliases: Array.isArray(body.aliases)
          ? body.aliases
          : body.alias
            ? [body.alias]
            : null,
        persistRule: body.persistRule !== false,
      });
      const validation = await runOptionalValidation(result.backup);
      if (!validation.ok) {
        sendJson(res, 422, {
          error: `OpenCode config validation failed: ${validation.error}`,
          validation,
        });
        return;
      }
      await reloadConfig().catch(() => {});
      sendJson(res, 200, { ok: true, ...result, validation });
      return;
    }

    const deleteModelMatch = pathname.match(/^\/api\/providers\/([^/]+)\/models\/([^/]+)$/);
    if (method === 'DELETE' && deleteModelMatch) {
      const providerId = decodeURIComponent(deleteModelMatch[1]);
      const alias = decodeURIComponent(deleteModelMatch[2]);
      const result = await store.removeModel(providerId, alias);
      const validation = await runOptionalValidation(result.backup);
      sendJson(res, 200, { ok: true, ...result, validation });
      return;
    }

    const authMatch = pathname.match(/^\/api\/providers\/([^/]+)\/auth$/);
    if (method === 'POST' && authMatch) {
      const providerId = decodeURIComponent(authMatch[1]);
      const body = await readJsonBody(req);
      const result = await store.setProviderAuth(providerId, {
        mode: body.mode,
        apiKey: body.apiKey || '',
        envVarName: body.envVarName || '',
      });
      const validation = await runOptionalValidation(result.backup);
      sendJson(res, 200, { ok: true, ...result, validation });
      return;
    }

    const deleteProviderMatch = pathname.match(/^\/api\/providers\/([^/]+)$/);
    if (method === 'DELETE' && deleteProviderMatch) {
      const providerId = decodeURIComponent(deleteProviderMatch[1]);
      const result = await store.removeProvider(providerId, { removeAuth: true });
      const validation = await runOptionalValidation(result.backup);
      sendJson(res, 200, { ok: true, ...result, validation });
      return;
    }

    if (method === 'POST' && pathname === '/api/default-model') {
      const body = await readJsonBody(req);
      const result = await store.setDefaultModel(body.modelRef || null);
      const validation = await runOptionalValidation(result.backup);
      sendJson(res, 200, { ok: true, ...result, validation });
      return;
    }

    if (method === 'POST' && pathname === '/api/fetch-models') {
      const body = await readJsonBody(req);
      let apiKey = body.apiKey ?? '';
      let apiFormat = body.apiFormat || '';
      if (body.providerId) {
        if (!apiKey) apiKey = await store.getResolvedApiKey(body.providerId);
        if (!apiFormat) {
          const st = await store.loadState();
          apiFormat = st.providers?.[body.providerId]?.apiFormat || '';
        }
      }
      apiFormat = inferApiFormat(body.packageName || '', apiFormat);
      const result = await fetchRemoteModels({
        baseURL: body.baseURL,
        apiKey,
        apiFormat,
        probeUnknown: body.probeUnknown !== false,
        fetchImpl,
      });
      if (result.ok && body.providerId) {
        await store.saveProviderModelsMetadata(body.providerId, result.models);
      }
      sendJson(res, result.ok ? 200 : 502, result);
      return;
    }

    if (method === 'POST' && pathname === '/api/test-connection') {
      const body = await readJsonBody(req);
      let apiKey = body.apiKey ?? '';
      let apiFormat = body.apiFormat || '';
      if (body.providerId) {
        if (!apiKey) apiKey = await store.getResolvedApiKey(body.providerId);
        if (!apiFormat) {
          const st = await store.loadState();
          apiFormat = st.providers?.[body.providerId]?.apiFormat || '';
        }
      }
      apiFormat = inferApiFormat(body.packageName || '', apiFormat);
      const result = await testProviderConnection({
        baseURL: body.baseURL,
        apiKey,
        modelId: body.modelId || '',
        apiFormat,
        fetchImpl,
      });
      sendJson(res, 200, result);
      return;
    }

    if (method === 'POST' && pathname === '/api/validate') {
      const result = await validateConfig();
      sendJson(res, 200, result);
      return;
    }

    if (method === 'POST' && pathname === '/api/reload') {
      const result = await reloadConfig();
      sendJson(res, 200, result);
      return;
    }

    if (method === 'GET' && pathname === '/api/codex/status') {
      const status = await getCodexStatusFn();
      sendJson(res, 200, { ok: true, status });
      return;
    }

    if (method === 'POST' && pathname === '/api/codex/import-cli') {
      const body = await readJsonBody(req);
      const importFn = codexOps.importCliSession ?? importCodexCliSession;
      const imported = await importFn({ paths: codexOps.paths });
      await ensureBridgeFn().catch(() => null);
      const syncFn = codexOps.syncProvider ?? syncCodexStandaloneProvider;
      const syncRes = await syncFn({
        store,
        bridgePort,
        includeHiddenCodexCache: Boolean(body.includeHiddenCodexCache),
        paths: codexOps.paths,
        fetchImpl,
        importCredentialsImpl: codexOps.importCredentialsImpl ?? (autoValidate ? undefined : false),
      });
      const validation = await runOptionalValidation(syncRes.backup);
      if (!validation.ok) {
        sendJson(res, 422, {
          error: `OpenCode config validation failed: ${validation.error}`,
          validation,
        });
        return;
      }
      await reloadConfig().catch(() => {});
      const status = await getCodexStatusFn().catch(() => null);
      sendJson(res, 200, { ok: true, imported, syncRes, status, validation });
      return;
    }

    if (method === 'POST' && pathname === '/api/codex/oauth/start') {
      const body = await readJsonBody(req);
      const startFn = codexOps.startOAuth ?? startStandaloneCodexOAuth;
      const oauthMethod =
        body.method === 'device' || /headless|device/i.test(String(body.methodID || ''))
          ? 'device'
          : 'browser';
      const attempt = await startFn({
        method: oauthMethod,
        paths: codexOps.paths,
        fetchImpl,
      });
      sendJson(res, 200, { ok: true, ...attempt });
      return;
    }

    const codexPollMatch = pathname.match(/^\/api\/codex\/oauth\/([^/]+)$/);
    if (method === 'GET' && codexPollMatch) {
      const attemptId = decodeURIComponent(codexPollMatch[1]);
      const includeHiddenCodexCache = parsedUrl.searchParams.get('includeHidden') === 'true';
      const pollFn = codexOps.getOAuthAttempt ?? getStandaloneCodexOAuthAttempt;
      const pollRes = await pollFn(attemptId);
      let syncRes = null;
      let status = null;
      let validation = null;
      if (pollRes?.status === 'complete') {
        await ensureBridgeFn().catch(() => null);
        const syncFn = codexOps.syncProvider ?? syncCodexStandaloneProvider;
        syncRes = await syncFn({
          store,
          bridgePort,
          includeHiddenCodexCache,
          paths: codexOps.paths,
          fetchImpl,
        });
        validation = await runOptionalValidation(syncRes.backup);
        if (validation.ok) {
          await reloadConfig().catch(() => {});
        }
        status = await getCodexStatusFn().catch(() => null);
      }
      sendJson(res, 200, {
        ok: true,
        ...pollRes,
        synced: Boolean(syncRes),
        syncRes,
        status,
        validation,
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/codex/sync-models') {
      const body = await readJsonBody(req);
      await ensureBridgeFn().catch(() => null);
      const syncFn = codexOps.syncProvider ?? syncCodexStandaloneProvider;
      const syncRes = await syncFn({
        store,
        bridgePort,
        includeHiddenCodexCache: Boolean(body.includeHiddenCodexCache),
        paths: codexOps.paths,
        fetchImpl,
        importCredentialsImpl: codexOps.importCredentialsImpl ?? (autoValidate ? undefined : false),
      });
      const validation = await runOptionalValidation(syncRes.backup);
      if (!validation.ok) {
        sendJson(res, 422, {
          error: `OpenCode config validation failed: ${validation.error}`,
          validation,
        });
        return;
      }
      await reloadConfig().catch(() => {});
      const status = await getCodexStatusFn().catch(() => null);
      sendJson(res, 200, { ok: true, syncRes, status, validation });
      return;
    }

    if (
      (method === 'POST' && pathname === '/api/codex/disconnect') ||
      (method === 'DELETE' && pathname === '/api/codex/connection')
    ) {
      const discFn = codexOps.disconnect ?? disconnectCodexStandaloneProvider;
      const discRes = await discFn({
        store,
        paths: codexOps.paths,
        removeAuthImpl: codexOps.removeAuthImpl ?? (autoValidate ? undefined : false),
      });
      const validation = discRes.removedProvider
        ? await runOptionalValidation(discRes.backup)
        : { checked: false, ok: true, rolledBack: false };
      if (validation.ok && discRes.removedProvider) {
        await reloadConfig().catch(() => {});
      }
      const status = await getCodexStatusFn().catch(() => null);
      sendJson(res, 200, { ok: true, removedProvider: discRes.removedProvider, status, validation });
      return;
    }

    if (method === 'GET' && pathname === '/api/backups') {
      const backups = await store.listBackups();
      sendJson(res, 200, { backups });
      return;
    }

    const restoreMatch = pathname.match(/^\/api\/backups\/([^/]+)\/restore$/);
    if (method === 'POST' && restoreMatch) {
      const backupId = decodeURIComponent(restoreMatch[1]);
      const restored = await store.restoreBackup(backupId);
      const validation = await runOptionalValidation(null);
      sendJson(res, 200, { ok: true, restored, validation });
      return;
    }

    sendJson(res, 404, { error: `Unknown API route: ${method} ${pathname}` });
  }

  return http.createServer(async (req, res) => {
    try {
      const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (parsedUrl.pathname.startsWith('/api/')) {
        await handleApi(req, res, parsedUrl.pathname, parsedUrl);
        return;
      }
      await serveStaticFile(res, publicDir, parsedUrl.pathname);
    } catch (err) {
      if (err instanceof HttpError) {
        sendJson(res, err.status, { error: err.message });
        return;
      }
      if (err instanceof ConfigStoreError) {
        sendJson(res, 400, { error: err.message });
        return;
      }
      if (err instanceof DesktopPatcherError) {
        sendJson(res, 409, { error: err.message });
        return;
      }
      sendJson(res, 500, { error: err.message || 'Internal server error' });
    }
  });
}

export async function listenOnAvailablePort(server, startPort = 3847, host = '127.0.0.1') {
  let port = startPort;
  while (port < startPort + 20) {
    try {
      await new Promise((resolve, reject) => {
        const onError = (err) => {
          server.off('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.off('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, host);
      });
      return port;
    } catch (err) {
      if (err.code === 'EADDRINUSE') {
        port++;
        continue;
      }
      throw err;
    }
  }
  throw new Error(`No available port found in range ${startPort}-${startPort + 19}.`);
}
