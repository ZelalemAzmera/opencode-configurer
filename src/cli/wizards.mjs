import {
  PROVIDER_PRESETS,
  buildModelsFromFetched,
  slugifyModelAlias,
  slugifyProviderId,
} from '../core/presets.mjs';
import { fetchRemoteModels, testProviderConnection } from '../core/providerClient.mjs';
import { syncAllProviders } from '../core/providerSync.mjs';
import { installColorPillFont, restoreColorPillFont } from '../core/badgeFont.mjs';
import {
  disconnectCodexStandaloneProvider,
  getStandaloneCodexOAuthAttempt,
  getStandaloneCodexStatus,
  importCodexCliSession,
  startStandaloneCodexOAuth,
  syncCodexStandaloneProvider,
} from '../core/codexAuth.mjs';
import { ensureCodexBridgeRunning, resolveCodexBridgePort } from '../core/codexBridge.mjs';
import {
  applyDesktopPatch,
  inspectDesktopPatch,
  restoreDesktopPatch,
} from '../core/desktopPatcher.mjs';
import { reloadOpenCodeConfig, validateOpenCodeConfig } from '../core/opencodeCli.mjs';
import {
  c,
  parseSelectionExpression,
  printError,
  printSection,
  printSuccess,
  printWarn,
} from './ui.mjs';

function formatTierTag(pricingTier, priceSummary) {
  if (pricingTier === 'free') return c.green('[FREE]');
  if (pricingTier === 'paid') return c.yellow(priceSummary ? `[PAID ${priceSummary}]` : '[PAID]');
  return '';
}

function formatNaturesTag(natures) {
  if (!Array.isArray(natures) || natures.length === 0) return '';
  return c.magenta(`[${natures.join(', ')}]`);
}

export function printDashboardSummary(state) {
  printSection('Current OpenCode Setup');
  console.log(`  Config (V2): ${c.dim(state.paths.opencodeJson)}`);
  console.log(`  Config (V1): ${c.dim(state.paths.opencodeJsonc)}`);
  console.log(`  Auth store : ${c.dim(state.paths.authJson)}`);
  console.log(
    `  Default    : ${state.defaultModel ? c.green(state.defaultModel) : c.yellow('(none set)')}`
  );
  console.log(
    `  Desktop    : ${
      state.settings?.desktopLabels !== false
        ? c.green('[FREE · thinking · vision] bracket labels ON')
        : c.dim('Desktop bracket labels OFF')
    }`
  );
  console.log(
    `  Auto-Sync  : ${
      state.settings?.autoSyncProviders !== false
        ? c.green('ON (syncs new & removed models automatically)')
        : c.dim('OFF')
    }`
  );

  const providerList = Object.values(state.providers);
  if (providerList.length === 0) {
    printWarn('No custom providers configured yet.');
  } else {
    for (const p of providerList) {
      const authTag =
        p.authSource === 'none'
          ? c.yellow('no auth')
          : `${c.green(p.authSource)} ${c.dim(p.maskedKey)}`;
      console.log(
        `\n  ${c.bold(p.name)} ${c.cyan(`[${p.id}]`)} ${c.dim(`(${p.sourceFile})`)}`
      );
      console.log(`    URL : ${p.baseURL || c.dim('(not set)')}`);
      console.log(`    Auth: ${authTag}`);

      const models = Object.values(p.models);
      if (models.length === 0) {
        console.log(`    Models: ${c.dim('(none)')}`);
      } else {
        for (const m of models) {
          const fullRef = `${p.id}/${m.alias}`;
          const isDefault = state.defaultModel === fullRef;
          const badge = isDefault ? c.green(' ★ default') : '';
          const ctx = m.limit.context ? `${Math.round(m.limit.context / 1000)}k ctx` : '';
          const out = m.limit.output ? `${Math.round(m.limit.output / 1000)}k out` : '';
          const caps = [
            ctx,
            out,
            m.tools ? 'tools' : null,
            m.reasoning ? 'thinking' : null,
          ]
            .filter(Boolean)
            .join(', ');
          const tierBadge = formatTierTag(m.pricingTier, m.priceSummary);
          const natureBadge = formatNaturesTag(m.natures);
          const targetId = m.modelID !== m.alias ? ` -> ${m.modelID}` : '';
          console.log(
            `    • ${c.bold(m.displayName || m.name)} ${c.dim(`(${fullRef}${targetId})`)}${tierBadge ? ` ${tierBadge}` : ''}${natureBadge ? ` ${natureBadge}` : ''}${caps ? c.gray(` [${caps}]`) : ''}${badge}`
          );
        }
      }
    }
  }

  if (state.extraAuthProviders.length > 0) {
    console.log(
      `\n  ${c.dim('Built-in integrations with stored OpenCode credentials:')} ${state.extraAuthProviders.join(', ')}`
    );
  }
}

async function validateAndOptionallyReload(prompt, store, backup) {
  console.log(`\n${c.dim('Running OpenCode schema validation (opencode debug config)...')}`);
  const validation = await validateOpenCodeConfig();
  if (validation.ok) {
    printSuccess(`OpenCode config validated cleanly (${validation.documentCount} config sources).`);
    const doReload = await prompt.askConfirm('Reload running OpenCode config now (`opencode reload`)?', true);
    if (doReload) {
      const reloadRes = await reloadOpenCodeConfig();
      if (reloadRes.ok) {
        printSuccess('OpenCode configuration reloaded.');
      } else {
        printWarn(`Could not live-reload (${reloadRes.error}). Restart OpenCode Desktop to apply.`);
      }
    }
    return true;
  }

  printError(`OpenCode validation failed: ${validation.error}`);
  if (backup) {
    const rollback = await prompt.askConfirm('Restore automatic backup to undo this change?', true);
    if (rollback) {
      await store.restoreBackup(backup.backupId);
      printSuccess(`Restored backup ${backup.backupId}.`);
    }
  }
  return false;
}

