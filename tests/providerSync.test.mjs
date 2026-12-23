import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createConfigStore } from '../src/core/configStore.mjs';
import { syncAllProviders, syncProvider } from '../src/core/providerSync.mjs';

test('syncProvider adds new models, preserves surviving models, prunes removed models, and updates metadata', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'opencode-sync-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const store = createConfigStore({
    homeDir: root,
    configDir: path.join(root, '.config', 'opencode'),
    dataDir: path.join(root, '.local', 'share', 'opencode'),
  });

  await store.upsertProvider({
    id: 'openrouter',
    name: 'OpenRouter',
    baseURL: 'https://openrouter.ai/api/v1',
    authMode: 'authJson',
    apiKey: 'or-secret-1234',
    models: [
      {
        alias: 'keep-free',
        name: 'Keep Free',
        modelID: 'vendor/keep:free',
        meta: { pricingTier: 'free', natures: ['text'] },
      },
      {
        alias: 'removed-paid',
        name: 'Old Deprecated Model',
        modelID: 'vendor/deprecated-model',
        meta: { pricingTier: 'paid', natures: ['thinking'] },
      },
    ],
    setAsDefaultModelAlias: 'removed-paid',
    desktopLabels: false,
  });

  const mockFetch = async (url) => {
    assert.equal(url, 'https://openrouter.ai/api/v1/models');
    return new Response(
      JSON.stringify({
        data: [
          { id: 'vendor/keep:free', name: 'Keep Free' },
          {
            id: 'vendor/brand-new:free',
            name: 'Brand New R1',
            supported_parameters: ['reasoning', 'tools'],
          },
          {
            id: 'vendor/new-pro',
            name: 'New Pro Model',
            pricing: { prompt: '0.000002', completion: '0.00001' },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  const res = await syncProvider({ store, providerId: 'openrouter', fetchImpl: mockFetch, probeUnknown: false });
  assert.equal(res.ok, true);
  assert.equal(res.changed, true);
  assert.equal(res.added, 2);
  assert.equal(res.removed, 1);

  const state = await store.loadState();
  const models = Object.values(state.providers.openrouter.models);
  const modelIds = models.map((m) => m.modelID).sort();
  assert.deepEqual(modelIds, ['vendor/brand-new:free', 'vendor/keep:free', 'vendor/new-pro']);
  // Default model was removed remotely so stale pointer must be cleared
  assert.equal(state.defaultModel, null);

  // Second run with identical remote list must be a no-op without adding backups
  const backupsBeforeNoop = (await store.listBackups()).length;
  const second = await syncProvider({ store, providerId: 'openrouter', fetchImpl: mockFetch, probeUnknown: false });
  assert.equal(second.changed, false);
  assert.equal((await store.listBackups()).length, backupsBeforeNoop);
});

test('syncProvider leaves existing models untouched when remote /models fails or returns empty', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'opencode-sync-safe-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const store = createConfigStore({
    homeDir: root,
    configDir: path.join(root, '.config', 'opencode'),
    dataDir: path.join(root, '.local', 'share', 'opencode'),
  });

  await store.upsertProvider({
    id: 'nv',
    name: 'NV',
    baseURL: 'https://integrate.api.nvidia.com/v1',
    authMode: 'none',
    models: [{ alias: 'm1', name: 'Model 1', modelID: 'vendor/m1' }],
  });

  const errRes = await syncProvider({
    store,
    providerId: 'nv',
    fetchImpl: async () => new Response('upstream error', { status: 503 }),
  });
  assert.equal(errRes.ok, false);
  assert.equal(errRes.removed, 0);

  const emptyRes = await syncProvider({
    store,
    providerId: 'nv',
    fetchImpl: async () => new Response(JSON.stringify({ data: [] }), { status: 200 }),
  });
  assert.equal(emptyRes.ok, false);
  assert.equal(Object.keys((await store.loadState()).providers.nv.models).length, 1);
});

test('syncAllProviders honors autoSyncProviders flag when onlyIfEnabled is true', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'opencode-sync-all-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const store = createConfigStore({
    homeDir: root,
    configDir: path.join(root, '.config', 'opencode'),
    dataDir: path.join(root, '.local', 'share', 'opencode'),
  });

  await store.upsertProvider({
    id: 'p1',
    name: 'P1',
    baseURL: 'https://example.com/v1',
    authMode: 'none',
    models: [{ alias: 'm1', name: 'M1', modelID: 'm1' }],
  });

  await store.setAutoSyncPreference(false);
  const skipped = await syncAllProviders({ store, onlyIfEnabled: true });
  assert.equal(skipped.skipped, true);

  await store.setAutoSyncPreference(true);
  const ran = await syncAllProviders({
    store,
    onlyIfEnabled: true,
    probeUnknown: false,
    fetchImpl: async () => new Response(JSON.stringify({ data: [{ id: 'm1' }, { id: 'm2' }] }), { status: 200 }),
  });
  assert.equal(ran.skipped, false);
  assert.equal(ran.addedCount, 1);
  assert.ok((await store.loadState()).settings.lastAutoSyncAt);
});

