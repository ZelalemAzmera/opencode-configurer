const state = {
  app: null,
  selectedPresetKey: 'custom',
  selectedPackageName: '@opencode/ai/providers/openai-compatible',
  selectedApiFormat: 'openai',
  idEditedManually: false,
  fetchedModels: [],
  fetchedTierFilter: 'all',
  formModels: [],
  formModelsFilter: '',
  globalSearch: '',
  globalSearchTags: [],
  providerFilters: {},
  providerTierFilters: {},
  collapsedProviders: {},
  codexPollTimer: null,
  codexIncludeHidden: false,
};

const SVG_ICONS = {
  thinking:
    '<svg class="nature-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/><path d="M19 3v4"/><path d="M21 5h-4"/></svg>',
  image:
    '<svg class="nature-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/></svg>',
  video:
    '<svg class="nature-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="m10 9 5 3-5 3z"/></svg>',
  vision:
    '<svg class="nature-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>',
  audio:
    '<svg class="nature-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>',
  embedding:
    '<svg class="nature-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/></svg>',
  code:
    '<svg class="nature-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>',
  text:
    '<svg class="nature-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
  star:
    '<svg class="nature-svg" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>',
};

const NATURE_META = {
  thinking: { icon: SVG_ICONS.thinking, cls: 'badge-thinking', label: 'thinking' },
  image: { icon: SVG_ICONS.image, cls: 'badge-image', label: 'image' },
  video: { icon: SVG_ICONS.video, cls: 'badge-video', label: 'video' },
  vision: { icon: SVG_ICONS.vision, cls: 'badge-vision', label: 'vision' },
  audio: { icon: SVG_ICONS.audio, cls: 'badge-audio', label: 'audio' },
  embedding: { icon: SVG_ICONS.embedding, cls: 'badge-embedding', label: 'embedding' },
  code: { icon: SVG_ICONS.code, cls: 'badge-code', label: 'code' },
  text: { icon: SVG_ICONS.text, cls: '', label: 'text' },
};

function setButtonLabel(btn, text) {
  if (!btn) return;
  const labelEl = btn.querySelector('.btn-label');
  if (labelEl) {
    labelEl.textContent = text;
  } else {
    btn.textContent = text;
  }
}

function setButtonBusy(btn, busy, busyLabel, idleLabel) {
  if (!btn) return;
  btn.disabled = busy;
  btn.classList.toggle('is-busy', busy);
  if (busy) {
    if (!btn.dataset.idleLabel) {
      const labelEl = btn.querySelector('.btn-label');
      btn.dataset.idleLabel = (labelEl ? labelEl.textContent : btn.textContent).trim();
    }
    setButtonLabel(btn, busyLabel);
  } else {
    setButtonLabel(btn, idleLabel ?? btn.dataset.idleLabel ?? '');
  }
}

function renderTierBadge(pricingTier, priceSummary = '') {
  if (pricingTier === 'free') {
    const text = priceSummary && priceSummary !== 'Free' ? `FREE · ${priceSummary}` : 'FREE';
    return `<span class="badge badge-free" title="Free tier model">${escapeHtml(text)}</span>`;
  }
  if (pricingTier === 'paid') {
    const title = priceSummary ? `Paid (${priceSummary})` : 'Paid model';
    const text = priceSummary && priceSummary !== 'Paid' ? `PAID · ${priceSummary}` : 'PAID';
    return `<span class="badge badge-paid" title="${escapeHtml(title)}">${escapeHtml(text)}</span>`;
  }
  return `<span class="badge badge-unknown" title="No pricing info yet; click Detect Tags to probe">UNTAGGED</span>`;
}

function renderNatureBadges(natures) {
  if (!Array.isArray(natures) || natures.length === 0) return '';
  return natures
    .map((n) => {
      const meta = NATURE_META[n] ?? { icon: '', cls: '', label: n };
      return `<span class="badge ${meta.cls}">${meta.icon}${escapeHtml(meta.label)}</span>`;
    })
    .join('');
}

const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function slugifyProviderId(name) {
  return String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function slugifyModelAlias(modelId) {
  const raw = String(modelId ?? '').trim();
  const tail = raw.includes('/') ? raw.split('/').pop() : raw;
  return (
    tail
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'model'
  );
}

function toast(message, kind = 'ok') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = message;
  $('toast-container').appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(options.headers ?? {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function switchView(viewName) {
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === viewName);
  });
  document.querySelectorAll('.view').forEach((sec) => {
    sec.classList.toggle('active', sec.id === `view-${viewName}`);
  });
  if (viewName === 'backups') {
    loadBackupsView().catch((e) => toast(e.message, 'err'));
  }
}

function openModal(title, htmlContent) {
  $('modal-title').textContent = title;
  $('modal-body').innerHTML = htmlContent;
  $('modal-backdrop').classList.remove('hidden');
}

function closeModal() {
  if (state.codexPollTimer) {
    clearInterval(state.codexPollTimer);
    state.codexPollTimer = null;
  }
  $('modal-backdrop').classList.add('hidden');
  $('modal-body').innerHTML = '';
}

function stopCodexPolling() {
  if (state.codexPollTimer) {
    clearInterval(state.codexPollTimer);
    state.codexPollTimer = null;
  }
}

function renderCodexModalContent(codex) {
  const cli = codex?.cliSession ?? {};
  const connected = Boolean(codex?.connected);
  const acc = codex?.account ?? null;
  const bridge = codex?.bridge ?? { running: false, baseURL: 'http://127.0.0.1:8083/v1' };

  const connectedHtml = connected
    ? `
      <div class="codex-account-row">
        <div>
          <div class="codex-acc-title">
            <span>${escapeHtml(acc?.email || 'ChatGPT Codex Account')}</span>
            <span class="badge badge-green">Connected</span>
            <span class="badge badge-blue">codex</span>
            ${
              bridge.running
                ? '<span class="badge badge-green">Bridge Active</span>'
                : '<span class="badge badge-amber">Bridge Ready</span>'
            }
          </div>
          <div class="hint">
            ${escapeHtml(acc?.source || 'oauth')}${acc?.planType ? ` · ${escapeHtml(acc.planType)} plan` : ''} · <code>${escapeHtml(bridge.baseURL)}</code> · ${codex?.providerModelCount ?? 0} model(s)
          </div>
        </div>
        <div class="btn-group">
          <button type="button" id="btn-codex-disconnect" class="btn btn-sm btn-danger">Disconnect</button>
        </div>
      </div>
    `
    : '<div class="hint">ChatGPT Codex is not connected yet. Your existing OpenAI API key configuration stays untouched.</div>';

  const cliImportHtml = cli.available
    ? `
      <div class="codex-section codex-import-box">
        <div class="row-between">
          <div>
            <strong>Local Codex CLI Session Detected</strong>
            <div class="hint">
              ${escapeHtml(cli.email || 'ChatGPT account')}
              ${cli.planType ? ` · ${escapeHtml(cli.planType)} plan` : ''}
              ${codex?.localModelsCount ? ` · ${codex.listedLocalModelsCount}/${codex.localModelsCount} Codex models cached` : ''}
            </div>
          </div>
          <button type="button" id="btn-codex-import-cli" class="btn btn-primary btn-sm">
            <span class="btn-label">Import &amp; Connect Codex CLI</span>
          </button>
        </div>
      </div>
    `
    : '';

  return `
    <div class="form-stack">
      <div class="codex-section">
        <div class="row-between" style="margin-bottom: 8px">
          <strong>Standalone ChatGPT Codex Provider (<code>codex</code>)</strong>
          <span class="badge ${connected ? 'badge-green' : 'badge-amber'}">${
            connected
              ? `Connected (${escapeHtml(acc?.email || 'OAuth')})`
              : 'Not Connected'
          }</span>
        </div>
        <div class="hint" style="margin-bottom: 10px">
          Appears as its own <strong>ChatGPT Codex</strong> provider in OpenCode Desktop and Configurer alongside all other providers. Never modifies your separate OpenAI API key setup.
        </div>
        <div class="codex-accounts-list">${connectedHtml}</div>
      </div>

      ${cliImportHtml}

      <div class="codex-section">
        <strong style="display: block; margin-bottom: 6px">Sign in with ChatGPT / Codex OAuth</strong>
        <div class="hint" style="margin-bottom: 10px">
          Authenticates directly with your ChatGPT account and syncs your free Codex models into the standalone <code>codex</code> provider.
        </div>
        <div class="btn-group">
          <button type="button" class="btn btn-sm btn-primary" data-codex-oauth="browser">
            <span class="btn-label">Sign in with ChatGPT (Browser)</span>
          </button>
          <button type="button" class="btn btn-sm" data-codex-oauth="device">
            <span class="btn-label">Device Code (Headless)</span>
          </button>
        </div>
        <div id="codex-oauth-status" class="codex-oauth-box hidden"></div>
      </div>

      <div class="codex-section">
        <label class="checkbox-row switch-row" style="margin-bottom: 8px">
          <input id="codex-include-hidden" type="checkbox" ${state.codexIncludeHidden ? 'checked' : ''} />
          <span class="switch-track" aria-hidden="true"><span class="switch-thumb"></span></span>
          <span>Also include hidden Codex preview models (e.g. gpt-reserve, gpt-5.6-terra, codex-auto-review)</span>
        </label>
        <div class="row-between">
          <span class="hint">Syncs your Codex catalog into the standalone <strong>ChatGPT Codex</strong> provider.</span>
          <button type="button" id="btn-codex-sync-models" class="btn btn-sm">
            <span class="btn-label">Sync Codex Models</span>
          </button>
        </div>
      </div>
    </div>
  `;
}

async function openCodexConnectorModal() {
  openModal('ChatGPT Codex Standalone Connector', '<div class="hint">Loading ChatGPT Codex status...</div>');
  try {
    const res = await api('/api/codex/status');
    const codex = res.status;
    if (state.app) state.app.codexStatus = codex;
    $('modal-body').innerHTML = renderCodexModalContent(codex);
    wireCodexModalEvents();
  } catch (err) {
    $('modal-body').innerHTML = `<div class="result-banner err">${escapeHtml(err.message)}</div>`;
  }
}

function wireCodexModalEvents() {
  const body = $('modal-body');
  if (!body) return;

  const hiddenChk = $('codex-include-hidden');
  if (hiddenChk) {
    hiddenChk.addEventListener('change', () => {
      state.codexIncludeHidden = Boolean(hiddenChk.checked);
    });
  }

  const refreshModal = async () => {
    await refreshState();
    const fresh = state.app?.codexStatus ?? (await api('/api/codex/status')).status;
    if (!$('modal-backdrop').classList.contains('hidden')) {
      $('modal-body').innerHTML = renderCodexModalContent(fresh);
      wireCodexModalEvents();
    }
  };

  const importBtn = $('btn-codex-import-cli');
  if (importBtn) {
    importBtn.addEventListener('click', async () => {
      setButtonBusy(importBtn, true, 'Connecting...');
      try {
        const res = await api('/api/codex/import-cli', {
          method: 'POST',
          body: JSON.stringify({ includeHiddenCodexCache: state.codexIncludeHidden }),
        });
        toast(
          `Connected ChatGPT Codex (${res.imported?.email || 'OAuth'}) as standalone provider with ${res.syncRes?.count ?? 0} model(s).`
        );
        await refreshModal();
      } catch (err) {
        toast(err.message, 'err');
      } finally {
        setButtonBusy(importBtn, false, '', 'Import & Connect Codex CLI');
      }
    });
  }

  const syncBtn = $('btn-codex-sync-models');
  if (syncBtn) {
    syncBtn.addEventListener('click', async () => {
      setButtonBusy(syncBtn, true, 'Syncing...');
      try {
        const res = await api('/api/codex/sync-models', {
          method: 'POST',
          body: JSON.stringify({ includeHiddenCodexCache: state.codexIncludeHidden }),
        });
        toast(`Synced ${res.syncRes?.count ?? 0} ChatGPT Codex model(s).`);
        await refreshModal();
      } catch (err) {
        toast(err.message, 'err');
      } finally {
        setButtonBusy(syncBtn, false, '', 'Sync Codex Models');
      }
    });
  }

  const disconnectBtn = $('btn-codex-disconnect');
  if (disconnectBtn) {
    disconnectBtn.addEventListener('click', async () => {
      if (!confirm('Disconnect ChatGPT Codex and remove the standalone codex provider? (Your OpenAI API key stays untouched.)')) return;
      disconnectBtn.disabled = true;
      try {
        await api('/api/codex/disconnect', { method: 'POST' });
        toast('Disconnected ChatGPT Codex standalone provider.');
        await refreshModal();
      } catch (err) {
        toast(err.message, 'err');
        disconnectBtn.disabled = false;
      }
    });
  }

  body.querySelectorAll('[data-codex-oauth]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const oauthMethod = btn.dataset.codexOauth || 'browser';
      const origLabel = btn.querySelector('.btn-label')?.textContent ?? btn.textContent;
      stopCodexPolling();
      setButtonBusy(btn, true, 'Starting...');
      const box = $('codex-oauth-status');
      try {
        const attempt = await api('/api/codex/oauth/start', {
          method: 'POST',
          body: JSON.stringify({ method: oauthMethod }),
        });
        if (attempt.url) {
          window.open(attempt.url, '_blank', 'noopener');
        }
        box.classList.remove('hidden');
        box.innerHTML = `
          <div><strong>Waiting for ChatGPT sign-in...</strong></div>
          <div class="hint">${escapeHtml(attempt.instructions || 'Complete authorization in the opened browser tab.')}</div>
          ${
            attempt.userCode
              ? `<div style="margin-top:8px">One-time code: <code style="font-size:15px;padding:3px 8px">${escapeHtml(attempt.userCode)}</code></div>`
              : ''
          }
          ${
            attempt.url
              ? `<div style="margin-top:8px"><a class="btn btn-sm btn-primary" href="${escapeHtml(attempt.url)}" target="_blank" rel="noopener">Open Sign-In Page</a></div>`
              : ''
          }
          <div id="codex-poll-state" class="hint" style="margin-top:6px">Checking authorization status...</div>
        `;
        state.codexPollTimer = setInterval(async () => {
          try {
            const poll = await api(
              `/api/codex/oauth/${encodeURIComponent(attempt.attemptID)}?includeHidden=${state.codexIncludeHidden ? 'true' : 'false'}`
            );
            const stateEl = $('codex-poll-state');
            if (poll.status === 'complete') {
              stopCodexPolling();
              toast('ChatGPT Codex connected & standalone provider synced!');
              await refreshModal();
            } else if (poll.status === 'failed' || poll.status === 'expired') {
              stopCodexPolling();
              if (stateEl) {
                stateEl.textContent = `OAuth ${poll.status}: ${poll.message || 'Please try again.'}`;
              }
            }
          } catch {
            // Keep polling until expiry or modal close.
          }
        }, 1800);
      } catch (err) {
        if (box) {
          box.classList.remove('hidden');
          box.innerHTML = `<div class="hint" style="color:#fecaca">${escapeHtml(err.message)}</div>`;
        }
        toast(err.message, 'err');
      } finally {
        setButtonBusy(btn, false, '', origLabel);
      }
    });
  });
}

