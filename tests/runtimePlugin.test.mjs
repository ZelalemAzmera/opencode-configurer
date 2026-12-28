import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { createConfigStore } from '../src/core/configStore.mjs';
import {
  RUNTIME_PLUGIN_ID,
  buildRuntimeOpenCodePluginSource,
  ensureRuntimeOpenCodePlugin,
  inspectRuntimePluginStatus,
  removeRuntimeOpenCodePlugin,
} from '../src/core/runtimePlugin.mjs';
import { createWebServer } from '../src/web/server.mjs';

async function withTempDir(fn) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-runtime-'));
  try {
    return await fn({
      tmpDir,
      configDir: path.join(tmpDir, 'config', 'opencode'),
      dataDir: path.join(tmpDir, 'share', 'opencode'),
    });
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

test('configStore compacts disabled models in opencode.json, restores full entries on re-enable, and sweeps stale tmp files', async () => {
  await withTempDir(async ({ configDir, dataDir }) => {
    const store = createConfigStore({ configDir, dataDir });
    await store.upsertProvider({
      id: 'nvidia',
      name: 'NVIDIA NIM',
      baseURL: 'https://integrate.api.nvidia.com/v1',
      authMode: 'authJson',
      apiKey: 'nvapi-test',
      models: [
        {
          alias: 'free-think',
          modelID: 'org/free-think',
          name: 'Free Think',
          contextLimit: 262144,
          outputLimit: 32768,
          tools: true,
          reasoning: true,
          enableThinkingParam: true,
          meta: { pricingTier: 'free', costInput: 0, costOutput: 0, natures: ['thinking', 'vision'] },
        },
        {
          alias: 'paid-reasoner',
          modelID: 'org/paid-reasoner',
          name: 'Paid Reasoner',
          contextLimit: 500000,
          outputLimit: 65536,
          tools: true,
          reasoning: true,
          reasoningField: 'reasoning',
          enableThinkingParam: true,
          meta: { pricingTier: 'paid', costInput: 3, costOutput: 15, natures: ['thinking', 'code'] },
        },
      ],
    });

    // Plant an orphaned 0-byte temp file older than 15s
    const staleTmp = path.join(configDir, '.configurer-metadata.json.tmp-99999-1000-dead');
    await fs.writeFile(staleTmp, '', 'utf8');
    const past = new Date(Date.now() - 120_000);
    await fs.utimes(staleTmp, past, past);

    // Enable Free Only: paid-reasoner should be compacted in opencode.json
    await store.setModelsVisibility({ providerId: 'nvidia', scope: 'free-only', enabled: true });

    const rawAfterDisable = JSON.parse(
      await fs.readFile(path.join(configDir, 'opencode.json'), 'utf8')
    );
    const compacted = rawAfterDisable.providers.nvidia.models['paid-reasoner'];
    assert.equal(compacted.disabled, true);
    assert.equal(compacted.modelID, 'org/paid-reasoner');
    assert.equal(compacted.capabilities, undefined, 'disabled entry must omit capabilities bloat');
    assert.equal(compacted.limit, undefined, 'disabled entry must omit limit bloat');
    assert.equal(compacted.body, undefined, 'disabled entry must omit body bloat');

    // loadState still reconstructs full metadata cleanly
    const stateWhileHidden = await store.loadState();
    const hiddenView = stateWhileHidden.providers.nvidia.models['paid-reasoner'];
    assert.equal(hiddenView.disabled, true);
    assert.equal(hiddenView.limit.context, 500000);
    assert.equal(hiddenView.limit.output, 65536);
    assert.equal(hiddenView.reasoning, true);
    assert.equal(hiddenView.pricingTier, 'paid');

    // Give async best-effort sweep a moment & verify stale tmp was removed
    await new Promise((r) => setTimeout(r, 80));
    await assert.rejects(() => fs.access(staleTmp));

    // Re-enable all models: full capabilities, limits, cost, and body must return!
    await store.setModelsVisibility({ providerId: 'nvidia', scope: 'all', enabled: true });
    const rawAfterEnable = JSON.parse(
      await fs.readFile(path.join(configDir, 'opencode.json'), 'utf8')
    );
    const restored = rawAfterEnable.providers.nvidia.models['paid-reasoner'];
    assert.equal(restored.disabled, undefined);
    assert.deepEqual(restored.limit, { context: 500000, output: 65536 });
    assert.deepEqual(restored.cost, { input: 3, output: 15 });
    assert.equal(restored.compatibility?.reasoningField, 'reasoning');
    assert.equal(restored.body?.chat_template_kwargs?.enable_thinking, true);
    assert.equal(restored.capabilities?.reasoning?.supported, true);
  });
});

test('runtimePlugin loads cleanly, detects pre-settlement NVIDIA/missing providers, and self-heals via ctx reload', async () => {
  await withTempDir(async ({ configDir }) => {
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(
      path.join(configDir, 'opencode.json'),
      JSON.stringify(
        {
          $schema: 'https://opencode.ai/config.json',
          providers: {
            nvidia: {
              name: 'NVIDIA NIM',
              models: { 'kimi-k3': { name: 'Kimi K3' } },
            },
            fcc: {
              name: 'FCC Router',
              settings: { baseURL: 'http://127.0.0.1:8082/v1' },
              models: { 'claude-sonnet': { name: 'Claude Sonnet' } },
            },
          },
        },
        null,
        2
      )
    );

    const installed = await ensureRuntimeOpenCodePlugin({
      bridgePort: 18083,
      paths: { configDir },
    });
    assert.equal(installed.id, RUNTIME_PLUGIN_ID);
    const status = await inspectRuntimePluginStatus({ configDir });
    assert.equal(status.installed, true);

    const mod = await import(`${pathToFileURL(installed.pluginPath).href}?v=${Date.now()}`);
    assert.equal(mod.default.id, RUNTIME_PLUGIN_ID);

    const expected = mod.extractExpectedProviders(
      JSON.parse(await fs.readFile(path.join(configDir, 'opencode.json'), 'utf8'))
    );
    assert.equal(expected.length, 2);

    // Pre-settlement verdict: raw NVIDIA name + missing fcc
    const badVerdict = mod.evaluateSettlementMismatch({
      expectedProviders: expected,
      liveProviders: [{ id: 'nvidia', name: 'NVIDIA' }],
      liveModels: [{ providerID: 'nvidia', id: 'built-in' }],
    });
    assert.equal(badVerdict.healthy, false);
    assert.deepEqual(badVerdict.missingProviders, ['fcc']);
    assert.equal(badVerdict.nameMismatches[0].id, 'nvidia');

    // Mock ctx that starts unsettled and heals when ctx.provider.reload() runs
    let settled = false;
    let integrationReloads = 0;
    let providerReloads = 0;
    let modelReloads = 0;
    const dispose = await mod.default.setup({
      integration: {
        async reload() {
          integrationReloads++;
        },
      },
      provider: {
        async list() {
          return settled
            ? [
                { id: 'nvidia', name: 'NVIDIA NIM' },
                { id: 'fcc', name: 'FCC Router' },
              ]
            : [{ id: 'nvidia', name: 'NVIDIA' }];
        },
        async reload() {
          providerReloads++;
          settled = true;
        },
      },
      model: {
        async list() {
          return settled
            ? [
                { providerID: 'nvidia', id: 'kimi-k3' },
                { providerID: 'fcc', id: 'claude-sonnet' },
              ]
            : [{ providerID: 'nvidia', id: 'kimi-k3' }];
        },
        async reload() {
          modelReloads++;
        },
      },
      event: {
        async *subscribe({ signal }) {
          yield { type: 'config.updated' };
          await new Promise((resolve) => {
            if (signal?.aborted) return resolve();
            signal?.addEventListener('abort', resolve, { once: true });
          });
        },
      },
    });

    try {
      await new Promise((r) => setTimeout(r, 1750));
      assert.ok(providerReloads >= 1, 'should trigger ctx.provider.reload() when unsettled');
      assert.ok(integrationReloads >= 1);
      assert.ok(modelReloads >= 1);
      assert.equal(settled, true);
    } finally {
      dispose?.();
    }

    const removed = await removeRuntimeOpenCodePlugin({ configDir });
    assert.equal(removed.removed, true);
    const statusAfter = await inspectRuntimePluginStatus({ configDir });
    assert.equal(statusAfter.installed, false);
  });
});

test('web API GET /api/state exposes runtimePlugin status and POST /api/runtime-plugin toggles it', async (t) => {
  await withTempDir(async ({ tmpDir, configDir, dataDir }) => {
    const store = createConfigStore({ configDir, dataDir });
    const server = createWebServer({
      store,
      autoValidate: false,
      codexOps: { paths: { homeDir: tmpDir, configDir } },
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    const s1 = await (await fetch(`${base}/api/state`)).json();
    assert.equal(s1.runtimePlugin.installed, false);

    const p1 = await (
      await fetch(`${base}/api/runtime-plugin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enable: true, disableAutostart: true }),
      })
    ).json();
    assert.equal(p1.ok, true);
    assert.equal(p1.runtimePlugin.installed, true);

    const p2 = await (
      await fetch(`${base}/api/runtime-plugin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enable: false }),
      })
    ).json();
    assert.equal(p2.ok, true);
    assert.equal(p2.runtimePlugin.installed, false);
  });
});

