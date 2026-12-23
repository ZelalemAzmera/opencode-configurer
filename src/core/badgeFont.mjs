import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '../..');

let cachedSqliteCtor = undefined;
async function getSqliteDatabaseSync() {
  if (cachedSqliteCtor !== undefined) return cachedSqliteCtor;
  try {
    const mod = await import('node:sqlite');
    cachedSqliteCtor = mod?.DatabaseSync ?? null;
  } catch {
    cachedSqliteCtor = null;
  }
  return cachedSqliteCtor;
}

export const BADGE_FONT_FAMILY = 'OpenCode UI Badges';
export const BADGE_FONT_ASSET = path.join(PROJECT_ROOT, 'assets', 'OpenCodeUIBadges.ttf');
const FONT_REG_KEY = 'HKCU:\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Fonts';
const FONT_REG_VALUE_NAME = 'OpenCode UI Badges (TrueType)';

export function getDefaultBadgeFontPaths(overrides = {}) {
  const platform = overrides.platform || process.platform;
  const home = overrides.homeDir || os.homedir();
  const localAppData = overrides.localAppData || process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const appData = overrides.appData || process.env.APPDATA || path.join(home, 'AppData', 'Roaming');

  let userFontsDir;
  let desktopDbPath;

  if (platform === 'win32') {
    userFontsDir = path.join(localAppData, 'Microsoft', 'Windows', 'Fonts');
    desktopDbPath = path.join(appData, 'rune-opencode.stable', 'opencode.sqlite');
  } else if (platform === 'darwin') {
    userFontsDir = path.join(home, 'Library', 'Fonts');
    desktopDbPath = path.join(home, 'Library', 'Application Support', 'rune-opencode.stable', 'opencode.sqlite');
  } else {
    const xdgData =
      overrides.xdgDataHome || (!overrides.homeDir ? process.env.XDG_DATA_HOME?.trim() : '') || path.join(home, '.local', 'share');
    const xdgConfig =
      overrides.xdgConfigHome || (!overrides.homeDir ? process.env.XDG_CONFIG_HOME?.trim() : '') || path.join(home, '.config');
    userFontsDir = path.join(xdgData, 'fonts');
    const candidates = [
      path.join(xdgData, 'rune-opencode.stable', 'opencode.sqlite'),
      path.join(xdgConfig, 'rune-opencode.stable', 'opencode.sqlite'),
      path.join(home, '.local', 'share', 'opencode', 'opencode.sqlite'),
    ];
    desktopDbPath = candidates.find((p) => existsSync(p)) || candidates[0];
  }

  return {
    platform,
    sourceFontPath: overrides.sourceFontPath || BADGE_FONT_ASSET,
    userFontsDir: overrides.userFontsDir || userFontsDir,
    desktopDbPath: overrides.desktopDbPath || desktopDbPath,
    skipOsRegistration: Boolean(overrides.skipOsRegistration),
  };
}

async function readDesktopSansSetting(dbPath) {
  if (!dbPath || !existsSync(dbPath)) {
    return { sqliteFound: false, activeSans: '' };
  }
  const DatabaseSync = await getSqliteDatabaseSync();
  if (!DatabaseSync) {
    return { sqliteFound: true, activeSans: '', sqliteUnsupported: true };
  }
  const tryRead = (target) => {
    const db = new DatabaseSync(target, { readOnly: true });
    try {
      const row = db
        .prepare("SELECT value FROM state WHERE name = 'opencode.global.dat' AND key = 'settings.v3'")
        .get();
      if (!row || typeof row.value !== 'string') {
        return { sqliteFound: true, activeSans: '' };
      }
      const parsed = JSON.parse(row.value);
      return {
        sqliteFound: true,
        activeSans: String(parsed?.appearance?.sans ?? ''),
      };
    } finally {
      db.close();
    }
  };
  try {
    return tryRead(dbPath);
  } catch {
    // Fallback to immutable read when OpenCode Desktop holds an active lock on opencode.sqlite.
    try {
      return tryRead(`${pathToFileURL(dbPath).href}?immutable=1`);
    } catch {
      return { sqliteFound: true, activeSans: '' };
    }
  }
}

async function writeDesktopSansSetting(dbPath, targetSans) {
  if (!dbPath || !existsSync(dbPath)) {
    return { updated: false, previousSans: '', locked: false };
  }
  const DatabaseSync = await getSqliteDatabaseSync();
  if (!DatabaseSync) {
    return { updated: false, previousSans: '', locked: false, sqliteUnsupported: true };
  }
  const { activeSans } = await readDesktopSansSetting(dbPath);
  if (activeSans === targetSans) {
    return { updated: true, previousSans: activeSans, locked: false };
  }
  const db = new DatabaseSync(dbPath, { timeout: 2000 });
  try {
    db.exec('PRAGMA busy_timeout = 2000');
    const row = db
      .prepare("SELECT value FROM state WHERE name = 'opencode.global.dat' AND key = 'settings.v3'")
      .get();
    if (!row || typeof row.value !== 'string') {
      return { updated: false, previousSans: '', locked: false };
    }
    const parsed = JSON.parse(row.value);
    const previousSans = String(parsed?.appearance?.sans ?? '');
    if (previousSans === targetSans) {
      return { updated: true, previousSans, locked: false };
    }
    parsed.appearance = {
      ...(parsed.appearance && typeof parsed.appearance === 'object' ? parsed.appearance : {}),
      sans: targetSans,
    };
    const now = Date.now();
    db.prepare(
      "UPDATE state SET value = ?, updated_at = ? WHERE name = 'opencode.global.dat' AND key = 'settings.v3'"
    ).run(JSON.stringify(parsed), now);
    return { updated: true, previousSans, locked: false };
  } catch (err) {
    if (String(err?.code || '').includes('SQLITE') || /locked|busy/i.test(err?.message || '')) {
      return { updated: false, previousSans: activeSans, locked: true };
    }
    throw err;
  } finally {
    db.close();
  }
}

