import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createBackgroundSyncController } from '../src/core/backgroundSync.mjs';
import { buildCodexOpenCodePluginSource } from '../src/core/codexPlugin.mjs';
import { createConfigStore } from '../src/core/configStore.mjs';
import { hasActiveOpenCodeSessions } from '../src/core/opencodeCli.mjs';
import { probeProviderModelsHealth } from '../src/core/providerClient.mjs';
import { syncAllProviders } from '../src/core/providerSync.mjs';
import { createWebServer } from '../src/web/server.mjs';

async function withTempEnv(fn) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-stability-'));
  try {
    return await fn({
      configDir: path.join(tmpDir, 'config', 'opencode'),
      dataDir: path.join(tmpDir, 'share', 'opencode'),
      tmpDir,
    });
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

test('configStore caches authBridge.listAuth across syncAllProviders without breaking auto-sync', async () => {
  await withTempEnv(async ({ configDir, dataDir }) => {
    let listAuthCalls = 0;
    const authBridge = {
      async listAuth() {
        listAuthCalls++;
        return [
          {
            id: 'cred_nvidia',
            integrationID: 'nvidia',
            label: 'API key',
            active: true,
            value: { type: 'key', key: 'nvapi-secret-token' },
          },
        ];
      },
      async setApiKey() {},
      async removeAuth() {
        return { removed: 1 };
      },
    };

    const store = createConfigStore(
      { configDir, dataDir },
      { authBridge, liveAuthCacheTtlMs: 30_000 }
    );

    await store.upsertProvider({
      id: 'nvidia',
      name: 'NVIDIA NIM',
      baseURL: 'https://nvidia.example.com/v1',
      authMode: 'authJson',
      apiKey: '',
      models: [
        { alias: 'm1', modelID: 'org/m1', name: 'M1', meta: { pricingTier: 'free', natures: ['text'] } },
      ],
    });
    await store.upsertProvider({
      id: 'cerebras',
      name: 'Cerebras',
      baseURL: 'https://cerebras.example.com/v1',
      authMode: 'authJson',
      apiKey: 'csk-file-key',
      models: [
        { alias: 'c1', modelID: 'c1', name: 'C1', meta: { pricingTier: 'free', natures: ['text'] } },
      ],
    });
    await store.setModelsVisibility({ providerId: 'nvidia', scope: 'free-only', enabled: true, persistRule: true });

    listAuthCalls = 0;
    const syncRes = await syncAllProviders({
      store,
      onlyIfEnabled: false,
      probeUnknown: false,
      fetchImpl: async (url) => {
        if (url.includes('nvidia.example.com')) {
          return new Response(
            JSON.stringify({
              data: [
                { id: 'org/m1', pricing: { prompt: '0', completion: '0' } },
                { id: 'org/m2-free', pricing: { prompt: '0', completion: '0' } },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({ data: [{ id: 'c1', pricing: { prompt: '0', completion: '0' } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      },
    });

    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.addedCount, 1);
    assert.ok(listAuthCalls <= 1, `expected <= 1 listAuth call during syncAllProviders, got ${listAuthCalls}`);

    const after = await store.loadState();
    const added = Object.values(after.providers.nvidia.models).find((m) => m.modelID === 'org/m2-free');
    assert.ok(added, 'auto-sync still adds new model');
    assert.equal(added.disabled, false, 'Free Only rule stays enforced');

    // Invalidate on auth mutation
    await store.setProviderAuth('nvidia', { mode: 'authJson', apiKey: 'nvapi-new-key' });
    await store.loadState();
    assert.equal(listAuthCalls, 2);
  });
});

test('hasActiveOpenCodeSessions detects active session_v2 rows and ignores stale crashes', async (t) => {
  const sqliteMod = await import('node:sqlite').catch(() => null);
  if (!sqliteMod?.DatabaseSync) {
    t.skip('node:sqlite requires Node >= 22.5');
    return;
  }
  await withTempEnv(async ({ dataDir }) => {
    await fs.mkdir(dataDir, { recursive: true });
    const dbPath = path.join(dataDir, 'opencode.db');
    const db = new sqliteMod.DatabaseSync(dbPath);
    db.exec('CREATE TABLE session_v2 (id TEXT PRIMARY KEY, time_busy INTEGER, time_idle INTEGER);');

    const now = 1_800_000_000_000;
    db.prepare('INSERT INTO session_v2 (id, time_busy, time_idle) VALUES (?, ?, ?)').run(
      'stale-session',
      now - 45 * 60 * 1000,
      now - 60 * 60 * 1000
    );
    assert.equal(
      await hasActiveOpenCodeSessions({ dbPath, nowMs: now }),
      false,
      'stale crashed session older than 20m should not block reloads'
    );

    db.prepare('INSERT INTO session_v2 (id, time_busy, time_idle) VALUES (?, ?, ?)').run(
      'live-session',
      now - 30_000,
      now - 60_000
    );
    assert.equal(
      await hasActiveOpenCodeSessions({ dbPath, nowMs: now }),
      true,
      'active session should be detected'
    );

    db.prepare('UPDATE session_v2 SET time_idle = ? WHERE id = ?').run(now - 5_000, 'live-session');
    assert.equal(await hasActiveOpenCodeSessions({ dbPath, nowMs: now }), false);
    db.close();
  });
});

test('createBackgroundSyncController runs model sync while deferring reload until active sessions finish', async () => {
  let busy = true;
  let reloads = 0;
  let syncCalls = 0;

  const ctrl = createBackgroundSyncController({
    store: {
      async syncDesktopLabels() {
        return { updatedFiles: [] };
      },
    },
    syncProvidersFn: async () => {
      syncCalls++;
      return { ok: true, addedCount: 1, removedCount: 0, updatedCount: 0 };
    },
    listCatalogFn: async () => ({ byProvider: {} }),
    hasActiveSessionsFn: async () => busy,
    reloadFn: async () => {
      reloads++;
      return { ok: true };
    },
    syncFccHooksFn: async () => {},
    ensureFccFn: async () => {},
    ensureCodexBridgeFn: async () => {},
    deferredPollMs: 60_000,
  });

  try {
    const first = await ctrl.runCycle();
    assert.equal(first.ok, true);
    assert.equal(syncCalls, 1);
    assert.equal(first.providersChanged, true);
    assert.equal(first.deferred, true);
    assert.equal(first.reloaded, false);
    assert.equal(reloads, 0, 'must not reload OpenCode mid-session');
    assert.equal(ctrl.isPendingReload(), true);

    const stillBusy = await ctrl.flushPendingReloadIfIdle();
    assert.equal(stillBusy.flushed, false);
    assert.equal(reloads, 0);

    busy = false;
    const flushed = await ctrl.flushPendingReloadIfIdle();
    assert.equal(flushed.flushed, true);
    assert.equal(reloads, 1, 'must flush deferred reload once session becomes idle');
    assert.equal(ctrl.isPendingReload(), false);
  } finally {
    ctrl.dispose();
  }
});

test('buildCodexOpenCodePluginSource debounces bridge probes and filters non-auth events before reloading', () => {
  const src = buildCodexOpenCodePluginSource();
  assert.match(src, /lastBridgeCheckAt/);
  assert.match(src, /!\/credential\|integration\|auth\|account\/i\.test\(evType\)/);
  assert.match(src, /if \(changed\)/);
  assert.match(src, /lastReloadAt/);
});

test('probeProviderModelsHealth & /api/providers/:id/health-check flag and hide dead or hanging models', async () => {
  await withTempEnv(async ({ configDir, dataDir }) => {
    const store = createConfigStore({ configDir, dataDir }, { authBridge: null });
    await store.upsertProvider({
      id: 'nvidia',
      name: 'NVIDIA NIM',
      baseURL: 'https://nim.test/v1',
      authMode: 'authJson',
      apiKey: 'test-key',
      models: [
        { alias: 'fast-ok', modelID: 'ok/fast', name: 'Fast OK' },
        { alias: 'hang-model', modelID: 'bad/hang', name: 'Hanging Model' },
        { alias: 'gone-model', modelID: 'bad/gone', name: 'Gone Model' },
      ],
    });

    const mockFetch = async (_url, init) => {
      const payload = JSON.parse(init.body);
      if (payload.model === 'ok/fast') {
        return new Response('data: {}\n\n', { status: 200 });
      }
      if (payload.model === 'bad/gone') {
        return new Response(JSON.stringify({ detail: 'Model EOL' }), { status: 410 });
      }
      const err = new Error('The operation was aborted due to timeout');
      err.name = 'AbortError';
      throw err;
    };

    const probe = await probeProviderModelsHealth({
      baseURL: 'https://nim.test/v1',
      apiKey: 'test-key',
      models: [
        { alias: 'fast-ok', modelID: 'ok/fast' },
        { alias: 'hang-model', modelID: 'bad/hang' },
        { alias: 'gone-model', modelID: 'bad/gone' },
      ],
      timeoutMs: 200,
      fetchImpl: mockFetch,
    });
    assert.deepEqual(probe.summary, {
      total: 3,
      healthy: 1,
      timeout: 1,
      dead: 1,
      billing: 0,
      error: 0,
    });

    const server = createWebServer({
      store,
      fetchImpl: mockFetch,
      autoValidate: false,
      validateConfig: async () => ({ ok: true, documentCount: 1 }),
      reloadConfig: async () => ({ ok: true }),
      listCatalogModels: async () => ({ ok: true, byProvider: {} }),
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address();
      const healthRes = await fetch(`http://127.0.0.1:${port}/api/health`);
      assert.equal(healthRes.status, 200);
      const healthBody = await healthRes.json();
      assert.equal(healthBody.ok, true);
      assert.equal(healthBody.service, 'opencode-configurer');

      const res = await fetch(`http://127.0.0.1:${port}/api/providers/nvidia/health-check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ disableUnhealthy: true, timeoutMs: 200 }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.disabledCount, 2);
      assert.deepEqual(body.brokenAliases.sort(), ['gone-model', 'hang-model']);

      const st = await store.loadState();
      assert.equal(st.providers.nvidia.models['fast-ok'].disabled, false);
      assert.equal(st.providers.nvidia.models['fast-ok'].healthStatus, 'healthy');
      assert.equal(st.providers.nvidia.models['hang-model'].disabled, true);
      assert.equal(st.providers.nvidia.models['hang-model'].healthStatus, 'timeout');
      assert.equal(st.providers.nvidia.models['gone-model'].disabled, true);
      assert.equal(st.providers.nvidia.models['gone-model'].healthStatus, 'dead');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

test('syncDesktopLabels and syncAllProviders keep model natures canonically ordered with zero oscillation', async () => {
  await withTempEnv(async ({ configDir, dataDir }) => {
    const store = createConfigStore({ configDir, dataDir }, { authBridge: null });
    await store.upsertProvider({
      id: 'experiential',
      name: 'Experiential Labs',
      baseURL: 'https://exp.test/v1',
      authMode: 'authJson',
      apiKey: 'exp-key',
      desktopLabels: 'clean',
      models: [
        {
          alias: 'gpt-5.1-codex',
          modelID: 'gpt-5.1-codex',
          name: 'gpt-5.1-codex',
          reasoning: true,
          meta: { pricingTier: 'paid', natures: ['code', 'thinking'] },
        },
      ],
    });

    const firstLabels = await store.syncDesktopLabels({ labelStyle: 'clean' });
    const afterFirst = await store.loadState();
    const firstName = afterFirst.providers.experiential.models['gpt-5.1-codex'].name;
    assert.equal(firstName, 'gpt-5.1-codex · Paid · Code · Thinking');
    assert.ok(firstLabels.updatedModels >= 1);

    // Repeating syncDesktopLabels when nothing changed should write zero files and create no backup
    const noopLabels = await store.syncDesktopLabels({ labelStyle: 'clean' });
    assert.equal(noopLabels.updatedFiles.length, 0);
    assert.equal(noopLabels.backup, null);

    // Repeating remote sync when remote omits `thinking` must preserve existing tag order without oscillating
    const mockFetch = async () =>
      new Response(
        JSON.stringify({
          data: [{ id: 'gpt-5.1-codex', pricing: { prompt: '1.3', completion: '10.5' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    await syncAllProviders({ store, probeUnknown: false, fetchImpl: mockFetch });
    const afterSync1 = await store.loadState();
    const nameAfterSync1 = afterSync1.providers.experiential.models['gpt-5.1-codex'].name;
    const sync2 = await syncAllProviders({ store, probeUnknown: false, fetchImpl: mockFetch });
    const sync3 = await syncAllProviders({ store, probeUnknown: false, fetchImpl: mockFetch });
    assert.equal(sync2.updatedCount, 0);
    assert.equal(sync3.updatedCount, 0);

    const afterSecond = await store.loadState();
    assert.equal(
      afterSecond.providers.experiential.models['gpt-5.1-codex'].name,
      nameAfterSync1
    );
  });
});