async function promptSingleModelDetails(prompt, defaults = {}) {
  const modelID = await prompt.askText('Exact API model ID (sent to the provider)', {
    defaultValue: defaults.modelID ?? '',
    required: true,
  });

  const defaultAlias = defaults.alias ?? slugifyModelAlias(modelID);
  const alias = await prompt.askText('Short model key in OpenCode config', {
    defaultValue: defaultAlias,
    required: true,
    validate: (v) => (/^[a-z0-9][a-z0-9._-]*$/i.test(v) ? null : 'Use letters, numbers, ., _, or -.'),
  });

  const name = await prompt.askText('Display name in OpenCode picker', {
    defaultValue: defaults.name ?? modelID,
    required: true,
  });

  const contextLimit = await prompt.askNumber('Context window (tokens)', {
    defaultValue: defaults.contextLimit ?? 128000,
  });
  const outputLimit = await prompt.askNumber('Max output tokens', {
    defaultValue: defaults.outputLimit ?? 16384,
  });
  const tools = await prompt.askConfirm('Enable tool calling support?', true);
  const reasoning = await prompt.askConfirm('Enable reasoning / thinking mode?', false);

  let reasoningField = 'reasoning_content';
  let enableThinkingParam = false;
  if (reasoning) {
    reasoningField = await prompt.askText('Reasoning field name', { defaultValue: 'reasoning_content' });
    enableThinkingParam = await prompt.askConfirm(
      'Send chat_template_kwargs.enable_thinking=true (needed by some NIM/vLLM models)?',
      false
    );
  }

  return {
    alias,
    name,
    modelID,
    contextLimit,
    outputLimit,
    tools,
    reasoning,
    reasoningField,
    enableThinkingParam,
  };
}

async function buildBatchModelsWithDefaults(
  prompt,
  fetchedModels,
  { defaultContext, defaultOutput, existingAliases = [] }
) {
  const useQuickDefaults = await prompt.askConfirm(
    `Use smart defaults for all ${fetchedModels.length} models (auto tools & thinking, ${Math.round(defaultContext / 1000)}k/fetched context, ${Math.round(defaultOutput / 1000)}k output)?`,
    true
  );

  if (useQuickDefaults) {
    return buildModelsFromFetched(fetchedModels, {
      defaultContext,
      defaultOutput,
      tools: null,
      reasoning: null,
      existingAliases,
    });
  }

  const contextLimit = await prompt.askNumber('Shared context window fallback (tokens)', {
    defaultValue: defaultContext,
  });
  const outputLimit = await prompt.askNumber('Shared max output tokens', {
    defaultValue: defaultOutput,
  });
  const tools = await prompt.askConfirm('Enable tool calling for all models?', true);
  const reasoning = await prompt.askConfirm('Enable reasoning / thinking mode for all models?', false);

  return buildModelsFromFetched(fetchedModels, {
    defaultContext: contextLimit ?? defaultContext,
    defaultOutput: outputLimit ?? defaultOutput,
    tools,
    reasoning,
    existingAliases,
  });
}

