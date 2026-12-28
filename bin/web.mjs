#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { createBackgroundSyncController } from '../src/core/backgroundSync.mjs';
import { readStoredCodexCredentials } from '../src/core/codexAuth.mjs';
import {
  ensureCodexBridgeRunning,
  resolveCodexBridgePort,
  startCodexBridge,
} from '../src/core/codexBridge.mjs';
import { createConfigStore } from '../src/core/configStore.mjs';
import { isTcpPortOpen } from '../src/core/fccAutoStart.mjs';
import { ensureRuntimeOpenCodePlugin } from '../src/core/runtimePlugin.mjs';
import { createWebServer, listenOnAvailablePort } from '../src/web/server.mjs';

function openInBrowser(url) {
  if (process.platform === 'win32') {
    execFile('cmd.exe', ['/c', 'start', '', url], { windowsHide: true }, () => {});
  } else if (process.platform === 'darwin') {
    execFile('open', [url], () => {});
  } else {
    execFile('xdg-open', [url], () => {});
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const requestedPort = Number(process.env.PORT) || 3847;
  const bridgePort = resolveCodexBridgePort();
  const store = createConfigStore();

  if (!args.has('--multi') && (await isTcpPortOpen('127.0.0.1', requestedPort, 250))) {
    try {
      const existingRes = await fetch(`http://127.0.0.1:${requestedPort}/api/health`, {
        signal: AbortSignal.timeout(800),
      });
      if (existingRes.ok) {
        const info = await existingRes.json().catch(() => null);
        if (info?.service === 'opencode-configurer') {
          const existingUrl = `http://127.0.0.1:${requestedPort}`;
          console.log(`OpenCode Configurer Web UI is already running at ${existingUrl}`);
          if (!args.has('--no-open')) {
            openInBrowser(existingUrl);
          }
          return;
        }
      }
    } catch {
      // Port is occupied by another service; fall through to available port.
    }
  }

  let bridgeServer = null;
  const ensureInProcessCodexBridge = async () => {
    const stored = await readStoredCodexCredentials().catch(() => null);
    if (!stored?.accessToken) {
      return { ok: false, running: false, port: bridgePort };
    }
    if (bridgeServer?.listening || (await isTcpPortOpen('127.0.0.1', bridgePort, 200))) {
      return { ok: true, running: true, port: bridgePort };
    }
    bridgeServer = await startCodexBridge({ host: '127.0.0.1', port: bridgePort });
    return { ok: true, running: true, port: bridgePort };
  };

  if (await readStoredCodexCredentials().catch(() => null)) {
    await ensureInProcessCodexBridge().catch(() => {});
  }

  const server = createWebServer({
    store,
    codexOps: { bridgePort, ensureBridge: ensureInProcessCodexBridge },
  });
  await ensureRuntimeOpenCodePlugin({ bridgePort }).catch(() => {});
  const port = await listenOnAvailablePort(server, requestedPort, '127.0.0.1');
  const url = `http://127.0.0.1:${port}`;

  console.log(`OpenCode Configurer Web UI running at ${url}`);
  if (bridgeServer?.listening) {
    console.log(`ChatGPT Codex bridge running at http://127.0.0.1:${bridgePort}/v1`);
  }
  console.log('Press Ctrl+C to stop once finished configuring — the OpenCode runtime plugin handles boots & local bridges automatically.');

  if (!args.has('--no-open')) {
    openInBrowser(url);
  }

  // Keep providers, shims, and catalog deduplication automatically synced without interrupting active sessions
  const bgSync = createBackgroundSyncController({
    store,
    ensureCodexBridgeFn: () =>
      ensureInProcessCodexBridge().catch(() => ensureCodexBridgeRunning({ waitReadyMs: 1500 })),
  });
  const intervalMs = Math.max(
    60_000,
    Number(process.env.OPENCODE_CONFIGURER_SYNC_INTERVAL_MS) || 15 * 60 * 1000
  );
  setTimeout(() => void bgSync.runCycle(), 5000).unref();
  setInterval(() => void bgSync.runCycle(), intervalMs).unref();
}

main().catch((err) => {
  console.error(`Failed to start Web UI: ${err.message}`);
  process.exit(1);
});