function formatProviderRuleLabel(rule) {
  if (!rule || typeof rule !== 'object') return '';
  if (rule.free === 'show' && rule.paid === 'hide') return 'Desktop Rule: Free only';
  if (rule.paid === 'show' && rule.free === 'hide') return 'Desktop Rule: Paid only';
  if (rule.default === 'hide' && !rule.free && !rule.paid) return 'Desktop Rule: All hidden';
  if (rule.free === 'hide' && rule.paid === 'hide') return 'Desktop Rule: All hidden';
  if (rule.paid === 'hide') return 'Desktop Rule: Paid hidden';
  if (rule.free === 'hide') return 'Desktop Rule: Free hidden';
  if (rule.default === 'show' && rule.free === 'show' && rule.paid === 'show') return 'Desktop Rule: All visible';
  return '';
}

function renderSummaryBar(data) {
  const providers = Object.values(data.providers);
  const allModels = providers.flatMap((p) => Object.values(p.models));
  const modelCount = allModels.length;
  const globalActiveCount = allModels.filter((m) => !m.disabled).length;
  const isGlobalAllOn = modelCount > 0 && globalActiveCount === modelCount;
  const isGlobalAllOff = modelCount > 0 && globalActiveCount === 0;
  const isGlobalFreeOnly =
    modelCount > 0 &&
    !isGlobalAllOn &&
    !isGlobalAllOff &&
    allModels.every((m) => (m.pricingTier === 'free' ? !m.disabled : Boolean(m.disabled)));
  const isGlobalPaidOnly =
    modelCount > 0 &&
    !isGlobalAllOn &&
    !isGlobalAllOff &&
    !isGlobalFreeOnly &&
    allModels.every((m) => (m.pricingTier === 'paid' ? !m.disabled : Boolean(m.disabled)));
  const anyExpanded = providers.some((p) => !state.collapsedProviders[p.id]);
  const desktopLabelsOn = data.settings?.desktopLabels !== false;
  const labelStyle = data.settings?.desktopLabelStyle || (desktopLabelsOn ? 'brackets' : 'none');
  const autoSyncOn = data.settings?.autoSyncProviders !== false;
  const lastSyncAt = data.settings?.lastAutoSyncAt
    ? new Date(data.settings.lastAutoSyncAt).toLocaleString()
    : 'pending';
  const dp = data.desktopPatch;
  const patchControls =
    dp?.engine === 'rune'
      ? `<span class="badge badge-green" title="Native Rune OpenCode Desktop (${escapeHtml(dp.desktopVersion || 'latest')}) reads [FREE · thinking] Bracket Text & disabled visibility natively from opencode.json across all updates">Rune Desktop${dp.desktopVersion ? ` v${escapeHtml(dp.desktopVersion)}` : ''} · Update-Immune</span>`
      : !dp?.installed
        ? ''
        : dp.patched
          ? `
          <span class="badge badge-green" title="Native Free/Paid & nature pills + Free/Paid bulk toggles + auto-sync rule enforcement installed in OpenCode Desktop">Desktop Pills: Active</span>
          ${
            dp.hasBackup
              ? `<button id="btn-restore-desktop-patch" class="btn btn-sm" type="button" title="Restore original unpatched OpenCode Desktop UI"><span class="btn-label">Restore Desktop UI</span></button>`
              : ''
          }
        `
          : dp.canPatch
            ? `<button id="btn-apply-desktop-patch" class="btn btn-sm btn-primary" type="button" title="Patch OpenCode Desktop to show native pill tags (Free, Paid, Thinking, Vision, ...), Free/Paid toggles, and automatic model sync + rule enforcement"><span class="btn-label">${dp.legacyPatched ? 'Upgrade Native Desktop Pills' : 'Enable Native Desktop Pills'}</span></button>`
            : `<span class="badge badge-amber" title="Installed OpenCode Desktop bundle layout could not be matched">Desktop UI Patch: Unsupported</span>`;

  const rp = data.runtimePlugin;
  const runtimeControls = rp
    ? rp.installed
      ? `<span class="badge badge-green" title="OpenCode self-healing plugin active (${escapeHtml(rp.pluginPath || '')}): keeps NVIDIA NIM & custom providers restored after cold boots and auto-starts local FCC/Codex bridges without keeping this Web UI open">Runtime Guard: Active</span>${
          rp.autostartEnabled
            ? `<button id="btn-disable-autostart" class="btn btn-sm" type="button" title="Remove always-on login startup script for Web UI (Runtime Guard keeps bridges working automatically)"><span class="btn-label">Disable Login Daemon</span></button>`
            : ''
        }`
      : `<button id="btn-install-runtime-plugin" class="btn btn-sm btn-primary" type="button" title="Install OpenCode runtime plugin so configured providers & local bridges stay active after reboot without keeping Web UI open"><span class="btn-label">Enable Runtime Guard</span></button>`
    : '';

  $('summary-bar').innerHTML = `
    <div class="stat-pill"><strong>${providers.length}</strong> custom provider(s)</div>
    <div class="stat-pill"><strong>${globalActiveCount}/${modelCount}</strong> active</div>
    <div class="stat-pill">Default: <strong>${escapeHtml(data.defaultModel || 'none')}</strong></div>
    <div class="stat-pill">Backups: <strong>${data.backupsCount}</strong></div>
    ${patchControls}
    ${runtimeControls}
    ${
      providers.length > 0
        ? `
          <label class="checkbox-row switch-row stat-switch-pill" title="Automatically syncs providers every 10 min & on startup (${escapeHtml(lastSyncAt)})">
            <input id="chk-auto-sync" type="checkbox" ${autoSyncOn ? 'checked' : ''} />
            <span class="switch-track" aria-hidden="true"><span class="switch-thumb"></span></span>
            <span>Auto-Sync</span>
          </label>
          <button id="btn-sync-providers-now" class="btn btn-sm" type="button" title="Check all providers /models right now, add newly offered models, and remove deleted models">
            <span class="btn-label">Sync Now</span>
          </button>
          <div class="tier-tabs vis-pills" title="Choose how Free/Paid and model capabilities display in OpenCode Desktop & selector">
            <button type="button" class="tier-tab ${labelStyle === 'pills' ? 'active' : ''}" data-label-style="pills" title="Multi-color pastel pill badges via OpenCode UI Badges color font">Color Pills</button>
            <button type="button" class="tier-tab ${labelStyle === 'clean' ? 'active' : ''}" data-label-style="clean" title="Clean inline tags (· Free · Thinking · Vision)">Clean Tags</button>
            <button type="button" class="tier-tab ${labelStyle === 'brackets' ? 'active' : ''}" data-label-style="brackets" title="Bracket tags ([FREE · thinking · vision])">Bracket Text</button>
            <button type="button" class="tier-tab ${labelStyle === 'none' ? 'active' : ''}" data-label-style="none" title="Clean model names only">Labels Off</button>
          </div>
          <button id="btn-sync-desktop-labels" class="btn btn-sm" type="button" title="Sync capabilities, cost metadata, and Desktop labels on all providers">
            <span class="btn-label">Sync Labels</span>
          </button>
          <div class="tier-tabs vis-pills" id="global-vis-pills" title="Enable/Disable Free or Paid models across ALL configured providers">
            <button type="button" class="tier-tab ${isGlobalAllOn ? 'active' : ''}" data-global-vis="all" data-enabled="true" title="Enable all models across every provider"><span class="btn-label">All On</span></button>
            <button type="button" class="tier-tab ${isGlobalFreeOnly ? 'active' : ''}" data-global-vis="free-only" data-enabled="true" title="Show only confirmed Free models across every provider (hides Paid & Unknown)"><span class="btn-label">Free Only</span></button>
            <button type="button" class="tier-tab ${isGlobalPaidOnly ? 'active' : ''}" data-global-vis="paid-only" data-enabled="true" title="Show only confirmed Paid models across every provider"><span class="btn-label">Paid Only</span></button>
            <button type="button" class="tier-tab ${isGlobalAllOff ? 'active' : ''}" data-global-vis="all" data-enabled="false" title="Hide all custom models across every provider"><span class="btn-label">All Off</span></button>
          </div>
          <button id="btn-toggle-all-providers" class="btn btn-sm" type="button">${
            anyExpanded ? 'Collapse All Models' : 'Expand All Models'
          }</button>
        `
        : ''
    }
  `;
}

function buildProviderSearchHaystack(p, codexStatus) {
  const isCodex = p.id === 'codex';
  const codexAcc = isCodex ? codexStatus?.account : null;
  const parts = [
    p.name || '',
    p.id || '',
    p.baseURL || '',
    p.apiFormat || 'openai',
    p.authSource || '',
    p.sourceFile || '',
    p.apiFormat === 'anthropic' ? 'anthropic claude messages' : 'openai compatible',
  ];
  if (isCodex) {
    parts.push('chatgpt codex oauth native bridge', codexAcc?.email || '');
  }
  return parts.join(' ').toLowerCase();
}

function buildModelSearchHaystack(m) {
  const natures = Array.isArray(m.natures) ? m.natures : [];
  const synonyms = [];
  if (natures.includes('thinking')) synonyms.push('reasoning cot r1');
  if (natures.includes('code')) synonyms.push('coding coder');
  if (natures.includes('embedding')) synonyms.push('embed vector');
  if (natures.includes('vision')) synonyms.push('multimodal image-input');
  return [
    m.displayName || '',
    m.name || '',
    m.alias || '',
    m.modelID || '',
    m.pricingTier || '',
    m.priceSummary || '',
    ...natures,
    ...synonyms,
    m.healthStatus || '',
    m.healthStatus === 'dead' || m.healthStatus === 'timeout' ? 'unhealthy broken' : '',
    m.disabled ? 'hidden disabled off' : 'active enabled on',
    m.tools ? 'tools function-calling' : '',
  ]
    .join(' ')
    .toLowerCase();
}

