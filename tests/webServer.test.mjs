import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createConfigStore } from '../src/core/configStore.mjs';
import { createWebServer, listenOnAvailablePort } from '../src/web/server.mjs';

async function startTestServer(t, { validateResult = { ok: true, documentCount: 1 } } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'opencode-web-test-'));
  const store = createConfigStore({
    homeDir: root,
    configDir: path.join(root, '.config', 'opencode'),
    dataDir: path.join(root, '.local', 'share', 'opencode'),
  });

  const server = createWebServer({
    store,
    validateConfig: async () => validateResult,
    reloadConfig: async () => ({ ok: true, output: 'reloaded', error: null }),
    badgeFontOverrides: {
      userFontsDir: path.join(root, 'fonts'),
      desktopDbPath: path.join(root, 'opencode.sqlite'),
      skipOsRegistration: true,
    },
    fetchImpl: async (url) => {
      if (url.endsWith('/models')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'test-model-1',
                context_length: 32768,
                is_free: true,
                supported_parameters: ['reasoning', 'tools'],
              },
              {
                id: 'org/test-model-2',
                context_length: 131072,
                is_free: false,
                price_input_vnd: 9000,
                architecture: { output_modalities: ['image'] },
              },
            ],
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }
        );
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'OK' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    },
  });

  const port = await listenOnAvailablePort(server, 4510, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  });

  return { baseUrl, store };
}

test('web server serves index.html and /api/state', async (t) => {
  const { baseUrl } = await startTestServer(t);

  const htmlRes = await fetch(`${baseUrl}/`);
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  assert.match(html, /OpenCode Configurer/);
  assert.match(html, /favicon\.png/);

  const faviconPngRes = await fetch(`${baseUrl}/favicon.png`);
  assert.equal(faviconPngRes.status, 200);
  assert.equal(faviconPngRes.headers.get('content-type'), 'image/png');

  const faviconIcoRes = await fetch(`${baseUrl}/favicon.ico`);
  assert.equal(faviconIcoRes.status, 200);

  const stateRes = await fetch(`${baseUrl}/api/state`);
  assert.equal(stateRes.status, 200);
  const state = await stateRes.json();
  assert.ok(Array.isArray(state.presets));
});

test('web API supports full provider lifecycle, fetch-models, test-connection, and backup restore', async (t) => {
  const { baseUrl } = await startTestServer(t);

  // Add provider
  const createRes = await fetch(`${baseUrl}/api/providers`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: 'together',
      name: 'Together AI',
      baseURL: 'https://api.together.xyz/v1',
      authMode: 'authJson',
      apiKey: 'tog_secret_123456',
      models: [
        {
          alias: 'qwen-3',
          name: 'Qwen 3',
          modelID: 'Qwen/Qwen3-235B',
          contextLimit: 128000,
          outputLimit: 8192,
          tools: true,
          reasoning: true,
        },
      ],
      setAsDefaultModelAlias: 'qwen-3',
    }),
  });
  assert.equal(createRes.status, 200);

  // Verify masked key & default model in /api/state
  const state = await (await fetch(`${baseUrl}/api/state`)).json();
  assert.equal(state.defaultModel, 'together/qwen-3');
  assert.equal(state.providers.together.maskedKey, 'tog_...3456');

  // Proxy /api/fetch-models & /api/test-connection using stored key
  const modelsRes = await (
    await fetch(`${baseUrl}/api/fetch-models`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ providerId: 'together', baseURL: 'https://api.together.xyz/v1' }),
    })
  ).json();
  assert.equal(modelsRes.ok, true);
  assert.deepEqual(
    modelsRes.models.map((m) => m.id),
    ['org/test-model-2', 'test-model-1']
  );

  const testRes = await (
    await fetch(`${baseUrl}/api/test-connection`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        providerId: 'together',
        baseURL: 'https://api.together.xyz/v1',
        modelId: 'Qwen/Qwen3-235B',
      }),
    })
  ).json();
  assert.equal(testRes.ok, true);
  assert.equal(testRes.replyPreview, 'OK');

  // Delete provider and then restore from backup
  const delRes = await fetch(`${baseUrl}/api/providers/together`, { method: 'DELETE' });
  assert.equal(delRes.status, 200);

  const backupsData = await (await fetch(`${baseUrl}/api/backups`)).json();
  assert.ok(backupsData.backups.length >= 1);
  const latestId = backupsData.backups[0].id;

  const restoreRes = await fetch(`${baseUrl}/api/backups/${encodeURIComponent(latestId)}/restore`, {
    method: 'POST',
  });
  assert.equal(restoreRes.status, 200);

  const restoredState = await (await fetch(`${baseUrl}/api/state`)).json();
  assert.ok(restoredState.providers.together);
});

