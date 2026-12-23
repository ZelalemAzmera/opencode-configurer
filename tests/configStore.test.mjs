import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createConfigStore,
  isCatalogDedupTombstone,
  maskSecret,
} from '../src/core/configStore.mjs';
import { resolveOpenCodePaths } from '../src/core/paths.mjs';
import { buildModelsFromFetched } from '../src/core/presets.mjs';

async function makeTempEnv() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'opencode-configurer-test-'));
  const configDir = path.join(root, '.config', 'opencode');
  const dataDir = path.join(root, '.local', 'share', 'opencode');
  const store = createConfigStore({ homeDir: root, configDir, dataDir });
  return { root, configDir, dataDir, store };
}

test('maskSecret hides middle of keys without leaking full secret', () => {
  assert.equal(maskSecret('nvapi-1234567890abcdef'), 'nvap...cdef');
  assert.equal(maskSecret('short'), '*****');
  assert.equal(maskSecret(''), '');
});

test('upsertProvider creates V2 opencode.json, stores auth.json key, and creates backup on update', async (t) => {
  const { root, store } = await makeTempEnv();
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  await store.upsertProvider({
    id: 'groq',
    name: 'Groq Cloud',
    baseURL: 'https://api.groq.com/openai/v1/',
    authMode: 'authJson',
    apiKey: 'gsk_secret_token_9876',
    models: [
      {
        alias: 'llama-3.3-70b',
        name: 'Llama 3.3 70B',
        modelID: 'llama-3.3-70b-versatile',
        contextLimit: 131072,
        outputLimit: 8192,
        tools: true,
        reasoning: false,
      },
    ],
    setAsDefaultModelAlias: 'llama-3.3-70b',
  });

  const state = await store.loadState();
  assert.equal(state.defaultModel, 'groq/llama-3.3-70b');
  assert.equal(state.providers.groq.baseURL, 'https://api.groq.com/openai/v1');
  assert.equal(state.providers.groq.authSource, 'auth.json');
  assert.equal(state.providers.groq.maskedKey, 'gsk_...9876');
  assert.equal(
    state.providers.groq.models['llama-3.3-70b'].modelID,
    'llama-3.3-70b-versatile'
  );

  // Add second provider and confirm a backup was created
  await store.upsertProvider({
    id: 'ollama',
    name: 'Ollama Local',
    baseURL: 'http://localhost:11434/v1',
    authMode: 'none',
    models: [{ alias: 'qwen3', name: 'Qwen 3', modelID: 'qwen3:32b' }],
  });

  const backups = await store.listBackups();
  assert.equal(backups.length, 2);
  assert.match(backups[0].id, /upsert-ollama/);

  // Restore backup and verify rollback removes ollama
  await store.restoreBackup(backups[0].id);
  const restoredState = await store.loadState();
  assert.equal(restoredState.providers.ollama, undefined);
  assert.ok(restoredState.providers.groq);
});

test('loadState merges V1 opencode.jsonc and supports adding/removing models on it', async (t) => {
  const { root, configDir, store } = await makeTempEnv();
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  await fs.mkdir(configDir, { recursive: true });
  await fs.writeFile(
    path.join(configDir, 'opencode.jsonc'),
    `{
      // legacy V1 provider
      "provider": {
        "experiential": {
          "name": "Experiential Labs",
          "npm": "@ai-sdk/openai-compatible",
          "options": { "baseURL": "https://api.experientiallabs.ai/v1" },
          "models": { "gpt-6-astra": { "name": "gpt 6 astra" } }
        }
      }
    }`,
    'utf8'
  );

  await store.upsertModel('experiential', {
    alias: 'claude-opus-5',
    name: 'Claude Opus 5',
    modelID: 'claude-opus-5',
    contextLimit: 200000,
    outputLimit: 16384,
  });

  let state = await store.loadState();
  assert.equal(state.providers.experiential.sourceFile, 'opencode.jsonc');
  assert.ok(state.providers.experiential.models['gpt-6-astra']);
  assert.ok(state.providers.experiential.models['claude-opus-5']);

  await store.removeModel('experiential', 'claude-opus-5');
  state = await store.loadState();
  assert.equal(state.providers.experiential.models['claude-opus-5'], undefined);
});

