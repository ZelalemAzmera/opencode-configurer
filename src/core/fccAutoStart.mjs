import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const FCC_SHIM_MARKER = 'oc-cfg-fcc-autostart';
export const OPENCODE_CLI_TARGET_MARKER = 'oc-cfg-cli-target';
export const DEFAULT_FCC_HOST = '127.0.0.1';
export const DEFAULT_FCC_PORT = 8082;

const LOOPBACK_BIND_ALL = new Set(['0.0.0.0', '::', '[::]', '']);
const VALID_PORT_MIN = 1;
const VALID_PORT_MAX = 65535;
const START_DEBOUNCE_MS = 6000;

function stripQuotes(val) {
  const s = String(val ?? '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

/**
 * Parse ~/.fcc/.env (if present) for HOST and PORT and normalize bind-all
 * addresses (0.0.0.0 / ::) to 127.0.0.1 for local probing.
 */
export async function resolveFccEndpoint({
  homeDir = os.homedir(),
  env = process.env,
  envFilePath,
} = {}) {
  const targetEnvFile = envFilePath ?? path.join(homeDir, '.fcc', '.env');
  let rawHost = env?.HOST?.trim() || '';
  let rawPort = env?.PORT?.trim() || '';

  try {
    const content = await fs.readFile(targetEnvFile, 'utf8');
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      const val = stripQuotes(trimmed.slice(eq + 1));
      if (key === 'HOST' && !rawHost) rawHost = val;
      if (key === 'PORT' && !rawPort) rawPort = val;
    }
  } catch {
    // Missing or unreadable ~/.fcc/.env falls back to defaults.
  }

  const parsedPort = Number.parseInt(rawPort, 10);
  const port =
    Number.isInteger(parsedPort) && parsedPort >= VALID_PORT_MIN && parsedPort <= VALID_PORT_MAX
      ? parsedPort
      : DEFAULT_FCC_PORT;
  const host = LOOPBACK_BIND_ALL.has(rawHost) ? DEFAULT_FCC_HOST : rawHost;
  return { host, port };
}

/**
 * Fast localhost TCP connect probe to test whether FCC is already listening.
 */
export function isTcpPortOpen(host, port, timeoutMs = 250) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    const socket = net.createConnection({ host, port });
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

async function isExecutableFile(filePath) {
  if (!filePath) return false;
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

/**
 * Locate the installed `fcc-server` binary across uv tool bins and PATH.
 */
export async function resolveFccServerExecutable({
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir(),
} = {}) {
  const override = env?.FCC_SERVER_BIN?.trim();
  if (override && (await isExecutableFile(override))) {
    return override;
  }

  const binNames = platform === 'win32' ? ['fcc-server.exe', 'fcc-server'] : ['fcc-server'];
  const dirs = [];
  if (env?.UV_TOOL_BIN_DIR?.trim()) dirs.push(env.UV_TOOL_BIN_DIR.trim());
  if (env?.XDG_BIN_HOME?.trim()) dirs.push(env.XDG_BIN_HOME.trim());
  dirs.push(path.join(homeDir, '.local', 'bin'));
  if (platform !== 'win32') {
    dirs.push('/usr/local/bin', '/opt/homebrew/bin');
  }
  const pathEntries = (env?.PATH || env?.Path || '').split(path.delimiter).filter(Boolean);
  dirs.push(...pathEntries);

  const seen = new Set();
  for (const dir of dirs) {
    const normDir = path.resolve(dir);
    if (seen.has(normDir)) continue;
    seen.add(normDir);
    for (const name of binNames) {
      const candidate = path.join(normDir, name);
      if (await isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

async function tryAcquireDebounceLock(lockPath) {
  try {
    const stat = await fs.stat(lockPath);
    if (Date.now() - stat.mtimeMs < START_DEBOUNCE_MS) {
      return false;
    }
    await fs.rm(lockPath, { force: true }).catch(() => {});
  } catch {
    // No active debounce file.
  }

  try {
    await fs.mkdir(path.dirname(lockPath), { recursive: true });
    const handle = await fs.open(lockPath, 'wx');
    await handle.writeFile(String(process.pid)).catch(() => {});
    await handle.close();
    return true;
  } catch {
    return false;
  }
}

/**
 * Ensure Free Claude Code (`fcc-server`) is listening locally.
 * Starts `fcc-server --auto-started` detached and hidden if not already up.
 */
export async function ensureFccServerRunning({
  waitReadyMs = 0,
  probeTimeoutMs = 250,
  pollIntervalMs = 100,
  homeDir = os.homedir(),
  env = process.env,
  platform = process.platform,
  spawnImpl = spawn,
  probeImpl = isTcpPortOpen,
} = {}) {
  try {
    const { host, port } = await resolveFccEndpoint({ homeDir, env });
    if (await probeImpl(host, port, probeTimeoutMs)) {
      return { ok: true, alreadyRunning: true, started: false, ready: true, host, port };
    }

    const executable = await resolveFccServerExecutable({ platform, env, homeDir });
    if (!executable) {
      return { ok: false, alreadyRunning: false, started: false, ready: false, reason: 'not-installed', host, port };
    }

    const lockPath = path.join(homeDir, '.fcc', '.oc-autostart.lock');
    const acquired = await tryAcquireDebounceLock(lockPath);
    let spawned = false;
    if (acquired) {
      const child = spawnImpl(executable, ['--auto-started'], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child?.unref?.();
      spawned = true;
    }

    let ready = false;
    if (waitReadyMs > 0) {
      const deadline = Date.now() + waitReadyMs;
      while (Date.now() < deadline) {
        if (await probeImpl(host, port, probeTimeoutMs)) {
          ready = true;
          break;
        }
        await new Promise((r) => setTimeout(r, pollIntervalMs));
      }
    }

    if (acquired && ready) {
      await fs.rm(lockPath, { force: true }).catch(() => {});
    }

    return {
      ok: ready || waitReadyMs === 0,
      alreadyRunning: false,
      started: spawned,
      ready,
      executable,
      host,
      port,
    };
  } catch (err) {
    return {
      ok: false,
      alreadyRunning: false,
      started: false,
      ready: false,
      reason: err?.message || 'unknown-error',
    };
  }
}

function escapeSingleQuoted(value) {
  return String(value).replace(/'/g, "''");
}

function escapeDoubleQuoted(value) {
  return String(value).replace(/"/g, '\\"');
}

/**
 * Insert or strip the FCC auto-start hook & Desktop-aligned CLI delegation
 * inside a CLI shim script (`.cmd`, `.ps1`, or POSIX sh).
 */
export function transformShimContent(
  content,
  kind,
  ensureScriptPath,
  { enable = true, preferDesktopCli = true } = {}
) {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content.split(/\r?\n/);
  const filtered = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].includes(FCC_SHIM_MARKER)) {
      i += 1; // Skip paired hook invocation line immediately following marker.
      continue;
    }
    if (lines[i].includes(OPENCODE_CLI_TARGET_MARKER)) {
      if (lines[i].includes('start')) {
        while (i < lines.length && !lines[i].includes(`${OPENCODE_CLI_TARGET_MARKER}:end`)) {
          i += 1;
        }
        continue;
      }
    }
    filtered.push(lines[i]);
  }

  // Restore original @opencode/cli exec target while preserving spacing/args.
  const restoreFallbackExec = (line) => {
    if (kind === 'cmd' && /"%OC_CLI_TARGET%"/.test(line)) {
      return line.replace(/"%OC_CLI_TARGET%"/, '"%dp0%\\node_modules\\@opencode\\cli\\bin\\opencode.exe"');
    }
    if (kind === 'ps1' && /& \$ocCliTarget\b/.test(line)) {
      return line.replace(/& \$ocCliTarget\b/, '& "$basedir/node_modules/@opencode/cli/bin/opencode.exe"');
    }
    if (kind === 'sh' && /exec "\$OC_CLI_POSIX_TARGET"/.test(line)) {
      return line.replace(/"\$OC_CLI_POSIX_TARGET"/, '"$basedir/node_modules/@opencode/cli/bin/opencode"');
    }
    if (kind === 'sh' && /exec "\$OC_CLI_TARGET"/.test(line)) {
      return line.replace(/"\$OC_CLI_TARGET"/, '"$basedir/node_modules/@opencode/cli/bin/opencode.exe"');
    }
    return line;
  };
  const cleanLines = filtered.map(restoreFallbackExec);

  if (!enable) {
    return cleanLines.join(eol);
  }

  if (kind === 'cmd') {
    const winPath = path.resolve(ensureScriptPath);
    const hookLines = [
      `REM ${FCC_SHIM_MARKER}`,
      `if exist "${winPath}" node "${winPath}" >nul 2>&1`,
    ];
    const execIdx = cleanLines.findIndex((l) => /opencode\.exe/i.test(l) || /opencode\.mjs/i.test(l));
    const isNpmCmdExec =
      execIdx >= 0 && /node_modules\\@opencode\\cli\\bin\\opencode\.exe/i.test(cleanLines[execIdx]);
    if (preferDesktopCli && isNpmCmdExec) {
      hookLines.push(
        `REM ${OPENCODE_CLI_TARGET_MARKER}:start`,
        'SET "OC_CLI_TARGET=%dp0%\\node_modules\\@opencode\\cli\\bin\\opencode.exe"',
        'if exist "%LOCALAPPDATA%\\Programs\\ai.opencode.desktop\\opencode-cli.exe" SET "OC_CLI_TARGET=%LOCALAPPDATA%\\Programs\\ai.opencode.desktop\\opencode-cli.exe"',
        'for /f "delims=" %%D in (\'dir /b /ad /o-n "%APPDATA%\\rune-opencode.stable\\cli" 2^>nul\') do if exist "%APPDATA%\\rune-opencode.stable\\cli\\%%D\\opencode-cli.exe" (SET "OC_CLI_TARGET=%APPDATA%\\rune-opencode.stable\\cli\\%%D\\opencode-cli.exe" & goto :oc_cli_found)',
        ':oc_cli_found',
        `REM ${OPENCODE_CLI_TARGET_MARKER}:end`
      );
      cleanLines[execIdx] = cleanLines[execIdx].replace(
        /"[^"]*node_modules\\@opencode\\cli\\bin\\opencode\.exe"/i,
        '"%OC_CLI_TARGET%"'
      );
    }
    const insertAt = execIdx >= 0 ? execIdx : cleanLines.length;
    cleanLines.splice(insertAt, 0, ...hookLines);
    return cleanLines.join(eol);
  }

  if (kind === 'ps1') {
    const psPath = escapeSingleQuoted(path.resolve(ensureScriptPath));
    const hookLines = [
      `# ${FCC_SHIM_MARKER}`,
      `if (Test-Path -LiteralPath '${psPath}') { try { $null = & node '${psPath}' 2>$null } catch {} }`,
    ];
    if (preferDesktopCli) {
      hookLines.push(
        `# ${OPENCODE_CLI_TARGET_MARKER}:start`,
        '$ocCliTarget = "$basedir/node_modules/@opencode/cli/bin/opencode.exe"',
        '$ocDesktopCli = if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA "Programs\\ai.opencode.desktop\\opencode-cli.exe" } else { "" }',
        'if ($ocDesktopCli -and (Test-Path -LiteralPath $ocDesktopCli)) { $ocCliTarget = $ocDesktopCli }',
        '$ocRuneRoot = if ($env:APPDATA) { Join-Path $env:APPDATA "rune-opencode.stable\\cli" } else { "" }',
        'if ($ocRuneRoot -and (Test-Path -LiteralPath $ocRuneRoot)) { $ocRuneBest = Get-ChildItem -LiteralPath $ocRuneRoot -Directory -ErrorAction SilentlyContinue | Sort-Object { if ($_.Name -match "(\\d+\\.\\d+\\.\\d+)") { [version]$matches[1] } else { [version]"0.0.0" } } -Descending | ForEach-Object { Join-Path $_.FullName "opencode-cli.exe" } | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1; if ($ocRuneBest) { $ocCliTarget = $ocRuneBest } }',
        `# ${OPENCODE_CLI_TARGET_MARKER}:end`
      );
      for (let idx = 0; idx < cleanLines.length; idx++) {
        if (/opencode\.exe/i.test(cleanLines[idx])) {
          cleanLines[idx] = cleanLines[idx].replace(
            /& ["']\$basedir\/node_modules\/@opencode\/cli\/bin\/opencode\.exe["']/,
            '& $ocCliTarget'
          );
        }
      }
    }
    const execIdx = cleanLines.findIndex(
      (l) => /\$MyInvocation\.ExpectingInput/i.test(l) || /opencode\.exe|\$ocCliTarget/i.test(l)
    );
    const insertAt = execIdx >= 0 ? execIdx : cleanLines.length;
    cleanLines.splice(insertAt, 0, ...hookLines);
    return cleanLines.join(eol);
  }

  if (kind === 'sh') {
    const posixPath = escapeDoubleQuoted(path.resolve(ensureScriptPath).replace(/\\/g, '/'));
    const hookLines = [
      `# ${FCC_SHIM_MARKER}`,
      `if [ -f "${posixPath}" ] && command -v node >/dev/null 2>&1; then node "${posixPath}" >/dev/null 2>&1 || true; fi`,
    ];
    const execIdx = cleanLines.findIndex((l) => /^\s*exec\b/.test(l));
    const isWinNpmExec =
      execIdx >= 0 && /node_modules\/@opencode\/cli\/bin\/opencode\.exe\b/.test(cleanLines[execIdx]);
    const isPosixNpmExec =
      execIdx >= 0 &&
      !isWinNpmExec &&
      /node_modules\/@opencode\/cli\/bin\/opencode\b/.test(cleanLines[execIdx]);
    if (preferDesktopCli && isWinNpmExec) {
      hookLines.push(
        `# ${OPENCODE_CLI_TARGET_MARKER}:start`,
        'OC_CLI_TARGET="$basedir/node_modules/@opencode/cli/bin/opencode.exe"',
        'if [ -n "$LOCALAPPDATA" ]; then OC_WIN_DESKTOP="$(echo "$LOCALAPPDATA" | sed -e \'s,\\\\,/,g\')/Programs/ai.opencode.desktop/opencode-cli.exe"; if [ -f "$OC_WIN_DESKTOP" ]; then OC_CLI_TARGET="$OC_WIN_DESKTOP"; fi; fi',
        'if [ -n "$APPDATA" ]; then OC_WIN_RUNE_DIR="$(echo "$APPDATA" | sed -e \'s,\\\\,/,g\')/rune-opencode.stable/cli"; if [ -d "$OC_WIN_RUNE_DIR" ]; then OC_WIN_RUNE="$(ls -1d "$OC_WIN_RUNE_DIR"/*/opencode-cli.exe 2>/dev/null | sort -V | tail -n 1)"; if [ -n "$OC_WIN_RUNE" ] && [ -f "$OC_WIN_RUNE" ]; then OC_CLI_TARGET="$OC_WIN_RUNE"; fi; fi; fi',
        `# ${OPENCODE_CLI_TARGET_MARKER}:end`
      );
      cleanLines[execIdx] = cleanLines[execIdx].replace(
        /"\$basedir\/node_modules\/@opencode\/cli\/bin\/opencode\.exe"/,
        '"$OC_CLI_TARGET"'
      );
    } else if (preferDesktopCli && isPosixNpmExec) {
      hookLines.push(
        `# ${OPENCODE_CLI_TARGET_MARKER}:start`,
        'OC_CLI_POSIX_TARGET="$basedir/node_modules/@opencode/cli/bin/opencode"',
        'for OC_POSIX_CAND in "/Applications/OpenCode.app/Contents/MacOS/opencode-cli" "$HOME/Applications/OpenCode.app/Contents/MacOS/opencode-cli" "/opt/OpenCode/opencode-cli"; do if [ -x "$OC_POSIX_CAND" ]; then OC_CLI_POSIX_TARGET="$OC_POSIX_CAND"; break; fi; done',
        'for OC_RUNE_BASE in "$HOME/Library/Application Support/rune-opencode.stable/cli" "${XDG_DATA_HOME:-$HOME/.local/share}/rune-opencode.stable/cli"; do if [ -d "$OC_RUNE_BASE" ]; then OC_RUNE_BIN="$(ls -1d "$OC_RUNE_BASE"/*/opencode-cli 2>/dev/null | sort -V | tail -n 1)"; if [ -n "$OC_RUNE_BIN" ] && [ -x "$OC_RUNE_BIN" ]; then OC_CLI_POSIX_TARGET="$OC_RUNE_BIN"; break; fi; fi; done',
        `# ${OPENCODE_CLI_TARGET_MARKER}:end`
      );
      cleanLines[execIdx] = cleanLines[execIdx].replace(
        /"\$basedir\/node_modules\/@opencode\/cli\/bin\/opencode"/,
        '"$OC_CLI_POSIX_TARGET"'
      );
    }
    const insertAt = execIdx >= 0 ? execIdx : cleanLines.length;
    cleanLines.splice(insertAt, 0, ...hookLines);
    return cleanLines.join(eol);
  }

  throw new Error(`Unsupported shim kind: ${kind}`);
}

/**
 * Discover installed OpenCode CLI shim files across npm/bin directories.
 */
export async function discoverOpenCodeShims({
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir(),
  extraDirs = [],
} = {}) {
  const dirs = [...extraDirs];
  if (platform === 'win32') {
    const appData = env?.APPDATA?.trim() || path.join(homeDir, 'AppData', 'Roaming');
    dirs.push(path.join(appData, 'npm'));
  } else {
    dirs.push(
      path.join(homeDir, '.opencode', 'bin'),
      path.join(homeDir, '.local', 'bin'),
      path.join(homeDir, '.npm-global', 'bin'),
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/usr/bin'
    );
  }
  for (const entry of (env?.PATH || env?.Path || '').split(path.delimiter)) {
    if (entry?.trim()) dirs.push(entry.trim());
  }

  const found = [];
  const seenFiles = new Set();
  for (const dir of dirs) {
    const absDir = path.resolve(dir);
    const candidates = [
      ['cmd', 'opencode.cmd'],
      ['ps1', 'opencode.ps1'],
      ['sh', 'opencode'],
    ];
    for (const [kind, filename] of candidates) {
      const fullPath = path.join(absDir, filename);
      const key = platform === 'win32' ? fullPath.toLowerCase() : fullPath;
      if (seenFiles.has(key)) continue;
      seenFiles.add(key);
      try {
        const stat = await fs.stat(fullPath);
        if (!stat.isFile() || stat.size > 64 * 1024) continue;
        const head = await fs.readFile(fullPath, 'utf8');
        if (kind === 'sh' && !head.startsWith('#!')) continue; // Skip native ELF/Mach-O binaries.
        found.push({ kind, path: fullPath, content: head });
      } catch {
        // Ignore missing/unreadable paths.
      }
    }
  }
  return found;
}

/**
 * Install or remove the FCC auto-start hook on all discovered OpenCode CLI/extension shims.
 */
export async function syncOpenCodeFccHooks({
  enable = true,
  ensureScriptPath,
  shimOptions = {},
} = {}) {
  const targetScript =
    ensureScriptPath ??
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../bin/ensure-fcc.mjs');
  const shims = await discoverOpenCodeShims(shimOptions);
  const updated = [];
  const unchanged = [];

  for (const shim of shims) {
    const nextContent = transformShimContent(shim.content, shim.kind, targetScript, { enable });
    if (nextContent !== shim.content) {
      await fs.writeFile(shim.path, nextContent, 'utf8');
      updated.push(shim.path);
    } else {
      unchanged.push(shim.path);
    }
  }

  return { updated, unchanged, inspectedCount: shims.length };
}

/**
 * Install or remove an OS login autostart entry for OpenCode Configurer's
 * background service (keeps Auto-Sync and FCC Server alive independently of
 * OpenCode Desktop updates).
 */
export async function syncBackgroundAutostart({
  enable = true,
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir(),
  webScriptPath,
} = {}) {
  const targetWeb =
    webScriptPath ??
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../bin/web.mjs');

  if (platform === 'win32') {
    const appData = env?.APPDATA?.trim() || path.join(homeDir, 'AppData', 'Roaming');
    const startupFile = path.join(
      appData,
      'Microsoft',
      'Windows',
      'Start Menu',
      'Programs',
      'Startup',
      'opencode-configurer-autostart.vbs'
    );
    if (!enable) {
      await fs.rm(startupFile, { force: true });
      return { enabled: false, platform, path: startupFile };
    }
    const escapedNode = process.execPath.replace(/"/g, '""');
    const escapedScript = path.resolve(targetWeb).replace(/"/g, '""');
    const vbs = [
      "' OpenCode Configurer background Auto-Sync & FCC daemon",
      'Set WshShell = CreateObject("WScript.Shell")',
      `WshShell.Run """${escapedNode}"" ""${escapedScript}"" --no-open", 0, False`,
      '',
    ].join('\r\n');
    await fs.mkdir(path.dirname(startupFile), { recursive: true });
    await fs.writeFile(startupFile, vbs, 'utf8');
    return { enabled: true, platform, path: startupFile };
  }

  if (platform === 'darwin') {
    const agentsDir = path.join(homeDir, 'Library', 'LaunchAgents');
    const plistFile = path.join(agentsDir, 'com.opencode.configurer.plist');
    if (!enable) {
      await fs.rm(plistFile, { force: true });
      return { enabled: false, platform, path: plistFile };
    }
    const xmlEscape = (str) =>
      String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    const plist = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      '<dict>',
      '  <key>Label</key>',
      '  <string>com.opencode.configurer</string>',
      '  <key>ProgramArguments</key>',
      '  <array>',
      `    <string>${xmlEscape(process.execPath)}</string>`,
      `    <string>${xmlEscape(path.resolve(targetWeb))}</string>`,
      '    <string>--no-open</string>',
      '  </array>',
      '  <key>RunAtLoad</key>',
      '  <true/>',
      '  <key>KeepAlive</key>',
      '  <false/>',
      '</dict>',
      '</plist>',
      '',
    ].join('\n');
    await fs.mkdir(agentsDir, { recursive: true });
    await fs.writeFile(plistFile, plist, 'utf8');
    return { enabled: true, platform, path: plistFile };
  }

  const configHome = env?.XDG_CONFIG_HOME?.trim() || path.join(homeDir, '.config');
  const desktopFile = path.join(configHome, 'autostart', 'opencode-configurer.desktop');
  if (!enable) {
    await fs.rm(desktopFile, { force: true });
    return { enabled: false, platform, path: desktopFile };
  }
  const desktopEntry = [
    '[Desktop Entry]',
    'Type=Application',
    'Name=OpenCode Configurer Background Sync',
    `Exec="${process.execPath}" "${path.resolve(targetWeb)}" --no-open`,
    'Hidden=false',
    'NoDisplay=true',
    'X-GNOME-Autostart-enabled=true',
    '',
  ].join('\n');
  await fs.mkdir(path.dirname(desktopFile), { recursive: true });
  await fs.writeFile(desktopFile, desktopEntry, 'utf8');
  return { enabled: true, platform, path: desktopFile };
}
