import { ensureCodexBridgeRunning } from './codexBridge.mjs';
import { ensureFccServerRunning, syncOpenCodeFccHooks } from './fccAutoStart.mjs';
import {
  hasActiveOpenCodeSessions,
  listOpenCodeCatalogModels,
  reloadOpenCodeConfig,
} from './opencodeCli.mjs';
import { syncAllProviders } from './providerSync.mjs';

/**
 * Create a single-flight background sync controller that preserves model auto-sync
 * while deferring disruptive `opencode reload` calls until active OpenCode sessions go idle.
 */
export function createBackgroundSyncController({
  store,
  syncProvidersFn = (opts) => syncAllProviders({ store, ...opts }),
  listCatalogFn = listOpenCodeCatalogModels,
  reloadFn = reloadOpenCodeConfig,
  hasActiveSessionsFn = hasActiveOpenCodeSessions,
  syncFccHooksFn = syncOpenCodeFccHooks,
  ensureFccFn = ensureFccServerRunning,
  ensureCodexBridgeFn = () => ensureCodexBridgeRunning({ waitReadyMs: 1500 }),
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  deferredPollMs = 45_000,
} = {}) {
  let firstRun = true;
  let firstCatalogSyncDone = false;
  let inFlight = null;
  let pendingReload = false;
  let deferredTimer = null;

  function stopDeferredWatcher() {
    if (deferredTimer) {
      clearIntervalFn(deferredTimer);
      deferredTimer = null;
    }
  }

  async function flushPendingReloadIfIdle() {
    if (!pendingReload) {
      stopDeferredWatcher();
      return { flushed: false, busy: false };
    }
    const busy = await hasActiveSessionsFn().catch(() => false);
    if (busy) {
      return { flushed: false, busy: true };
    }
    pendingReload = false;
    stopDeferredWatcher();
    await reloadFn().catch(() => null);
    return { flushed: true, busy: false };
  }

  function scheduleDeferredReload() {
    pendingReload = true;
    if (deferredTimer) return;
    deferredTimer = setIntervalFn(() => {
      void flushPendingReloadIfIdle();
    }, deferredPollMs);
    deferredTimer?.unref?.();
  }

  async function runCycle() {
    if (inFlight) return inFlight;
    const job = (async () => {
      try {
        if (firstRun) {
          firstRun = false;
          await syncFccHooksFn().catch(() => null);
        }
        await ensureFccFn({ waitReadyMs: 1500 }).catch(() => null);
        await ensureCodexBridgeFn().catch(() => null);

        const res = await syncProvidersFn({ onlyIfEnabled: true, timeoutMs: 7000 });
        const providersChanged =
          (res?.addedCount ?? 0) > 0 || (res?.removedCount ?? 0) > 0 || (res?.updatedCount ?? 0) > 0;
        const activeProvidersChanged =
          res?.activeChangedCount !== undefined ? res.activeChangedCount > 0 : providersChanged;

        let dedupChanged = false;
        if (!firstCatalogSyncDone || providersChanged) {
          const catalog = await listCatalogFn({ timeoutMs: 25000 }).catch(() => null);
          if (catalog?.byProvider) {
            const dedupRes = await store
              .syncDesktopLabels({ catalogModelsByProvider: catalog.byProvider })
              .catch(() => null);
            dedupChanged = (dedupRes?.updatedFiles?.length ?? 0) > 0;
          }
          firstCatalogSyncDone = true;
        }

        const shouldReload = pendingReload || activeProvidersChanged || dedupChanged;
        let reloaded = false;
        let deferred = false;
        if (shouldReload) {
          const busy = await hasActiveSessionsFn().catch(() => false);
          if (busy) {
            deferred = true;
            scheduleDeferredReload();
          } else {
            pendingReload = false;
            stopDeferredWatcher();
            await reloadFn().catch(() => null);
            reloaded = true;
          }
        }

        return {
          ok: true,
          providersChanged,
          dedupChanged,
          reloaded,
          deferred,
          syncResult: res,
        };
      } catch (err) {
        return { ok: false, error: err?.message || 'Background sync failed' };
      } finally {
        inFlight = null;
      }
    })();

    inFlight = job;
    return job;
  }

  return {
    runCycle,
    flushPendingReloadIfIdle,
    isPendingReload: () => pendingReload,
    dispose: stopDeferredWatcher,
  };
}