function isDesktopRunning(platform) {
  if (platform === 'win32') {
    const r = spawnSync('tasklist', ['/FI', 'IMAGENAME eq opencode-desktop.exe', '/NH'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    return (r.stdout || '').toLowerCase().includes('opencode-desktop.exe');
  }
  const pattern = platform === 'darwin' ? 'OpenCode|opencode-desktop' : 'opencode-desktop';
  const r = spawnSync('pgrep', ['-f', pattern], { encoding: 'utf8' });
  return !r.error && r.status === 0;
}

function registerWindowsFont(fontPath) {
  const escaped = fontPath.replace(/'/g, "''");
  const ps = [
    `New-Item -Path '${FONT_REG_KEY}' -Force | Out-Null`,
    `Set-ItemProperty -Path '${FONT_REG_KEY}' -Name '${FONT_REG_VALUE_NAME}' -Value '${escaped}'`,
    `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class OCFontReg { [DllImport("gdi32.dll", CharSet=CharSet.Unicode)] public static extern int AddFontResourceW(string lpFileName); }'`,
    `[OCFontReg]::AddFontResourceW('${escaped}') | Out-Null`,
  ].join('; ');
  spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    encoding: 'utf8',
    windowsHide: true,
  });
}

function refreshLinuxFontCache(userFontsDir) {
  spawnSync('fc-cache', ['-f', userFontsDir], { encoding: 'utf8' });
}

async function copyFontCleanly(sourceFontPath, userFontsDir) {
  await fs.mkdir(userFontsDir, { recursive: true });
  const fontBytes = await fs.readFile(sourceFontPath);
  const hash8 = crypto.createHash('sha256').update(fontBytes).digest('hex').slice(0, 8);
  const targetName = `OpenCodeUIBadges-${hash8}.ttf`;
  const targetPath = path.join(userFontsDir, targetName);

  // Clean up older unlocked copies so fonts directory stays tidy
  const entries = await fs.readdir(userFontsDir).catch(() => []);
  for (const entry of entries) {
    if (
      entry !== targetName &&
      (/^OpenCode(?:UI)?Badges(?:-[0-9a-f]+)?\.ttf$/i.test(entry))
    ) {
      await fs.unlink(path.join(userFontsDir, entry)).catch(() => {});
    }
  }

  let existingMatches = false;
  if (existsSync(targetPath)) {
    const existingBytes = await fs.readFile(targetPath).catch(() => null);
    if (existingBytes && existingBytes.equals(fontBytes)) {
      existingMatches = true;
    }
  }

  if (!existingMatches) {
    await fs.writeFile(targetPath, fontBytes);
  }
  return targetPath;
}

export async function getBadgeFontStatus(overrides = {}) {
  const paths = getDefaultBadgeFontPaths(overrides);
  const available = existsSync(paths.sourceFontPath);
  const entries = await fs.readdir(paths.userFontsDir).catch(() => []);
  const matchingFont = entries.find((f) => /^OpenCodeUIBadges(?:-[0-9a-f]+)?\.ttf$/i.test(f));
  const { sqliteFound, activeSans } = await readDesktopSansSetting(paths.desktopDbPath);
  return {
    available,
    fontFamily: BADGE_FONT_FAMILY,
    fontInstalled: Boolean(matchingFont),
    fontFilePath: matchingFont ? path.join(paths.userFontsDir, matchingFont) : null,
    sqliteFound,
    activeSans,
    desktopFontActive: activeSans === BADGE_FONT_FAMILY,
  };
}

export async function installColorPillFont(overrides = {}) {
  const paths = getDefaultBadgeFontPaths(overrides);
  if (!existsSync(paths.sourceFontPath)) {
    throw new Error(`Badge font asset not found at ${paths.sourceFontPath}`);
  }
  const installedPath = await copyFontCleanly(paths.sourceFontPath, paths.userFontsDir);

  if (!paths.skipOsRegistration) {
    if (paths.platform === 'win32') {
      registerWindowsFont(installedPath);
    } else if (paths.platform === 'linux') {
      refreshLinuxFontCache(paths.userFontsDir);
    }
  }

  const dbRes = await writeDesktopSansSetting(paths.desktopDbPath, BADGE_FONT_FAMILY);
  const desktopRunning = paths.skipOsRegistration ? false : isDesktopRunning(paths.platform);

  return {
    ok: true,
    fontFamily: BADGE_FONT_FAMILY,
    installedPath,
    sqliteUpdated: dbRes.updated,
    previousSans: dbRes.previousSans,
    desktopRunning,
  };
}

export async function restoreColorPillFont(overrides = {}, { previousSans = '' } = {}) {
  const paths = getDefaultBadgeFontPaths(overrides);
  const targetSans = previousSans === BADGE_FONT_FAMILY ? '' : String(previousSans ?? '');
  const dbRes = await writeDesktopSansSetting(paths.desktopDbPath, targetSans);
  const desktopRunning = paths.skipOsRegistration ? false : isDesktopRunning(paths.platform);

  return {
    ok: true,
    sqliteUpdated: dbRes.updated,
    restoredSans: targetSans,
    desktopRunning,
  };
}