async function pickModelsInteractive(
  prompt,
  {
    baseURL,
    apiKey,
    apiFormat = 'openai',
    defaultContext,
    defaultOutput,
    providerId = null,
    existingModels = [],
    onFetched = null,
  }
) {
  const tryFetch = await prompt.askConfirm(
    `Fetch available models automatically from ${baseURL}/models?`,
    true
  );

  if (tryFetch) {
    console.log(c.dim(`Querying ${baseURL}/models (and probing untagged models for Free/Paid)...`));
    const res = await fetchRemoteModels({ baseURL, apiKey, apiFormat, probeUnknown: true });
    if (res.ok && res.models.length > 0) {
      if (onFetched) await onFetched(res.models);

      const freeModels = res.models.filter((m) => m.pricingTier === 'free');
      const paidModels = res.models.filter((m) => m.pricingTier === 'paid');
      const unknownCount = res.models.length - freeModels.length - paidModels.length;

      printSuccess(
        `Found ${res.models.length} models (${freeModels.length} free, ${paidModels.length} paid${
          unknownCount ? `, ${unknownCount} untagged` : ''
        }).`
      );

      const existingModelIds = new Set(existingModels.map((m) => m.modelID));
      const existingAliases = existingModels.map((m) => m.alias);

      const filterMissing = (subset) =>
        existingModelIds.size > 0 ? subset.filter((m) => !existingModelIds.has(m.id)) : subset;

      const menuOptions = [
        {
          label: `Add ALL ${res.models.length} models at once`,
          hint: 'one-shot batch using smart defaults',
          action: 'all',
        },
        {
          label: `Add FREE models only (${freeModels.length})`,
          hint: freeModels.length
            ? 'one-shot batch of free models'
            : 'none explicitly marked free by provider',
          action: 'free',
        },
        {
          label: `Add PAID models only (${paidModels.length})`,
          hint: paidModels.length
            ? 'one-shot batch of paid models'
            : 'none explicitly marked paid by provider',
          action: 'paid',
        },
        {
          label: 'Browse, search & pick specific models',
          hint: 'filter by name/free/paid/thinking/image/video, or type "all"/"free"/"paid"',
          action: 'browse',
        },
        {
          label: 'Enter a model manually instead',
          action: 'manual',
        },
      ];

      while (true) {
        const fetchAction = await prompt.askChoice(
          'How would you like to add these models?',
          menuOptions
        );

        if (fetchAction.action === 'all' || fetchAction.action === 'free' || fetchAction.action === 'paid') {
          const pool =
            fetchAction.action === 'free'
              ? freeModels
              : fetchAction.action === 'paid'
                ? paidModels
                : res.models;

          if (pool.length === 0) {
            printWarn(
              `No models explicitly marked "${fetchAction.action}" were reported by ${providerId || baseURL}.`
            );
            continue;
          }

          const toAdd = filterMissing(pool);
          if (toAdd.length === 0) {
            printWarn(`All ${pool.length} matching model(s) are already configured.`);
            return [];
          }

          return buildBatchModelsWithDefaults(prompt, toAdd, {
            defaultContext,
            defaultOutput,
            existingAliases,
          });
        }

        if (fetchAction.action === 'manual') break;

        let filtered = res.models;

        while (true) {
          const preview = filtered.slice(0, 30);
          console.log('');
          preview.forEach((m, idx) => {
            const tier = formatTierTag(m.pricingTier, m.priceSummary);
            const nature = formatNaturesTag(m.natures);
            const ctx = m.contextWindow ? c.dim(` (${Math.round(m.contextWindow / 1000)}k ctx)`) : '';
            console.log(
              `  ${c.cyan(String(idx + 1).padStart(2))}) ${m.id}${tier ? ` ${tier}` : ''}${nature ? ` ${nature}` : ''}${ctx}`
            );
          });
          if (filtered.length > 30) {
            console.log(
              c.dim(
                `  ...showing first 30 of ${filtered.length}. Use "/search <term>" (e.g. /free, /paid, /thinking, /image, /video) or type "all"/"free"/"paid".`
              )
            );
          }

          const raw = await prompt.askText(
            `Pick numbers (e.g. 1 or 1-5), "all", "free", "paid", "/search <text>", or "m" for manual`,
            { required: true }
          );

          const lowered = raw.toLowerCase();
          if (lowered === 'm') break;
          if (lowered === 'all' || lowered === 'a' || lowered === '*') {
            const toAdd = filterMissing(res.models);
            return buildBatchModelsWithDefaults(prompt, toAdd, {
              defaultContext,
              defaultOutput,
              existingAliases,
            });
          }
          if (lowered === 'free') {
            if (freeModels.length === 0) {
              printWarn('No models explicitly marked free by this provider.');
              continue;
            }
            const toAdd = filterMissing(freeModels);
            if (toAdd.length === 0) {
              printWarn('All free models are already configured.');
              return [];
            }
            return buildBatchModelsWithDefaults(prompt, toAdd, {
              defaultContext,
              defaultOutput,
              existingAliases,
            });
          }
          if (lowered === 'paid') {
            if (paidModels.length === 0) {
              printWarn('No models explicitly marked paid by this provider.');
              continue;
            }
            const toAdd = filterMissing(paidModels);
            if (toAdd.length === 0) {
              printWarn('All paid models are already configured.');
              return [];
            }
            return buildBatchModelsWithDefaults(prompt, toAdd, {
              defaultContext,
              defaultOutput,
              existingAliases,
            });
          }
          if (lowered.startsWith('/')) {
            const term = raw.replace(/^\/(search|filter)?\s*/i, '').toLowerCase();
            filtered = term
              ? res.models.filter((m) => {
                  const hay = `${m.id} ${m.pricingTier} ${(m.natures || []).join(' ')}`.toLowerCase();
                  return hay.includes(term);
                })
              : res.models;
            if (filtered.length === 0) {
              printWarn('No models matched that filter. Resetting list.');
              filtered = res.models;
            }
            continue;
          }

          try {
            const indices = parseSelectionExpression(raw, preview.length);
            const pickedList = indices.map((idx) => preview[idx]);
            if (pickedList.length > 1) {
              return buildBatchModelsWithDefaults(prompt, pickedList, {
                defaultContext,
                defaultOutput,
                existingAliases,
              });
            }
            const picked = pickedList[0];
            console.log(`\n${c.cyan('Configuring:')} ${c.bold(picked.id)}`);
            const details = await promptSingleModelDetails(prompt, {
              modelID: picked.id,
              alias: slugifyModelAlias(picked.id),
              name: picked.id,
              contextLimit: picked.contextWindow ?? defaultContext,
              outputLimit: picked.maxOutputTokens ?? defaultOutput,
            });
            details.meta = {
              pricingTier: picked.pricingTier,
              priceSummary: picked.priceSummary,
              natures: picked.natures,
            };
            return [details];
          } catch (err) {
            printError(err.message);
          }
        }
        break;
      }
    } else {
      printWarn(`Could not fetch models (${res.error || 'empty list'}). Switching to manual entry.`);
    }
  }

  const models = [];
  while (true) {
    const details = await promptSingleModelDetails(prompt, {
      contextLimit: defaultContext,
      outputLimit: defaultOutput,
    });
    models.push(details);
    const another = await prompt.askConfirm('Add another model to this provider?', false);
    if (!another) break;
  }
  return models;
}

