import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  BADGE_FONT_FAMILY,
  getBadgeFontStatus,
  getDefaultBadgeFontPaths,
  installColorPillFont,
  restoreColorPillFont,
} from '../src/core/badgeFont.mjs';

function createTempDesktopSqlite(dbPath, initialSans = '') {
  const db = new DatabaseSync(dbPath);
  db.exec(
    'CREATE TABLE state (name TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, updated_at INTEGER, PRIMARY KEY (name, key));'
  );
  db.prepare("INSERT INTO state (name, key, value, updated_at) VALUES (?, ?, ?, ?)").run(
    'opencode.global.dat',
    'settings.v3',
    JSON.stringify({ appearance: { fontSize: 14, sans: initialSans } }),
    Date.now()
  );
  db.close();
}

test('badgeFont installs OpenCode UI Badges cleanly and toggles appearance.sans in SQLite', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-badge-font-'));
  t.after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  const userFontsDir = path.join(tmpDir, 'fonts');
  const desktopDbPath = path.join(tmpDir, 'opencode.sqlite');
  createTempDesktopSqlite(desktopDbPath, '');

  const overrides = { userFontsDir, desktopDbPath, skipOsRegistration: true };

  const before = await getBadgeFontStatus(overrides);
  assert.equal(before.available, true);
  assert.equal(before.fontInstalled, false);
  assert.equal(before.sqliteFound, true);
  assert.equal(before.desktopFontActive, false);

  const installed = await installColorPillFont(overrides);
  assert.equal(installed.ok, true);
  assert.equal(installed.fontFamily, BADGE_FONT_FAMILY);
  assert.equal(installed.sqliteUpdated, true);
  assert.equal(existsSync(installed.installedPath), true);

  const active = await getBadgeFontStatus(overrides);
  assert.equal(active.fontInstalled, true);
  assert.equal(active.desktopFontActive, true);
  assert.equal(active.activeSans, BADGE_FONT_FAMILY);

  const restored = await restoreColorPillFont(overrides);
  assert.equal(restored.ok, true);
  assert.equal(restored.sqliteUpdated, true);
  assert.equal(restored.restoredSans, '');

  const after = await getBadgeFontStatus(overrides);
  assert.equal(after.desktopFontActive, false);
  assert.equal(after.activeSans, '');
});

test('getDefaultBadgeFontPaths resolves Linux (XDG) and macOS font/SQLite locations', () => {
  const linux = getDefaultBadgeFontPaths({
    platform: 'linux',
    homeDir: '/home/dev',
    xdgDataHome: '/custom/share',
  });
  assert.equal(linux.userFontsDir, path.join('/custom/share', 'fonts'));
  assert.equal(linux.desktopDbPath, path.join('/custom/share', 'rune-opencode.stable', 'opencode.sqlite'));

  const mac = getDefaultBadgeFontPaths({
    platform: 'darwin',
    homeDir: '/Users/dev',
  });
  assert.equal(mac.userFontsDir, path.join('/Users/dev', 'Library', 'Fonts'));
  assert.equal(
    mac.desktopDbPath,
    path.join('/Users/dev', 'Library', 'Application Support', 'rune-opencode.stable', 'opencode.sqlite')
  );
});