test('upsertProvider rejects invalid IDs and invalid baseURLs', async (t) => {
  const { root, store } = await makeTempEnv();
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  await assert.rejects(
    () =>
      store.upsertProvider({
        id: 'bad id!',
        name: 'Bad',
        baseURL: 'https://example.com/v1',
      }),
    /Provider ID/
  );

  await assert.rejects(
    () =>
      store.upsertProvider({
        id: 'good-id',
        name: 'Good',
        baseURL: 'ftp://example.com',
      }),
    /Base URL/
  );
});

test('buildModelsFromFetched deduplicates colliding aliases and upsertModels saves batch in one backup', async (t) => {
  const { root, store } = await makeTempEnv();
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  await store.upsertProvider({
    id: 'nim',
    name: 'NIM',
    baseURL: 'https://integrate.api.nvidia.com/v1',
    authMode: 'none',
    models: [{ alias: 'llama-3', name: 'Existing Llama', modelID: 'custom/llama-3' }],
  });

  const batch = buildModelsFromFetched(
    [
      { id: 'org-a/llama-3', contextWindow: 32768 },
      { id: 'org-b/llama-3', contextWindow: 65536 },
      { id: 'nvidia/nemotron-3', contextWindow: 1000000 },
    ],
    { existingAliases: ['llama-3'] }
  );

  assert.deepEqual(
    batch.map((m) => m.alias),
    ['org-a-llama-3', 'org-b-llama-3', 'nemotron-3']
  );

  const backupsBefore = await store.listBackups();
  const res = await store.upsertModels('nim', batch);
  assert.equal(res.count, 3);
  const backupsAfter = await store.listBackups();
  assert.equal(backupsAfter.length, backupsBefore.length + 1);

  const state = await store.loadState();
  assert.equal(Object.keys(state.providers.nim.models).length, 4);
});

test('configStore syncs API keys with authBridge for OpenCode v2.5.1 and omits empty env array', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'opencode-authbridge-test-'));
  const configDir = path.join(root, '.config', 'opencode');
  const dataDir = path.join(root, '.local', 'share', 'opencode');
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const dbStore = new Map();
  const mockAuthBridge = {
    async listAuth() {
      return Array.from(dbStore.values());
    },
    async setApiKey({ integrationID, key, label }) {
      dbStore.set(integrationID, {
        id: `cred_${integrationID}`,
        integrationID,
        label,
        active: true,
        value: { type: 'key', key },
      });
    },
    async removeAuth(integrationID) {
      const existed = dbStore.delete(integrationID);
      return { removed: existed ? 1 : 0 };
    },
  };

  const store = createConfigStore({ homeDir: root, configDir, dataDir }, { authBridge: mockAuthBridge });

  await store.upsertProvider({
    id: 'kira-ai',
    name: 'Kira Ai',
    baseURL: 'https://kiraai.vn/api/v1',
    authMode: 'authJson',
    apiKey: 'kira_live_key_9999',
    models: [{ alias: 'kira-auto', name: 'kira-auto', modelID: 'kira-auto' }],
  });

  // Verify raw opencode.json does not emit empty "env": []
  const rawJson = JSON.parse(await fs.readFile(path.join(configDir, 'opencode.json'), 'utf8'));
  assert.equal('env' in rawJson.providers['kira-ai'], false);

  // Verify authBridge recorded the key and loadState reports "API key"
  assert.equal(dbStore.get('kira-ai')?.value?.key, 'kira_live_key_9999');
  let state = await store.loadState();
  assert.equal(state.providers['kira-ai'].authSource, 'API key');
  assert.equal(state.providers['kira-ai'].maskedKey, 'kira...9999');

  // Switching to envVar removes the DB credential cleanly
  await store.setProviderAuth('kira-ai', { mode: 'envVar', envVarName: 'KIRA_API_KEY' });
  assert.equal(dbStore.has('kira-ai'), false);
  state = await store.loadState();
  assert.equal(state.providers['kira-ai'].authSource, 'env-ref');

  // Re-setting authJson puts it back and removeProvider cleans it up
  await store.setProviderAuth('kira-ai', { mode: 'authJson', apiKey: 'kira_new_8888' });
  assert.equal(dbStore.get('kira-ai')?.value?.key, 'kira_new_8888');
  await store.removeProvider('kira-ai', { removeAuth: true });
  assert.equal(dbStore.has('kira-ai'), false);
});