export async function runAddProviderWizard(prompt, store) {
  printSection('Add External API Provider');

  const presetChoice = await prompt.askChoice(
    'Choose a provider preset or Custom API:',
    PROVIDER_PRESETS.map((p) => ({
      label: p.label,
      hint: p.baseURL || `enter any ${p.apiFormat === 'anthropic' ? 'Anthropic' : 'OpenAI'}-compatible base URL`,
      preset: p,
    })),
    { allowCancel: true }
  );
  if (!presetChoice) return;

  const preset = presetChoice.preset;

  const name = await prompt.askText('Provider display name', {
    defaultValue: preset.defaultName,
    required: true,
  });

  const id = await prompt.askText('Provider ID (used as prefix in OpenCode)', {
    defaultValue: preset.defaultId || slugifyProviderId(name),
    required: true,
    validate: (v) =>
      /^[a-z0-9][a-z0-9_-]*$/i.test(v)
        ? null
        : 'Use lowercase letters, numbers, hyphens, or underscores.',
  });

  const baseURL = await prompt.askText(
    `Base URL (ending in /v1 for most ${preset.apiFormat === 'anthropic' ? 'Anthropic' : 'OpenAI'}-compatible APIs)`,
    {
      defaultValue: preset.baseURL,
      required: true,
      validate: (v) => (/^https?:\/\/.+/i.test(v) ? null : 'Must start with http:// or https://'),
    }
  );

  const authType = await prompt.askChoice('How should the API key be stored?', [
    {
      label: 'Save as OpenCode API key (Recommended)',
      hint: 'registers API key in OpenCode Desktop & CLI (opencode auth)',
      mode: 'authJson',
    },
    {
      label: 'Reference a Windows Environment Variable',
      hint: 'writes {env:VAR_NAME} in opencode.json',
      mode: 'envVar',
    },
    {
      label: 'No API key (local server like Ollama / LM Studio)',
      mode: 'none',
    },
  ]);

  let apiKey = '';
  let envVarName = '';
  let runtimeKeyForTest = '';

  if (authType.mode === 'authJson') {
    apiKey = await prompt.askSecret(`API key for ${name}`, { required: true });
    runtimeKeyForTest = apiKey;
  } else if (authType.mode === 'envVar') {
    const suggestedEnv = `${id.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`;
    envVarName = await prompt.askText('Environment variable name', {
      defaultValue: suggestedEnv,
      required: true,
      validate: (v) => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(v) ? null : 'Invalid env var name.'),
    });
    runtimeKeyForTest = process.env[envVarName] ?? '';
    if (!runtimeKeyForTest) {
      printWarn(`${envVarName} is not currently set in this shell's environment.`);
    }
  }

  const models = await pickModelsInteractive(prompt, {
    baseURL,
    apiKey: runtimeKeyForTest,
    apiFormat: preset.apiFormat || 'openai',
    defaultContext: preset.defaultContext,
    defaultOutput: preset.defaultOutput,
  });

  const firstModel = models[0];
  const runTest = await prompt.askConfirm(
    `Test connection against ${baseURL} using "${firstModel.modelID}" before saving?`,
    Boolean(runtimeKeyForTest || authType.mode === 'none')
  );

  if (runTest) {
    console.log(c.dim('Testing endpoint...'));
    const testRes = await testProviderConnection({
      baseURL,
      apiKey: runtimeKeyForTest,
      modelId: firstModel.modelID,
      apiFormat: preset.apiFormat || 'openai',
    });
    if (testRes.ok) {
      printSuccess(
        `Connection succeeded (HTTP ${testRes.status}). Reply: "${testRes.replyPreview || 'OK'}"`
      );
    } else {
      printError(`Connection test failed (${testRes.stage}): ${testRes.error}`);
      const saveAnyway = await prompt.askConfirm('Save configuration anyway?', false);
      if (!saveAnyway) {
        printWarn('Cancelled without modifying OpenCode config.');
        return;
      }
    }
  }

  let defaultModelAlias = null;
  if (models.length === 1) {
    const makeDefault = await prompt.askConfirm(
      `Set ${id}/${firstModel.alias} as OpenCode's default model?`,
      false
    );
    if (makeDefault) defaultModelAlias = firstModel.alias;
  } else {
    const makeDefault = await prompt.askConfirm('Set one of these models as OpenCode default?', false);
    if (makeDefault) {
      const sample = models.slice(0, 20);
      const picked = await prompt.askChoice(
        models.length > 20 ? 'Choose default model (showing first 20):' : 'Choose default model:',
        sample.map((m) => ({ label: `${m.name} (${id}/${m.alias})`, alias: m.alias })),
        { allowCancel: true, cancelLabel: 'Skip setting default' }
      );
      if (picked) defaultModelAlias = picked.alias;
    }
  }

  const result = await store.upsertProvider({
    id,
    name,
    baseURL,
    packageName: preset.packageName,
    authMode: authType.mode,
    apiKey,
    envVarName,
    models,
    setAsDefaultModelAlias: defaultModelAlias,
  });

  printSuccess(`Saved provider "${name}" (${id}) to ${result.targetFile}`);
  if (result.backup) {
    console.log(c.dim(`  Backup saved: ${result.backup.backupId}`));
  }

  await validateAndOptionallyReload(prompt, store, result.backup);
}

