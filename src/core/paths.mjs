import os from 'node:os';
import path from 'node:path';

/**
 * Resolve OpenCode configuration, auth, and backup paths.
 * Accepts optional directory overrides for isolated testing.
 */
export function resolveOpenCodePaths(overrides = {}) {
  const homeDir = overrides.homeDir ?? os.homedir();
  const xdgConfigHome = !overrides.homeDir ? process.env.XDG_CONFIG_HOME?.trim() : '';
  const xdgDataHome = !overrides.homeDir ? process.env.XDG_DATA_HOME?.trim() : '';
  const configDir =
    overrides.configDir ?? path.join(xdgConfigHome || path.join(homeDir, '.config'), 'opencode');
  const dataDir =
    overrides.dataDir ?? path.join(xdgDataHome || path.join(homeDir, '.local', 'share'), 'opencode');

  return {
    configDir,
    dataDir,
    opencodeJson: path.join(configDir, 'opencode.json'),
    opencodeJsonc: path.join(configDir, 'opencode.jsonc'),
    authJson: path.join(dataDir, 'auth.json'),
    metadataJson: overrides.metadataJson ?? path.join(configDir, '.configurer-metadata.json'),
    backupsDir: overrides.backupsDir ?? path.join(configDir, '.configurer-backups'),
  };
}