test('syncDesktopLabels writes V2 capabilities, V1 modalities, cost, and reversible bracket labels', async (t) => {
  const { root, configDir, store } = await makeTempEnv();
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  await fs.mkdir(configDir, { recursive: true });
  await fs.writeFile(
    path.join(configDir, 'opencode.jsonc'),
    `{
      "provider": {
        "v1prov": {
          "name": "V1 Prov",
          "npm": "@ai-sdk/openai-compatible",
          "options": { "baseURL": "https://api.example.com/v1" },
          "models": {
            "vision-v1": { "name": "Vision V1" }
          }
        }
      }
    }`,
    'utf8'
  );

  await store.saveProviderModelsMetadata('v1prov', [
    {
      id: 'vision-v1',
      pricingTier: 'free',
      priceSummary: 'Free',
      costInput: 0,
      costOutput: 0,
      natures: ['vision', 'thinking'],
    },
  ]);

  await store.upsertProvider({
    id: 'v2prov',
    name: 'V2 Prov',
    baseURL: 'https://api.example.com/v1',
    authMode: 'none',
    models: [
      {
        alias: 'nim-model',
        name: 'NIM Model',
        modelID: 'nim-model',
        contextLimit: 128000,
        outputLimit: 16384,
        tools: true,
        reasoning: true,
        meta: {
          pricingTier: 'free',
          priceSummary: 'Free',
          costInput: 0,
          costOutput: 0,
          natures: ['vision', 'thinking'],
        },
      },
    ],
  });

  // Sync labels across both V1 and V2 configs
  const syncOn = await store.syncDesktopLabels({ enabled: true });
  assert.equal(syncOn.updatedModels, 2);

  const rawJson = JSON.parse(await fs.readFile(path.join(configDir, 'opencode.json'), 'utf8'));
  const v2Entry = rawJson.providers.v2prov.models['nim-model'];
  assert.equal(v2Entry.name, 'NIM Model [FREE · vision · thinking]');
  assert.deepEqual(v2Entry.capabilities.input, ['text', 'image']);
  assert.deepEqual(v2Entry.cost, { input: 0, output: 0 });

  const rawJsonc = JSON.parse(await fs.readFile(path.join(configDir, 'opencode.jsonc'), 'utf8'));
  const v1Entry = rawJsonc.provider.v1prov.models['vision-v1'];
  assert.equal(v1Entry.name, 'Vision V1 [FREE · vision · thinking]');
  assert.equal(v1Entry.attachment, true);
  assert.equal(v1Entry.reasoning, true);
  assert.deepEqual(v1Entry.modalities, { input: ['text', 'image'], output: ['text'] });
  assert.deepEqual(v1Entry.cost, { input: 0, output: 0 });

  // Strip bracket labels cleanly while preserving schema capabilities & displayName
  const syncOff = await store.syncDesktopLabels({ enabled: false });
  assert.equal(syncOff.updatedModels, 2);
  const loadedOff = await store.loadState();
  assert.equal(loadedOff.settings.desktopLabels, false);
  assert.equal(loadedOff.providers.v2prov.models['nim-model'].name, 'NIM Model');
  assert.equal(loadedOff.providers.v1prov.models['vision-v1'].name, 'Vision V1');
});

