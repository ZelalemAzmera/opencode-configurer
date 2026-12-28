# OpenCode Configurer

A zero-dependency cross-platform (**Linux**, **macOS**, **Windows**) Web UI & Terminal CLI for managing external OpenAI-compatible AI providers, models, API keys, pricing/capability badges, automatic model syncing, and OpenCode Desktop UI enhancements without editing JSON files by hand.

---

## Features

- **Dual Interface (Web UI & Terminal CLI)**
  - **Web App (`http://127.0.0.1:3847`):** OLED dark glassmorphic dashboard with one-click provider presets (OpenRouter, NVIDIA NIM, Groq, Together AI, DeepSeek, Ollama, LM Studio, or any custom `/v1` endpoint), live connection tests, and interactive model filters.
  - **Interactive Terminal CLI:** Full keyboard-driven wizards plus quick status and validation flags (`--status`, `--validate`).
- **Full OpenCode Schema Support (`opencode.json` & `opencode.jsonc`)**
  - Safely reads and writes both **V2** (`opencode.json`) and **V1** (`opencode.jsonc` with comments/trailing commas).
  - Enriches every model entry with native `capabilities.input/output`, `modalities`, `attachment`, `reasoning`, `tool_call`, `limit`, and `cost`.
  - Automatic schema validation via `opencode debug config` with instant rollback on validation failure and automatic timestamped backups in `.configurer-backups/`.
- **Clean Auth & Standalone ChatGPT Codex Connector**
  - Stores API keys properly as native OpenCode API credentials (`auth.json` + OpenCode live auth DB), as `{env:VAR_NAME}` environment references, or keyless for local endpoints (Ollama / LM Studio).
  - Includes a built-in **ChatGPT Codex Standalone Connector** supporting 1-click import from Codex CLI (`~/.codex/auth.json` + `~/.codex/models_cache.json`) plus native Browser OAuth and Device Code flows. Exposes ChatGPT Codex as its **own separate provider (`codex` / `ChatGPT Codex`)** via a local OpenAI-compatible bridge (`http://127.0.0.1:8083/v1`), keeping any existing OpenAI API key configuration completely separate and untouched.
- **Smart Free/Paid & Model Nature Detection**
  - Automatically detects pricing tier (**Free** / **Paid**) from `/models` pricing metadata, model suffixes (`:free`, `(free)`), host heuristics, and non-destructive billing-lock probing.
  - Classifies model capabilities into badges: `thinking`, `vision`, `image`, `video`, `audio`, `embedding`, and `code`.
  - One-click **Fetch & Add All**, **+ Free Only**, and **+ Paid Only** actions.
- **Automatic Provider Sync**
  - Keeps your local model list synced with each provider's upstream `/models` endpoint — automatically adding newly released models and removing deprecated/deleted models.
  - Fail-safe: never deletes local models if an upstream request fails or returns an empty list, and prunes old auto-sync backups automatically.
- **OpenCode Desktop UI Integration (Rune & Legacy Electron):**
  - **Color Pills (`OpenCode UI Badges` Font):** Installs the `OpenCodeUIBadges.ttf` multi-color OpenType (`COLR`/`CPAL` + `GSUB` `liga`) font cleanly across **Linux** (`~/.local/share/fonts` + `fc-cache`), **macOS** (`~/Library/Fonts`), and **Windows** (`%LOCALAPPDATA%\Microsoft\Windows\Fonts`) and binds `appearance.sans` inside Rune's `opencode.sqlite` so `· Free · Thinking · Vision ...` render as full-height colored pill chips (`Free` in OpenCode Blue `#63acf9` + pastel tags) across all updates. Also supports plain `Clean Tags` (`· Free · Thinking`), `Bracket Text` (`[FREE · thinking]`), and clean names (`Labels Off`).
  - **Built-in Catalog Deduplication:** Automatically hides unlabeled OpenCode built-in catalog duplicates (`{ disabled: true }` tombstones) while keeping Configurer model counts exact.
  - **Rule-Aware Global & Per-Provider Visibility (`All On`, `Free Only`, `Paid Only`, `All Off`):** Remembers per-provider visibility rules (`settings.providerRules`) so newly added free/paid models and upstream tier flips automatically follow your rule, and auto-promotes legacy V1 `opencode.jsonc` providers to V2 `opencode.json` so OpenCode `v2.6+` hides disabled models reliably.
  - **Legacy Electron ASAR Patch (v2.5.x):** When an Electron `app.asar` bundle is detected, optionally patches native UI chips and **Manage models** `...` Free/Paid bulk actions with full `.configurer-orig` backup/restore.