test('web API rolls back automatically when OpenCode schema validation fails', async (t) => {
  const { baseUrl } = await startTestServer(t, {
    validateResult: { ok: false, error: 'Simulated schema error' },
  });

  const res = await fetch(`${baseUrl}/api/providers`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: 'bad-prov',
      name: 'Bad Provider',
      baseURL: 'https://api.example.com/v1',
      authMode: 'none',
      models: [{ alias: 'm1', name: 'M1', modelID: 'm1' }],
    }),
  });
  assert.equal(res.status, 422);
  const body = await res.json();
  assert.match(body.error, /Simulated schema error/);

  const state = await (await fetch(`${baseUrl}/api/state`)).json();
  assert.equal(state.providers['bad-prov'], undefined);
});

test('web API /fetch-and-add-all adds all missing remote models and preserves existing ones', async (t) => {
  const { baseUrl } = await startTestServer(t);

  await fetch(`${baseUrl}/api/providers`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: 'ext',
      name: 'External',
      baseURL: 'https://api.example.com/v1',
      authMode: 'authJson',
      apiKey: 'sk-ext-1234',
      models: [
        {
          alias: 'custom-one',
          name: 'Custom One',
          modelID: 'test-model-1',
          contextLimit: 999999,
          outputLimit: 8192,
          tools: true,
          reasoning: true,
        },
      ],
    }),
  });

  // First click adds only the missing model (org/test-model-2) and preserves custom-one
  const firstRes = await (
    await fetch(`${baseUrl}/api/providers/ext/fetch-and-add-all`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
  ).json();
  assert.equal(firstRes.ok, true);
  assert.equal(firstRes.count, 1);
  assert.equal(firstRes.totalRemote, 2);

  const stateAfter = await (await fetch(`${baseUrl}/api/state`)).json();
  assert.equal(stateAfter.providers.ext.models['custom-one'].limit.context, 999999);
  assert.equal(stateAfter.providers.ext.models['test-model-2'].modelID, 'org/test-model-2');

  // Second click reports alreadyUpToDate
  const secondRes = await (
    await fetch(`${baseUrl}/api/providers/ext/fetch-and-add-all`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
  ).json();
  assert.equal(secondRes.alreadyUpToDate, true);
  assert.equal(secondRes.count, 0);
});

