#!/usr/bin/env node
import { createConfigStore } from '../src/core/configStore.mjs';
import {
  ensureFccServerRunning,
  syncBackgroundAutostart,
  syncOpenCodeFccHooks,
} from '../src/core/fccAutoStart.mjs';
import { reloadOpenCodeConfig, validateOpenCodeConfig } from '../src/core/opencodeCli.mjs';
import {
  PromptEofError,
  c,
  createPromptSession,
  printBanner,
  printError,
  printSuccess,
} from '../src/cli/ui.mjs';
import {
  printDashboardSummary,
  runAddModelToExistingWizard,
  runAddProviderWizard,
  runAutoSyncWizard,
  runCodexConnectorWizard,
  runDesktopLabelsWizard,
  runRemoveWizard,
  runRestoreBackupWizard,
  runSetDefaultModelWizard,
  runTestConnectionWizard,
  runUpdateAuthWizard,
  runVisibilityWizard,
} from '../src/cli/wizards.mjs';

function printHelp() {
  console.log(`
OpenCode Configurer (Terminal)

Usage:
  opencode-configurer                       Launch interactive terminal configurator
  opencode-configurer --status              Print current providers, models, and auth summary
  opencode-configurer --validate            Validate config with "opencode debug config"
  opencode-configurer --ensure-fcc          Ensure Free Claude Code server (fcc-server) is running
  opencode-configurer --install-fcc-hooks   Hook OpenCode CLI & VS Code shims to auto-start FCC
  opencode-configurer --uninstall-fcc-hooks Remove FCC auto-start hooks from OpenCode shims
  opencode-configurer --install-autostart   Start background Auto-Sync & FCC daemon on login
  opencode-configurer --uninstall-autostart Remove background Auto-Sync login autostart
  opencode-configurer --help                Show this help
`);
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const store = createConfigStore();

  if (args.has('--help') || args.has('-h')) {
    printHelp();
    return;
  }

  if (args.has('--status')) {
    const state = await store.loadState();
    printDashboardSummary(state);
    return;
  }

  if (args.has('--validate')) {
    const res = await validateOpenCodeConfig();
    if (res.ok) {
      printSuccess(`OpenCode config is valid (${res.documentCount} config sources).`);
    } else {
      printError(`OpenCode config error: ${res.error}`);
      process.exitCode = 1;
    }
    return;
  }

  if (args.has('--ensure-fcc')) {
    const res = await ensureFccServerRunning({ waitReadyMs: 2500 });
    if (res.ok) {
      printSuccess(
        res.alreadyRunning
          ? `FCC server already running at http://${res.host}:${res.port}`
          : `FCC server auto-started at http://${res.host}:${res.port}`
      );
    } else {
      printError(`Could not start FCC server: ${res.reason || 'not ready'}`);
      process.exitCode = 1;
    }
    return;
  }

  if (args.has('--install-fcc-hooks') || args.has('--uninstall-fcc-hooks')) {
    const enable = args.has('--install-fcc-hooks');
    const res = await syncOpenCodeFccHooks({ enable });
    printSuccess(
      `${enable ? 'Installed' : 'Removed'} FCC auto-start hooks across ${res.inspectedCount} shim(s) (${res.updated.length} updated, ${res.unchanged.length} unchanged).`
    );
    return;
  }

  if (args.has('--install-autostart') || args.has('--uninstall-autostart')) {
    const enable = args.has('--install-autostart');
    const res = await syncBackgroundAutostart({ enable });
    printSuccess(
      `${enable ? 'Enabled' : 'Removed'} background Auto-Sync & FCC autostart (${res.path}).`
    );
    return;
  }

  const prompt = createPromptSession();
  try {
    printBanner(
      'OpenCode Configurer (Terminal)',
      'Manage external AI providers, models & auth without editing JSON'
    );

    while (true) {
      const state = await store.loadState();
      const providerCount = Object.keys(state.providers).length;
      const modelCount = Object.values(state.providers).reduce(
        (sum, p) => sum + Object.keys(p.models).length,
        0
      );

      console.log(
        `\n${c.dim(`Configured: ${providerCount} provider(s), ${modelCount} model(s) | Default: ${state.defaultModel ?? 'none'}`)}`
      );

      const choice = await prompt.askChoice('Main Menu', [
        { label: 'Add external provider (guided wizard)', action: 'add-provider' },
        { label: 'Add / update model on existing provider', action: 'add-model' },
        { label: 'View providers, models & auth status', action: 'view' },
        { label: 'Test provider / model connection', action: 'test' },
        { label: 'Update API key / auth mode', action: 'auth' },
        { label: 'Set default model', action: 'default' },
        { label: 'Sync / switch OpenCode Desktop indicators (Icon Pills 🆓 / Bracket Text)', action: 'desktop-labels' },
        { label: 'Manage model visibility (All On / Free Only / Paid Only / All Off)', action: 'visibility' },
        { label: 'Connect ChatGPT / Codex account & sync Codex models', action: 'codex' },
        { label: 'Sync providers now / configure Auto-Sync (+new / -removed models)', action: 'auto-sync' },
        { label: 'Remove a model or provider', action: 'remove' },
        { label: 'Validate & reload OpenCode', action: 'validate' },
        { label: 'Restore from automatic backup', action: 'restore' },
        { label: 'Exit', action: 'exit' },
      ]);

      if (choice.action === 'exit') break;

      try {
        switch (choice.action) {
          case 'view': {
            printDashboardSummary(state);
            await prompt.pause();
            break;
          }
          case 'add-provider':
            await runAddProviderWizard(prompt, store);
            break;
          case 'add-model':
            await runAddModelToExistingWizard(prompt, store);
            break;
          case 'test':
            await runTestConnectionWizard(prompt, store);
            await prompt.pause();
            break;
          case 'auth':
            await runUpdateAuthWizard(prompt, store);
            break;
          case 'default':
            await runSetDefaultModelWizard(prompt, store);
            break;
          case 'desktop-labels':
            await runDesktopLabelsWizard(prompt, store);
            break;
          case 'visibility':
            await runVisibilityWizard(prompt, store);
            break;
          case 'codex':
            await runCodexConnectorWizard(prompt, store);
            break;
          case 'auto-sync':
            await runAutoSyncWizard(prompt, store);
            break;
          case 'remove':
            await runRemoveWizard(prompt, store);
            break;
          case 'validate': {
            const v = await validateOpenCodeConfig();
            if (v.ok) {
              printSuccess(`Valid config (${v.documentCount} config sources).`);
              const r = await reloadOpenCodeConfig();
              if (r.ok) printSuccess('OpenCode reloaded.');
              else printError(`Reload skipped/failed: ${r.error}`);
            } else {
              printError(`Validation failed: ${v.error}`);
            }
            await prompt.pause();
            break;
          }
          case 'restore':
            await runRestoreBackupWizard(prompt, store);
            break;
        }
      } catch (err) {
        if (err instanceof PromptEofError) break;
        printError(err.message);
      }
    }
  } catch (err) {
    if (!(err instanceof PromptEofError)) throw err;
  } finally {
    prompt.close();
  }
}

main().catch((err) => {
  printError(err.message);
  process.exit(1);
});
