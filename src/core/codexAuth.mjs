import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  CODEX_OAUTH_METHOD_ID,
  buildCodexCredentialId,
  ensureCodexOpenCodePlugin,
  removeCodexOpenCodePlugin,
  resolveCodexPluginFilePath,
} from './codexPlugin.mjs';
import { detectModelNatures } from './modelClassifier.mjs';
import { importOpenCodeAuthCredentials, removeOpenCodeAuth } from './opencodeCli.mjs';
import { resolveOpenCodePaths } from './paths.mjs';

export const CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
export const CODEX_AUTH_BASE = 'https://auth.openai.com';
export const CODEX_BACKEND_BASE = 'https://chatgpt.com/backend-api/codex';
export const CODEX_PROVIDER_ID = 'codex';
export const CODEX_DEFAULT_NAME = 'ChatGPT Codex';
export const CODEX_DEFAULT_BRIDGE_HOST = '127.0.0.1';
export const CODEX_DEFAULT_BRIDGE_PORT = 8083;

export const DEFAULT_CODEX_MODELS = [
  { id: 'gpt-6-luna', name: 'GPT-6-Luna', contextLimit: 272000, natures: ['thinking', 'vision', 'code'] },
  { id: 'gpt-5.6-luna', name: 'GPT-5.6-Luna', contextLimit: 272000, natures: ['thinking', 'vision', 'code'] },
  { id: 'gpt-5.6-terra', name: 'GPT-5.6-Terra', contextLimit: 272000, natures: ['thinking', 'vision', 'code'] },
  { id: 'gpt-5.3-codex', name: 'GPT-5.3-Codex', contextLimit: 272000, natures: ['thinking', 'code'] },
];

const oauthAttempts = new Map();

export function resolveCodexPaths(overrides = {}) {
  const homeDir = overrides.homeDir ?? os.homedir();
  const env = overrides.env ?? process.env;
  const openCodePaths = resolveOpenCodePaths({
    homeDir: overrides.homeDir,
    configDir: overrides.configDir,
  });
  const codexDir = overrides.codexDir ?? (env?.CODEX_HOME?.trim() || path.join(homeDir, '.codex'));
  return {
    codexDir,
    cliAuthJson: path.join(codexDir, 'auth.json'),
    cliModelsCacheJson: path.join(codexDir, 'models_cache.json'),
    cliConfigToml: path.join(codexDir, 'config.toml'),
    storeAuthJson:
      overrides.storeAuthJson ?? path.join(openCodePaths.configDir, '.configurer-codex.json'),
  };
}