test('resolveOpenCodePaths honors XDG_CONFIG_HOME and XDG_DATA_HOME on POSIX/Linux', (t) => {
  const prevCfg = process.env.XDG_CONFIG_HOME;
  const prevData = process.env.XDG_DATA_HOME;
  t.after(() => {
    if (prevCfg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevCfg;
    if (prevData === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevData;
  });

  process.env.XDG_CONFIG_HOME = '/tmp/xdg-cfg';
  process.env.XDG_DATA_HOME = '/tmp/xdg-data';
  const xdg = resolveOpenCodePaths();
  assert.equal(xdg.opencodeJson, path.join('/tmp/xdg-cfg', 'opencode', 'opencode.json'));
  assert.equal(xdg.authJson, path.join('/tmp/xdg-data', 'opencode', 'auth.json'));

  const explicit = resolveOpenCodePaths({ homeDir: '/tmp/custom-home' });
  assert.equal(explicit.opencodeJson, path.join('/tmp/custom-home', '.config', 'opencode', 'opencode.json'));
});

test('setModelsVisibility sets native disabled/blacklist flags and persists rule across reconcileProviderModels', async (t) => {
  const { root, configDir, store } = await makeTempEnv();
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  await store.upsertProvider({
    id: 'mix',
    name: 'Mixed Provider',
    baseURL: 'https://api.example.com/v1',
    authMode: 'none',
    models: [
      {
        alias: 'free-1',
        name: 'Free One',
        modelID: 'free-1:free',
        meta: { pricingTier: 'free', priceSummary: 'Free', natures: ['text'] },
      },
      {
        alias: 'paid-1',
        name: 'Paid One',
        modelID: 'paid-1',
        meta: { pricingTier: 'paid', priceSummary: '$5/1M', costInput: 5, costOutput: 15, natures: ['text'] },
      },
    ],
  });

  // Enable Free Only: free enabled, paid gets disabled: true, rule saved
  const visRes = await store.setModelsVisibility({
    providerId: 'mix',
    scope: 'free-only',
    persistRule: true,
  });
  assert.equal(visRes.updatedModels, 1);

  let state = await store.loadState();
  assert.equal(state.providers.mix.models['free-1'].disabled, false);
  assert.equal(state.providers.mix.models['paid-1'].disabled, true);
  assert.equal(state.settings.providerRules.mix.free, 'show');
  assert.equal(state.settings.providerRules.mix.paid, 'hide');

  // Reconcile adds a new paid model -> automatically marked disabled per rule!
  await store.reconcileProviderModels('mix', {
    upsertModels: [
      {
        alias: 'free-1',
        name: 'Free One',
        modelID: 'free-1:free',
        meta: { pricingTier: 'free', priceSummary: 'Free', natures: ['text'] },
      },
      {
        alias: 'paid-1',
        name: 'Paid One',
        modelID: 'paid-1',
        meta: { pricingTier: 'paid', priceSummary: '$5/1M', costInput: 5, costOutput: 15, natures: ['text'] },
      },
      {
        alias: 'paid-2',
        name: 'Paid Two',
        modelID: 'paid-2',
        meta: { pricingTier: 'paid', priceSummary: '$10/1M', costInput: 10, costOutput: 30, natures: ['text'] },
      },
    ],
  });

  state = await store.loadState();
  assert.equal(state.providers.mix.models['paid-2'].disabled, true);
  assert.equal(state.providers.mix.models['free-1'].disabled, false);

  // Toggle single model back on
  await store.setModelsVisibility({
    providerId: 'mix',
    scope: 'model',
    aliases: ['paid-2'],
    enabled: true,
    persistRule: false,
  });
  state = await store.loadState();
  assert.equal(state.providers.mix.models['paid-2'].disabled, false);
  assert.equal(state.providers.mix.models['paid-1'].disabled, true);
});

test('catalog deduplication hides built-in catalog duplicates without inflating Configurer state or breaking visibility toggles', async (t) => {
  const { root, configDir, store } = await makeTempEnv();
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  await store.upsertProvider({
    id: 'nvidia',
    name: 'NVIDIA NIM',
    baseURL: 'https://integrate.api.nvidia.com/v1',
    authMode: 'none',
    models: [
      {
        alias: 'nemotron-3.5-bolt-e4b',
        name: 'Nemotron 3.5 Bolt E4B',
        modelID: 'nvidia/nemotron-3.5-bolt-e4b',
        meta: { pricingTier: 'free', priceSummary: 'Free', natures: ['text', 'thinking'] },
      },
    ],
  });

  // Duplicate modelID key should automatically have a tombstone in opencode.json
  let rawJson = JSON.parse(await fs.readFile(path.join(configDir, 'opencode.json'), 'utf8'));
  assert.deepEqual(rawJson.providers.nvidia.models['nvidia/nemotron-3.5-bolt-e4b'], { disabled: true });
  assert.equal(isCatalogDedupTombstone(rawJson.providers.nvidia.models['nvidia/nemotron-3.5-bolt-e4b']), true);

  // Sync extra catalog models (like models.dev built-ins not returned by /models)
  await store.syncDesktopLabels({
    labelStyle: 'pills',
    catalogModelsByProvider: {
      nvidia: ['nvidia/nemotron-3.5-bolt-e4b', 'nvidia/nemotron-3-nano-omni'],
    },
  });

  rawJson = JSON.parse(await fs.readFile(path.join(configDir, 'opencode.json'), 'utf8'));
  assert.deepEqual(rawJson.providers.nvidia.models['nvidia/nemotron-3-nano-omni'], { disabled: true });

  // Configurer state must exclude tombstones and show exact 1/1 configured model
  let state = await store.loadState();
  assert.deepEqual(Object.keys(state.providers.nvidia.models), ['nemotron-3.5-bolt-e4b']);

  // Enabling all models in Configurer must NOT un-disable catalog tombstones
  await store.setModelsVisibility({
    providerId: 'nvidia',
    scope: 'all',
    enabled: true,
    persistRule: true,
  });

  rawJson = JSON.parse(await fs.readFile(path.join(configDir, 'opencode.json'), 'utf8'));
  assert.deepEqual(rawJson.providers.nvidia.models['nvidia/nemotron-3.5-bolt-e4b'], { disabled: true });
  assert.deepEqual(rawJson.providers.nvidia.models['nvidia/nemotron-3-nano-omni'], { disabled: true });
  assert.equal(rawJson.providers.nvidia.models['nemotron-3.5-bolt-e4b'].disabled, undefined);
});

test('setModelsVisibility free-only hides unknown models and promotes legacy V1 opencode.jsonc providers to V2', async (t) => {
  const { root, configDir, store } = await makeTempEnv();
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  await fs.mkdir(configDir, { recursive: true });
  await fs.writeFile(
    path.join(configDir, 'opencode.jsonc'),
    JSON.stringify(
      {
        provider: {
          experiential: {
            name: 'Experiential Labs',
            npm: '@ai-sdk/openai-compatible',
            options: { baseURL: 'https://api.experientiallabs.ai/v1' },
            models: {
              'free-model': { name: 'Free Model', cost: { input: 0, output: 0 } },
              'paid-model': { name: 'Paid Model', cost: { input: 10, output: 50 } },
              'mystery-auto': { name: 'Experiential Auto' },
            },
          },
        },
      },
      null,
      2
    ),
    'utf8'
  );

  await store.setModelsVisibility({
    providerId: 'experiential',
    scope: 'free-only',
    enabled: true,
    persistRule: true,
  });

  const rawJson = JSON.parse(await fs.readFile(path.join(configDir, 'opencode.json'), 'utf8'));
  const rawJsonc = JSON.parse(await fs.readFile(path.join(configDir, 'opencode.jsonc'), 'utf8'));
  assert.equal(rawJsonc.provider.experiential, undefined);
  assert.equal(rawJson.providers.experiential.models['free-model'].disabled, undefined);
  assert.equal(rawJson.providers.experiential.models['paid-model'].disabled, true);
  assert.equal(rawJson.providers.experiential.models['mystery-auto'].disabled, true);

  const st = await store.loadState();
  assert.equal(st.providers.experiential.schemaStyle, 'v2');
  assert.equal(st.providers.experiential.models['free-model'].disabled, false);
  assert.equal(st.providers.experiential.models['paid-model'].disabled, true);
  assert.equal(st.providers.experiential.models['mystery-auto'].disabled, true);
});
