import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  CODEX_PROVIDER_ID,
  clearStoredCodexCredentials,
  ensureValidCodexTokens,
  fetchCodexCatalogModels,
  getStandaloneCodexStatus,
  importCodexCliSession,
  readLocalCodexCliSession,
  readStoredCodexCredentials,
  syncCodexStandaloneProvider,
} from '../src/core/codexAuth.mjs';
import {
  buildCodexCredentialId,
  buildCodexOpenCodePluginSource,
  ensureCodexOpenCodePlugin,
  removeCodexOpenCodePlugin,
  resolveCodexPluginFilePath,
} from '../src/core/codexPlugin.mjs';
import {
  convertChatRequestToCodexResponses,
  ensureCodexBridgeRunning,
  parseCodexSseToChatCompletion,
  startCodexBridge,
} from '../src/core/codexBridge.mjs';
import { createConfigStore } from '../src/core/configStore.mjs';
import { createWebServer } from '../src/web/server.mjs';

function makeFakeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig`;
}

async function makeTempCodexFixture({ expiredAccess = false } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-codex-standalone-'));
  const codexDir = path.join(root, '.codex');
  const configDir = path.join(root, '.config', 'opencode');
  const dataDir = path.join(root, '.local', 'share', 'opencode');
  await fs.mkdir(codexDir, { recursive: true });
  await fs.mkdir(configDir, { recursive: true });

  const expOffset = expiredAccess ? -600 : 7200;
  const idToken = makeFakeJwt({
    email: 'dev@example.com',
    exp: Math.floor(Date.now() / 1000) + 7200,
    'https://api.openai.com/auth': { chatgpt_account_id: 'acct-uuid-123' },
  });
  const accessToken = makeFakeJwt({
    exp: Math.floor(Date.now() / 1000) + expOffset,
    'https://api.openai.com/auth': {
      chatgpt_account_id: 'acct-uuid-123',
      chatgpt_plan_type: 'plus',
    },
  });

  await fs.writeFile(
    path.join(codexDir, 'auth.json'),
    JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: {
        id_token: idToken,
        access_token: accessToken,
        refresh_token: 'rt_secret_mock',
        account_id: 'acct-uuid-123',
      },
      last_refresh: '2026-12-23T00:00:00Z',
    }),
    'utf8'
  );

  await fs.writeFile(
    path.join(codexDir, 'models_cache.json'),
    JSON.stringify({
      client_version: '0.179.0',
      models: [
        {
          slug: 'gpt-6-luna',
          display_name: 'GPT-6-Luna',
          visibility: 'list',
          supported_in_api: true,
          context_window: 272000,
          input_modalities: ['text', 'image'],
          default_reasoning_level: 'medium',
        },
        {
          slug: 'gpt-5.6-luna',
          display_name: 'GPT-5.6-Luna',
          visibility: 'list',
          supported_in_api: true,
          context_window: 272000,
          input_modalities: ['text', 'image'],
          default_reasoning_level: 'high',
        },
        {
          slug: 'gpt-reserve',
          display_name: 'GPT-Reserve',
          visibility: 'hide',
          supported_in_api: true,
          context_window: 272000,
        },
      ],
    }),
    'utf8'
  );

  await fs.writeFile(path.join(codexDir, 'config.toml'), 'model = "gpt-5.6-luna"\n', 'utf8');

  const store = createConfigStore({ homeDir: root, configDir, dataDir });
  return { root, codexDir, configDir, dataDir, store, codexPaths: { homeDir: root, configDir, codexDir } };
}

test('codexAuth reads Codex CLI session, imports standalone store, and refreshes expired tokens', async (t) => {
  const { root, codexPaths } = await makeTempCodexFixture({ expiredAccess: true });
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const session = await readLocalCodexCliSession(codexPaths);
  assert.equal(session.available, true);
  assert.equal(session.email, 'dev@example.com');
  assert.equal(session.planType, 'plus');

  const imported = await importCodexCliSession({ paths: codexPaths });
  assert.equal(imported.ok, true);
  assert.equal(imported.email, 'dev@example.com');

  const stored = await readStoredCodexCredentials(codexPaths);
  assert.equal(stored.email, 'dev@example.com');
  assert.equal(stored.refreshToken, 'rt_secret_mock');

  const freshToken = makeFakeJwt({
    email: 'dev@example.com',
    exp: Math.floor(Date.now() / 1000) + 86400,
    'https://api.openai.com/auth': { chatgpt_account_id: 'acct-uuid-123', chatgpt_plan_type: 'plus' },
  });

  let refreshCalled = 0;
  const refreshed = await ensureValidCodexTokens({
    paths: codexPaths,
    fetchImpl: async (url) => {
      assert.match(String(url), /\/oauth\/token$/);
      refreshCalled++;
      return new Response(
        JSON.stringify({
          access_token: freshToken,
          refresh_token: 'rt_rotated',
          expires_in: 86400,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    },
  });
  assert.equal(refreshCalled, 1);
  assert.equal(refreshed.accessToken, freshToken);
  assert.equal(refreshed.refreshToken, 'rt_rotated');
});

test('syncCodexStandaloneProvider adds standalone codex provider and leaves existing openai API provider untouched', async (t) => {
  const { root, store, codexPaths } = await makeTempCodexFixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  // Existing OpenAI API setup (paid model disabled under Free Only rule)
  await store.upsertProvider({
    id: 'openai',
    name: 'OpenAI',
    baseURL: 'https://api.openai.com/v1',
    authMode: 'authJson',
    apiKey: 'sk-existing-openai-secret',
    models: [
      {
        alias: 'gpt-5.6-luna',
        name: 'GPT-5.6 Luna',
        modelID: 'gpt-5.6-luna',
        meta: { pricingTier: 'paid', priceSummary: '$2/$8 per 1M', costInput: 2, costOutput: 8, natures: ['thinking'] },
      },
    ],
  });
  await store.setModelsVisibility({ providerId: 'openai', scope: 'free-only', enabled: true, persistRule: true });

  await importCodexCliSession({ paths: codexPaths });

  const mockFetch = async () =>
    new Response(
      JSON.stringify({
        models: [
          {
            slug: 'gpt-6-luna',
            display_name: 'GPT-6-Luna',
            visibility: 'list',
            supported_in_api: true,
            context_window: 272000,
            input_modalities: ['text', 'image'],
            default_reasoning_level: 'medium',
          },
          {
            slug: 'gpt-5.6-luna',
            display_name: 'GPT-5.6-Luna',
            visibility: 'list',
            supported_in_api: true,
            context_window: 272000,
            input_modalities: ['text', 'image'],
            default_reasoning_level: 'high',
          },
          {
            slug: 'gpt-reserve',
            display_name: 'GPT-Reserve',
            visibility: 'hide',
            supported_in_api: true,
            context_window: 272000,
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );

  const syncRes = await syncCodexStandaloneProvider({
    store,
    bridgePort: 8083,
    includeHiddenCodexCache: false,
    paths: codexPaths,
    fetchImpl: mockFetch,
    importCredentialsImpl: false,
  });
  assert.equal(syncRes.providerId, CODEX_PROVIDER_ID);
  assert.equal(syncRes.count, 2);

  const state = await store.loadState();

  // Existing OpenAI API key provider must remain untouched
  assert.ok(state.providers.openai);
  assert.equal(state.providers.openai.baseURL, 'https://api.openai.com/v1');
  assert.equal(await store.getResolvedApiKey('openai'), 'sk-existing-openai-secret');
  assert.equal(state.providers.openai.models['gpt-5.6-luna'].pricingTier, 'paid');
  assert.equal(state.providers.openai.models['gpt-5.6-luna'].disabled, true);

  // Standalone Codex provider must exist cleanly as Free
  const codexProvider = state.providers.codex;
  assert.ok(codexProvider);
  assert.equal(codexProvider.name, 'ChatGPT Codex');
  assert.equal(codexProvider.baseURL, 'http://127.0.0.1:8083/v1');
  assert.equal(codexProvider.authSource, 'none');
  assert.equal(codexProvider.models['gpt-6-luna'].pricingTier, 'free');
  assert.equal(codexProvider.models['gpt-6-luna'].disabled, false);
  assert.equal(codexProvider.models['gpt-5.6-luna'].pricingTier, 'free');
  assert.equal(codexProvider.models['gpt-5.6-luna'].disabled, false);
  assert.equal(codexProvider.models['gpt-reserve'], undefined);

  const status = await getStandaloneCodexStatus({
    storeState: state,
    paths: codexPaths,
    bridgeRunning: true,
    bridgePort: 8083,
  });
  assert.equal(status.connected, true);
  assert.equal(status.providerConfigured, true);
  assert.equal(status.providerModelCount, 2);
});

test('codexBridge translates OpenAI requests to Codex Responses API, streams & refreshes 401 cleanly', async (t) => {
  const { root, codexPaths } = await makeTempCodexFixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const conv = convertChatRequestToCodexResponses({
    model: 'gpt-5.6-luna',
    reasoning_effort: 'high',
    messages: [
      { role: 'system', content: 'Be terse.' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Inspect this' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA=' } },
        ],
      },
      {
        role: 'assistant',
        content: 'Calling tool',
        tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'ping', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'tc1', content: 'pong' },
    ],
    tools: [{ type: 'function', function: { name: 'ping', description: 'Ping', parameters: { type: 'object' } } }],
  });
  assert.equal(conv.instructions, 'Be terse.');
  assert.equal(conv.store, false);
  assert.equal(conv.stream, true);
  assert.deepEqual(conv.reasoning, { effort: 'high' });
  assert.equal(conv.input[0].content[1].type, 'input_image');
  assert.equal(conv.input[2].type, 'function_call');
  assert.equal(conv.input[3].type, 'function_call_output');

  const sampleSse = [
    'data: {"type":"response.created","response":{"id":"resp_1","model":"gpt-5.6-luna"}}',
    'data: {"type":"response.reasoning_summary_text.delta","delta":"Plan"}',
    'data: {"type":"response.output_text.delta","delta":"OK"}',
    'data: {"type":"response.completed","response":{"usage":{"input_tokens":5,"output_tokens":2,"total_tokens":7}}}',
  ].join('\n');
  const parsed = parseCodexSseToChatCompletion(sampleSse, 'gpt-5.6-luna');
  assert.equal(parsed.choices[0].message.content, 'OK');
  assert.equal(parsed.choices[0].message.reasoning_content, 'Plan');
  assert.equal(parsed.usage.total_tokens, 7);

  // Disconnected bridge pre-flight check
  const notConnected = await ensureCodexBridgeRunning({ paths: codexPaths });
  assert.equal(notConnected.ok, false);
  assert.equal(notConnected.reason, 'not-connected');

  await importCodexCliSession({ paths: codexPaths });

  const refreshedJwt = makeFakeJwt({
    email: 'dev@example.com',
    exp: Math.floor(Date.now() / 1000) + 86400,
    'https://api.openai.com/auth': { chatgpt_account_id: 'acct-uuid-123' },
  });

  let responseCallCount = 0;
  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/oauth/token')) {
      return new Response(
        JSON.stringify({ access_token: refreshedJwt, refresh_token: 'rt2', expires_in: 86400 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (u.includes('/codex/models')) {
      return new Response('unauthorized', { status: 401 });
    }
    if (u.includes('/codex/responses')) {
      responseCallCount++;
      if (responseCallCount === 1) {
        return new Response('expired', { status: 401 });
      }
      assert.equal(init.headers['chatgpt-account-id'], 'acct-uuid-123');
      return new Response(`${sampleSse}\n`, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }
    return new Response('not found', { status: 404 });
  };

  const bridge = await startCodexBridge({ host: '127.0.0.1', port: 0, paths: codexPaths, fetchImpl: mockFetch });
  t.after(() => new Promise((resolve) => bridge.close(() => resolve())));
  const port = bridge.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const health = await (await fetch(`${baseUrl}/health`)).json();
  assert.equal(health.ok, true);
  assert.equal(health.connected, true);

  const modelsRes = await (await fetch(`${baseUrl}/v1/models`)).json();
  assert.deepEqual(
    modelsRes.data.map((m) => m.id),
    ['gpt-6-luna', 'gpt-5.6-luna']
  );

  const nonStream = await (
    await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5.6-luna', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    })
  ).json();
  assert.equal(nonStream.choices[0].message.content, 'OK');
  assert.equal(responseCallCount, 2);

  const streamText = await (
    await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5.6-luna', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    })
  ).text();
  assert.match(streamText, /"content":"OK"/);
  assert.match(streamText, /\[DONE\]/);
});

test('web API /api/codex/* manages standalone codex provider without affecting existing openai provider', async (t) => {
  const { root, store, codexPaths } = await makeTempCodexFixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  await store.upsertProvider({
    id: 'openai',
    name: 'OpenAI',
    baseURL: 'https://api.openai.com/v1',
    authMode: 'authJson',
    apiKey: 'sk-keep-me',
    models: [{ alias: 'gpt-4o', modelID: 'gpt-4o', meta: { pricingTier: 'paid' } }],
  });

  const importedCredCalls = [];
  let removedOpenCodeAuthCalls = 0;

  const server = createWebServer({
    store,
    autoValidate: false,
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          models: [
            {
              slug: 'gpt-6-luna',
              display_name: 'GPT-6-Luna',
              visibility: 'list',
              context_window: 272000,
              default_reasoning_level: 'medium',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      ),
    codexOps: {
      paths: codexPaths,
      bridgePort: 8083,
      bridgeRunning: true,
      ensureBridge: async () => ({ ok: true, port: 8083 }),
      importCredentialsImpl: async (creds) => {
        importedCredCalls.push(...creds);
      },
      removeAuthImpl: async () => {
        removedOpenCodeAuthCalls++;
      },
    },
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(() => resolve())));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const status0 = await (await fetch(`${baseUrl}/api/codex/status`)).json();
  assert.equal(status0.status.connected, false);
  assert.equal(status0.status.cliSession.available, true);

  const imp = await (
    await fetch(`${baseUrl}/api/codex/import-cli`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ includeHiddenCodexCache: false }),
    })
  ).json();
  assert.equal(imp.ok, true);
  assert.equal(imp.syncRes.providerId, 'codex');
  assert.equal(imp.status.connected, true);
  assert.equal(imp.status.providerConfigured, true);
  assert.equal(importedCredCalls.length, 1);
  assert.equal(importedCredCalls[0].integrationID, 'codex');
  assert.equal(importedCredCalls[0].value.type, 'oauth');
  assert.equal(importedCredCalls[0].value.methodID, 'chatgpt-codex');
  assert.equal(importedCredCalls[0].label, 'dev@example.com');
  const pluginPath = resolveCodexPluginFilePath(codexPaths);
  const pluginSrc = await fs.readFile(pluginPath, 'utf8');
  assert.match(pluginSrc, /opencode-configurer\.codex-provider/);

  // Verify openai still intact alongside codex
  const state1 = await store.loadState();
  assert.ok(state1.providers.openai);
  assert.ok(state1.providers.codex);

  // Sync models endpoint
  const synced = await (
    await fetch(`${baseUrl}/api/codex/sync-models`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ includeHiddenCodexCache: false }),
    })
  ).json();
  assert.equal(synced.ok, true);

  // Disconnect removes standalone codex provider & credentials, leaving openai untouched
  const disc = await (await fetch(`${baseUrl}/api/codex/disconnect`, { method: 'POST' })).json();
  assert.equal(disc.ok, true);
  assert.equal(disc.removedProvider, true);
  assert.equal(disc.status.connected, false);
  assert.equal(await fetchCodexCatalogModels({ paths: codexPaths }).then((m) => m.length > 0), true);

  const state2 = await store.loadState();
  assert.ok(state2.providers.openai);
  assert.equal(await store.getResolvedApiKey('openai'), 'sk-keep-me');
  assert.equal(state2.providers.codex, undefined);
  assert.equal(removedOpenCodeAuthCalls, 1);
  await assert.rejects(() => fs.access(pluginPath));
  assert.equal(await readStoredCodexCredentials(codexPaths), null);
  await clearStoredCodexCredentials(codexPaths);
});

test('codexPlugin generates valid self-contained plugin and codexBridge forwards per-request multi-account tokens', async (t) => {
  const { root, codexPaths } = await makeTempCodexFixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const pluginInfo = await ensureCodexOpenCodePlugin({ bridgePort: 8083, paths: codexPaths });
  execFileSync(process.execPath, ['--check', pluginInfo.pluginPath]);
  const src = buildCodexOpenCodePluginSource({ bridgePort: 8083 });
  assert.match(src, /chatgpt-codex/);
  assert.match(src, /method\.remove\('codex', \{ type: 'key' \}\)/);
  assert.equal(
    buildCodexCredentialId('user@example.com', 'acct-1').startsWith('cred_codex_'),
    true
  );

  await removeCodexOpenCodePlugin(codexPaths);
  await assert.rejects(() => fs.access(pluginInfo.pluginPath));

  // Verify codexBridge prioritizes per-request OpenCode Authorization JWT + chatgpt-account-id
  const acct2Jwt = makeFakeJwt({
    email: 'second@example.com',
    exp: Math.floor(Date.now() / 1000) + 7200,
    'https://api.openai.com/auth': { chatgpt_account_id: 'acct-second-999' },
  });

  const seenHeaders = [];
  const sse = [
    'data: {"type":"response.created","response":{"id":"resp_multi","model":"gpt-6-luna"}}',
    'data: {"type":"response.output_text.delta","delta":"MULTI_OK"}',
    'data: {"type":"response.completed","response":{"usage":{"input_tokens":4,"output_tokens":2,"total_tokens":6}}}',
  ].join('\n');

  const bridge = await startCodexBridge({
    host: '127.0.0.1',
    port: 0,
    paths: codexPaths,
    fetchImpl: async (_url, init) => {
      seenHeaders.push(init.headers);
      return new Response(`${sse}\n`, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    },
  });
  t.after(() => new Promise((resolve) => bridge.close(() => resolve())));
  const baseUrl = `http://127.0.0.1:${bridge.address().port}`;

  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${acct2Jwt}`,
    },
    body: JSON.stringify({
      model: 'gpt-6-luna',
      stream: false,
      messages: [{ role: 'user', content: 'hi' }],
    }),
  });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.choices[0].message.content, 'MULTI_OK');
  assert.equal(seenHeaders[0].Authorization, `Bearer ${acct2Jwt}`);
  assert.equal(seenHeaders[0]['chatgpt-account-id'], 'acct-second-999');

  // Verify codexPlugin authorize() returns a Promise for callback (required by OpenCode _H(() => f.callback))
  await ensureCodexOpenCodePlugin({ bridgePort: 8083, paths: codexPaths });
  const modUrl = new URL(`file:///${pluginInfo.pluginPath.replace(/\\/g, '/')}?v=${Date.now()}`).href;
  const loaded = await import(modUrl);
  let registeredMethod = null;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/oauth/token')) {
      return new Response(
        JSON.stringify({ access_token: acct2Jwt, refresh_token: 'rt_second', expires_in: 3600 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (String(url).endsWith('/health')) {
      return new Response('ok', { status: 200 });
    }
    return origFetch(url, init);
  };
  t.after(() => {
    globalThis.fetch = origFetch;
  });

  const disposePlugin = await loaded.default.setup({
    integration: {
      async transform(fn) {
        fn({
          update() {},
          method: {
            remove() {},
            update(m) {
              registeredMethod = m;
            },
          },
        });
        return { dispose() {} };
      },
      connection: { active: async () => null, resolve: async () => null },
    },
    provider: {
      async transform() {
        return { dispose() {} };
      },
      async list() {
        return { data: [] };
      },
      async reload() {},
    },
    event: {
      subscribe() {
        return {
          async *[Symbol.asyncIterator]() {},
        };
      },
    },
  });
  t.after(() => disposePlugin?.());

  assert.ok(registeredMethod);
  const authFlow = await registeredMethod.authorize();
  assert.equal(authFlow.mode, 'auto');
  assert.equal(typeof authFlow.callback, 'object');
  assert.equal(typeof authFlow.callback?.then, 'function');

  // Complete local loopback callback and confirm OAuth credential resolves cleanly
  const authUrlObj = new URL(authFlow.url);
  const redirectUrl = new URL(authUrlObj.searchParams.get('redirect_uri'));
  redirectUrl.searchParams.set('code', 'mock_code_123');
  redirectUrl.searchParams.set('state', authUrlObj.searchParams.get('state'));
  const cbRes = await origFetch(redirectUrl.toString());
  assert.equal(cbRes.status, 200);
  const credResult = await authFlow.callback;
  assert.equal(credResult.type, 'oauth');
  assert.equal(credResult.methodID, 'chatgpt-codex');
  assert.equal(credResult.access, acct2Jwt);
  assert.equal(registeredMethod.label(credResult), 'second@example.com');
});
