import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  FCC_SHIM_MARKER,
  OPENCODE_CLI_TARGET_MARKER,
  ensureFccServerRunning,
  isTcpPortOpen,
  resolveFccEndpoint,
  resolveFccServerExecutable,
  syncBackgroundAutostart,
  syncOpenCodeFccHooks,
  transformShimContent,
} from '../src/core/fccAutoStart.mjs';
import { compareSemver, resolveOpenCodeBinary } from '../src/core/opencodeCli.mjs';

test('resolveFccEndpoint parses .fcc/.env and normalizes bind-all hosts', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fcc-env-'));
  t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));

  const fallback = await resolveFccEndpoint({ homeDir: tmpDir, env: {} });
  assert.deepEqual(fallback, { host: '127.0.0.1', port: 8082 });

  await fs.mkdir(path.join(tmpDir, '.fcc'), { recursive: true });
  await fs.writeFile(
    path.join(tmpDir, '.fcc', '.env'),
    'HOST="0.0.0.0"\nPORT=9095\n',
    'utf8'
  );
  const parsed = await resolveFccEndpoint({ homeDir: tmpDir, env: {} });
  assert.deepEqual(parsed, { host: '127.0.0.1', port: 9095 });
});

test('isTcpPortOpen detects open and closed local ports accurately', async (t) => {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const { port } = server.address();
  assert.equal(await isTcpPortOpen('127.0.0.1', port, 300), true);

  await new Promise((resolve) => server.close(resolve));
  assert.equal(await isTcpPortOpen('127.0.0.1', port, 150), false);
});

test('resolveFccServerExecutable finds win32 and posix binaries across uv/local bins', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fcc-bin-'));
  t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));

  const binDir = path.join(tmpDir, '.local', 'bin');
  await fs.mkdir(binDir, { recursive: true });
  const winBin = path.join(binDir, 'fcc-server.exe');
  const posixBin = path.join(binDir, 'fcc-server');
  await fs.writeFile(winBin, 'stub', 'utf8');
  await fs.writeFile(posixBin, 'stub', 'utf8');

  assert.equal(
    await resolveFccServerExecutable({ platform: 'win32', env: {}, homeDir: tmpDir }),
    winBin
  );
  assert.equal(
    await resolveFccServerExecutable({ platform: 'linux', env: {}, homeDir: tmpDir }),
    posixBin
  );
});

test('ensureFccServerRunning skips spawn when already listening and spawns detached when closed', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fcc-start-'));
  t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));

  const binDir = path.join(tmpDir, '.local', 'bin');
  await fs.mkdir(binDir, { recursive: true });
  const fakeExe = path.join(binDir, process.platform === 'win32' ? 'fcc-server.exe' : 'fcc-server');
  await fs.writeFile(fakeExe, 'stub', 'utf8');

  let spawnCount = 0;
  const already = await ensureFccServerRunning({
    homeDir: tmpDir,
    env: {},
    probeImpl: async () => true,
    spawnImpl: () => {
      spawnCount += 1;
      return { unref() {} };
    },
  });
  assert.equal(already.alreadyRunning, true);
  assert.equal(already.started, false);
  assert.equal(spawnCount, 0);

  let probes = 0;
  let capturedArgs = null;
  let capturedOpts = null;
  let unrefCalled = false;
  const coldStart = await ensureFccServerRunning({
    waitReadyMs: 500,
    pollIntervalMs: 10,
    homeDir: tmpDir,
    env: {},
    probeImpl: async () => {
      probes += 1;
      return probes >= 3;
    },
    spawnImpl: (exe, args, opts) => {
      spawnCount += 1;
      capturedArgs = [exe, args];
      capturedOpts = opts;
      return {
        unref() {
          unrefCalled = true;
        },
      };
    },
  });

  assert.equal(spawnCount, 1);
  assert.equal(coldStart.ok, true);
  assert.equal(coldStart.started, true);
  assert.equal(coldStart.ready, true);
  assert.deepEqual(capturedArgs, [fakeExe, ['--auto-started']]);
  assert.equal(capturedOpts.detached, true);
  assert.equal(capturedOpts.stdio, 'ignore');
  assert.equal(capturedOpts.windowsHide, true);
  assert.equal(unrefCalled, true);
});