test('syncProvider deduplicates colliding tail aliases without oscillating across syncs', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'opencode-sync-alias-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const store = createConfigStore({
    homeDir: root,
    configDir: path.join(root, '.config', 'opencode'),
    dataDir: path.join(root, '.local', 'share', 'opencode'),
  });

  await store.upsertProvider({
    id: 'agg',
    name: 'Aggregator',
    baseURL: 'https://agg.example.com/v1',
    authMode: 'none',
    models: [
      {
        alias: 'claude-5',
        name: 'anthropic/claude-5',
        modelID: 'anthropic/claude-5',
        contextLimit: 128000,
        outputLimit: 16384,
        tools: true,
      },
    ],
    desktopLabels: false,
  });

  const mockFetch = async () =>
    new Response(
      JSON.stringify({
        data: [{ id: 'anthropic/claude-5' }, { id: 'vertex/claude-5' }],
      }),
      { status: 200 }
    );

  const first = await syncProvider({ store, providerId: 'agg', fetchImpl: mockFetch, probeUnknown: false });
  assert.equal(first.ok, true);
  assert.equal(first.added, 1);
  assert.equal(first.updated, 0);

  const state = await store.loadState();
  assert.equal(state.providers.agg.models['claude-5']?.modelID, 'anthropic/claude-5');
  assert.equal(state.providers.agg.models['vertex-claude-5']?.modelID, 'vertex/claude-5');

  const second = await syncProvider({ store, providerId: 'agg', fetchImpl: mockFetch, probeUnknown: false });
  assert.equal(second.changed, false);
  assert.equal(second.added, 0);
  assert.equal(second.updated, 0);
});

test('auto-sync enforces Free Only rules on new free/paid/unknown additions, tier flips, deletions, and tombstones', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'opencode-autosync-rules-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const configDir = path.join(root, '.config', 'opencode');
  const store = createConfigStore({
    homeDir: root,
    configDir,
    dataDir: path.join(root, '.local', 'share', 'opencode'),
  });

  await store.upsertProvider({
    id: 'mixprov',
    name: 'Mixed Auto Provider',
    baseURL: 'https://mix.example.com/v1',
    authMode: 'none',
    desktopLabels: 'pills',
    models: [
      {
        alias: 'keep-free',
        name: 'Keep Free',
        modelID: 'org/keep-free:free',
        meta: { pricingTier: 'free', natures: ['text'] },
      },
      {
        alias: 'flip-to-free',
        name: 'Flip To Free',
        modelID: 'org/flip-to-free',
        meta: { pricingTier: 'paid', costInput: 2, costOutput: 8, natures: ['thinking'] },
      },
      {
        alias: 'deleted-model',
        name: 'Deleted Model',
        modelID: 'org/deleted-model',
        meta: { pricingTier: 'paid', costInput: 1, costOutput: 2, natures: ['text'] },
      },
    ],
  });

  // Activate Free Only rule
  await store.setModelsVisibility({
    providerId: 'mixprov',
    scope: 'free-only',
    enabled: true,
    persistRule: true,
  });

  let state = await store.loadState();
  assert.equal(state.providers.mixprov.models['keep-free'].disabled, false);
  assert.equal(state.providers.mixprov.models['flip-to-free'].disabled, true);

  // Simulate upstream changes: brand-new free model, brand-new paid model, unknown model, price drop to free, and deletion
  const mockFetch = async () =>
    new Response(
      JSON.stringify({
        data: [
          { id: 'org/keep-free:free', name: 'Keep Free' },
          {
            id: 'org/flip-to-free',
            name: 'Flip To Free',
            pricing: { prompt: '0', completion: '0' },
          },
          {
            id: 'org/brand-new-free:free',
            name: 'Brand New Free',
            supported_parameters: ['reasoning'],
          },
          {
            id: 'org/brand-new-paid',
            name: 'Brand New Paid',
            pricing: { prompt: '0.000005', completion: '0.000015' },
          },
          {
            id: 'org/mystery-unverified',
            name: 'Mystery Unverified',
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );

  const syncRes = await syncAllProviders({
    store,
    onlyIfEnabled: true,
    probeUnknown: false,
    fetchImpl: mockFetch,
  });
  assert.equal(syncRes.ok, true);
  assert.equal(syncRes.skipped, false);
  assert.equal(syncRes.addedCount, 3);
  assert.equal(syncRes.removedCount, 1);

  state = await store.loadState();
  const models = state.providers.mixprov.models;
  // Deleted model is gone
  assert.equal(models['deleted-model'], undefined);
  // New free model added & automatically ENABLED under Free Only rule, with pills label
  assert.equal(models['brand-new-free-free'].disabled, false);
  assert.match(models['brand-new-free-free'].name, /· Free/);
  // Existing model that dropped price to 0 is automatically ENABLED
  assert.equal(models['flip-to-free'].disabled, false);
  // New paid & unknown models added as HIDDEN (disabled: true) so they stay excluded from Desktop Free Only
  assert.equal(models['brand-new-paid'].disabled, true);
  assert.equal(models['mystery-unverified'].disabled, true);

  // Catalog deduplication tombstones exist in raw opencode.json without inflating loadState()
  const rawJson = JSON.parse(await fs.readFile(path.join(configDir, 'opencode.json'), 'utf8'));
  assert.deepEqual(rawJson.providers.mixprov.models['org/brand-new-free:free'], { disabled: true });
});
