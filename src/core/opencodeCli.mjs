import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { resolveOpenCodePaths } from './paths.mjs';

const execFileAsync = promisify(execFile);

function parseSemverTuple(rawVersion) {
  const match = String(rawVersion ?? '').trim().match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) return [0, 0, 0];
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareSemver(a, b) {
  const pa = parseSemverTuple(a);
  const pb = parseSemverTuple(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

async function readBinaryVersionHint(binPath, kind) {
  try {
    if (kind === 'desktop' || kind === 'rune') {
      const versionFile = path.join(path.dirname(binPath), 'opencode-cli.version');
      const fromFile = await fs.readFile(versionFile, 'utf8').catch(() => '');
      if (fromFile.trim()) return fromFile.trim();
      const parentMatch = path.basename(path.dirname(binPath)).match(/(\d+\.\d+\.\d+)/);
      return parentMatch ? parentMatch[1] : '';
    }
    if (kind === 'npm') {
      const pkgFile = path.resolve(path.dirname(binPath), '..', 'package.json');
      const pkg = JSON.parse(await fs.readFile(pkgFile, 'utf8'));
      return String(pkg?.version ?? '').trim();
    }
  } catch {
    // Missing or unreadable version hint falls back cleanly.
  }
  return '';
}

async function findStagedRuneCliBinaries({
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
} = {}) {
  const roots = [];
  if (platform === 'win32') {
    const appData = env?.APPDATA?.trim() || path.join(homeDir, 'AppData', 'Roaming');
    roots.push(path.join(appData, 'rune-opencode.stable', 'cli'));
  } else if (platform === 'darwin') {
    roots.push(path.join(homeDir, 'Library', 'Application Support', 'rune-opencode.stable', 'cli'));
  } else {
    const xdgData = env?.XDG_DATA_HOME?.trim() || path.join(homeDir, '.local', 'share');
    roots.push(path.join(xdgData, 'rune-opencode.stable', 'cli'));
  }

  const exeName = platform === 'win32' ? 'opencode-cli.exe' : 'opencode-cli';
  const found = [];

  for (const cliRoot of roots) {
    let entries;
    try {
      entries = await fs.readdir(cliRoot, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const candidate = path.join(cliRoot, entry.name, exeName);
      try {
        await fs.access(candidate);
        const version = await readBinaryVersionHint(candidate, 'rune');
        found.push({ kind: 'rune', cmd: candidate, version });
      } catch {
        // Folder does not contain an executable CLI binary.
      }
    }
  }

  return found;
}

export async function resolveOpenCodeBinary({
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
} = {}) {
  const envBin = env?.OPENCODE_BIN?.trim();
  if (envBin) {
    try {
      await fs.access(envBin);
      return { cmd: envBin, prefixArgs: [], source: 'env' };
    } catch {
      // Fall back to standard locations below.
    }
  }

  const stagedRune = await findStagedRuneCliBinaries({ env, platform, homeDir });
  const kindRank = { rune: 3, desktop: 2, posix: 2, npm: 1 };

  if (platform === 'win32') {
    const localAppData = env?.LOCALAPPDATA?.trim() || path.join(homeDir, 'AppData', 'Local');
    const appData = env?.APPDATA?.trim() || path.join(homeDir, 'AppData', 'Roaming');
    const desktopCli = path.join(localAppData, 'Programs', 'ai.opencode.desktop', 'opencode-cli.exe');
    const npmCli = path.join(appData, 'npm', 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe');

    const available = [...stagedRune];
    for (const [kind, candidate] of [
      ['desktop', desktopCli],
      ['npm', npmCli],
    ]) {
      try {
        await fs.access(candidate);
        const version = await readBinaryVersionHint(candidate, kind);
        available.push({ kind, cmd: candidate, version });
      } catch {
        // Candidate not installed.
      }
    }

    if (available.length > 0) {
      available.sort((a, b) => {
        const diff = compareSemver(b.version, a.version);
        if (diff !== 0) return diff;
        return (kindRank[b.kind] ?? 0) - (kindRank[a.kind] ?? 0);
      });
      return {
        cmd: available[0].cmd,
        prefixArgs: [],
        source: available[0].kind,
        version: available[0].version,
      };
    }

    return { cmd: 'cmd.exe', prefixArgs: ['/c', 'opencode'], source: 'path' };
  }

  const posixCandidates = [
    ['desktop', '/Applications/OpenCode.app/Contents/MacOS/opencode-cli'],
    ['desktop', path.join(homeDir, 'Applications', 'OpenCode.app', 'Contents', 'MacOS', 'opencode-cli')],
    ['desktop', '/opt/OpenCode/opencode-cli'],
    ['posix', path.join(homeDir, '.opencode', 'bin', 'opencode')],
    ['posix', path.join(homeDir, '.local', 'bin', 'opencode')],
    ['posix', path.join(homeDir, '.npm-global', 'bin', 'opencode')],
    ['posix', '/opt/homebrew/bin/opencode'],
    ['posix', '/usr/local/bin/opencode'],
    ['posix', '/usr/bin/opencode'],
    ['npm', '/opt/homebrew/lib/node_modules/@opencode/cli/bin/opencode'],
    ['npm', '/usr/local/lib/node_modules/@opencode/cli/bin/opencode'],
    ['npm', '/usr/lib/node_modules/@opencode/cli/bin/opencode'],
  ];
  const posixAvailable = [...stagedRune];
  for (const [kind, candidate] of posixCandidates) {
    try {
      await fs.access(candidate);
      const version = await readBinaryVersionHint(candidate, kind);
      posixAvailable.push({ kind, cmd: candidate, version });
    } catch {
      // Continue searching standard POSIX locations.
    }
  }

  if (posixAvailable.length > 0) {
    posixAvailable.sort((a, b) => {
      const diff = compareSemver(b.version, a.version);
      if (diff !== 0) return diff;
      return (kindRank[b.kind] ?? 0) - (kindRank[a.kind] ?? 0);
    });
    return {
      cmd: posixAvailable[0].cmd,
      prefixArgs: [],
      source: posixAvailable[0].kind,
      version: posixAvailable[0].version,
    };
  }

  return { cmd: 'opencode', prefixArgs: [], source: 'path' };
}

async function runOpenCode(args, { timeoutMs = 15000, stdinText = null } = {}) {
  const { cmd, prefixArgs } = await resolveOpenCodeBinary();
  if (stdinText !== null) {
    return new Promise((resolve) => {
      const child = spawn(cmd, [...prefixArgs, ...args], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill();
        resolve({ ok: false, stdout, stderr, error: `Timed out after ${timeoutMs}ms` });
      }, timeoutMs);

      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
      });
      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok: false, stdout, stderr, error: err.message });
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          ok: code === 0,
          stdout,
          stderr,
          error: code === 0 ? null : `Exited with code ${code}`,
        });
      });

      child.stdin.end(stdinText, 'utf8');
    });
  }

  try {
    const { stdout, stderr } = await execFileAsync(cmd, [...prefixArgs, ...args], {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    });
    return { ok: true, stdout: stdout ?? '', stderr: stderr ?? '', error: null };
  } catch (err) {
    return {
      ok: false,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? '',
      error: err.message,
    };
  }
}