export async function runAddModelToExistingWizard(prompt, store) {
  const state = await store.loadState();
  const providers = Object.values(state.providers);
  if (providers.length === 0) {
    printWarn('No configured providers found. Add a provider first.');
    return;
  }

  const picked = await prompt.askChoice(
    'Add/update a model on which provider?',
    providers.map((p) => ({
      label: `${p.name} [${p.id}]`,
      hint: `${Object.keys(p.models).length} models (${p.sourceFile})`,
      provider: p,
    })),
    { allowCancel: true }
  );
  if (!picked) return;

  const p = picked.provider;
  const apiKey = await store.getResolvedApiKey(p.id);
  const models = await pickModelsInteractive(prompt, {
    baseURL: p.baseURL,
    apiKey,
    apiFormat: p.apiFormat || 'openai',
    defaultContext: 128000,
    defaultOutput: 16384,
    providerId: p.id,
    existingModels: Object.values(p.models),
    onFetched: (remoteList) => store.saveProviderModelsMetadata(p.id, remoteList),
  });

  if (models.length === 0) {
    return;
  }

  const result = await store.upsertModels(p.id, models);
  printSuccess(`Saved ${result.count} model(s) on ${p.id} in ${result.targetFile}`);
  if (result.backup) {
    console.log(c.dim(`  Backup saved: ${result.backup.backupId}`));
  }

  await validateAndOptionallyReload(prompt, store, result.backup);
}

export async function runUpdateAuthWizard(prompt, store) {
  const state = await store.loadState();
  const allIds = Array.from(new Set([...Object.keys(state.providers), ...state.authProviders])).sort();
  if (allIds.length === 0) {
    printWarn('No providers found.');
    return;
  }

  const picked = await prompt.askChoice(
    'Select provider to update API key / auth:',
    allIds.map((id) => {
      const p = state.providers[id];
      return {
        label: p ? `${p.name} [${id}]` : id,
        hint: p ? `${p.authSource} ${p.maskedKey}` : 'auth.json',
        id,
      };
    }),
    { allowCancel: true }
  );
  if (!picked) return;

  const modeChoice = await prompt.askChoice('Auth action:', [
    { label: 'Set / replace OpenCode API key', mode: 'authJson' },
    { label: 'Use Windows environment variable ({env:VAR})', mode: 'envVar' },
    { label: 'Remove stored OpenCode API key', mode: 'clear' },
  ]);

  let apiKey = '';
  let envVarName = '';
  if (modeChoice.mode === 'authJson') {
    apiKey = await prompt.askSecret(`New API key for ${picked.id}`, { required: true });
  } else if (modeChoice.mode === 'envVar') {
    envVarName = await prompt.askText('Environment variable name', { required: true });
  }

  const res = await store.setProviderAuth(picked.id, {
    mode: modeChoice.mode,
    apiKey,
    envVarName,
  });
  printSuccess(`Updated auth for "${picked.id}".`);
  if (res.backup) console.log(c.dim(`  Backup: ${res.backup.backupId}`));
  await validateAndOptionallyReload(prompt, store, res.backup);
}

export async function runTestConnectionWizard(prompt, store) {
  const state = await store.loadState();
  const providers = Object.values(state.providers).filter((p) => p.baseURL);
  if (providers.length === 0) {
    printWarn('No providers with a Base URL are configured.');
    return;
  }

  const picked = await prompt.askChoice(
    'Which provider do you want to test?',
    providers.map((p) => ({ label: `${p.name} [${p.id}]`, hint: p.baseURL, provider: p })),
    { allowCancel: true }
  );
  if (!picked) return;

  const p = picked.provider;
  const models = Object.values(p.models);
  let modelId = '';
  if (models.length > 0) {
    const modelChoice = await prompt.askChoice(
      'Test /models only or send a quick chat ping to a model?',
      [
        { label: 'Only list /models (no tokens used)', modelId: '' },
        ...models.map((m) => ({ label: `Chat ping: ${m.name} (${m.modelID})`, modelId: m.modelID })),
      ]
    );
    modelId = modelChoice.modelId;
  }

  const apiKey = await store.getResolvedApiKey(p.id);
  console.log(c.dim(`Testing ${p.baseURL}...`));
  const res = await testProviderConnection({
    baseURL: p.baseURL,
    apiKey,
    modelId,
    apiFormat: p.apiFormat || 'openai',
  });

  if (res.ok) {
    printSuccess(
      `OK (HTTP ${res.status}) — /models returned ${res.modelCount} entries${
        res.replyPreview ? `; reply: "${res.replyPreview}"` : ''
      }`
    );
  } else {
    printError(`Failed at ${res.stage}: ${res.error}`);
  }
}

export async function runSetDefaultModelWizard(prompt, store) {
  const state = await store.loadState();
  const options = [];
  for (const p of Object.values(state.providers)) {
    for (const m of Object.values(p.models)) {
      const ref = `${p.id}/${m.alias}`;
      options.push({
        label: `${ref} — ${m.name}`,
        hint: state.defaultModel === ref ? 'current default' : p.name,
        ref,
      });
    }
  }

  if (options.length === 0) {
    printWarn('No configured models available.');
    return;
  }

  const picked = await prompt.askChoice('Choose default OpenCode model:', options, {
    allowCancel: true,
  });
  if (!picked) return;

  const res = await store.setDefaultModel(picked.ref);
  printSuccess(`Default model set to ${picked.ref}.`);
  await validateAndOptionallyReload(prompt, store, res.backup);
}

