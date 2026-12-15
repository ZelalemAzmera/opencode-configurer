#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { createConfigStore } from '../src/core/configStore.mjs';
import { reloadOpenCodeConfig } from '../src/core/opencodeCli.mjs';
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
  const store = createConfigStore();
  const server = createWebServer({ store });
  const port = await listenOnAvailablePort(server, requestedPort, '127.0.0.1');
  const url = `http://127.0.0.1:${port}`;

  console.log(`OpenCode Configurer Web UI running at ${url}`);
  console.log('Press Ctrl+C to stop the server.');

  if (!args.has('--no-open')) {
    openInBrowser(url);
  }

  // Keep providers automatically synced with upstream /models while the web app is running
  const runBgSync = async () => {
    try {
      const res = await syncAllProviders({ store, onlyIfEnabled: true, timeoutMs: 7000 });
      if (res.addedCount > 0 || res.removedCount > 0) {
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
