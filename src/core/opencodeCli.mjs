import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

async function resolveOpenCodeBinary() {
  const envBin = process.env.OPENCODE_BIN?.trim();
  if (envBin) {
    try {
      await fs.access(envBin);
      return { cmd: envBin, prefixArgs: [] };
    } catch {
      // Fall back to standard locations below.
    }
  }

  if (process.platform === 'win32') {
    const appData = process.env.APPDATA ?? '';
    const candidate = path.join(appData, 'npm', 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe');
    try {
      await fs.access(candidate);
      return { cmd: candidate, prefixArgs: [] };
    } catch {
      return { cmd: 'cmd.exe', prefixArgs: ['/c', 'opencode'] };
    }
  }

  const homeDir = os.homedir();
  const posixCandidates = [
    path.join(homeDir, '.opencode', 'bin', 'opencode'),
    path.join(homeDir, '.local', 'bin', 'opencode'),
    path.join(homeDir, '.npm-global', 'bin', 'opencode'),
    '/usr/local/bin/opencode',
    '/usr/bin/opencode',
  ];
  for (const candidate of posixCandidates) {
    try {
      await fs.access(candidate);
      return { cmd: candidate, prefixArgs: [] };
    } catch {
      // Continue searching standard POSIX locations.
    }
  }

  return { cmd: 'opencode', prefixArgs: [] };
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
  const res = await runOpenCode(['debug', 'config']);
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

export async function reloadOpenCodeConfig() {
  const res = await runOpenCode(['reload']);
  return {
    ok: res.ok,
    output: (res.stdout || res.stderr || '').trim(),
    error: res.ok ? null : (res.stderr || res.error || 'opencode reload failed').trim(),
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
    removeAuth: removeOpenCodeAuth,
  };
}