export async function validateOpenCodeConfig() {
  let res = await runOpenCode(['debug', 'config', '--standalone']);
  if (!res.ok) {
    const msg = `${res.stderr || ''}\n${res.error || ''}`;
    if (/unknown.*standalone|unrecognized.*standalone|unknown option/i.test(msg)) {
      res = await runOpenCode(['debug', 'config']);
    }
  }
  if (!res.ok) {
    return {
      ok: false,
      documentCount: 0,
      error: (res.stderr || res.error || 'opencode debug config failed').trim(),
    };
  }

  try {
    const docs = JSON.parse(res.stdout);
    return {
      ok: Array.isArray(docs),
      documentCount: Array.isArray(docs) ? docs.length : 0,
      error: null,
    };
  } catch (err) {
    return {
      ok: false,
      documentCount: 0,
      error: `Invalid debug config JSON output: ${err.message}`,
    };
  }
}

export async function listOpenCodeCatalogModels({ timeoutMs = 15000 } = {}) {
  let res = await runOpenCode(['models', '--standalone'], { timeoutMs });
  if (!res.ok) {
    const msg = `${res.stderr || ''}\n${res.error || ''}`;
    if (/unknown.*standalone|unrecognized.*standalone|unknown option/i.test(msg)) {
      res = await runOpenCode(['models'], { timeoutMs });
    }
  }
  if (!res.ok) {
    return {
      ok: false,
      byProvider: null,
      error: (res.stderr || res.error || 'opencode models failed').trim(),
    };
  }
  const byProvider = {};
  for (const rawLine of String(res.stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /\s/.test(line) || !line.includes('/')) continue;
    const slashIdx = line.indexOf('/');
    const providerId = line.slice(0, slashIdx).trim();
    const modelId = line.slice(slashIdx + 1).trim();
    if (!providerId || !modelId) continue;
    byProvider[providerId] = byProvider[providerId] ?? [];
    byProvider[providerId].push(modelId);
  }
  return { ok: true, byProvider, error: null };
}

export async function hasActiveOpenCodeSessions({
  dbPath = null,
  pathOverrides = {},
  maxBusyAgeMs = 20 * 60 * 1000,
  nowMs = Date.now(),
} = {}) {
  const targetDb =
    dbPath || path.join(resolveOpenCodePaths(pathOverrides).dataDir, 'opencode.db');
  try {
    await fs.access(targetDb);
  } catch {
    return false;
  }

  let db = null;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(targetDb, { readOnly: true, timeout: 500 });
    const cutoff = nowMs - maxBusyAgeMs;
    const row = db
      .prepare(
        `SELECT COUNT(*) AS busy FROM session_v2
         WHERE COALESCE(time_busy, 0) > COALESCE(time_idle, 0)
           AND COALESCE(time_busy, 0) > ?`
      )
      .get(cutoff);
    return Number(row?.busy ?? 0) > 0;
  } catch {
    return false;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors on read-only DB handle.
    }
  }
}