export async function runRemoveWizard(prompt, store) {
  const state = await store.loadState();
  const providers = Object.values(state.providers);
  if (providers.length === 0) {
    printWarn('No configured providers to remove.');
    return;
  }

  const action = await prompt.askChoice(
    'What would you like to remove?',
    [
      { label: 'Remove a single model', kind: 'model' },
      { label: 'Remove an entire provider', kind: 'provider' },
    ],
    { allowCancel: true }
  );
  if (!action) return;

  if (action.kind === 'provider') {
    const picked = await prompt.askChoice(
      'Select provider to remove:',
      providers.map((p) => ({ label: `${p.name} [${p.id}]`, hint: p.sourceFile, provider: p })),
      { allowCancel: true }
    );
    if (!picked) return;

    const ok = await prompt.askConfirm(
      `Delete provider "${picked.provider.id}" and its stored auth key?`,
      false
    );
    if (!ok) return;

    const res = await store.removeProvider(picked.provider.id, { removeAuth: true });
    printSuccess(`Removed provider "${picked.provider.id}".`);
    await validateAndOptionallyReload(prompt, store, res.backup);
    return;
  }

  const modelOpts = [];
  for (const p of providers) {
    for (const m of Object.values(p.models)) {
      modelOpts.push({ label: `${p.id}/${m.alias}`, hint: m.name, pId: p.id, alias: m.alias });
    }
  }
  if (modelOpts.length === 0) {
    printWarn('No models to remove.');
    return;
  }

  const pickedModel = await prompt.askChoice('Select model to remove:', modelOpts, {
    allowCancel: true,
  });
  if (!pickedModel) return;

  const ok = await prompt.askConfirm(`Delete model "${pickedModel.label}"?`, false);
  if (!ok) return;

  const res = await store.removeModel(pickedModel.pId, pickedModel.alias);
  printSuccess(`Removed model "${pickedModel.label}".`);
  await validateAndOptionallyReload(prompt, store, res.backup);
}

export async function runRestoreBackupWizard(prompt, store) {
  const backups = await store.listBackups();
  if (backups.length === 0) {
    printWarn('No backups exist yet. A backup is created automatically before every edit.');
    return;
  }

  const picked = await prompt.askChoice(
    'Select a backup to restore:',
    backups.slice(0, 15).map((b) => ({
      label: b.id,
      hint: b.files.join(', '),
      backup: b,
    })),
    { allowCancel: true }
  );
  if (!picked) return;

  const ok = await prompt.askConfirm(`Restore backup "${picked.backup.id}"?`, false);
  if (!ok) return;

  const files = await store.restoreBackup(picked.backup.id);
  printSuccess(`Restored: ${files.join(', ')}`);
  await validateAndOptionallyReload(prompt, store, null);
}