- **Anthropic-Compatible & OpenAI-Compatible Endpoints:** Full support for `/v1/models` and Anthropic `/v1/messages` connection tests & billing-tier probes.
- **Temporary Configure-Once Design + Self-Healing OpenCode Runtime Plugin:**
  - OpenCode Configurer (`:3847`) does **not** need to run permanently in the background. Configure once and close it anytime.
  - Installs a lightweight OpenCode plugin (`opencode-configurer-runtime.js` in `~/.config/opencode/plugins/`) that automatically recovers from OpenCode's cold-boot pre-settlement race (e.g., `NVIDIA` reverting to default catalog instead of `NVIDIA NIM` or custom providers missing after a reboot) and auto-starts configured local bridges (`fcc-server` on `:8082`, Codex bridge on `:8083`) directly when OpenCode Desktop/CLI boots.
  - Compacts disabled model entries inside `opencode.json` while keeping full metadata cached in `.configurer-metadata.json`, keeping boot config lightweight and fast.
  - Keeps OpenCode CLI discovery and global npm `@opencode/cli` shims aligned with the newest staged Rune/Desktop sidecar (`rune-opencode.stable/cli`) to eliminate version-mismatch errors after OpenCode Desktop auto-updates, plus supports one-shot `opencode-configurer --sync --quiet` without running the Web UI daemon.

---

## Requirements

- **Node.js `>= 20.0.0`** (uses built-in Node ESM APIs only — **no `npm install` dependencies required**).
- **OpenCode CLI** (`opencode`) in `PATH` (or `$HOME/.opencode/bin/opencode` / `$HOME/.local/bin/opencode` / `OPENCODE_BIN`) for schema validation, reload, and credential sync.
- *(Optional)* **OpenCode Desktop** for native pill tags, Free/Paid bulk controls, and launch-time auto-sync.

---

## Quick Start

### Clone

```bash
git clone https://github.com/ZelalemAzmera/opencode-configurer.git
cd opencode-configurer
```

### Run Web UI

- **Linux / macOS:**
  ```bash
  npm run web
  # or
  ./scripts/opencode-configurer-web.sh
  ```
- **Windows:**
  ```powershell
  npm run web
  # or double-click / run:
  .\opencode-configurer-web.cmd
  ```

By default the Web UI starts on `http://127.0.0.1:3847` (automatically increments port if `3847` is busy, or override with `PORT=4000 npm run web`). Pass `--no-open` to skip launching a browser tab automatically.

### Run Terminal CLI

```bash
npm start
# Quick flags:
node bin/cli.mjs --status
node bin/cli.mjs --validate
node bin/cli.mjs --sync --quiet
node bin/cli.mjs --compact
node bin/cli.mjs --install-runtime-plugin
node bin/cli.mjs --ensure-fcc
node bin/cli.mjs --install-fcc-hooks
node bin/cli.mjs --uninstall-autostart
```

### Global Install (Optional)

Link the binaries globally on Linux, macOS, or Windows:

```bash
npm link
opencode-configurer-web   # Starts Web UI
opencode-configurer       # Starts CLI
```

---

## Linux & macOS Configuration

OpenCode Configurer works natively on **Linux**, **macOS**, and **Windows** and follows XDG Base Directory and macOS conventions:

| Item | Linux Default | macOS Default |
|---|---|---|
| OpenCode Configs (`opencode.json`, `opencode.jsonc`) | `${XDG_CONFIG_HOME:-~/.config}/opencode/` | `~/.config/opencode/` (or `XDG_CONFIG_HOME`) |
| Auth Store (`auth.json`) | `${XDG_DATA_HOME:-~/.local/share}/opencode/` | `~/.local/share/opencode/` (or `XDG_DATA_HOME`) |
| Rune Desktop SQLite & Staged CLI | `${XDG_DATA_HOME:-~/.local/share}/rune-opencode.stable/` | `~/Library/Application Support/rune-opencode.stable/` |
| Color Pills Font (`OpenCodeUIBadges.ttf`) | `${XDG_DATA_HOME:-~/.local/share}/fonts/` | `~/Library/Fonts/` |
| Background Auto-Sync Autostart | `${XDG_CONFIG_HOME:-~/.config}/autostart/opencode-configurer.desktop` | `~/Library/LaunchAgents/com.opencode.configurer.plist` |
| OpenCode CLI Binary Discovery | `OPENCODE_BIN`, `rune-opencode.stable/cli`, `/opt/OpenCode/opencode-cli`, `~/.opencode/bin/opencode`, `~/.local/bin/opencode`, `/usr/local/bin/opencode` | `OPENCODE_BIN`, `rune-opencode.stable/cli`, `/Applications/OpenCode.app/Contents/MacOS/opencode-cli`, `/opt/homebrew/bin/opencode`, `/usr/local/bin/opencode` |
| Legacy Electron Desktop ASAR (v2.5.x) | `/opt/OpenCode/resources/app.asar`, `/usr/lib/opencode/resources/app.asar`, `~/.local/share/opencode-desktop/resources/app.asar` | `/Applications/OpenCode.app/Contents/Resources/app.asar`, `~/Applications/OpenCode.app/Contents/Resources/app.asar` |

### Enabling Features on Linux & macOS