test('web API supports filterTier=free, filterTier=paid, and /refresh-metadata', async (t) => {
  const { baseUrl } = await startTestServer(t);

  await fetch(`${baseUrl}/api/providers`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: 'tierprov',
      name: 'Tier Prov',
      baseURL: 'https://api.example.com/v1',
      authMode: 'none',
      models: [],
    }),
  });

  // Add FREE models only
  const freeRes = await (
    await fetch(`${baseUrl}/api/providers/tierprov/fetch-and-add-all`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filterTier: 'free' }),
    })
  ).json();
  assert.equal(freeRes.count, 1);

  let state = await (await fetch(`${baseUrl}/api/state`)).json();
  assert.ok(state.providers.tierprov.models['test-model-1']);
  assert.equal(state.providers.tierprov.models['test-model-1'].pricingTier, 'free');
  assert.ok(state.providers.tierprov.models['test-model-1'].natures.includes('thinking'));
  assert.equal(state.providers.tierprov.models['test-model-2'], undefined);

  // Add PAID models only
  const paidRes = await (
    await fetch(`${baseUrl}/api/providers/tierprov/fetch-and-add-all`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filterTier: 'paid' }),
    })
  ).json();
  assert.equal(paidRes.count, 1);

  state = await (await fetch(`${baseUrl}/api/state`)).json();
  assert.equal(state.providers.tierprov.models['test-model-2'].pricingTier, 'paid');
  assert.ok(state.providers.tierprov.models['test-model-2'].natures.includes('image'));

  // Refresh metadata returns free/paid counts cleanly
  const refreshRes = await (
    await fetch(`${baseUrl}/api/providers/tierprov/refresh-metadata`, {
      method: 'POST',
    })
  ).json();
  assert.equal(refreshRes.ok, true);
  assert.equal(refreshRes.freeCount, 1);
  assert.equal(refreshRes.paidCount, 1);
  assert.equal(refreshRes.syncedModels, 2);

  let afterSyncState = await (await fetch(`${baseUrl}/api/state`)).json();
  assert.equal(afterSyncState.providers.tierprov.models['test-model-1'].name, 'test-model-1 [FREE · thinking]');
  assert.equal(afterSyncState.providers.tierprov.models['test-model-1'].displayName, 'test-model-1');
  assert.equal(afterSyncState.providers.tierprov.models['test-model-2'].name, 'org/test-model-2 [PAID · image]');

  // Disable desktop labels via /api/desktop-labels
  const stripRes = await (
    await fetch(`${baseUrl}/api/desktop-labels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    })
  ).json();
  assert.equal(stripRes.ok, true);
  assert.equal(stripRes.enabled, false);

  afterSyncState = await (await fetch(`${baseUrl}/api/state`)).json();
  assert.equal(afterSyncState.settings.desktopLabels, false);
  assert.equal(afterSyncState.providers.tierprov.models['test-model-1'].name, 'test-model-1');

  // Toggle visibility via /api/providers/:id/visibility (free-only) & single model toggle
  const freeOnlyVis = await (
    await fetch(`${baseUrl}/api/providers/tierprov/visibility`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'free-only', persistRule: true }),
    })
  ).json();
  assert.equal(freeOnlyVis.ok, true);
  assert.equal(freeOnlyVis.updatedModels, 1);

  let visState = await (await fetch(`${baseUrl}/api/state`)).json();
  assert.equal(visState.providers.tierprov.models['test-model-1'].disabled, false);
  assert.equal(visState.providers.tierprov.models['test-model-2'].disabled, true);

  const singleOn = await (
    await fetch(`${baseUrl}/api/providers/tierprov/visibility`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'model', alias: 'test-model-2', enabled: true, persistRule: false }),
    })
  ).json();
  assert.equal(singleOn.ok, true);

  visState = await (await fetch(`${baseUrl}/api/state`)).json();
  assert.equal(visState.providers.tierprov.models['test-model-2'].disabled, false);

  // Switch Desktop labelStyle to Color Pills, then Clean Tags, and verify Anthropic-compatible provider creation
  const pillsRes = await (
    await fetch(`${baseUrl}/api/desktop-labels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ labelStyle: 'pills' }),
    })
  ).json();
  assert.equal(pillsRes.ok, true);
  assert.equal(pillsRes.labelStyle, 'pills');
  assert.equal(pillsRes.badgeFont.ok, true);

  visState = await (await fetch(`${baseUrl}/api/state`)).json();
  assert.equal(visState.settings.desktopLabelStyle, 'pills');
  assert.equal(visState.providers.tierprov.models['test-model-1'].name, 'test-model-1 · Free · Thinking');

  const cleanRes = await (
    await fetch(`${baseUrl}/api/desktop-labels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ labelStyle: 'clean' }),
    })
  ).json();
  assert.equal(cleanRes.ok, true);
  assert.equal(cleanRes.labelStyle, 'clean');

  visState = await (await fetch(`${baseUrl}/api/state`)).json();
  assert.equal(visState.settings.desktopLabelStyle, 'clean');
  assert.equal(visState.providers.tierprov.models['test-model-1'].name, 'test-model-1 · Free · Thinking');

  const anthSave = await (
    await fetch(`${baseUrl}/api/providers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'anth-custom',
        name: 'Anthropic Proxy',
        baseURL: 'https://claude.proxy.local/v1',
        packageName: '@opencode/ai/providers/anthropic-compatible',
        authMode: 'authJson',
        apiKey: 'anth-key-1234',
        models: [{ alias: 'claude-sonnet', name: 'Claude Sonnet', modelID: 'claude-sonnet-4-5' }],
      }),
    })
  ).json();
  assert.equal(anthSave.ok, true);
  visState = await (await fetch(`${baseUrl}/api/state`)).json();
  assert.equal(visState.providers['anth-custom'].apiFormat, 'anthropic');
  assert.equal(visState.providers['anth-custom'].packageName, '@opencode/ai/providers/anthropic-compatible');
});