export async function runDesktopLabelsWizard(prompt, store) {
  printSection('OpenCode Desktop Indicators & Native Capabilities');
  const [state, patchStatus] = await Promise.all([
    store.loadState(),
    inspectDesktopPatch().catch(() => ({ installed: false, patched: false, engine: 'none' })),
  ]);
  const providers = Object.values(state.providers);
  const currentStyle = state.settings?.desktopLabelStyle || (state.settings?.desktopLabels === false ? 'none' : 'brackets');
  console.log(
    `  Desktop Engine       : ${
      patchStatus.engine === 'rune'
        ? c.green(`Native Rune (${patchStatus.desktopVersion || 'latest'}) — config-driven`)
        : !patchStatus.installed
          ? c.dim('OpenCode Desktop not found')
          : patchStatus.patched
            ? c.green('Electron (ASAR Pills Active)')
            : c.yellow('Electron (ASAR Unpatched)')
    }`
  );
  console.log(
    `  Current Label Style  : ${
      currentStyle === 'pills'
        ? c.green('Color Pills (OpenCode UI Badges multi-color font)')
        : currentStyle === 'clean'
          ? c.green('Clean Tags (· Free · Thinking · Vision)')
          : currentStyle === 'brackets'
            ? c.green('Bracket Text ([FREE · thinking · vision])')
            : c.dim('Off (clean names)')
    }`
  );

  const options = [];
  if (patchStatus.installed && patchStatus.canPatch && !patchStatus.patched) {
    options.push({
      label: 'Install Native OpenCode Desktop Pills + Free/Paid Manage options (Electron)',
      mode: 'patch-install',
    });
  } else if (patchStatus.installed && patchStatus.patched && patchStatus.hasBackup) {
    options.push({
      label: 'Restore original unpatched OpenCode Desktop UI (Electron)',
      mode: 'patch-restore',
    });
  }
  if (providers.length > 0) {
    options.push(
      {
        label: 'Use Color Pills (multi-color pastel pills via OpenCode UI Badges font)',
        mode: 'sync-color-pills',
      },
      {
        label: 'Use Clean Tags (· Free · Thinking · Vision) across all providers',
        mode: 'sync-clean-tags',
      },
      {
        label: 'Use Bracket Text ([FREE · thinking · vision]) across all providers',
        mode: 'sync-all',
      },
      {
        label: 'Use clean names only (strip indicators, keep capabilities & cost)',
        mode: 'strip-all',
      },
      {
        label: 'Refresh /models tags & sync one provider',
        mode: 'sync-one',
      }
    );
  }

  if (options.length === 0) {
    printWarn('Nothing to configure yet.');
    return;
  }

  const choice = await prompt.askChoice('What would you like to do?', options, {
    allowCancel: true,
  });
  if (!choice) return;

  if (choice.mode === 'patch-install') {
    await applyDesktopPatch();
    const res = await store.syncDesktopLabels({ labelStyle: 'none' });
    printSuccess(
      `Patched OpenCode Desktop with native pills & Free/Paid bulk toggles (cleaned ${res.updatedModels} model name(s)).`
    );
    printWarn('Restart OpenCode Desktop once to see the updated UI.');
    await validateAndOptionallyReload(prompt, store, res.backup);
    return;
  }

  if (choice.mode === 'patch-restore') {
    await restoreDesktopPatch();
    printSuccess('Restored original OpenCode Desktop UI. Restart OpenCode Desktop to apply.');
    return;
  }

  if (choice.mode === 'sync-color-pills') {
    const fontRes = await installColorPillFont();
    const res = await store.syncDesktopLabels({ labelStyle: 'pills' });
    printSuccess(
      `Installed ${fontRes.fontFamily} font and applied Color Pills on ${res.updatedModels} model(s) across ${res.updatedProviders} provider(s).`
    );
    if (fontRes.desktopRunning) {
      printWarn('Restart OpenCode Desktop once so it loads the OpenCode UI Badges font.');
    }
    await validateAndOptionallyReload(prompt, store, res.backup);
    return;
  }

  if (choice.mode === 'sync-clean-tags') {
    if (currentStyle === 'pills') await restoreColorPillFont().catch(() => {});
    const res = await store.syncDesktopLabels({ labelStyle: 'clean' });
    printSuccess(
      `Applied Clean Tags (· Free · Thinking · Vision) on ${res.updatedModels} model(s) across ${res.updatedProviders} provider(s).`
    );
    await validateAndOptionallyReload(prompt, store, res.backup);
    return;
  }

  if (choice.mode === 'sync-all') {
    if (currentStyle === 'pills') await restoreColorPillFont().catch(() => {});
    const res = await store.syncDesktopLabels({ labelStyle: 'brackets' });
    printSuccess(
      `Applied Bracket Text ([FREE · thinking]) on ${res.updatedModels} model(s) across ${res.updatedProviders} provider(s).`
    );
    await validateAndOptionallyReload(prompt, store, res.backup);
    return;
  }

  if (choice.mode === 'strip-all') {
    if (currentStyle === 'pills') await restoreColorPillFont().catch(() => {});
    const res = await store.syncDesktopLabels({ labelStyle: 'none' });
    printSuccess(
      `Stripped indicators from ${res.updatedModels} model(s) (native capabilities & cost preserved).`
    );
    await validateAndOptionallyReload(prompt, store, res.backup);
    return;
  }

  const picked = await prompt.askChoice(
    'Select provider to detect & sync:',
    providers.map((p) => ({
      label: `${p.name} [${p.id}]`,
      hint: `${Object.keys(p.models).length} models`,
      provider: p,
    })),
    { allowCancel: true }
  );
  if (!picked) return;

  const p = picked.provider;
  if (p.baseURL) {
    console.log(c.dim(`Querying ${p.baseURL}/models for latest pricing & capability metadata...`));
    const apiKey = await store.getResolvedApiKey(p.id);
    const remote = await fetchRemoteModels({
      baseURL: p.baseURL,
      apiKey,
      apiFormat: p.apiFormat || 'openai',
      probeUnknown: true,
    });
    if (remote.ok && remote.models.length > 0) {
      await store.saveProviderModelsMetadata(p.id, remote.models);
      printSuccess(`Detected metadata for ${remote.models.length} remote model(s).`);
    } else {
      printWarn(`Could not refresh /models (${remote.error || 'empty'}); syncing from local metadata.`);
    }
  }

  const res = await store.syncDesktopLabels({ providerId: p.id });
  printSuccess(`Synced ${res.updatedModels} model(s) for "${p.name}".`);
  await validateAndOptionallyReload(prompt, store, res.backup);
}

export async function runVisibilityWizard(prompt, store) {
  printSection('Model Visibility (All On / Free Only / Paid Only / All Off)');
  const state = await store.loadState();
  const providers = Object.values(state.providers);
  if (providers.length === 0) {
    printWarn('No configured providers found.');
    return;
  }

  const target = await prompt.askChoice(
    'Apply visibility rule to:',
    [
      { label: 'All configured providers', providerId: null },
      ...providers.map((p) => {
        const models = Object.values(p.models);
        const active = models.filter((m) => !m.disabled).length;
        return { label: `${p.name} [${p.id}]`, hint: `${active}/${models.length} active`, providerId: p.id };
      }),
    ],
    { allowCancel: true }
  );
  if (!target) return;

  const action = await prompt.askChoice(
    'Choose visibility mode:',
    [
      { label: 'Enable ALL models (All On)', scope: 'all', enabled: true },
      { label: 'Enable FREE models only (hide Paid)', scope: 'free-only', enabled: true },
      { label: 'Enable PAID models only (hide Free)', scope: 'paid-only', enabled: true },
      { label: 'Disable ALL models (All Off)', scope: 'all', enabled: false },
    ],
    { allowCancel: true }
  );
  if (!action) return;

  const res = await store.setModelsVisibility({
    providerId: target.providerId,
    scope: action.scope,
    enabled: action.enabled,
    persistRule: true,
  });
  printSuccess(`Updated ${res.updatedModels} model(s) natively in OpenCode config.`);
  await validateAndOptionallyReload(prompt, store, res.backup);
}