export function decodeJwtClaims(token) {
  if (!token || typeof token !== 'string') return {};
  const parts = token.split('.');
  if (parts.length < 2) return {};
  try {
    const raw = Buffer.from(parts[1], 'base64url').toString('utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function extractClaimsSummary({ accessToken, idToken, fallbackAccountId = null }) {
  const idClaims = decodeJwtClaims(idToken);
  const accessClaims = decodeJwtClaims(accessToken);
  const authClaim =
    accessClaims?.['https://api.openai.com/auth'] ??
    idClaims?.['https://api.openai.com/auth'] ??
    {};

  const email =
    (typeof idClaims.email === 'string' && idClaims.email) ||
    (typeof accessClaims.email === 'string' && accessClaims.email) ||
    null;
  const accountID =
    fallbackAccountId ||
    authClaim?.chatgpt_account_id ||
    idClaims?.organizations?.[0]?.id ||
    null;
  const planType =
    typeof authClaim?.chatgpt_plan_type === 'string' ? authClaim.chatgpt_plan_type : null;
  const expSeconds = Number(accessClaims?.exp ?? idClaims?.exp);
  const expiresAtMs =
    Number.isFinite(expSeconds) && expSeconds > 0 ? expSeconds * 1000 : Date.now() + 3600 * 1000;

  return { email, accountID, planType, expiresAtMs };
}

export async function readLocalCodexCliSession(overrides = {}) {
  const paths = resolveCodexPaths(overrides);
  try {
    const raw = JSON.parse(await fs.readFile(paths.cliAuthJson, 'utf8'));
    const tokens = raw?.tokens ?? {};
    if (!tokens?.access_token || !tokens?.refresh_token) {
      return {
        available: false,
        authPath: paths.cliAuthJson,
        authMode: raw?.auth_mode ?? null,
      };
    }
    const summary = extractClaimsSummary({
      accessToken: tokens.access_token,
      idToken: tokens.id_token,
      fallbackAccountId: tokens.account_id,
    });
    return {
      available: true,
      authPath: paths.cliAuthJson,
      authMode: raw?.auth_mode ?? 'chatgpt',
      email: summary.email,
      accountId: summary.accountID,
      planType: summary.planType,
      expiresAtMs: summary.expiresAtMs,
      lastRefresh: raw?.last_refresh ?? null,
    };
  } catch {
    return {
      available: false,
      authPath: paths.cliAuthJson,
      authMode: null,
    };
  }
}

export async function readStoredCodexCredentials(overrides = {}) {
  const paths = resolveCodexPaths(overrides);
  try {
    const raw = JSON.parse(await fs.readFile(paths.storeAuthJson, 'utf8'));
    if (!raw?.accessToken || !raw?.refreshToken) return null;
    return raw;
  } catch {
    return null;
  }
}

export async function saveStoredCodexCredentials(cred, overrides = {}) {
  const paths = resolveCodexPaths(overrides);
  await fs.mkdir(path.dirname(paths.storeAuthJson), { recursive: true });
  const tempPath = `${paths.storeAuthJson}.tmp-${process.pid}-${Date.now()}`;
  await fs.writeFile(tempPath, `${JSON.stringify(cred, null, 2)}\n`, 'utf8');
  await fs.rename(tempPath, paths.storeAuthJson);
  return paths.storeAuthJson;
}

export async function clearStoredCodexCredentials(overrides = {}) {
  const paths = resolveCodexPaths(overrides);
  await fs.rm(paths.storeAuthJson, { force: true }).catch(() => {});
  return { cleared: true, storeAuthJson: paths.storeAuthJson };
}

export async function refreshCodexOAuthTokens(
  refreshToken,
  { fetchImpl = globalThis.fetch } = {}
) {
  const res = await fetchImpl(`${CODEX_AUTH_BASE}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: CODEX_CLIENT_ID,
    }).toString(),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`ChatGPT OAuth token refresh failed (${res.status}): ${text.slice(0, 240)}`);
  }
  const data = await res.json();
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || refreshToken,
    idToken: data.id_token || null,
    expiresIn: Number(data.expires_in) || 3600,
  };
}

export async function ensureValidCodexTokens({
  forceRefresh = false,
  paths,
  fetchImpl = globalThis.fetch,
} = {}) {
  let stored = await readStoredCodexCredentials(paths);
  if (!stored) {
    return null;
  }

  const expiresSoon =
    forceRefresh ||
    !Number.isFinite(stored.expiresAtMs) ||
    stored.expiresAtMs <= Date.now() + 5 * 60 * 1000;

  if (expiresSoon && stored.refreshToken) {
    const refreshed = await refreshCodexOAuthTokens(stored.refreshToken, { fetchImpl });
    const summary = extractClaimsSummary({
      accessToken: refreshed.accessToken,
      idToken: refreshed.idToken ?? stored.idToken,
      fallbackAccountId: stored.accountID,
    });
    stored = {
      ...stored,
      accessToken: refreshed.accessToken,
      refreshToken: refreshed.refreshToken,
      idToken: refreshed.idToken ?? stored.idToken ?? null,
      email: summary.email ?? stored.email ?? null,
      accountID: summary.accountID ?? stored.accountID ?? null,
      planType: summary.planType ?? stored.planType ?? null,
      expiresAtMs: Date.now() + refreshed.expiresIn * 1000,
      updatedAt: new Date().toISOString(),
    };
    await saveStoredCodexCredentials(stored, paths);
  }

  return stored;
}

export function normalizeCodexModelRecord(item) {
  const slug = String(item?.slug ?? item?.id ?? '').trim();
  if (!slug) return null;
  const inputMods = Array.isArray(item.input_modalities) ? item.input_modalities : ['text'];
  const hasReasoning =
    Boolean(item.default_reasoning_level) ||
    (Array.isArray(item.supported_reasoning_levels) && item.supported_reasoning_levels.length > 0);
  const natures = detectModelNatures({
    id: slug,
    name: item.display_name || item.name || slug,
    input_modalities: inputMods,
    reasoning: hasReasoning,
  });

  return {
    alias: slug,
    modelID: slug,
    id: slug,
    name: item.display_name || item.name || slug,
    visibility: item.visibility || 'list',
    supportedInApi: item.supported_in_api !== false,
    contextLimit: Number(item.context_window ?? item.contextLimit) || 272000,
    outputLimit: Number(item.max_output_tokens ?? item.outputLimit) || 32768,
    tools: true,
    reasoning: hasReasoning || natures.includes('thinking'),
    natures,
    pricingTier: 'free',
    priceSummary: 'Free (Codex)',
    is_free: true,
    pricing: { prompt: '0', completion: '0' },
    input_modalities: inputMods,
    ...(hasReasoning ? { supported_parameters: ['reasoning', 'tools'] } : { supported_parameters: ['tools'] }),
  };
}

export async function readLocalCodexCacheMeta(overrides = {}) {
  const paths = resolveCodexPaths(overrides);
  try {
    const rawCache = JSON.parse(await fs.readFile(paths.cliModelsCacheJson, 'utf8'));
    return {
      clientVersion: rawCache?.client_version || '0.179.0',
      models: (Array.isArray(rawCache?.models) ? rawCache.models : [])
        .map(normalizeCodexModelRecord)
        .filter(Boolean),
    };
  } catch {
    return { clientVersion: '0.179.0', models: [] };
  }
}

export async function fetchCodexCatalogModels({
  paths,
  fetchImpl = globalThis.fetch,
} = {}) {
  const cache = await readLocalCodexCacheMeta(paths);
  const bySlug = new Map();
  for (const m of cache.models) {
    bySlug.set(m.slug || m.id, m);
  }

  let tokens = await ensureValidCodexTokens({ paths, fetchImpl }).catch(() => null);
  if (tokens?.accessToken) {
    const url = `${CODEX_BACKEND_BASE}/models?client_version=${encodeURIComponent(cache.clientVersion)}`;
    const headers = {
      Authorization: `Bearer ${tokens.accessToken}`,
      originator: 'codex_cli_rs',
      Accept: 'application/json',
      ...(tokens.accountID ? { 'chatgpt-account-id': tokens.accountID } : {}),
    };
    let res = await fetchImpl(url, { headers }).catch(() => null);
    if (res?.status === 401) {
      tokens = await ensureValidCodexTokens({ forceRefresh: true, paths, fetchImpl }).catch(() => null);
      if (tokens?.accessToken) {
        res = await fetchImpl(url, {
          headers: { ...headers, Authorization: `Bearer ${tokens.accessToken}` },
        }).catch(() => null);
      }
    }
    if (res?.ok) {
      const payload = await res.json().catch(() => null);
      for (const item of Array.isArray(payload?.models) ? payload.models : []) {
        const norm = normalizeCodexModelRecord(item);
        if (norm) bySlug.set(norm.id, norm);
      }
    }
  }

  // Also check ~/.codex/config.toml default model
  try {
    const resolved = resolveCodexPaths(paths);
    const toml = await fs.readFile(resolved.cliConfigToml, 'utf8');
    const match = toml.match(/^\s*model\s*=\s*["']([^"']+)["']/m);
    const slug = match?.[1]?.trim();
    if (slug && !bySlug.has(slug)) {
      bySlug.set(
        slug,
        normalizeCodexModelRecord({
          slug,
          display_name: slug,
          visibility: 'list',
          default_reasoning_level: 'medium',
        })
      );
    }
  } catch {
    // Missing ~/.codex/config.toml ignored cleanly.
  }

  if (bySlug.size === 0) {
    for (const m of DEFAULT_CODEX_MODELS) {
      bySlug.set(
        m.id,
        normalizeCodexModelRecord({
          slug: m.id,
          display_name: m.name,
          visibility: 'list',
          context_window: m.contextLimit,
          input_modalities: m.natures.includes('vision') ? ['text', 'image'] : ['text'],
          default_reasoning_level: 'medium',
        })
      );
    }
  }

  return Array.from(bySlug.values());
}

export async function importCodexCliSession({ paths } = {}) {
  const resolved = resolveCodexPaths(paths);
  let rawAuth;
  try {
    rawAuth = JSON.parse(await fs.readFile(resolved.cliAuthJson, 'utf8'));
  } catch (err) {
    throw new Error(`Could not read Codex auth file at ${resolved.cliAuthJson}: ${err.message}`);
  }

  const tokens = rawAuth?.tokens ?? {};
  if (!tokens.access_token || !tokens.refresh_token) {
    throw new Error(
      `No ChatGPT OAuth tokens found in ${resolved.cliAuthJson}. Sign in via Codex CLI or Browser OAuth.`
    );
  }

  const summary = extractClaimsSummary({
    accessToken: tokens.access_token,
    idToken: tokens.id_token,
    fallbackAccountId: tokens.account_id,
  });

  const cred = {
    source: 'codex-cli',
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    idToken: tokens.id_token || null,
    accountID: summary.accountID,
    email: summary.email,
    planType: summary.planType,
    expiresAtMs: summary.expiresAtMs,
    updatedAt: new Date().toISOString(),
  };

  await saveStoredCodexCredentials(cred, resolved);
  const valid = await ensureValidCodexTokens({ paths: resolved }).catch(() => cred);

  return {
    ok: true,
    source: valid.source,
    email: valid.email,
    accountID: valid.accountID,
    planType: valid.planType,
  };
}

function generatePkcePair() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

function buildCallbackHtml(title, message, ok) {
  const accent = ok ? '#34d399' : '#fb7185';
  return `<!doctype html><html><body style="font-family:system-ui,sans-serif;background:#0b0d14;color:#e5e7eb;display:grid;place-items:center;min-height:100vh;margin:0"><div style="max-width:440px;padding:28px;border-radius:14px;background:#121624;border:1px solid ${accent}55;text-align:center"><h2 style="color:${accent};margin-top:0">${title}</h2><p style="line-height:1.5;color:#cbd5e1">${message}</p><p style="font-size:12px;color:#64748b">You can close this tab and return to OpenCode Configurer.</p></div></body></html>`;
}

async function bindCallbackServer(ports, handler) {
  for (const port of ports) {
    const server = http.createServer(handler);
    try {
      await new Promise((resolve, reject) => {
        const onErr = (err) => {
          server.off('listening', onListen);
          reject(err);
        };
        const onListen = () => {
          server.off('error', onErr);
          resolve();
        };
        server.once('error', onErr);
        server.once('listening', onListen);
        server.listen(port, '127.0.0.1');
      });
      return { server, port: server.address().port };
    } catch {
      server.close();
    }
  }
  throw new Error(
    `ChatGPT browser OAuth needs local port ${ports.join(' or ')}, which are busy. Stop the process using them or choose Device Code sign-in.`
  );
}

export async function startStandaloneCodexOAuth({
  method = 'browser',
  paths,
  fetchImpl = globalThis.fetch,
} = {}) {
  const attemptID = crypto.randomUUID();
  const expiresAt = Date.now() + 10 * 60 * 1000;

  if (method === 'device') {
    const res = await fetchImpl(`${CODEX_AUTH_BASE}/api/accounts/deviceauth/usercode`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: CODEX_CLIENT_ID }),
    });
    if (!res.ok) {
      throw new Error(`Device code request failed (${res.status}).`);
    }
    const dev = await res.json();
    const attempt = {
      attemptID,
      method: 'device',
      status: 'pending',
      url: `${CODEX_AUTH_BASE}/codex/device`,
      userCode: dev.user_code,
      instructions: `Enter code ${dev.user_code} at ${CODEX_AUTH_BASE}/codex/device`,
      expiresAt,
      message: null,
      result: null,
    };
    oauthAttempts.set(attemptID, attempt);

    const intervalMs = Math.max(Number.parseInt(dev.interval, 10) || 5, 2) * 1000;
    (async () => {
      while (Date.now() < expiresAt && attempt.status === 'pending') {
        await new Promise((r) => setTimeout(r, intervalMs));
        try {
          const poll = await fetchImpl(`${CODEX_AUTH_BASE}/api/accounts/deviceauth/token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              device_auth_id: dev.device_auth_id,
              user_code: dev.user_code,
            }),
          });
          if (poll.ok) {
            const codeData = await poll.json();
            const tokRes = await fetchImpl(`${CODEX_AUTH_BASE}/oauth/token`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
              body: new URLSearchParams({
                grant_type: 'authorization_code',
                code: codeData.authorization_code,
                redirect_uri: `${CODEX_AUTH_BASE}/deviceauth/callback`,
                client_id: CODEX_CLIENT_ID,
                code_verifier: codeData.code_verifier,
              }).toString(),
            });
            if (!tokRes.ok) {
              attempt.status = 'failed';
              attempt.message = `Token exchange failed (${tokRes.status}).`;
              return;
            }
            const tj = await tokRes.json();
            const summary = extractClaimsSummary({
              accessToken: tj.access_token,
              idToken: tj.id_token,
            });
            const cred = {
              source: 'device-code',
              accessToken: tj.access_token,
              refreshToken: tj.refresh_token,
              idToken: tj.id_token || null,
              accountID: summary.accountID,
              email: summary.email,
              planType: summary.planType,
              expiresAtMs: Date.now() + (Number(tj.expires_in) || 3600) * 1000,
              updatedAt: new Date().toISOString(),
            };
            await saveStoredCodexCredentials(cred, paths);
            attempt.status = 'complete';
            attempt.result = { email: cred.email, accountID: cred.accountID, planType: cred.planType };
            return;
          }
          if (poll.status !== 403 && poll.status !== 404) {
            attempt.status = 'failed';
            attempt.message = `Device auth failed (${poll.status}).`;
            return;
          }
        } catch {
          // Retry next interval.
        }
      }
      if (attempt.status === 'pending') {
        attempt.status = 'expired';
        attempt.message = 'Device authorization expired.';
      }
    })();

    return attempt;
  }

  // Browser PKCE OAuth flow
  const { verifier, challenge } = generatePkcePair();
  const stateToken = crypto.randomBytes(24).toString('base64url');
  let serverRef = null;
  let redirectUri = '';

  const { server, port } = await bindCallbackServer([1455, 1457, 0], async (req, res) => {
    const parsed = new URL(req.url ?? '/', 'http://localhost');
    if (parsed.pathname !== '/auth/callback') {
      res.writeHead(404).end('Not found');
      return;
    }
    const errDesc = parsed.searchParams.get('error_description') || parsed.searchParams.get('error');
    const code = parsed.searchParams.get('code');
    const retState = parsed.searchParams.get('state');
    const attempt = oauthAttempts.get(attemptID);

    if (errDesc || !code || retState !== stateToken) {
      const msg = errDesc || (code ? 'Invalid OAuth state.' : 'Missing authorization code.');
      if (attempt) {
        attempt.status = 'failed';
        attempt.message = msg;
      }
      res.writeHead(400, { 'Content-Type': 'text/html' }).end(buildCallbackHtml('Codex Sign-In Failed', msg, false));
      serverRef?.close();
      return;
    }

    try {
      const tokRes = await fetchImpl(`${CODEX_AUTH_BASE}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
          client_id: CODEX_CLIENT_ID,
          code_verifier: verifier,
        }).toString(),
      });
      if (!tokRes.ok) {
        throw new Error(`Token exchange failed (${tokRes.status})`);
      }
      const tj = await tokRes.json();
      const summary = extractClaimsSummary({
        accessToken: tj.access_token,
        idToken: tj.id_token,
      });
      const cred = {
        source: 'browser-oauth',
        accessToken: tj.access_token,
        refreshToken: tj.refresh_token,
        idToken: tj.id_token || null,
        accountID: summary.accountID,
        email: summary.email,
        planType: summary.planType,
        expiresAtMs: Date.now() + (Number(tj.expires_in) || 3600) * 1000,
        updatedAt: new Date().toISOString(),
      };
      await saveStoredCodexCredentials(cred, paths);
      if (attempt) {
        attempt.status = 'complete';
        attempt.result = { email: cred.email, accountID: cred.accountID, planType: cred.planType };
      }
      res
        .writeHead(200, { 'Content-Type': 'text/html' })
        .end(buildCallbackHtml('ChatGPT Codex Connected', `Signed in as ${cred.email || 'ChatGPT user'}.`, true));
    } catch (err) {
      if (attempt) {
        attempt.status = 'failed';
        attempt.message = err.message;
      }
      res
        .writeHead(500, { 'Content-Type': 'text/html' })
        .end(buildCallbackHtml('Codex Sign-In Error', err.message, false));
    } finally {
      serverRef?.close();
    }
  });

  serverRef = server;
  redirectUri = `http://localhost:${port}/auth/callback`;
  setTimeout(() => {
    const a = oauthAttempts.get(attemptID);
    if (a && a.status === 'pending') {
      a.status = 'expired';
      a.message = 'OAuth sign-in timed out.';
    }
    server.close();
  }, 10 * 60 * 1000).unref();

  const authUrl = new URL(`${CODEX_AUTH_BASE}/oauth/authorize`);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('client_id', CODEX_CLIENT_ID);
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('scope', 'openid profile email offline_access');
  authUrl.searchParams.set('code_challenge', challenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('id_token_add_organizations', 'true');
  authUrl.searchParams.set('codex_cli_simplified_flow', 'true');
  authUrl.searchParams.set('state', stateToken);
  authUrl.searchParams.set('originator', 'codex_cli_rs');

  const attempt = {
    attemptID,
    method: 'browser',
    status: 'pending',
    url: authUrl.toString(),
    instructions: 'Complete ChatGPT sign-in in your browser. This window will update automatically.',
    expiresAt,
    message: null,
    result: null,
  };
  oauthAttempts.set(attemptID, attempt);
  return attempt;
}

export function getStandaloneCodexOAuthAttempt(attemptID) {
  const attempt = oauthAttempts.get(attemptID);
  if (!attempt) {
    return { status: 'expired', message: 'OAuth session not found or expired.' };
  }
  if (attempt.status === 'pending' && Date.now() > attempt.expiresAt) {
    attempt.status = 'expired';
    attempt.message = 'OAuth session expired.';
  }
  return {
    attemptID: attempt.attemptID,
    method: attempt.method,
    status: attempt.status,
    message: attempt.message,
    result: attempt.result,
  };
}

export async function getStandaloneCodexStatus({
  storeState = null,
  paths,
  bridgeRunning = false,
  bridgePort = CODEX_DEFAULT_BRIDGE_PORT,
} = {}) {
  const [stored, cliSession, cache] = await Promise.all([
    readStoredCodexCredentials(paths),
    readLocalCodexCliSession(paths),
    readLocalCodexCacheMeta(paths),
  ]);

  const codexProvider = storeState?.providers?.[CODEX_PROVIDER_ID] ?? null;

  return {
    connected: Boolean(stored?.accessToken),
    providerConfigured: Boolean(codexProvider),
    providerModelCount: codexProvider ? Object.keys(codexProvider.models ?? {}).length : 0,
    account: stored
      ? {
          source: stored.source || 'oauth',
          email: stored.email || null,
          accountID: stored.accountID || null,
          planType: stored.planType || null,
          expiresAtMs: stored.expiresAtMs ?? null,
          updatedAt: stored.updatedAt ?? null,
        }
      : null,
    cliSession,
    localModelsCount: cache.models.length,
    listedLocalModelsCount: cache.models.filter((m) => m.visibility === 'list').length,
    bridge: {
      running: Boolean(bridgeRunning),
      port: bridgePort,
      baseURL: `http://${CODEX_DEFAULT_BRIDGE_HOST}:${bridgePort}/v1`,
    },
  };
}

export async function importCodexToOpenCodeAuth(
  stored,
  { importCredentialsImpl = importOpenCodeAuthCredentials } = {}
) {
  if (!stored?.accessToken || !importCredentialsImpl) {
    return { imported: false };
  }
  const credID = buildCodexCredentialId(stored.email, stored.accountID);
  const label = stored.email || 'ChatGPT Codex';
  await importCredentialsImpl([
    {
      id: credID,
      integrationID: CODEX_PROVIDER_ID,
      label,
      active: true,
      value: {
        type: 'oauth',
        methodID: CODEX_OAUTH_METHOD_ID,
        access: stored.accessToken,
        refresh: stored.refreshToken || '',
        expires: Number.isFinite(stored.expiresAtMs) ? stored.expiresAtMs : Date.now() + 3600 * 1000,
        metadata: {
          ...(stored.email ? { email: stored.email } : {}),
          ...(stored.accountID ? { accountID: stored.accountID } : {}),
          ...(stored.planType ? { planType: stored.planType } : {}),
        },
      },
    },
  ]);
  return { imported: true, credID, label };
}

export async function syncCodexStandaloneProvider({
  store,
  bridgePort = CODEX_DEFAULT_BRIDGE_PORT,
  includeHiddenCodexCache = false,
  paths,
  fetchImpl = globalThis.fetch,
  importCredentialsImpl,
  skipOpenCodePlugin = false,
} = {}) {
  let stored = await readStoredCodexCredentials(paths);
  if (stored && typeof includeHiddenCodexCache === 'boolean') {
    const updated = { ...stored, includeHiddenCodexCache, updatedAt: new Date().toISOString() };
    await saveStoredCodexCredentials(updated, paths).catch(() => {});
    stored = updated;
  }

  let pluginInfo = null;
  if (!skipOpenCodePlugin) {
    pluginInfo = await ensureCodexOpenCodePlugin({
      bridgeHost: CODEX_DEFAULT_BRIDGE_HOST,
      bridgePort,
      paths,
    }).catch(() => null);
  }

  if (stored && importCredentialsImpl !== false) {
    await importCodexToOpenCodeAuth(stored, {
      importCredentialsImpl: importCredentialsImpl ?? importOpenCodeAuthCredentials,
    }).catch(() => null);
  }

  const remoteModels = await fetchCodexCatalogModels({ paths, fetchImpl });
  const selected = remoteModels.filter((m) => includeHiddenCodexCache || m.visibility === 'list');
  const toInstall = (selected.length > 0 ? selected : remoteModels).map((m) => ({
    alias: m.alias,
    name: m.name,
    modelID: m.modelID,
    contextLimit: m.contextLimit,
    outputLimit: m.outputLimit,
    tools: true,
    reasoning: m.reasoning,
    meta: {
      pricingTier: 'free',
      priceSummary: 'Free (Codex)',
      costInput: 0,
      costOutput: 0,
      natures: m.natures,
    },
  }));

  const res = await store.upsertProvider({
    id: CODEX_PROVIDER_ID,
    name: CODEX_DEFAULT_NAME,
    baseURL: `http://${CODEX_DEFAULT_BRIDGE_HOST}:${bridgePort}/v1`,
    packageName: '@opencode/ai/providers/openai-compatible',
    authMode: 'none',
    models: toInstall,
  });

  // Enable all synced Codex models cleanly (even if global rule was Free Only, Codex models are free)
  await store.setModelsVisibility({
    providerId: CODEX_PROVIDER_ID,
    scope: 'free-only',
    enabled: true,
    persistRule: true,
  });

  return {
    ...res,
    providerId: CODEX_PROVIDER_ID,
    count: toInstall.length,
    models: toInstall.map((m) => m.alias),
    pluginPath: pluginInfo?.pluginPath ?? resolveCodexPluginFilePath(paths),
  };
}

export async function disconnectCodexStandaloneProvider({
  store,
  paths,
  removeAuthImpl,
  removePlugin = true,
} = {}) {
  await clearStoredCodexCredentials(paths);
  if (removePlugin) {
    await removeCodexOpenCodePlugin(paths).catch(() => {});
  }
  if (removeAuthImpl !== false) {
    await (removeAuthImpl ?? (() => removeOpenCodeAuth(CODEX_PROVIDER_ID)))().catch(() => {});
  }
  const st = await store.loadState();
  let removedProvider = false;
  let backup = null;
  if (st.providers?.[CODEX_PROVIDER_ID]) {
    const rem = await store.removeProvider(CODEX_PROVIDER_ID);
    backup = rem.backup ?? null;
    removedProvider = true;
  }
  return { ok: true, removedProvider, backup };
}