test('transformShimContent & syncOpenCodeFccHooks are idempotent and cleanly reversible', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fcc-shim-'));
  t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));

  const ensurePath = path.join(tmpDir, 'OpenCode Configurer', 'bin', 'ensure-fcc.mjs');
  const cmdOriginal = '@ECHO off\r\n"%dp0%\\node_modules\\@opencode\\cli\\bin\\opencode.exe" %*\r\n';
  const ps1Original = '#!/usr/bin/env pwsh\r\nif ($MyInvocation.ExpectingInput) {\r\n  & "$basedir/opencode.exe" $args\r\n}\r\n';
  const shOriginal = '#!/bin/sh\nexec "$basedir/opencode.exe" "$@"\n';

  await fs.writeFile(path.join(tmpDir, 'opencode.cmd'), cmdOriginal, 'utf8');
  await fs.writeFile(path.join(tmpDir, 'opencode.ps1'), ps1Original, 'utf8');
  await fs.writeFile(path.join(tmpDir, 'opencode'), shOriginal, 'utf8');

  const first = await syncOpenCodeFccHooks({
    enable: true,
    ensureScriptPath: ensurePath,
    shimOptions: { env: { PATH: '' }, homeDir: tmpDir, extraDirs: [tmpDir] },
  });
  assert.equal(first.updated.length, 3);

  const cmdPatched = await fs.readFile(path.join(tmpDir, 'opencode.cmd'), 'utf8');
  const shPatched = await fs.readFile(path.join(tmpDir, 'opencode'), 'utf8');
  assert.ok(cmdPatched.includes(FCC_SHIM_MARKER));
  assert.ok(shPatched.includes(FCC_SHIM_MARKER));
  assert.ok(cmdPatched.includes('\r\n'));

  const second = await syncOpenCodeFccHooks({
    enable: true,
    ensureScriptPath: ensurePath,
    shimOptions: { env: { PATH: '' }, homeDir: tmpDir, extraDirs: [tmpDir] },
  });
  assert.equal(second.updated.length, 0);
  assert.equal(second.unchanged.length, 3);

  const removed = await syncOpenCodeFccHooks({
    enable: false,
    ensureScriptPath: ensurePath,
    shimOptions: { env: { PATH: '' }, homeDir: tmpDir, extraDirs: [tmpDir] },
  });
  assert.equal(removed.updated.length, 3);
  assert.equal(await fs.readFile(path.join(tmpDir, 'opencode.cmd'), 'utf8'), cmdOriginal);
  assert.equal(await fs.readFile(path.join(tmpDir, 'opencode.ps1'), 'utf8'), ps1Original);
  assert.equal(await fs.readFile(path.join(tmpDir, 'opencode'), 'utf8'), shOriginal);

  // Guard against touching native binary files.
  assert.ok(transformShimContent(shOriginal, 'sh', ensurePath, { enable: true }).includes('/ensure-fcc.mjs"'));
});

test('transformShimContent delegates npm @opencode/cli shims to Desktop CLI cleanly and reverses on disable', () => {
  const ensurePath = 'D:\\Projects\\OC\\bin\\ensure-fcc.mjs';
  const npmCmd = '@ECHO off\r\n"%dp0%\\node_modules\\@opencode\\cli\\bin\\opencode.exe"   %*\r\n';
  const npmSh = '#!/bin/sh\nexec "$basedir/node_modules/@opencode/cli/bin/opencode.exe"   "$@"\n';

  const patchedCmd = transformShimContent(npmCmd, 'cmd', ensurePath, { enable: true, preferDesktopCli: true });
  assert.ok(patchedCmd.includes(OPENCODE_CLI_TARGET_MARKER));
  assert.ok(patchedCmd.includes('"%OC_CLI_TARGET%"   %*'));

  const patchedSh = transformShimContent(npmSh, 'sh', ensurePath, { enable: true, preferDesktopCli: true });
  assert.ok(patchedSh.includes(OPENCODE_CLI_TARGET_MARKER));
  assert.ok(patchedSh.includes('exec "$OC_CLI_TARGET"   "$@"'));

  const restoredCmd = transformShimContent(patchedCmd, 'cmd', ensurePath, { enable: false });
  assert.equal(restoredCmd, npmCmd);
  const restoredSh = transformShimContent(patchedSh, 'sh', ensurePath, { enable: false });
  assert.equal(restoredSh, npmSh);

  // Native Linux/macOS npm shim (bin/opencode without .exe) delegates to POSIX Desktop/Rune CLI and restores cleanly
  const posixNpmSh = '#!/bin/sh\nexec "$basedir/node_modules/@opencode/cli/bin/opencode" "$@"\n';
  const patchedPosixSh = transformShimContent(posixNpmSh, 'sh', ensurePath, { enable: true, preferDesktopCli: true });
  assert.ok(patchedPosixSh.includes('OC_CLI_POSIX_TARGET='));
  assert.ok(patchedPosixSh.includes('exec "$OC_CLI_POSIX_TARGET" "$@"'));
  assert.equal(transformShimContent(patchedPosixSh, 'sh', ensurePath, { enable: false }), posixNpmSh);
});