export async function runAutoSyncWizard(prompt, store) {
  printSection('Provider Model Auto-Sync');
  const state = await store.loadState();
  const autoOn = state.settings?.autoSyncProviders !== false;
  console.log(`  Auto-Sync  : ${autoOn ? c.green('Enabled') : c.yellow('Disabled')}`);
  console.log(`  Last Sync  : ${c.dim(state.settings?.lastAutoSyncAt || 'never')}`);

  const choice = await prompt.askChoice(
    'Auto-Sync Options',
    [
      { label: 'Sync all providers with remote /models right now (+add / -remove)', action: 'sync-now' },
      {
        label: autoOn ? 'Turn OFF automatic sync on OpenCode launch' : 'Turn ON automatic sync on OpenCode launch',
        action: 'toggle',
      },
    ],
    { allowCancel: true }
  );
  if (!choice) return;

  if (choice.action === 'toggle') {
    const next = await store.setAutoSyncPreference(!autoOn);
    printSuccess(`Auto-Sync is now ${next ? 'ENABLED' : 'DISABLED'}.`);
    return;
  }

  console.log(c.dim('Syncing configured providers with remote /models...'));
  const res = await syncAllProviders({ store });
  for (const r of res.results) {
    if (r.ok) {
      printSuccess(`${r.providerId}: +${r.added} added, -${r.removed} removed, ${r.updated} updated.`);
    } else if (!r.skipped) {
      printWarn(`${r.providerId}: ${r.error}`);
    }
  }
  await validateAndOptionallyReload(prompt, store, null);
}

export async function runCodexConnectorWizard(prompt, store) {
  printSection('ChatGPT Codex Standalone Connector');
  const bridgePort = resolveCodexBridgePort();
  const state = await store.loadState().catch(() => null);
  const status = await getStandaloneCodexStatus({ storeState: state, bridgePort });

  console.log(
    `  Standalone Codex  : ${
      status.connected
        ? c.green(`Connected (${status.account?.email || 'OAuth'}) · ${status.providerModelCount} model(s)`)
        : c.dim('Not Connected')
    }`
  );
  console.log(`  Local Bridge      : ${c.cyan(status.bridge.baseURL)}`);
  if (status.cliSession?.available) {
    console.log(
      `  Local Codex CLI   : ${c.green(status.cliSession.email || 'Detected')} (${status.listedLocalModelsCount}/${status.localModelsCount} models cached)`
    );
  }

  const options = [];
  if (status.cliSession?.available) {
    options.push({
      label: `Import from local Codex CLI (~/.codex/auth.json) — ${status.cliSession.email || 'ChatGPT'}`,
      action: 'import-cli',
    });
  }
  options.push(
    { label: 'Sign in with ChatGPT (Browser OAuth)', action: 'oauth', method: 'browser' },
    { label: 'Sign in with Codex Device Code (Headless)', action: 'oauth', method: 'device' },
    { label: 'Sync Codex models into standalone "codex" provider', action: 'sync' }
  );
  if (status.connected || status.providerConfigured) {
    options.push({ label: 'Disconnect ChatGPT Codex standalone provider', action: 'disconnect' });
  }

  const choice = await prompt.askChoice('Codex Connector Action:', options, { allowCancel: true });
  if (!choice) return;

  if (choice.action === 'import-cli') {
    const includeHidden = await prompt.askYesNo('Include hidden Codex preview models too?', false);
    const imported = await importCodexCliSession();
    await ensureCodexBridgeRunning({ waitReadyMs: 4000, port: bridgePort }).catch(() => null);
    const syncRes = await syncCodexStandaloneProvider({
      store,
      bridgePort,
      includeHiddenCodexCache: includeHidden,
    });
    printSuccess(
      `Connected ${imported.email || 'ChatGPT Codex'} as standalone provider "codex" (${syncRes.count} model(s)).`
    );
    await validateAndOptionallyReload(prompt, store, syncRes.backup);
    return;
  }

  if (choice.action === 'oauth') {
    const attempt = await startStandaloneCodexOAuth({ method: choice.method });
    console.log(`\n  Open this URL to sign in: ${c.cyan(attempt.url)}`);
    if (attempt.userCode) console.log(`  One-time code: ${c.yellow(attempt.userCode)}`);
    if (attempt.instructions) console.log(`  ${attempt.instructions}`);
    console.log(c.dim('  Waiting up to 2 minutes for authorization...'));
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 2000));
      const poll = getStandaloneCodexOAuthAttempt(attempt.attemptID);
      if (poll.status === 'complete') {
        await ensureCodexBridgeRunning({ waitReadyMs: 4000, port: bridgePort }).catch(() => null);
        const syncRes = await syncCodexStandaloneProvider({ store, bridgePort });
        printSuccess(`Connected! Synced ${syncRes.count} Codex model(s) under standalone provider "codex".`);
        await validateAndOptionallyReload(prompt, store, syncRes.backup);
        return;
      }
      if (poll.status === 'failed' || poll.status === 'expired') {
        printError(`Sign-in ${poll.status}: ${poll.message || 'try again.'}`);
        return;
      }
    }
    printWarn('Timed out waiting for ChatGPT sign-in.');
    return;
  }

  if (choice.action === 'disconnect') {
    const disc = await disconnectCodexStandaloneProvider({ store });
    printSuccess('Disconnected ChatGPT Codex standalone provider (OpenAI API key untouched).');
    await validateAndOptionallyReload(prompt, store, disc.backup);
    return;
  }

  await ensureCodexBridgeRunning({ waitReadyMs: 4000, port: bridgePort }).catch(() => null);
  const syncRes = await syncCodexStandaloneProvider({ store, bridgePort });
  printSuccess(`Synced ${syncRes.count} Codex model(s) under standalone provider "codex".`);
  await validateAndOptionallyReload(prompt, store, syncRes.backup);
}
