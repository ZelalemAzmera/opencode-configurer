#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { readStoredCodexCredentials } from '../src/core/codexAuth.mjs';
import {
  ensureCodexBridgeRunning,
  resolveCodexBridgePort,
  startCodexBridge,
} from '../src/core/codexBridge.mjs';
import { createConfigStore } from '../src/core/configStore.mjs';
import { ensureFccServerRunning, isTcpPortOpen, syncOpenCodeFccHooks } from '../src/core/fccAutoStart.mjs';
import { listOpenCodeCatalogModels, reloadOpenCodeConfig } from '../src/core/opencodeCli.mjs';
import { syncAllProviders } from '../src/core/providerSync.mjs';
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
  const port = await listenOnAvailablePort(server, requestedPort, '127.0.0.1');
  const url = `http://127.0.0.1:${port}`;

  console.log(`OpenCode Configurer Web UI running at ${url}`);
  if (bridgeServer?.listening) {
    console.log(`ChatGPT Codex bridge running at http://127.0.0.1:${bridgePort}/v1`);
  }
  console.log('Press Ctrl+C to stop the server.');

  if (!args.has('--no-open')) {
    openInBrowser(url);
  }

  // Keep providers, shims, and catalog deduplication automatically synced while web app is running
  let firstBgSyncDone = false;
  const runBgSync = async () => {
    try {
      await syncOpenCodeFccHooks().catch(() => null);
      await ensureFccServerRunning({ waitReadyMs: 1500 }).catch(() => null);
      await ensureInProcessCodexBridge().catch(() => ensureCodexBridgeRunning({ waitReadyMs: 1500 }));
      const res = await syncAllProviders({ store, onlyIfEnabled: true, timeoutMs: 7000 });
      const providersChanged = res.addedCount > 0 || res.removedCount > 0 || res.updatedCount > 0;
      let dedupChanged = false;
      if (!firstBgSyncDone || providersChanged) {
        const catalog = await listOpenCodeCatalogModels({ timeoutMs: 25000 }).catch(() => null);
        if (catalog?.byProvider) {
          const dedupRes = await store
            .syncDesktopLabels({ catalogModelsByProvider: catalog.byProvider })
            .catch(() => null);
          dedupChanged = (dedupRes?.updatedFiles?.length ?? 0) > 0;
        }
      }
      firstBgSyncDone = true;
      if (providersChanged || dedupChanged) {
        await reloadOpenCodeConfig().catch(() => {});
      }
    } catch {
      // Ignore background sync failures; user retries next interval.
    }
  };
  setTimeout(runBgSync, 5000).unref();
  setInterval(runBgSync, 10 * 60 * 1000).unref();
}

main().catch((err) => {
  console.error(`Failed to start Web UI: ${err.message}`);
  process.exit(1);
});