test('resolveOpenCodeBinary compares versions and picks newer Desktop CLI over older npm CLI', async (t) => {
  assert.ok(compareSemver('2.6.6', '2.5.1') > 0);
  assert.equal(compareSemver('2.6.6', '2.6.6'), 0);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-bin-pick-'));
  t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));

  const localAppData = path.join(tmpDir, 'Local');
  const appData = path.join(tmpDir, 'Roaming');
  const desktopDir = path.join(localAppData, 'Programs', 'ai.opencode.desktop');
  const npmBinDir = path.join(appData, 'npm', 'node_modules', '@opencode', 'cli', 'bin');
  await fs.mkdir(desktopDir, { recursive: true });
  await fs.mkdir(npmBinDir, { recursive: true });

  const desktopCli = path.join(desktopDir, 'opencode-cli.exe');
  const npmCli = path.join(npmBinDir, 'opencode.exe');
  await fs.writeFile(desktopCli, 'stub', 'utf8');
  await fs.writeFile(path.join(desktopDir, 'opencode-cli.version'), '2.6.6', 'utf8');
  await fs.writeFile(npmCli, 'stub', 'utf8');
  await fs.writeFile(path.resolve(npmBinDir, '..', 'package.json'), JSON.stringify({ version: '2.5.1' }), 'utf8');

  const picked = await resolveOpenCodeBinary({
    platform: 'win32',
    homeDir: tmpDir,
    env: { LOCALAPPDATA: localAppData, APPDATA: appData },
  });
  assert.equal(picked.cmd, desktopCli);
  assert.equal(picked.source, 'desktop');
  assert.equal(picked.version, '2.6.6');

  // Newer staged Rune CLI (e.g., auto-update 2.6.7) takes priority over older Desktop CLI
  const runeDir = path.join(appData, 'rune-opencode.stable', 'cli', '2.6.7-x64-deadbeef');
  await fs.mkdir(runeDir, { recursive: true });
  const runeCli = path.join(runeDir, 'opencode-cli.exe');
  await fs.writeFile(runeCli, 'stub', 'utf8');

  const pickedRune = await resolveOpenCodeBinary({
    platform: 'win32',
    homeDir: tmpDir,
    env: { LOCALAPPDATA: localAppData, APPDATA: appData },
  });
  assert.equal(pickedRune.cmd, runeCli);
  assert.equal(pickedRune.source, 'rune');
  assert.equal(pickedRune.version, '2.6.7');

  // Linux & macOS staged Rune CLI discovery
  const linuxDataHome = path.join(tmpDir, 'xdg-data');
  const linuxRuneDir = path.join(linuxDataHome, 'rune-opencode.stable', 'cli', '2.6.8-x64-cafe');
  await fs.mkdir(linuxRuneDir, { recursive: true });
  const linuxRuneCli = path.join(linuxRuneDir, 'opencode-cli');
  await fs.writeFile(linuxRuneCli, 'stub', 'utf8');

  const pickedLinux = await resolveOpenCodeBinary({
    platform: 'linux',
    homeDir: tmpDir,
    env: { XDG_DATA_HOME: linuxDataHome },
  });
  assert.equal(pickedLinux.cmd, linuxRuneCli);
  assert.equal(pickedLinux.source, 'rune');
  assert.equal(pickedLinux.version, '2.6.8');

  const darwinRuneDir = path.join(tmpDir, 'Library', 'Application Support', 'rune-opencode.stable', 'cli', '2.7.0-arm64-face');
  await fs.mkdir(darwinRuneDir, { recursive: true });
  const darwinRuneCli = path.join(darwinRuneDir, 'opencode-cli');
  await fs.writeFile(darwinRuneCli, 'stub', 'utf8');

  const pickedDarwin = await resolveOpenCodeBinary({
    platform: 'darwin',
    homeDir: tmpDir,
    env: {},
  });
  assert.equal(pickedDarwin.cmd, darwinRuneCli);
  assert.equal(pickedDarwin.source, 'rune');
  assert.equal(pickedDarwin.version, '2.7.0');
});

test('syncBackgroundAutostart creates and removes Windows & Linux startup entries cleanly', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-autostart-'));
  t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));

  const winOn = await syncBackgroundAutostart({
    enable: true,
    platform: 'win32',
    homeDir: tmpDir,
    env: { APPDATA: path.join(tmpDir, 'Roaming') },
    webScriptPath: path.join(tmpDir, 'bin', 'web.mjs'),
  });
  assert.equal(winOn.enabled, true);
  assert.ok((await fs.readFile(winOn.path, 'utf8')).includes('WshShell.Run'));

  await syncBackgroundAutostart({
    enable: false,
    platform: 'win32',
    homeDir: tmpDir,
    env: { APPDATA: path.join(tmpDir, 'Roaming') },
  });
  await assert.rejects(() => fs.access(winOn.path));

  const linuxOn = await syncBackgroundAutostart({
    enable: true,
    platform: 'linux',
    homeDir: tmpDir,
    env: { XDG_CONFIG_HOME: path.join(tmpDir, '.config') },
    webScriptPath: '/opt/oc/bin/web.mjs',
  });
  assert.ok((await fs.readFile(linuxOn.path, 'utf8')).includes('Exec='));

  const macOn = await syncBackgroundAutostart({
    enable: true,
    platform: 'darwin',
    homeDir: tmpDir,
    webScriptPath: '/opt/oc/bin/web.mjs',
  });
  assert.equal(macOn.enabled, true);
  assert.ok(macOn.path.endsWith(path.join('Library', 'LaunchAgents', 'com.opencode.configurer.plist')));
  const plistText = await fs.readFile(macOn.path, 'utf8');
  assert.ok(plistText.includes('<string>com.opencode.configurer</string>'));
  assert.ok(plistText.includes('<key>RunAtLoad</key>'));

  await syncBackgroundAutostart({
    enable: false,
    platform: 'darwin',
    homeDir: tmpDir,
  });
  await assert.rejects(() => fs.access(macOn.path));
});