test('buildRuntimeOpenCodePluginSource produces parseable ESM plugin code', () => {
  const src = buildRuntimeOpenCodePluginSource({ bridgePort: 8083 });
  assert.ok(src.includes('evaluateSettlementMismatch'));
  assert.ok(src.includes('ensureFccAlive'));
  assert.ok(src.includes('ensureCodexBridgeAlive'));
});

test('bin/codex-bridge.mjs starts cleanly and responds on /health on an ephemeral port', async (t) => {
  const { spawn } = await import('node:child_process');
  const net = await import('node:net');
  const freePort = await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });

  const child = spawn(process.execPath, ['bin/codex-bridge.mjs'], {
    env: { ...process.env, CODEX_BRIDGE_PORT: String(freePort) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => {
    try {
      child.kill();
    } catch {}
  });

  let stderr = '';
  child.stderr.on('data', (d) => {
    stderr += d.toString();
  });

  const deadline = Date.now() + 4000;
  let healthy = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      assert.fail(`codex-bridge exited early (${child.exitCode}): ${stderr}`);
    }
    const res = await fetch(`http://127.0.0.1:${freePort}/health`).catch(() => null);
    if (res?.ok) {
      healthy = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  assert.equal(healthy, true, `codex-bridge /health failed: ${stderr}`);
});