1. **Color Pills UI Badges:** Select **Color Pills** in the Web UI (or Desktop Indicators wizard in the CLI), then restart OpenCode Desktop once so it loads `OpenCode UI Badges`. *(For headless or minimal Linux systems without `fc-cache`, font files are still copied into `${XDG_DATA_HOME:-~/.local/share}/fonts/`.)*
2. **Background Auto-Sync & CLI Shim Sync:**
   ```bash
   node bin/cli.mjs --install-autostart   # Linux XDG autostart / macOS LaunchAgent / Windows Startup
   node bin/cli.mjs --install-fcc-hooks   # Hooks global opencode shims & aligns with newest Rune/Desktop CLI
   ```
   To reverse either integration anytime, run `--uninstall-autostart` or `--uninstall-fcc-hooks`.
3. **Legacy Electron ASAR Patch (v2.5.x only):** If using an Electron OpenCode build under `/opt` or `/usr`, run `sudo -E node bin/cli.mjs` once to apply/restore the `app.asar` patch (`.configurer-orig` backup is always saved alongside `app.asar`).

---

## How Automatic Sync & Visibility Rules Work

When **Auto-Sync** is enabled (ON by default):

1. **Startup Sync (OpenCode Desktop):** Runs when OpenCode Desktop launches before the OpenCode backend sidecar reads config (bounded by a `3.8s` startup race so offline launches never hang).
2. **Background Timer:** Runs every **10 minutes** while OpenCode Desktop or the Web UI server is open, and reloads OpenCode automatically when models are added or removed.
3. **On-Demand Refresh:** Checks if metadata is stale (`> 3 minutes`) when opening the model selector or Manage Models in Desktop, or anytime you click **Sync Now** in the Web UI / run **Auto-Sync** in the CLI.
4. **Rule Preservation:**
   - Any model toggled individually stays exactly as you set it.
   - Provider-level actions in Desktop's **Manage models** `...` menu (*Enable all*, *Disable all*, *Enable/Disable all free models*, *Enable/Disable all paid models*) are recorded in `.configurer-metadata.json` (`settings.providerRules`) so newly synced models automatically match your rule (e.g., new free models appear enabled while new paid models stay hidden).

---

## Project Structure

```text
.
├── assets/
│   └── OpenCodeUIBadges.ttf       # Custom COLR/CPAL color-pill OpenType badge font
├── bin/
│   ├── cli.mjs                    # Terminal CLI entrypoint (`opencode-configurer`)
│   ├── codex-bridge.mjs           # Standalone ChatGPT Codex local `/v1` bridge daemon
│   ├── ensure-fcc.mjs             # Fast CLI-shim helper for FCC & Codex Bridge auto-start
│   └── web.mjs                    # Local Web server & Auto-Sync daemon (`opencode-configurer-web`)
├── scripts/
│   ├── build_badge_font.py        # Reproducible OpenCodeUIBadges.ttf generator
│   ├── opencode-configurer.sh     # Linux / macOS CLI launcher
│   └── opencode-configurer-web.sh # Linux / macOS Web UI launcher
├── src/
│   ├── cli/
│   │   ├── ui.mjs                 # Terminal colors, menus & prompts
│   │   └── wizards.mjs            # Interactive provider, auth, sync & backup wizards
│   ├── core/
│   │   ├── badgeFont.mjs          # Cross-platform font install & Rune SQLite appearance sync
│   │   ├── codexAuth.mjs          # Standalone ChatGPT Codex OAuth, CLI import & token refresh
│   │   ├── codexBridge.mjs        # Local OpenAI `/v1` <-> ChatGPT Codex Responses API bridge
│   │   ├── codexPlugin.mjs        # Self-contained OpenCode server plugin for native OAuth & Accounts UI
│   │   ├── configStore.mjs        # V1/V2 config & auth store, catalog dedup, rules & backups
│   │   ├── desktopPatcher.mjs     # Rune detector + reversible Electron ASAR patcher
│   │   ├── fccAutoStart.mjs       # Cross-platform FCC auto-start, shims & OS login autostart
│   │   ├── jsonc.mjs              # Lightweight JSONC parser
│   │   ├── modelClassifier.mjs    # Free/Paid tier & model nature detection + label helpers
│   │   ├── opencodeCli.mjs        # Semver-sorted OpenCode CLI/Rune resolution, validation & reload
│   │   ├── paths.mjs              # Cross-platform config/data path resolution (XDG-aware)
│   │   ├── presets.mjs            # Built-in provider presets & alias deduplication
│   │   ├── providerClient.mjs     # `/models` fetching, connection tests & billing probes
│   │   └── providerSync.mjs       # Upstream `/models` diff & safe reconciliation engine
│   └── web/
│       ├── server.mjs             # Zero-dependency Node HTTP API + static server
│       └── public/                # Frontend UI (`index.html`, `styles.css`, `app.js`, icons)
├── tests/                         # Node built-in test runner suite (`node --test`)
├── opencode-configurer.cmd        # Windows CLI launcher
├── opencode-configurer-web.cmd    # Windows Web UI launcher
├── .gitattributes                 # Enforces LF for scripts/source (POSIX safe) and CRLF for `.cmd`
├── .gitignore
├── package.json
└── README.md
```

---

## Development & Tests

Run the full test suite using Node's native test runner:

```bash
npm test
```