export async function reloadOpenCodeConfig() {
  const res = await runOpenCode(['reload']);
  const combined = `${res.stdout || ''}\n${res.stderr || ''}\n${res.error || ''}`.trim();
  const versionMismatch = /version mismatch/i.test(combined);
  const serverOffline = /ECONNREFUSED|not running|no running|connect.*refused|cannot connect/i.test(
    combined
  );
  return {
    ok: res.ok,
    output: (res.stdout || res.stderr || '').trim(),
    error: res.ok ? null : (res.stderr || res.error || 'opencode reload failed').trim(),
    versionMismatch,
    serverOffline,
  };
}

export async function exportOpenCodeAuth() {
  const res = await runOpenCode(['auth', 'export'], { timeoutMs: 20000 });
  if (!res.ok) {
    throw new Error((res.stderr || res.error || 'opencode auth export failed').trim());
  }
  const parsed = JSON.parse(res.stdout || '[]');
  return Array.isArray(parsed) ? parsed : [];
}

export async function setOpenCodeApiKey({ integrationID, key, label = 'API key' }) {
  const existing = await exportOpenCodeAuth().catch(() => []);
  const matchingKeyCred = existing.find(
    (c) => c.integrationID === integrationID && c.value?.type === 'key'
  );
  const safeIdPart = String(integrationID).replace(/[^a-z0-9_]/gi, '_');
  const credId = matchingKeyCred?.id ?? `cred_${safeIdPart}_api_key`;

  const payload = JSON.stringify([
    {
      id: credId,
      integrationID,
      label,
      active: true,
      value: {
        type: 'key',
        key,
      },
    },
  ]);

  const res = await runOpenCode(['auth', 'import'], {
    timeoutMs: 20000,
    stdinText: payload,
  });
  if (!res.ok) {
    throw new Error((res.stderr || res.error || 'opencode auth import failed').trim());
  }
  return { id: credId, integrationID, label };
}

export async function importOpenCodeAuthCredentials(credentials) {
  const payload = JSON.stringify(Array.isArray(credentials) ? credentials : [credentials]);
  const res = await runOpenCode(['auth', 'import'], {
    timeoutMs: 20000,
    stdinText: payload,
  });
  if (!res.ok) {
    throw new Error((res.stderr || res.error || 'opencode auth import failed').trim());
  }
  return { ok: true, count: Array.isArray(credentials) ? credentials.length : 1 };
}

export async function switchOpenCodeAuthCredential(integrationID, credentialID) {
  const res = await runOpenCode(['auth', 'switch', integrationID, credentialID], {
    timeoutMs: 20000,
  });
  if (!res.ok) {
    throw new Error((res.stderr || res.error || 'opencode auth switch failed').trim());
  }
  return { ok: true, integrationID, credentialID };
}

export async function removeOpenCodeCredential(integrationID, credentialID) {
  const res = await runOpenCode(['auth', 'logout', integrationID, credentialID], {
    timeoutMs: 20000,
  });
  if (!res.ok) {
    throw new Error((res.stderr || res.error || 'opencode auth logout failed').trim());
  }
  return { ok: true, integrationID, credentialID };
}

export async function callOpenCodeApi(method, apiPath, body = null, { timeoutMs = 20000 } = {}) {
  const args = ['api', String(method || 'GET').toUpperCase(), apiPath];
  if (body !== null && body !== undefined) {
    args.push('-d', JSON.stringify(body));
  }
  const res = await runOpenCode(args, { timeoutMs });
  const rawOut = (res.stdout || '').trim();
  const combined = `${rawOut}\n${res.stderr || ''}\n${res.error || ''}`.trim();
  const serverOffline = /ECONNREFUSED|not running|no running|connect.*refused|cannot connect/i.test(
    combined
  );
  if (!res.ok) {
    return {
      ok: false,
      data: null,
      serverOffline,
      error: (res.stderr || res.error || rawOut || `opencode api ${method} ${apiPath} failed`).trim(),
    };
  }
  if (!rawOut) {
    return { ok: true, data: null, serverOffline: false, error: null };
  }
  try {
    const parsed = JSON.parse(rawOut);
    return { ok: true, data: parsed?.data ?? parsed, serverOffline: false, error: null };
  } catch {
    return { ok: true, data: rawOut, serverOffline: false, error: null };
  }
}

export async function removeOpenCodeAuth(integrationID) {
  const existing = await exportOpenCodeAuth().catch(() => []);
  const matches = existing.filter((c) => c.integrationID === integrationID);
  if (matches.length === 0) return { removed: 0 };

  let removed = 0;
  for (const cred of matches) {
    const res = await runOpenCode(['auth', 'logout', integrationID, cred.id], {
      timeoutMs: 20000,
    });
    if (res.ok) removed++;
  }
  return { removed };
}

export function createLiveAuthBridge() {
  return {
    listAuth: exportOpenCodeAuth,
    setApiKey: setOpenCodeApiKey,
    importAuth: importOpenCodeAuthCredentials,
    switchAuth: switchOpenCodeAuthCredential,
    removeCredential: removeOpenCodeCredential,
    removeAuth: removeOpenCodeAuth,
  };
}