function getGlobalSearchTokens() {
  const textTokens = String(state.globalSearch || '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const combined = [...textTokens];
  for (const tag of state.globalSearchTags || []) {
    const clean = String(tag || '').trim().toLowerCase();
    if (clean && !combined.includes(clean)) combined.push(clean);
  }
  return combined;
}

function getNonProviderSearchTokens(p, codexStatus, tokens) {
  if (!tokens || tokens.length === 0) return [];
  const pHay = buildProviderSearchHaystack(p, codexStatus);
  return tokens.filter((tok) => !pHay.includes(tok));
}

function getFilteredProviderModels(p, filterText = '', tierFilter = 'all', extraTerms = []) {
  const allModels = Object.values(p.models);
  const term = filterText.trim().toLowerCase();
  const termParts = term ? term.split(/\s+/).filter(Boolean) : [];
  const requiredTokens = [...termParts, ...(extraTerms || [])];

  return allModels.filter((m) => {
    if (tierFilter === 'free' && m.pricingTier !== 'free') return false;
    if (tierFilter === 'paid' && m.pricingTier !== 'paid') return false;
    if (requiredTokens.length === 0) return true;
    const hay = buildModelSearchHaystack(m);
    return requiredTokens.every((part) => hay.includes(part));
  });
}

function updateGlobalSearchControls(totalProviders, matchedProviders, totalModels, matchedModels) {
  const searchInput = $('global-provider-search');
  if (searchInput && searchInput.value !== state.globalSearch) {
    searchInput.value = state.globalSearch;
  }
  const hasActive = getGlobalSearchTokens().length > 0;
  const clearBtn = $('btn-clear-global-search');
  const kbd = $('global-search-kbd');
  if (clearBtn) clearBtn.classList.toggle('hidden', !hasActive);
  if (kbd) kbd.classList.toggle('hidden', hasActive);

  const meta = $('global-search-meta');
  if (meta) {
    meta.innerHTML = hasActive
      ? `<span><strong>${matchedProviders}</strong>/${totalProviders} provider(s) &middot; <strong>${matchedModels}</strong> model(s)</span>`
      : `<span><strong>${totalProviders}</strong> provider(s) &middot; <strong>${totalModels}</strong> model(s)</span>`;
  }

  document.querySelectorAll('#global-search-chips [data-search-tag]').forEach((chip) => {
    const tag = chip.dataset.searchTag;
    chip.classList.toggle('active', (state.globalSearchTags || []).includes(tag));
  });
}

function clearGlobalSearch() {
  state.globalSearch = '';
  state.globalSearchTags = [];
  const input = $('global-provider-search');
  if (input) input.value = '';
  if (state.app) renderProvidersView(state.app);
}

function toggleGlobalSearchTag(tag) {
  const clean = String(tag || '').trim().toLowerCase();
  if (!clean) return;
  const next = new Set(state.globalSearchTags || []);
  if (next.has(clean)) next.delete(clean);
  else next.add(clean);
  state.globalSearchTags = Array.from(next);
  if (state.app) renderProvidersView(state.app);
}

function renderProviderModelsRows(p, defaultModel, filterText = '', tierFilter = 'all', extraTerms = []) {
  const allModels = Object.values(p.models);
  if (allModels.length === 0) {
    return `<div class="model-row"><span class="hint">No models configured for this provider yet.</span></div>`;
  }

  const filtered = getFilteredProviderModels(p, filterText, tierFilter, extraTerms);

  if (filtered.length === 0) {
    return `<div class="model-row"><span class="hint">No models match current filters.</span></div>`;
  }

  return filtered
    .map((m) => {
      const fullRef = `${p.id}/${m.alias}`;
      const isDefault = defaultModel === fullRef;
      const tierBadge = renderTierBadge(m.pricingTier, m.priceSummary);
      const natureBadges = renderNatureBadges(m.natures);
      const caps = [];
      if (m.limit?.context) caps.push(`${Math.round(m.limit.context / 1000)}k ctx`);
      if (m.limit?.output) caps.push(`${Math.round(m.limit.output / 1000)}k out`);
      if (m.tools) caps.push('tools');
      const healthBadge =
        m.healthStatus === 'timeout'
          ? `<span class="badge badge-danger" title="${escapeHtml(m.healthError || 'Timed out waiting for headers')}">Timeout</span>`
          : m.healthStatus === 'dead'
            ? `<span class="badge badge-danger" title="${escapeHtml(m.healthError || 'Endpoint returned 404/410')}">Dead</span>`
            : '';
      const target = m.modelID !== m.alias ? ` → ${m.modelID}` : '';

      return `
        <div class="model-row${m.disabled ? ' model-row--disabled' : ''}">
          <div class="model-info">
            <div class="model-name-line">
              <strong>${escapeHtml(m.displayName || m.name)}</strong>
              ${isDefault ? `<span class="badge badge-green">${SVG_ICONS.star}Default</span>` : ''}
              ${m.disabled ? `<span class="badge badge-amber">Hidden</span>` : ''}
              ${healthBadge}
              ${tierBadge}
              ${natureBadges}
              ${caps.map((c) => `<span class="badge">${escapeHtml(c)}</span>`).join('')}
            </div>
            <div class="model-id-line">${escapeHtml(fullRef + target)}</div>
          </div>
          <div class="btn-group">
            <button
              class="btn btn-sm"
              data-act="toggle-model-visibility"
              data-pid="${escapeHtml(p.id)}"
              data-alias="${escapeHtml(m.alias)}"
              data-enabled="${m.disabled ? 'true' : 'false'}"
              title="${m.disabled ? 'Enable model in OpenCode' : 'Hide/disable model in OpenCode'}"
            >${m.disabled ? 'Enable' : 'Disable'}</button>
            ${
              isDefault
                ? ''
                : `<button class="btn btn-sm" data-act="set-default" data-ref="${escapeHtml(fullRef)}">Set Default</button>`
            }
            <button class="btn btn-sm btn-danger" data-act="del-model" data-pid="${escapeHtml(p.id)}" data-alias="${escapeHtml(m.alias)}">Remove</button>
          </div>
        </div>
      `;
    })
    .join('');
}

function renderDefaultCodexCard(codex) {
  const cli = codex?.cliSession ?? {};
  const bridge = codex?.bridge ?? { running: false, baseURL: 'http://127.0.0.1:8083/v1' };
  const statusBadge = cli.available
    ? `<span class="badge badge-green">Codex CLI Ready · ${escapeHtml(cli.email || 'ChatGPT')}</span>`
    : `<span class="badge badge-amber">Not Connected</span>`;

  return `
    <article class="provider-card provider-card--codex" style="--stagger: 0">
      <div class="provider-head">
        <div>
          <div class="provider-title-row">
            <span class="provider-name">ChatGPT Codex</span>
            <span class="badge badge-blue">codex</span>
            <span class="badge badge-purple">Native OAuth</span>
            ${statusBadge}
          </div>
          <div class="provider-meta">
            <span>Bridge URL: <code>${escapeHtml(bridge.baseURL)}</code></span>
            ${
              cli.available && codex?.localModelsCount
                ? `<span>${codex.listedLocalModelsCount}/${codex.localModelsCount} local Codex models detected</span>`
                : ''
            }
          </div>
        </div>
        <div class="btn-group">
          ${
            cli.available
              ? `<button class="btn btn-sm btn-primary" data-act="codex-quick-import"><span class="btn-label">Connect Codex CLI</span></button>`
              : ''
          }
          <button class="btn btn-sm btn-codex" data-act="open-codex"><span class="btn-label">${cli.available ? 'OAuth Options' : 'Sign in with ChatGPT'}</span></button>
        </div>
      </div>
      <div class="codex-empty-body">
        <span class="hint">Connect your ChatGPT account to show your free Codex models here and in OpenCode Desktop — separate from your OpenAI API key.</span>
      </div>
    </article>
  `;
}

function renderProvidersView(data) {
  renderSummaryBar(data);
  const rawProviders = Object.values(data.providers);
  const codexProvider = rawProviders.find((p) => p.id === 'codex') ?? null;
  const otherProviders = rawProviders.filter((p) => p.id !== 'codex');
  const providers = codexProvider ? [codexProvider, ...otherProviders] : otherProviders;
  const hasCodexCard = Boolean(codexProvider);

  const searchTokens = getGlobalSearchTokens();
  const hasActiveSearch = searchTokens.length > 0;
  const defaultCodexHaystack = `chatgpt codex oauth bridge cli native free ${data.codexStatus?.cliSession?.email || ''}`.toLowerCase();
  const showDefaultCodex =
    !hasCodexCard && (!hasActiveSearch || searchTokens.every((tok) => defaultCodexHaystack.includes(tok)));
  const defaultCodexHtml = showDefaultCodex ? renderDefaultCodexCard(data.codexStatus) : '';

  const totalModelsCount = providers.reduce((sum, p) => sum + Object.keys(p.models || {}).length, 0);
  const visibleEntries = [];
  let matchedModelsCount = 0;

  for (const p of providers) {
    const models = Object.values(p.models);
    if (!hasActiveSearch) {
      visibleEntries.push({ provider: p, extraTerms: [], modelMatchesCount: models.length });
      matchedModelsCount += models.length;
      continue;
    }

    const nonProvTokens = getNonProviderSearchTokens(p, data.codexStatus, searchTokens);
    if (nonProvTokens.length === 0) {
      const matched = getFilteredProviderModels(
        p,
        state.providerFilters[p.id] ?? '',
        state.providerTierFilters[p.id] ?? 'all',
        []
      );
      visibleEntries.push({ provider: p, extraTerms: [], modelMatchesCount: matched.length });
      matchedModelsCount += matched.length;
    } else {
      const modelMatches = getFilteredProviderModels(p, '', 'all', nonProvTokens);
      if (modelMatches.length > 0) {
        visibleEntries.push({ provider: p, extraTerms: nonProvTokens, modelMatchesCount: modelMatches.length });
        matchedModelsCount += modelMatches.length;
      }
    }
  }

  updateGlobalSearchControls(providers.length, visibleEntries.length, totalModelsCount, matchedModelsCount);

  if (providers.length === 0 && !showDefaultCodex) {
    $('providers-list').innerHTML = `
      <div class="panel empty-search-panel">
        <h3>${hasActiveSearch ? 'No matching providers or models' : 'No custom API providers configured yet'}</h3>
        <p>${
          hasActiveSearch
            ? `No providers matched "${escapeHtml(searchTokens.join(' '))}". Try clearing filters or searching another provider, model, or label.`
            : 'Click <strong>Add External Provider</strong> to add one.'
        }</p>
        ${hasActiveSearch ? `<button type="button" class="btn btn-sm btn-primary" id="btn-reset-empty-search">Clear Search &amp; Filters</button>` : ''}
      </div>
    `;
  } else if (visibleEntries.length === 0 && !showDefaultCodex) {
    $('providers-list').innerHTML = `
      <div class="panel empty-search-panel">
        <h3>No matching providers or models</h3>
        <p>Nothing matched <code>${escapeHtml(searchTokens.join(' + '))}</code> across your ${providers.length} provider(s).</p>
        <button type="button" class="btn btn-sm btn-primary" id="btn-reset-empty-search">Clear Search &amp; Filters</button>
      </div>
    `;
  } else {
    const providerCardsHtml = visibleEntries
      .map(({ provider: p, extraTerms, modelMatchesCount }, idx) => {
        const isCodex = p.id === 'codex';
        const codexAcc = data.codexStatus?.account;
        const codexBridge = data.codexStatus?.bridge;
        const authBadge = isCodex
          ? data.codexStatus?.connected
            ? `<span class="badge badge-green">OAuth · ${escapeHtml(codexAcc?.email || 'Connected')}</span>`
            : `<span class="badge badge-amber">OAuth Not Connected</span>`
          : p.authSource === 'none'
            ? `<span class="badge badge-amber">no auth</span>`
            : `<span class="badge badge-green">${escapeHtml(p.authSource)} · ${escapeHtml(p.maskedKey)}</span>`;

        const models = Object.values(p.models);
        const activeCount = models.filter((m) => !m.disabled).length;
        const freeCount = models.filter((m) => m.pricingTier === 'free').length;
        const paidCount = models.filter((m) => m.pricingTier === 'paid').length;
        const autoExpandForModelMatch = hasActiveSearch && extraTerms.length > 0;
        const isCollapsed = autoExpandForModelMatch ? false : Boolean(state.collapsedProviders[p.id]);
        const filterVal = state.providerFilters[p.id] ?? '';
        const tierFilter = state.providerTierFilters[p.id] ?? 'all';
        const defaultEntry = models.find((m) => data.defaultModel === `${p.id}/${m.alias}`);
        const pRule = data.settings?.providerRules?.[p.id];
        const ruleLabel = formatProviderRuleLabel(pRule);
        const isAllOnActive = activeCount === models.length && models.length > 0;
        const matchesFreeOnlyModels =
          models.length > 0 &&
          models.every((m) => (m.pricingTier === 'free' ? !m.disabled : Boolean(m.disabled)));
        const matchesPaidOnlyModels =
          models.length > 0 &&
          models.every((m) => (m.pricingTier === 'paid' ? !m.disabled : Boolean(m.disabled)));
        const isFreeOnlyActive =
          !isAllOnActive &&
          matchesFreeOnlyModels &&
          (freeCount > 0 || (pRule?.free === 'show' && pRule?.paid === 'hide'));
        const isPaidOnlyActive =
          !isAllOnActive &&
          !isFreeOnlyActive &&
          matchesPaidOnlyModels &&
          (paidCount > 0 || (pRule?.paid === 'show' && pRule?.free === 'hide'));
        const isAllOffActive =
          activeCount === 0 && models.length > 0 && !isFreeOnlyActive && !isPaidOnlyActive;
        const modelsHtml = renderProviderModelsRows(p, data.defaultModel, filterVal, tierFilter, extraTerms);

        return `
          <article class="provider-card${isCodex ? ' provider-card--codex' : ''}" style="--stagger: ${idx + (hasCodexCard ? 0 : 1)}">
            <div class="provider-head">
              <div>
                <div class="provider-title-row">
                  <span class="provider-name">${escapeHtml(p.name)}</span>
                  <span class="badge badge-blue">${escapeHtml(p.id)}</span>
                  ${p.apiFormat === 'anthropic' ? `<span class="badge badge-purple">anthropic</span>` : ''}
                  ${isCodex ? `<span class="badge badge-purple">Native OAuth</span>` : `<span class="badge">${escapeHtml(p.sourceFile)}</span>`}
                  ${authBadge}
                  ${
                    isCodex && data.codexStatus?.connected
                      ? `<span class="badge ${codexBridge?.running ? 'badge-green' : 'badge-amber'}">${codexBridge?.running ? 'Bridge Active' : 'Bridge Ready'}</span>`
                      : ''
                  }
                  ${ruleLabel ? `<span class="badge badge-purple" title="Enforced automatically on newly synced models in OpenCode Desktop">${escapeHtml(ruleLabel)}</span>` : ''}
                  ${
                    defaultEntry
                      ? `<span class="badge badge-green">${SVG_ICONS.star}${escapeHtml(defaultEntry.alias)}</span>`
                      : ''
                  }
                </div>
                <div class="provider-meta">
                  <span>Base URL: <code>${escapeHtml(p.baseURL || '(not set)')}</code></span>
                </div>
              </div>
              <div class="btn-group">
                ${
                  isCodex
                    ? `
                      <button class="btn btn-sm btn-primary" data-act="codex-quick-sync" title="Sync Codex models & OpenCode Desktop OAuth integration"><span class="btn-label">Sync Models</span></button>
                      <button class="btn btn-sm" data-act="test-provider" data-pid="codex"><span class="btn-label">Test</span></button>
                      <button class="btn btn-sm btn-codex" data-act="open-codex">Codex Account</button>
                      <button class="btn btn-sm btn-danger" data-act="codex-quick-disconnect">Disconnect</button>
                    `
                    : `
                      <button class="btn btn-sm btn-primary" data-act="fetch-add-all" data-tier="all" data-pid="${escapeHtml(p.id)}"><span class="btn-label">Fetch &amp; Add All</span></button>
                      <button class="btn btn-sm btn-tint-free" data-act="fetch-add-all" data-tier="free" data-pid="${escapeHtml(p.id)}"><span class="btn-label">+ Free Only</span></button>
                      <button class="btn btn-sm btn-tint-paid" data-act="fetch-add-all" data-tier="paid" data-pid="${escapeHtml(p.id)}"><span class="btn-label">+ Paid Only</span></button>
                      <button class="btn btn-sm" data-act="refresh-meta" data-pid="${escapeHtml(p.id)}" title="Detect Free/Paid & model types from /models"><span class="btn-label">Detect Tags</span></button>
                      <button class="btn btn-sm" data-act="add-model" data-pid="${escapeHtml(p.id)}">+ Add Model</button>
                      <button class="btn btn-sm" data-act="test-provider" data-pid="${escapeHtml(p.id)}"><span class="btn-label">Test</span></button>
                      <button class="btn btn-sm" data-act="health-check-provider" data-pid="${escapeHtml(p.id)}" title="Probe active models for 404/410 dead or header-timeout endpoints"><span class="btn-label">Check Health</span></button>
                      <button class="btn btn-sm" data-act="edit-auth" data-pid="${escapeHtml(p.id)}">Auth</button>
                      <button class="btn btn-sm btn-danger" data-act="del-provider" data-pid="${escapeHtml(p.id)}">Delete</button>
                    `
                }
              </div>
            </div>
            ${
              models.length > 0
                ? `
                  <div class="provider-models-bar">
                    <div class="btn-group" style="align-items: center; flex: 1">
                      <span class="badge">${activeCount}/${models.length} active</span>
                      ${
                        hasActiveSearch && extraTerms.length > 0
                          ? `<span class="badge search-match-pill">${modelMatchesCount} match${modelMatchesCount === 1 ? '' : 'es'}</span>`
                          : ''
                      }
                      <div class="tier-tabs">
                        <button type="button" class="tier-tab ${tierFilter === 'all' ? 'active' : ''}" data-act="set-provider-tier" data-pid="${escapeHtml(p.id)}" data-tier="all">All (${models.length})</button>
                        <button type="button" class="tier-tab ${tierFilter === 'free' ? 'active' : ''}" data-act="set-provider-tier" data-pid="${escapeHtml(p.id)}" data-tier="free">Free (${freeCount})</button>
                        <button type="button" class="tier-tab ${tierFilter === 'paid' ? 'active' : ''}" data-act="set-provider-tier" data-pid="${escapeHtml(p.id)}" data-tier="paid">Paid (${paidCount})</button>
                      </div>
                      <div class="tier-tabs vis-pills" title="Enable/Disable models natively in OpenCode config (survives updates & auto-sync)">
                        <button type="button" class="tier-tab ${isAllOnActive ? 'active' : ''}" data-act="set-visibility" data-pid="${escapeHtml(p.id)}" data-scope="all" data-enabled="true">All On</button>
                        <button type="button" class="tier-tab ${isFreeOnlyActive ? 'active' : ''}" data-act="set-visibility" data-pid="${escapeHtml(p.id)}" data-scope="free-only" data-enabled="true">Free Only</button>
                        <button type="button" class="tier-tab ${isPaidOnlyActive ? 'active' : ''}" data-act="set-visibility" data-pid="${escapeHtml(p.id)}" data-scope="paid-only" data-enabled="true">Paid Only</button>
                        <button type="button" class="tier-tab ${isAllOffActive ? 'active' : ''}" data-act="set-visibility" data-pid="${escapeHtml(p.id)}" data-scope="all" data-enabled="false">All Off</button>
                      </div>
                      <input
                        type="text"
                        class="provider-filter-input"
                        data-filter-pid="${escapeHtml(p.id)}"
                        value="${escapeHtml(filterVal)}"
                        placeholder="Filter by name, thinking, image, video..."
                      />
                    </div>
                    <button class="btn btn-sm" type="button" data-act="toggle-collapse" data-pid="${escapeHtml(p.id)}">
                      ${isCollapsed ? `Show (${models.length})` : 'Hide'}
                    </button>
                  </div>
                `
                : ''
            }
            <div class="models-table ${isCollapsed ? 'collapsed' : ''}" data-models-pid="${escapeHtml(p.id)}">${modelsHtml}</div>
          </article>
        `;
      })
      .join('');
    $('providers-list').innerHTML = `${defaultCodexHtml}${providerCardsHtml}`;
  }

  $('extra-auth-box').innerHTML =
    data.extraAuthProviders?.length > 0
      ? `Built-in integrations with saved OpenCode credentials: ${data.extraAuthProviders
          .map((id) => `<code>${escapeHtml(id)}</code>`)
          .join(', ')}`
      : '';
}

function renderPresets(presets) {
  $('preset-grid').innerHTML = presets
    .map(
      (p, idx) => `
      <button type="button" class="preset-btn ${state.selectedPresetKey === p.key ? 'selected' : ''}" style="--stagger: ${idx}" data-preset="${escapeHtml(p.key)}">
        <div class="preset-name">${escapeHtml(p.label)}</div>
        <div class="preset-url">${escapeHtml(p.baseURL || 'Enter custom /v1 URL')}</div>
      </button>
    `
    )
    .join('');
}

function applyPreset(presetKey) {
  const preset = state.app?.presets?.find((p) => p.key === presetKey);
  if (!preset) return;
  state.selectedPresetKey = presetKey;
  state.selectedPackageName = preset.packageName || '@opencode/ai/providers/openai-compatible';
  state.selectedApiFormat = preset.apiFormat || 'openai';
  state.idEditedManually = false;

  $('p-name').value = preset.defaultName;
  $('p-id').value = preset.defaultId;
  $('p-baseurl').value = preset.baseURL;
  $('p-baseurl').placeholder =
    state.selectedApiFormat === 'anthropic'
      ? 'https://api.anthropic.com/v1'
      : 'https://api.example.com/v1';

  document.querySelectorAll('input[name="apiFormat"]').forEach((r) => {
    r.checked = r.value === state.selectedApiFormat;
  });

  const targetAuth = preset.requiresKey ? 'authJson' : 'none';
  document.querySelectorAll('input[name="authMode"]').forEach((r) => {
    r.checked = r.value === targetAuth;
  });
  syncAuthModeVisibility();
  renderPresets(state.app.presets);
}

function syncAuthModeVisibility() {
  const mode = document.querySelector('input[name="authMode"]:checked')?.value || 'authJson';
  $('auth-input-key').classList.toggle('hidden', mode !== 'authJson');
  $('auth-input-env').classList.toggle('hidden', mode !== 'envVar');
}

function createEmptyFormModel(defaults = {}) {
  const preset = state.app?.presets?.find((p) => p.key === state.selectedPresetKey);
  return {
    modelID: defaults.modelID ?? '',
    alias: defaults.alias ?? '',
    name: defaults.name ?? '',
    contextLimit: defaults.contextLimit ?? preset?.defaultContext ?? 128000,
    outputLimit: defaults.outputLimit ?? preset?.defaultOutput ?? 16384,
    tools: defaults.tools ?? true,
    reasoning: defaults.reasoning ?? false,
    enableThinkingParam: defaults.enableThinkingParam ?? false,
  };
}

function applyFormModelsFilter() {
  const term = state.formModelsFilter.trim().toLowerCase();
  document.querySelectorAll('#form-models-list .form-model-card').forEach((card) => {
    const idx = Number(card.dataset.midx);
    const m = state.formModels[idx];
    if (!m) return;
    const hay = `${m.modelID} ${m.alias} ${m.name}`.toLowerCase();
    card.classList.toggle('hidden', Boolean(term) && !hay.includes(term));
  });
}

function renderFormModels() {
  if (state.formModels.length === 0) {
    state.formModels.push(createEmptyFormModel());
  }

  const showToolbar = state.formModels.length > 1 || Boolean(state.formModels[0]?.modelID);
  $('form-models-toolbar').classList.toggle('hidden', !showToolbar);
  $('form-models-count').textContent = `${state.formModels.length} model(s)`;

  $('form-models-list').innerHTML = state.formModels
    .map(
      (m, idx) => `
      <div class="form-model-card" data-midx="${idx}">
        <div class="form-model-grid">
          <label class="field">
            <span>API Model ID</span>
            <input type="text" data-mfield="modelID" value="${escapeHtml(m.modelID)}" placeholder="e.g. meta/llama-3.3-70b-instruct" required />
          </label>
          <label class="field">
            <span>OpenCode Key</span>
            <input type="text" data-mfield="alias" value="${escapeHtml(m.alias)}" placeholder="auto-generated" required />
          </label>
          <label class="field">
            <span>Display Name</span>
            <input type="text" data-mfield="name" value="${escapeHtml(m.name)}" placeholder="Friendly name" required />
          </label>
          <label class="field">
            <span>Context</span>
            <input type="number" data-mfield="contextLimit" value="${escapeHtml(m.contextLimit)}" min="1024" />
          </label>
          <label class="field">
            <span>Output</span>
            <input type="number" data-mfield="outputLimit" value="${escapeHtml(m.outputLimit)}" min="256" />
          </label>
        </div>
        <div class="row-between">
          <div class="btn-group" style="align-items: center">
            <label class="checkbox-row switch-row">
              <input type="checkbox" data-mfield="tools" ${m.tools ? 'checked' : ''} />
              <span class="switch-track" aria-hidden="true"><span class="switch-thumb"></span></span>
              <span>Tool Calling</span>
            </label>
            <label class="checkbox-row switch-row">
              <input type="checkbox" data-mfield="reasoning" ${m.reasoning ? 'checked' : ''} />
              <span class="switch-track" aria-hidden="true"><span class="switch-thumb"></span></span>
              <span>Reasoning / Thinking</span>
            </label>
            ${
              m.reasoning
                ? `<label class="checkbox-row switch-row">
                    <input type="checkbox" data-mfield="enableThinkingParam" ${m.enableThinkingParam ? 'checked' : ''} />
                    <span class="switch-track" aria-hidden="true"><span class="switch-thumb"></span></span>
                    <span>Send enable_thinking=true</span>
                  </label>`
                : ''
            }
            ${m.meta ? renderTierBadge(m.meta.pricingTier, m.meta.priceSummary) : ''}
            ${m.meta ? renderNatureBadges(m.meta.natures) : ''}
          </div>
          ${
            state.formModels.length > 1
              ? `<button class="btn btn-sm btn-danger" type="button" data-remove-midx="${idx}">Remove</button>`
              : ''
          }
        </div>
      </div>
    `
    )
    .join('');

  applyFormModelsFilter();
}

function buildDeduplicatedFetchedEntries(fetchedItems) {
  const preset = state.app?.presets?.find((p) => p.key === state.selectedPresetKey);
  const defaultCtx = preset?.defaultContext ?? 128000;
  const defaultOut = preset?.defaultOutput ?? 16384;

  // Replace initial blank placeholder row if untouched
  if (state.formModels.length === 1 && !state.formModels[0].modelID) {
    state.formModels = [];
  }

  const usedAliases = new Set(state.formModels.map((m) => m.alias).filter(Boolean));
  const existingIds = new Set(state.formModels.map((m) => m.modelID).filter(Boolean));
  let added = 0;

  for (const item of fetchedItems) {
    const id = String(item?.id ?? '').trim();
    if (!id || existingIds.has(id)) continue;
    existingIds.add(id);

    let alias = slugifyModelAlias(id);
    if (usedAliases.has(alias)) {
      alias = id.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'model';
    }
    if (usedAliases.has(alias)) {
      let n = 2;
      while (usedAliases.has(`${alias}-${n}`)) n++;
      alias = `${alias}-${n}`;
    }
    usedAliases.add(alias);

    const isThinking = Array.isArray(item?.natures) && item.natures.includes('thinking');
    state.formModels.push({
      ...createEmptyFormModel({
        modelID: id,
        alias,
        name: id,
        contextLimit: item?.contextWindow ?? defaultCtx,
        outputLimit: item?.maxOutputTokens ?? defaultOut,
        tools: item?.supportsTools ?? true,
        reasoning: isThinking,
      }),
      meta: {
        pricingTier: item?.pricingTier ?? 'unknown',
        priceSummary: item?.priceSummary ?? '',
        natures: Array.isArray(item?.natures) ? item.natures : [],
      },
    });
    added++;
  }
  return added;
}

function renderFetchedModelsList(filterText = '') {
  const term = filterText.trim().toLowerCase();
  const freeAll = state.fetchedModels.filter((m) => m.pricingTier === 'free');
  const paidAll = state.fetchedModels.filter((m) => m.pricingTier === 'paid');

  setButtonLabel($('btn-add-all-fetched'), `Add All (${state.fetchedModels.length})`);
  setButtonLabel($('btn-add-free-fetched'), `Add Free (${freeAll.length})`);
  setButtonLabel($('btn-add-paid-fetched'), `Add Paid (${paidAll.length})`);

  $('fetched-tier-tabs').innerHTML = `
    <button type="button" class="tier-tab ${state.fetchedTierFilter === 'all' ? 'active' : ''}" data-fetched-tier="all">All (${state.fetchedModels.length})</button>
    <button type="button" class="tier-tab ${state.fetchedTierFilter === 'free' ? 'active' : ''}" data-fetched-tier="free">Free (${freeAll.length})</button>
    <button type="button" class="tier-tab ${state.fetchedTierFilter === 'paid' ? 'active' : ''}" data-fetched-tier="paid">Paid (${paidAll.length})</button>
  `;

  const list = state.fetchedModels.filter((m) => {
    if (state.fetchedTierFilter === 'free' && m.pricingTier !== 'free') return false;
    if (state.fetchedTierFilter === 'paid' && m.pricingTier !== 'paid') return false;
    if (!term) return true;
    const hay = `${m.id} ${m.pricingTier || ''} ${(m.natures || []).join(' ')}`.toLowerCase();
    return hay.includes(term);
  });

  $('fetched-drawer-note').textContent =
    list.length > 120
      ? `Showing 120 of ${list.length} matching models (${state.fetchedModels.length} total: ${freeAll.length} free, ${paidAll.length} paid).`
      : `${list.length} matching model(s) (${freeAll.length} free, ${paidAll.length} paid, ${state.fetchedModels.length} total).`;

  if (list.length === 0) {
    $('fetched-models-list').innerHTML = `<div class="hint">No models match current filter.</div>`;
    return;
  }

  $('fetched-models-list').innerHTML = list
    .slice(0, 120)
    .map(
      (m) => `
      <div class="fetched-item">
        <label class="fetched-chk-label">
          <input type="checkbox" class="fetched-chk" value="${escapeHtml(m.id)}" data-ctx="${m.contextWindow || ''}" />
          <span class="check-ui" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
          </span>
          <span class="fetched-id">${escapeHtml(m.id)}</span>
          ${renderTierBadge(m.pricingTier, m.priceSummary)}
          ${renderNatureBadges(m.natures)}
        </label>
        <span class="hint">${m.contextWindow ? `${Math.round(m.contextWindow / 1000)}k ctx` : ''}</span>
      </div>
    `
    )
    .join('');
}

async function refreshState() {
  const data = await api('/api/state');
  state.app = data;
  if ($('p-desktop-labels')) {
    $('p-desktop-labels').checked = data.settings?.desktopLabels !== false;
  }
  renderProvidersView(data);
  if ($('preset-grid').children.length === 0) {
    renderPresets(data.presets);
  }
}

async function loadBackupsView() {
  if (!$('paths-panel').innerHTML.trim()) {
    $('paths-panel').innerHTML = `
      <div class="panel-title">Config Paths &amp; Schema Status</div>
      <p class="hint">Validating configuration sources...</p>
    `;
  }
  if (!$('backups-list').innerHTML.trim()) {
    $('backups-list').innerHTML = `
      <div class="panel-title">Automatic Backups</div>
      <p class="hint">Loading snapshots...</p>
    `;
  }
  const [{ backups }, validation] = await Promise.all([
    api('/api/backups'),
    api('/api/validate', { method: 'POST' }),
  ]);

  const paths = state.app.paths;
  $('paths-panel').innerHTML = `
    <div class="panel-title">Config Paths &amp; Schema Status</div>
    <div class="form-stack" style="gap: 8px">
      <div>Status: ${
        validation.ok
          ? `<span class="badge badge-green">Valid (${validation.documentCount} config sources)</span>`
          : `<span class="badge badge-amber">Error: ${escapeHtml(validation.error)}</span>`
      }</div>
      <div>V2 Config: <code>${escapeHtml(paths.opencodeJson)}</code></div>
      <div>V1 Config: <code>${escapeHtml(paths.opencodeJsonc)}</code></div>
      <div>Auth Store: <code>${escapeHtml(paths.authJson)}</code></div>
    </div>
  `;

  $('backups-list').innerHTML = `
    <div class="panel-title">Automatic Backups (${backups.length})</div>
    ${
      backups.length === 0
        ? '<p class="hint">No backups yet. Backups are created automatically before every change.</p>'
        : `<div class="backups-scroll">${backups
            .slice(0, 30)
            .map(
              (b) => `
          <div class="backup-row">
            <div>
              <div><code>${escapeHtml(b.id)}</code></div>
              <div class="hint">${escapeHtml(b.files.join(', '))}</div>
            </div>
            <button class="btn btn-sm" data-restore-backup="${escapeHtml(b.id)}" type="button">Restore</button>
          </div>
        `
            )
            .join('')}</div>`
    }
  `;
}

function getProviderAuthPayloadFromForm() {
  const authMode = document.querySelector('input[name="authMode"]:checked')?.value || 'authJson';
  return {
    authMode,
    apiKey: $('p-apikey').value.trim(),
    envVarName: $('p-envvar').value.trim(),
  };
}

function setupEvents() {
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  $('btn-go-add').addEventListener('click', () => switchView('add-provider'));
  $('btn-back-providers').addEventListener('click', () => switchView('providers'));
  $('modal-close').addEventListener('click', closeModal);
  $('modal-backdrop').addEventListener('click', (e) => {
    if (e.target === $('modal-backdrop')) closeModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('modal-backdrop').classList.contains('hidden')) {
      closeModal();
    }
  });

  $('preset-grid').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-preset]');
    if (btn) applyPreset(btn.dataset.preset);
  });

  $('p-name').addEventListener('input', () => {
    if (!state.idEditedManually) {
      $('p-id').value = slugifyProviderId($('p-name').value);
    }
  });
  $('p-id').addEventListener('input', () => {
    state.idEditedManually = Boolean($('p-id').value.trim());
  });

  document.querySelectorAll('input[name="authMode"]').forEach((r) => {
    r.addEventListener('change', syncAuthModeVisibility);
  });

  document.querySelectorAll('input[name="apiFormat"]').forEach((r) => {
    r.addEventListener('change', () => {
      if (!r.checked) return;
      state.selectedApiFormat = r.value;
      if (r.value === 'anthropic') {
        if (!/anthropic/i.test(state.selectedPackageName)) {
          state.selectedPackageName = '@opencode/ai/providers/anthropic-compatible';
        }
        $('p-baseurl').placeholder = 'https://api.anthropic.com/v1';
      } else {
        state.selectedPackageName = '@opencode/ai/providers/openai-compatible';
        $('p-baseurl').placeholder = 'https://api.example.com/v1';
      }
    });
  });

  $('btn-toggle-key').addEventListener('click', () => {
    const inp = $('p-apikey');
    const isHidden = inp.type === 'password';
    inp.type = isHidden ? 'text' : 'password';
    setButtonLabel($('btn-toggle-key'), isHidden ? 'Hide' : 'Show');
  });

  $('btn-add-manual-model').addEventListener('click', () => {
    state.formModels.push(createEmptyFormModel());
    renderFormModels();
  });

  $('form-models-list').addEventListener('input', (e) => {
    const card = e.target.closest('[data-midx]');
    if (!card) return;
    const idx = Number(card.dataset.midx);
    const field = e.target.dataset.mfield;
    const model = state.formModels[idx];
    if (!model || !field) return;

    if (e.target.type === 'checkbox') {
      model[field] = e.target.checked;
      if (field === 'reasoning') renderFormModels();
      return;
    }

    if (field === 'contextLimit' || field === 'outputLimit') {
      model[field] = Number(e.target.value) || null;
      return;
    }

    const prevId = model.modelID;
    model[field] = e.target.value;
    if (field === 'modelID') {
      if (!model.alias || model.alias === slugifyModelAlias(prevId)) {
        model.alias = slugifyModelAlias(model.modelID);
        card.querySelector('[data-mfield="alias"]').value = model.alias;
      }
      if (!model.name || model.name === prevId) {
        model.name = model.modelID;
        card.querySelector('[data-mfield="name"]').value = model.name;
      }
    }
  });

  $('form-models-list').addEventListener('click', (e) => {
    const rmBtn = e.target.closest('[data-remove-midx]');
    if (!rmBtn) return;
    state.formModels.splice(Number(rmBtn.dataset.removeMidx), 1);
    renderFormModels();
  });

  async function handleFormFetchAndAdd(filterTier, buttonEl, defaultLabel) {
    const baseURL = $('p-baseurl').value.trim();
    if (!baseURL) {
      toast('Enter a Base URL first.', 'err');
      return;
    }
    const { apiKey } = getProviderAuthPayloadFromForm();
    setButtonBusy(buttonEl, true, 'Fetching...');
    try {
      const res = await api('/api/fetch-models', {
        method: 'POST',
        body: JSON.stringify({
          baseURL,
          apiKey,
          apiFormat: state.selectedApiFormat,
          packageName: state.selectedPackageName,
        }),
      });
      state.fetchedModels = res.models ?? [];
      if (state.fetchedModels.length === 0) {
        toast('Provider returned 0 models.', 'err');
        return;
      }
      const subset =
        filterTier === 'all'
          ? state.fetchedModels
          : state.fetchedModels.filter((m) => m.pricingTier === filterTier);
      if (subset.length === 0) {
        toast(
          `No models explicitly marked "${filterTier}" among ${state.fetchedModels.length} models.`,
          'err'
        );
        return;
      }
      const added = buildDeduplicatedFetchedEntries(subset);
      renderFormModels();
      $('fetched-models-drawer').classList.add('hidden');
      toast(
        `Added ${added} ${filterTier === 'all' ? '' : `${filterTier} `}model(s) (${state.fetchedModels.length} total available).`
      );
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      setButtonBusy(buttonEl, false, '', defaultLabel);
    }
  }

  $('btn-fetch-add-all').addEventListener('click', () =>
    handleFormFetchAndAdd('all', $('btn-fetch-add-all'), 'Fetch & Add All')
  );
  $('btn-fetch-add-free').addEventListener('click', () =>
    handleFormFetchAndAdd('free', $('btn-fetch-add-free'), 'Fetch Free Only')
  );
  $('btn-fetch-add-paid').addEventListener('click', () =>
    handleFormFetchAndAdd('paid', $('btn-fetch-add-paid'), 'Fetch Paid Only')
  );

  $('btn-fetch-models').addEventListener('click', async () => {
    const baseURL = $('p-baseurl').value.trim();
    if (!baseURL) {
      toast('Enter a Base URL first.', 'err');
      return;
    }
    const { apiKey } = getProviderAuthPayloadFromForm();
    setButtonBusy($('btn-fetch-models'), true, 'Fetching...');
    try {
      const res = await api('/api/fetch-models', {
        method: 'POST',
        body: JSON.stringify({
          baseURL,
          apiKey,
          apiFormat: state.selectedApiFormat,
          packageName: state.selectedPackageName,
        }),
      });
      state.fetchedModels = res.models ?? [];
      state.fetchedTierFilter = 'all';
      $('fetched-models-drawer').classList.remove('hidden');
      $('fetched-search').value = '';
      renderFetchedModelsList('');
      toast(`Fetched ${state.fetchedModels.length} model(s).`);
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      setButtonBusy($('btn-fetch-models'), false, '', 'Fetch /models');
    }
  });

  $('fetched-search').addEventListener('input', (e) => {
    renderFetchedModelsList(e.target.value);
  });

  $('fetched-tier-tabs').addEventListener('click', (e) => {
    const tab = e.target.closest('[data-fetched-tier]');
    if (!tab) return;
    state.fetchedTierFilter = tab.dataset.fetchedTier;
    renderFetchedModelsList($('fetched-search').value);
  });

  $('btn-select-all-fetched').addEventListener('click', () => {
    const boxes = Array.from(document.querySelectorAll('.fetched-chk'));
    const allChecked = boxes.length > 0 && boxes.every((b) => b.checked);
    boxes.forEach((b) => {
      b.checked = !allChecked;
    });
  });

  function addFetchedPoolToForm(filterTier) {
    const pool =
      filterTier === 'all'
        ? state.fetchedModels
        : state.fetchedModels.filter((m) => m.pricingTier === filterTier);
    if (pool.length === 0) {
      toast(`No ${filterTier === 'all' ? 'fetched' : filterTier} models to add.`, 'err');
      return;
    }
    const added = buildDeduplicatedFetchedEntries(pool);
    renderFormModels();
    $('fetched-models-drawer').classList.add('hidden');
    toast(`Added ${added} ${filterTier === 'all' ? '' : `${filterTier} `}model(s).`);
  }

  $('btn-add-all-fetched').addEventListener('click', () => addFetchedPoolToForm('all'));
  $('btn-add-free-fetched').addEventListener('click', () => addFetchedPoolToForm('free'));
  $('btn-add-paid-fetched').addEventListener('click', () => addFetchedPoolToForm('paid'));

  $('btn-close-fetched').addEventListener('click', () => {
    $('fetched-models-drawer').classList.add('hidden');
  });

  $('btn-add-selected-fetched').addEventListener('click', () => {
    const checked = Array.from(document.querySelectorAll('.fetched-chk:checked'));
    if (checked.length === 0) {
      toast('Select at least one model.', 'err');
      return;
    }
    const byId = new Map(state.fetchedModels.map((m) => [m.id, m]));
    const chosen = checked.map((chk) => byId.get(chk.value) ?? { id: chk.value });
    buildDeduplicatedFetchedEntries(chosen);
    renderFormModels();
    $('fetched-models-drawer').classList.add('hidden');
  });

  $('btn-test-before-save').addEventListener('click', async () => {
    const baseURL = $('p-baseurl').value.trim();
    const { apiKey } = getProviderAuthPayloadFromForm();
    const modelId = state.formModels[0]?.modelID?.trim() || '';
    const banner = $('test-result-box');

    setButtonBusy($('btn-test-before-save'), true, 'Testing...');
    banner.classList.add('hidden');
    try {
      const res = await api('/api/test-connection', {
        method: 'POST',
        body: JSON.stringify({
          baseURL,
          apiKey,
          modelId,
          apiFormat: state.selectedApiFormat,
          packageName: state.selectedPackageName,
        }),
      });
      banner.classList.remove('hidden', 'ok', 'err');
      if (res.ok) {
        banner.classList.add('ok');
        banner.textContent = `Connection OK (HTTP ${res.status}). ${
          res.replyPreview ? `Reply: "${res.replyPreview}"` : `/models returned ${res.modelCount} entries.`
        }`;
      } else {
        banner.classList.add('err');
        banner.textContent = `Test failed (${res.stage}): ${res.error}`;
      }
    } catch (err) {
      banner.classList.remove('hidden', 'ok');
      banner.classList.add('err');
      banner.textContent = err.message;
    } finally {
      setButtonBusy($('btn-test-before-save'), false, '', 'Test Connection');
    }
  });

  $('add-provider-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const { authMode, apiKey, envVarName } = getProviderAuthPayloadFromForm();
    const models = state.formModels.filter((m) => m.modelID.trim() && m.alias.trim());
    if (models.length === 0) {
      toast('Add at least one model before saving.', 'err');
      return;
    }

    setButtonBusy($('btn-save-provider'), true, 'Saving...');
    try {
      const res = await api('/api/providers', {
        method: 'POST',
        body: JSON.stringify({
          id: $('p-id').value.trim(),
          name: $('p-name').value.trim(),
          baseURL: $('p-baseurl').value.trim(),
          packageName: state.selectedPackageName,
          authMode,
          apiKey,
          envVarName,
          models,
          setAsDefaultModelAlias: $('p-set-default').checked ? models[0].alias : null,
          labelStyle: $('p-desktop-labels').checked
            ? state.app?.settings?.desktopLabelStyle && state.app.settings.desktopLabelStyle !== 'none'
              ? state.app.settings.desktopLabelStyle
              : 'clean'
            : 'none',
        }),
      });
      toast(`Saved ${res.providerId} & validated with OpenCode.`);
      $('add-provider-form').reset();
      state.formModels = [createEmptyFormModel()];
      renderFormModels();
      $('test-result-box').classList.add('hidden');
      await refreshState();
      switchView('providers');
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      setButtonBusy($('btn-save-provider'), false, '', 'Save & Validate Provider');
    }
  });

  $('summary-bar').addEventListener('change', async (e) => {
    const autoChk = e.target.closest('#chk-auto-sync');
    if (autoChk && state.app) {
      const enabled = autoChk.checked;
      autoChk.disabled = true;
      try {
        await api('/api/auto-sync', {
          method: 'POST',
          body: JSON.stringify({ enabled }),
        });
        toast(
          enabled
            ? 'Auto-Sync enabled: providers will stay updated with new & removed models automatically.'
            : 'Auto-Sync disabled.'
        );
        await refreshState();
      } catch (err) {
        autoChk.checked = !enabled;
        toast(err.message, 'err');
      } finally {
        autoChk.disabled = false;
      }
      return;
    }

    const chk = e.target.closest('#chk-desktop-labels');
    if (!chk || !state.app) return;
    const enabled = chk.checked;
    chk.disabled = true;
    try {
      const res = await api('/api/desktop-labels', {
        method: 'POST',
        body: JSON.stringify({ enabled }),
      });
      toast(
        enabled
          ? `Enabled OpenCode Desktop bracket labels across ${res.updatedModels} model(s). Restart or reload OpenCode to view.`
          : `Removed OpenCode Desktop bracket labels from ${res.updatedModels} model(s).`
      );
      await refreshState();
    } catch (err) {
      chk.checked = !enabled;
      toast(err.message, 'err');
    } finally {
      chk.disabled = false;
    }
  });

  $('summary-bar').addEventListener('click', async (e) => {
    const syncProvidersBtn = e.target.closest('#btn-sync-providers-now');
    if (syncProvidersBtn && state.app) {
      setButtonBusy(syncProvidersBtn, true, 'Syncing...');
      try {
        const res = await api('/api/sync-providers', { method: 'POST', body: JSON.stringify({}) });
        toast(
          `Synced ${res.syncedCount}/${res.totalProviders} provider(s): +${res.addedCount} added, -${res.removedCount} removed.`
        );
        await refreshState();
      } catch (err) {
        toast(err.message, 'err');
      } finally {
        setButtonBusy(syncProvidersBtn, false, '', 'Sync Now');
      }
      return;
    }

    const installRpBtn = e.target.closest('#btn-install-runtime-plugin');
    if (installRpBtn && state.app) {
      setButtonBusy(installRpBtn, true, 'Enabling...');
      try {
        await api('/api/runtime-plugin', {
          method: 'POST',
          body: JSON.stringify({ enable: true, disableAutostart: true }),
        });
        toast('Runtime Guard installed: OpenCode keeps providers & local bridges active on boot with Web UI closed.');
        await refreshState();
      } catch (err) {
        toast(err.message, 'err');
      } finally {
        setButtonBusy(installRpBtn, false, '', 'Enable Runtime Guard');
      }
      return;
    }

    const disableAutoBtn = e.target.closest('#btn-disable-autostart');
    if (disableAutoBtn && state.app) {
      setButtonBusy(disableAutoBtn, true, 'Removing...');
      try {
        await api('/api/runtime-plugin', {
          method: 'POST',
          body: JSON.stringify({ enable: true, disableAutostart: true }),
        });
        toast('Removed always-on login Web UI daemon; Runtime Guard handles OpenCode boots directly.');
        await refreshState();
      } catch (err) {
        toast(err.message, 'err');
      } finally {
        setButtonBusy(disableAutoBtn, false, '', 'Disable Login Daemon');
      }
      return;
    }

    const patchBtn = e.target.closest('#btn-apply-desktop-patch');
    if (patchBtn && state.app) {
      setButtonBusy(patchBtn, true, 'Patching...');
      try {
        const res = await api('/api/desktop-patch', { method: 'POST' });
        toast(
          `Native Desktop Pills & Free/Paid filters installed (stripped brackets from ${res.sync?.updatedModels ?? 0} model(s)). Restart OpenCode Desktop to see them!`
        );
        await refreshState();
      } catch (err) {
        toast(err.message, 'err');
      } finally {
        setButtonBusy(patchBtn, false, '', 'Enable Native Desktop Pills');
      }
      return;
    }

    const restorePatchBtn = e.target.closest('#btn-restore-desktop-patch');
    if (restorePatchBtn && state.app) {
      if (!confirm('Restore the original unpatched OpenCode Desktop UI?')) return;
      setButtonBusy(restorePatchBtn, true, 'Restoring...');
      try {
        await api('/api/desktop-patch/restore', { method: 'POST' });
        toast('Restored original OpenCode Desktop UI. Restart OpenCode Desktop to apply.');
        await refreshState();
      } catch (err) {
        toast(err.message, 'err');
      } finally {
        setButtonBusy(restorePatchBtn, false, '', 'Restore Desktop UI');
      }
      return;
    }

    const labelStyleBtn = e.target.closest('[data-label-style]');
    if (labelStyleBtn && state.app) {
      const labelStyle = labelStyleBtn.dataset.labelStyle;
      labelStyleBtn.disabled = true;
      try {
        const res = await api('/api/desktop-labels', {
          method: 'POST',
          body: JSON.stringify({ labelStyle }),
        });
        const styleName =
          labelStyle === 'pills'
            ? 'Color Pills (OpenCode UI Badges font)'
            : labelStyle === 'clean'
              ? 'Clean Tags (· Free · Thinking)'
              : 'Bracket Text ([FREE · thinking])';
        const restartHint =
          res.badgeFont?.desktopRunning && (labelStyle === 'pills' || res.badgeFont?.restoredSans !== undefined)
            ? ' Restart OpenCode Desktop once for font update.'
            : '';
        toast(
          labelStyle === 'none'
            ? `Stripped indicators from ${res.updatedModels} model(s).${restartHint}`
            : `Updated ${res.updatedModels} model(s) to ${styleName}.${restartHint}`
        );
        await refreshState();
      } catch (err) {
        toast(err.message, 'err');
      } finally {
        labelStyleBtn.disabled = false;
      }
      return;
    }

    const globalVisBtn = e.target.closest('[data-global-vis]');
    if (globalVisBtn && state.app) {
      const scope = globalVisBtn.dataset.globalVis;
      const enabled = globalVisBtn.dataset.enabled !== 'false';
      const group = globalVisBtn.closest('.vis-pills');
      const siblings = group ? Array.from(group.querySelectorAll('button')) : [globalVisBtn];
      const origLabel = globalVisBtn.querySelector('.btn-label')?.textContent ?? globalVisBtn.textContent;
      siblings.forEach((b) => {
        b.disabled = true;
      });
      setButtonBusy(globalVisBtn, true, 'Applying...');
      try {
        const res = await api('/api/visibility', {
          method: 'POST',
          body: JSON.stringify({ scope, enabled, persistRule: true }),
        });
        await refreshState();
        const modeLabel =
          scope === 'free-only'
            ? 'Free Only'
            : scope === 'paid-only'
              ? 'Paid Only'
              : enabled
                ? 'All On'
                : 'All Off';
        toast(`${modeLabel} active across ${res.updatedProviders} provider(s) (${res.updatedModels} model(s) updated & reloaded).`);
      } catch (err) {
        toast(err.message, 'err');
      } finally {
        setButtonBusy(globalVisBtn, false, '', origLabel);
        siblings.forEach((b) => {
          b.disabled = false;
        });
      }
      return;
    }

    const syncBtn = e.target.closest('#btn-sync-desktop-labels');
    if (syncBtn && state.app) {
      setButtonBusy(syncBtn, true, 'Syncing...');
      try {
        const res = await api('/api/desktop-labels', {
          method: 'POST',
          body: JSON.stringify({}),
        });
        toast(
          `Synced ${res.updatedModels} model(s) across ${res.updatedProviders} provider(s) for OpenCode Desktop.`
        );
        await refreshState();
      } catch (err) {
        toast(err.message, 'err');
      } finally {
        setButtonBusy(syncBtn, false, '', 'Sync Labels');
      }
      return;
    }

    const btn = e.target.closest('#btn-toggle-all-providers');
    if (!btn || !state.app) return;
    const providers = Object.values(state.app.providers);
    const anyExpanded = providers.some((p) => !state.collapsedProviders[p.id]);
    for (const p of providers) {
      state.collapsedProviders[p.id] = anyExpanded;
    }
    renderProvidersView(state.app);
  });

  $('form-models-filter').addEventListener('input', (e) => {
    state.formModelsFilter = e.target.value;
    applyFormModelsFilter();
  });

  $('btn-clear-form-models').addEventListener('click', () => {
    state.formModelsFilter = '';
    $('form-models-filter').value = '';
    state.formModels = [createEmptyFormModel()];
    renderFormModels();
  });

  $('global-provider-search').addEventListener('input', (e) => {
    state.globalSearch = e.target.value;
    if (state.app) renderProvidersView(state.app);
  });

  $('global-provider-search').addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && (state.globalSearch || state.globalSearchTags.length > 0)) {
      e.preventDefault();
      clearGlobalSearch();
    }
  });

  $('btn-clear-global-search').addEventListener('click', () => {
    clearGlobalSearch();
    $('global-provider-search').focus();
  });

  $('global-search-chips').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-search-tag]');
    if (!chip) return;
    toggleGlobalSearchTag(chip.dataset.searchTag);
  });

  document.addEventListener('keydown', (e) => {
    const activeTag = document.activeElement?.tagName;
    const isTypingTarget =
      activeTag === 'INPUT' ||
      activeTag === 'TEXTAREA' ||
      activeTag === 'SELECT' ||
      document.activeElement?.isContentEditable;
    const isCtrlK = (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k';
    const isSlash = e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !isTypingTarget;
    if (!isCtrlK && !isSlash) return;

    const searchInput = $('global-provider-search');
    if (!searchInput) return;
    e.preventDefault();
    const providersTab = document.querySelector('.nav-item[data-view="providers"]');
    if (providersTab && !$('view-providers')?.classList.contains('active')) {
      providersTab.click();
    }
    searchInput.focus();
    searchInput.select();
  });

  $('providers-list').addEventListener('input', (e) => {
    const inp = e.target.closest('[data-filter-pid]');
    if (!inp || !state.app) return;
    const pid = inp.dataset.filterPid;
    state.providerFilters[pid] = inp.value;
    const p = state.app.providers[pid];
    const table = document.querySelector(`.models-table[data-models-pid="${CSS.escape(pid)}"]`);
    if (p && table) {
      if (state.collapsedProviders[pid]) {
        state.collapsedProviders[pid] = false;
        table.classList.remove('collapsed');
        const toggleBtn = table.parentElement?.querySelector('[data-act="toggle-collapse"]');
        if (toggleBtn) toggleBtn.textContent = 'Hide';
      }
      const extraTerms = getNonProviderSearchTokens(
        p,
        state.app.codexStatus,
        getGlobalSearchTokens()
      );
      table.innerHTML = renderProviderModelsRows(
        p,
        state.app.defaultModel,
        inp.value,
        state.providerTierFilters[pid] ?? 'all',
        extraTerms
      );
    }
  });

  $('providers-list').addEventListener('click', async (e) => {
    if (e.target.closest('#btn-reset-empty-search')) {
      clearGlobalSearch();
      $('global-provider-search')?.focus();
      return;
    }
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;

    if (act === 'set-provider-tier') {
      const pid = btn.dataset.pid;
      state.providerTierFilters[pid] = btn.dataset.tier || 'all';
      renderProvidersView(state.app);
      return;
    }

    if (act === 'toggle-collapse') {
      const pid = btn.dataset.pid;
      state.collapsedProviders[pid] = !state.collapsedProviders[pid];
      renderProvidersView(state.app);
      return;
    }

    if (act === 'refresh-meta') {
      const p = state.app.providers[btn.dataset.pid];
      const origText = (btn.querySelector('.btn-label')?.textContent ?? btn.textContent).trim();
      setButtonBusy(btn, true, 'Detecting...');
      try {
        const res = await api(`/api/providers/${encodeURIComponent(p.id)}/refresh-metadata`, {
          method: 'POST',
        });
        toast(
          `${p.name}: Tagged ${res.totalRemote} model(s) (${res.freeCount} free, ${res.paidCount} paid)${
            res.syncedModels ? ` & synced ${res.syncedModels} Desktop label(s)` : ''
          }.`
        );
        await refreshState();
      } catch (err) {
        toast(`${p.name}: ${err.message}`, 'err');
      } finally {
        setButtonBusy(btn, false, '', origText);
      }
      return;
    }

    if (act === 'fetch-add-all') {
      const p = state.app.providers[btn.dataset.pid];
      const filterTier = btn.dataset.tier || 'all';
      const origText = (btn.querySelector('.btn-label')?.textContent ?? btn.textContent).trim();
      setButtonBusy(btn, true, 'Fetching...');
      try {
        const res = await api(`/api/providers/${encodeURIComponent(p.id)}/fetch-and-add-all`, {
          method: 'POST',
          body: JSON.stringify({
            filterTier,
            defaultContext: 128000,
            defaultOutput: 16384,
          }),
        });
        if (res.noMatchingTier) {
          toast(
            `${p.name}: No models explicitly marked "${filterTier}" among ${res.totalRemote} model(s).`,
            'err'
          );
          await refreshState();
        } else if (res.alreadyUpToDate) {
          toast(
            `${p.name}: All ${res.totalMatching ?? res.totalRemote} ${
              filterTier === 'all' ? '' : `${filterTier} `
            }model(s) are already configured.`
          );
          await refreshState();
        } else {
          toast(
            `${p.name}: Added ${res.count} ${filterTier === 'all' ? '' : `${filterTier} `}model(s) (${res.totalRemote} total available).`
          );
          await refreshState();
        }
      } catch (err) {
        toast(`${p.name}: ${err.message}`, 'err');
      } finally {
        setButtonBusy(btn, false, '', origText);
      }
      return;
    }

    if (act === 'set-visibility') {
      const pid = btn.dataset.pid;
      const scope = btn.dataset.scope || 'all';
      const enabled = btn.dataset.enabled !== 'false';
      const p = state.app.providers[pid];
      const group = btn.closest('.vis-pills');
      const siblings = group ? Array.from(group.querySelectorAll('button')) : [btn];
      const origLabel = btn.textContent;
      siblings.forEach((b) => {
        b.disabled = true;
      });
      btn.classList.add('is-busy');
      btn.textContent = 'Applying...';
      try {
        const res = await api(`/api/providers/${encodeURIComponent(pid)}/visibility`, {
          method: 'POST',
          body: JSON.stringify({ scope, enabled, persistRule: true }),
        });
        toast(`${p.name}: Updated ${res.updatedModels} model(s) & synced with OpenCode.`);
        await refreshState();
      } catch (err) {
        toast(`${p.name}: ${err.message}`, 'err');
      } finally {
        btn.classList.remove('is-busy');
        btn.textContent = origLabel;
        siblings.forEach((b) => {
          b.disabled = false;
        });
      }
      return;
    }

    if (act === 'toggle-model-visibility') {
      const { pid, alias } = btn.dataset;
      const enabled = btn.dataset.enabled === 'true';
      btn.disabled = true;
      try {
        await api(`/api/providers/${encodeURIComponent(pid)}/visibility`, {
          method: 'POST',
          body: JSON.stringify({ scope: 'model', alias, enabled, persistRule: false }),
        });
        toast(`${pid}/${alias}: ${enabled ? 'Enabled' : 'Hidden'} in OpenCode.`);
        await refreshState();
      } catch (err) {
        toast(err.message, 'err');
      } finally {
        btn.disabled = false;
      }
      return;
    }

    if (act === 'set-default') {
      try {
        await api('/api/default-model', {
          method: 'POST',
          body: JSON.stringify({ modelRef: btn.dataset.ref }),
        });
        toast(`Default model set to ${btn.dataset.ref}`);
        await refreshState();
      } catch (err) {
        toast(err.message, 'err');
      }
      return;
    }

    if (act === 'del-model') {
      const { pid, alias } = btn.dataset;
      if (!confirm(`Remove model "${pid}/${alias}"?`)) return;
      try {
        await api(`/api/providers/${encodeURIComponent(pid)}/models/${encodeURIComponent(alias)}`, {
          method: 'DELETE',
        });
        toast(`Removed ${pid}/${alias}`);
        await refreshState();
      } catch (err) {
        toast(err.message, 'err');
      }
      return;
    }

    if (act === 'del-provider') {
      const { pid } = btn.dataset;
      if (!confirm(`Delete provider "${pid}" and its stored key?`)) return;
      try {
        await api(`/api/providers/${encodeURIComponent(pid)}`, { method: 'DELETE' });
        toast(`Deleted provider ${pid}`);
        await refreshState();
      } catch (err) {
        toast(err.message, 'err');
      }
      return;
    }

    if (act === 'health-check-provider') {
      const p = state.app.providers[btn.dataset.pid];
      if (!p) return;
      const origText = (btn.querySelector('.btn-label')?.textContent ?? btn.textContent).trim();
      setButtonBusy(btn, true, 'Checking...');
      try {
        const res = await api(`/api/providers/${encodeURIComponent(p.id)}/health-check`, {
          method: 'POST',
          body: JSON.stringify({ timeoutMs: 8000, disableUnhealthy: false }),
        });
        const s = res.summary || {};
        const broken = (res.results || []).filter(
          (r) => r.status === 'timeout' || r.status === 'dead'
        );
        if (broken.length > 0) {
          const preview = broken
            .slice(0, 5)
            .map((r) => `• ${r.alias} (${r.status === 'timeout' ? 'Timed out >8s' : r.error})`)
            .join('\n');
          const more = broken.length > 5 ? `\n...and ${broken.length - 5} more` : '';
          if (
            confirm(
              `${p.name}: ${s.healthy} healthy, ${s.timeout} timed out, ${s.dead} dead (404/410).\n\n${preview}${more}\n\nHide those ${broken.length} dead/hanging model(s) in OpenCode so sessions won't stall?`
            )
          ) {
            await api(`/api/providers/${encodeURIComponent(p.id)}/visibility`, {
              method: 'POST',
              body: JSON.stringify({
                scope: 'model',
                aliases: broken.map((r) => r.alias),
                enabled: false,
                persistRule: false,
              }),
            });
            toast(`${p.name}: Hidden ${broken.length} dead/hanging model(s) & refreshed.`);
          } else {
            toast(`${p.name}: ${s.healthy} healthy · ${s.timeout} timeout · ${s.dead} dead.`, 'err');
          }
        } else {
          toast(`${p.name}: All ${s.healthy}/${s.total} active model(s) responded healthy!`);
        }
        await refreshState();
      } catch (err) {
        toast(`${p.name}: ${err.message}`, 'err');
      } finally {
        setButtonBusy(btn, false, '', origText || 'Check Health');
      }
      return;
    }

    if (act === 'test-provider') {
      const p = state.app.providers[btn.dataset.pid];
      const models = Object.values(p.models);
      const firstId = models[0]?.modelID || '';
      setButtonBusy(btn, true, 'Testing...');
      try {
        const res = await api('/api/test-connection', {
          method: 'POST',
          body: JSON.stringify({ providerId: p.id, baseURL: p.baseURL, modelId: firstId }),
        });
        if (res.ok) {
          toast(`${p.name}: OK (${res.modelCount} models${res.replyPreview ? `, reply: "${res.replyPreview}"` : ''})`);
        } else {
          toast(`${p.name} failed (${res.stage}): ${res.error}`, 'err');
        }
      } catch (err) {
        toast(err.message, 'err');
      } finally {
        setButtonBusy(btn, false, '', 'Test');
      }
      return;
    }

    if (act === 'open-codex') {
      await openCodexConnectorModal();
      return;
    }

    if (act === 'codex-quick-import') {
      setButtonBusy(btn, true, 'Connecting...');
      try {
        const res = await api('/api/codex/import-cli', {
          method: 'POST',
          body: JSON.stringify({ includeHiddenCodexCache: state.codexIncludeHidden }),
        });
        toast(
          `Connected ChatGPT Codex (${res.imported?.email || 'OAuth'}) with ${res.syncRes?.count ?? 0} model(s).`
        );
        await refreshState();
      } catch (err) {
        toast(err.message, 'err');
      } finally {
        setButtonBusy(btn, false, '', 'Connect Codex CLI');
      }
      return;
    }

    if (act === 'codex-quick-sync') {
      setButtonBusy(btn, true, 'Syncing...');
      try {
        const res = await api('/api/codex/sync-models', {
          method: 'POST',
          body: JSON.stringify({ includeHiddenCodexCache: state.codexIncludeHidden }),
        });
        toast(`Synced ${res.syncRes?.count ?? 0} ChatGPT Codex model(s).`);
        await refreshState();
      } catch (err) {
        toast(err.message, 'err');
      } finally {
        setButtonBusy(btn, false, '', 'Sync Models');
      }
      return;
    }

    if (act === 'codex-quick-disconnect') {
      if (!confirm('Disconnect ChatGPT Codex and remove its models from Configurer & OpenCode? (Your OpenAI API key stays untouched.)')) return;
      btn.disabled = true;
      try {
        await api('/api/codex/disconnect', { method: 'POST' });
        toast('Disconnected ChatGPT Codex.');
        await refreshState();
      } catch (err) {
        toast(err.message, 'err');
        btn.disabled = false;
      }
      return;
    }

    if (act === 'edit-auth') {
      const p = state.app.providers[btn.dataset.pid];
      openModal(
        `Update Auth — ${p.name}`,
        `
        <form id="modal-auth-form" class="form-stack">
          <div class="hint">Current: ${escapeHtml(p.authSource)} ${escapeHtml(p.maskedKey)}</div>
          <label class="radio-pill">
            <input type="radio" name="mAuthMode" value="authJson" checked />
            <span class="radio-ui" aria-hidden="true"></span>
            <span class="radio-text">Save new OpenCode API key</span>
          </label>
          <label class="radio-pill">
            <input type="radio" name="mAuthMode" value="envVar" />
            <span class="radio-ui" aria-hidden="true"></span>
            <span class="radio-text">Reference environment variable ({env:VAR})</span>
          </label>
          <label class="radio-pill">
            <input type="radio" name="mAuthMode" value="clear" />
            <span class="radio-ui" aria-hidden="true"></span>
            <span class="radio-text">Remove stored OpenCode API key</span>
          </label>
          <label class="field" id="m-auth-val-wrap">
            <span>API Key or Env Var Name</span>
            <input id="m-auth-val" type="password" placeholder="Paste new API key" />
          </label>
          <div class="form-actions">
            <button type="submit" class="btn btn-primary">Save Auth</button>
          </div>
        </form>
      `
      );
      $('modal-auth-form').addEventListener('change', () => {
        const mode = document.querySelector('input[name="mAuthMode"]:checked').value;
        $('m-auth-val-wrap').classList.toggle('hidden', mode === 'clear');
        $('m-auth-val').type = mode === 'envVar' ? 'text' : 'password';
        $('m-auth-val').placeholder =
          mode === 'envVar' ? 'e.g. NVIDIA_API_KEY' : 'Paste new API key';
      });
      $('modal-auth-form').addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const mode = document.querySelector('input[name="mAuthMode"]:checked').value;
        const val = $('m-auth-val').value.trim();
        try {
          await api(`/api/providers/${encodeURIComponent(p.id)}/auth`, {
            method: 'POST',
            body: JSON.stringify({
              mode,
              apiKey: mode === 'authJson' ? val : '',
              envVarName: mode === 'envVar' ? val : '',
            }),
          });
          closeModal();
          toast(`Updated auth for ${p.name}`);
          await refreshState();
        } catch (err) {
          toast(err.message, 'err');
        }
      });
      return;
    }

    if (act === 'add-model') {
      const p = state.app.providers[btn.dataset.pid];
      openModal(
        `Add Model — ${p.name}`,
        `
        <form id="modal-model-form" class="form-stack">
          <div class="row-between">
            <span class="hint">Target file: <code>${escapeHtml(p.sourceFile)}</code></span>
            <div class="btn-group">
              <button id="m-fetch-all-btn" class="btn btn-sm btn-primary" type="button"><span class="btn-label">Fetch &amp; Add All</span></button>
              <button id="m-fetch-free-btn" class="btn btn-sm btn-tint-free" type="button"><span class="btn-label">+ Free Only</span></button>
              <button id="m-fetch-paid-btn" class="btn btn-sm btn-tint-paid" type="button"><span class="btn-label">+ Paid Only</span></button>
              <button id="m-fetch-btn" class="btn btn-sm" type="button"><span class="btn-label">Fetch /models</span></button>
            </div>
          </div>
          <div id="m-fetched-box" class="fetched-list hidden"></div>
          <label class="field">
            <span>Exact API Model ID</span>
            <input id="m-id" type="text" placeholder="e.g. deepseek-ai/deepseek-r1" required />
          </label>
          <div class="form-grid">
            <label class="field">
              <span>Short OpenCode Key</span>
              <input id="m-alias" type="text" placeholder="auto-generated" required />
            </label>
            <label class="field">
              <span>Display Name</span>
              <input id="m-name" type="text" placeholder="Friendly name" required />
            </label>
          </div>
          <div class="form-grid">
            <label class="field">
              <span>Context Limit</span>
              <input id="m-ctx" type="number" value="128000" />
            </label>
            <label class="field">
              <span>Output Limit</span>
              <input id="m-out" type="number" value="16384" />
            </label>
          </div>
          <div class="btn-group">
            <label class="checkbox-row switch-row">
              <input id="m-tools" type="checkbox" checked />
              <span class="switch-track" aria-hidden="true"><span class="switch-thumb"></span></span>
              <span>Tool Calling</span>
            </label>
            <label class="checkbox-row switch-row">
              <input id="m-reasoning" type="checkbox" />
              <span class="switch-track" aria-hidden="true"><span class="switch-thumb"></span></span>
              <span>Reasoning / Thinking</span>
            </label>
          </div>
          <div class="form-actions">
            <button type="submit" class="btn btn-primary">Save Model</button>
          </div>
        </form>
      `
      );
      let prevId = '';
      $('m-id').addEventListener('input', () => {
        const cur = $('m-id').value;
        if (!$('m-alias').value || $('m-alias').value === slugifyModelAlias(prevId)) {
          $('m-alias').value = slugifyModelAlias(cur);
        }
        if (!$('m-name').value || $('m-name').value === prevId) {
          $('m-name').value = cur;
        }
        prevId = cur;
      });
      async function runModalBatchAdd(filterTier, btnEl, defaultText) {
        setButtonBusy(btnEl, true, 'Adding...');
        try {
          const res = await api(`/api/providers/${encodeURIComponent(p.id)}/fetch-and-add-all`, {
            method: 'POST',
            body: JSON.stringify({
              filterTier,
              defaultContext: Number($('m-ctx').value) || 128000,
              defaultOutput: Number($('m-out').value) || 16384,
            }),
          });
          closeModal();
          if (res.noMatchingTier) {
            toast(`${p.name}: No models explicitly marked "${filterTier}" among ${res.totalRemote} model(s).`, 'err');
            await refreshState();
          } else if (res.alreadyUpToDate) {
            toast(`${p.name}: All matching model(s) are already configured.`);
            await refreshState();
          } else {
            toast(`${p.name}: Added ${res.count} ${filterTier === 'all' ? '' : `${filterTier} `}model(s).`);
            await refreshState();
          }
        } catch (err) {
          toast(err.message, 'err');
        } finally {
          if (document.body.contains(btnEl)) {
            setButtonBusy(btnEl, false, '', defaultText);
          }
        }
      }

      $('m-fetch-all-btn').addEventListener('click', () =>
        runModalBatchAdd('all', $('m-fetch-all-btn'), 'Fetch & Add All')
      );
      $('m-fetch-free-btn').addEventListener('click', () =>
        runModalBatchAdd('free', $('m-fetch-free-btn'), '+ Free Only')
      );
      $('m-fetch-paid-btn').addEventListener('click', () =>
        runModalBatchAdd('paid', $('m-fetch-paid-btn'), '+ Paid Only')
      );
      let modalFetchedMap = new Map();
      let selectedModalMeta = null;
      $('m-fetch-btn').addEventListener('click', async () => {
        setButtonBusy($('m-fetch-btn'), true, 'Fetching...');
        try {
          const res = await api('/api/fetch-models', {
            method: 'POST',
            body: JSON.stringify({ providerId: p.id, baseURL: p.baseURL }),
          });
          modalFetchedMap = new Map((res.models ?? []).map((m) => [m.id, m]));
          $('m-fetched-box').classList.remove('hidden');
          $('m-fetched-box').innerHTML = res.models
            .slice(0, 80)
            .map(
              (m) =>
                `<button type="button" class="btn btn-sm" style="text-align:left; display:flex; gap:6px; align-items:center; flex-wrap:wrap" data-pick-mid="${escapeHtml(m.id)}" data-pick-ctx="${m.contextWindow || ''}" data-pick-out="${m.maxOutputTokens || ''}" data-pick-think="${m.natures?.includes('thinking') ? '1' : '0'}"><span>${escapeHtml(m.id)}</span>${renderTierBadge(m.pricingTier, m.priceSummary)}${renderNatureBadges(m.natures)}</button>`
            )
            .join('');
        } catch (err) {
          toast(err.message, 'err');
        } finally {
          setButtonBusy($('m-fetch-btn'), false, '', 'Fetch /models');
        }
      });
      $('m-fetched-box').addEventListener('click', (ev) => {
        const pick = ev.target.closest('[data-pick-mid]');
        if (!pick) return;
        const mid = pick.dataset.pickMid;
        const pickedObj = modalFetchedMap.get(mid);
        selectedModalMeta = pickedObj
          ? {
              pricingTier: pickedObj.pricingTier,
              priceSummary: pickedObj.priceSummary,
              natures: pickedObj.natures,
            }
          : null;
        $('m-id').value = mid;
        $('m-alias').value = slugifyModelAlias(mid);
        $('m-name').value = mid;
        if (pick.dataset.pickCtx) $('m-ctx').value = pick.dataset.pickCtx;
        if (pick.dataset.pickOut) $('m-out').value = pick.dataset.pickOut;
        if (pick.dataset.pickThink === '1') $('m-reasoning').checked = true;
        $('m-fetched-box').classList.add('hidden');
      });
      $('modal-model-form').addEventListener('submit', async (ev) => {
        ev.preventDefault();
        try {
          await api(`/api/providers/${encodeURIComponent(p.id)}/models`, {
            method: 'POST',
            body: JSON.stringify({
              modelID: $('m-id').value.trim(),
              alias: $('m-alias').value.trim(),
              name: $('m-name').value.trim(),
              contextLimit: Number($('m-ctx').value) || null,
              outputLimit: Number($('m-out').value) || null,
              tools: $('m-tools').checked,
              reasoning: $('m-reasoning').checked,
              meta: selectedModalMeta,
            }),
          });
          closeModal();
          toast(`Added model to ${p.name}`);
          await refreshState();
        } catch (err) {
          toast(err.message, 'err');
        }
      });
    }
  });

  $('backups-list').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-restore-backup]');
    if (!btn) return;
    const id = btn.dataset.restoreBackup;
    if (!confirm(`Restore backup "${id}"?`)) return;
    try {
      await api(`/api/backups/${encodeURIComponent(id)}/restore`, { method: 'POST' });
      toast(`Restored backup ${id}`);
      await refreshState();
      await loadBackupsView();
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  async function runValidateAction() {
    $('sidebar-status').textContent = 'Validating...';
    try {
      const res = await api('/api/validate', { method: 'POST' });
      if (res.ok) {
        $('sidebar-status').textContent = `Valid (${res.documentCount} sources)`;
        toast(`Config valid (${res.documentCount} sources).`);
      } else {
        $('sidebar-status').textContent = 'Validation failed';
        toast(res.error, 'err');
      }
    } catch (err) {
      toast(err.message, 'err');
    }
  }

  async function runReloadAction() {
    $('sidebar-status').textContent = 'Reloading OpenCode...';
    try {
      const res = await api('/api/reload', { method: 'POST' });
      if (res.ok) {
        $('sidebar-status').textContent = 'OpenCode reloaded';
        toast('OpenCode reloaded.');
      } else {
        $('sidebar-status').textContent = 'Reload failed';
        toast(res.error || 'Could not live-reload.', 'err');
      }
    } catch (err) {
      toast(err.message, 'err');
    }
  }

  $('btn-validate').addEventListener('click', runValidateAction);
  $('btn-run-validate').addEventListener('click', async () => {
    await runValidateAction();
    await loadBackupsView();
  });
  $('btn-reload').addEventListener('click', runReloadAction);
  $('btn-run-reload').addEventListener('click', runReloadAction);
}

async function init() {
  setupEvents();
  await refreshState();
  state.formModels = [createEmptyFormModel()];
  renderFormModels();
}

init().catch((err) => toast(err.message, 'err'));
