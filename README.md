# 🚀 Vasler v2.2.0 — Professional Proxy & Config Collector

> **Vasler v2.2.0** is a lightweight app built with **Node.js + TypeScript** for collecting, validating and exporting proxies & V2Ray configs from GitHub, Telegram and custom sources — completely **Electron-free**, with a browser UI, portable Windows launcher, hidden launch + tray icon, Open Scanned Data, Drop Repo and proxy/mirror fallback.
>
> It runs as a small local HTTP server and opens the UI in your browser. No Electron, no desktop runtime, small install.

---

## ✨ What's New in v2.2.0

- **Electron-free** — local Node.js HTTP server + browser UI; portable `Vasler.bat`, one-click `build.bat`, and a GitHub Actions Windows workflow that compiles, smoke-tests and publishes the portable ZIP.
- **Hidden launch + tray icon** — Settings ▸ **Hidden launch** starts `Vasler.bat` in the background with no console window; a tray icon offers **Open Vasler** / **Stop Vasler & Exit**, and Settings ▸ **Stop server** does the same from the browser.
- **Open Scanned Data** — reload the configs received by the last scan straight into the Pinger (also from Results, and auto-refreshed after every collection).
- **Drop Repo** — cancel only the repository currently being collected and continue with the next one.
- **Proxy & mirror fallback** — optional source proxy and public mirrors for filtered GitHub/Telegram sources; Xray downloads and repo sync use them too.
- **Remembered Xray path** — the custom Xray binary path survives restarts and unrelated settings saves.

See `version.json` and the changelog below for the full list.

---

## ✨ Features

- 📥 **Proxy Collection** — HTTP, HTTPS, SOCKS4, SOCKS5, MTProto (validated secrets)
- 🛸 **V2Ray Configs** — VMess (base64-JSON + URL), VLess, Trojan, Shadowsocks (SIP002 + plain)
- 📂 **Repository Manager** — Add / remove / sync from GitHub, per-repo enable/disable, **multi-type filter**, Telegram channels, per-URL copy chips, bulk delete (two-click confirm)
- 🔄 **GitHub Sync** — Master repo list at `xenonama/vasler-repo-list`; detects new repos (`new-repositories-available`); optional auto-sync runs **every 3 hours**
- ✅ **Liveness Verification** — bounded-concurrency TCP handshakes, never marks untested proxies dead
- 🚀 **Speed Test** — Fastest 10 of top-100 proxies, latency shown
- 📡 **Config Pinger** — Xray-core powered: single-config test (Results tab 🧪), Ping All / Deep Scan, retry/revive dead, tag-aware virtual list (320px), Xray auto-failover after 3 spawn errors, real TCP probe latency fallback, and **📂 Open Scanned Data** to load the configs received by the latest scan for pinging (also available from Results and auto-refreshed after every collection)
- 🏷️ **Smart Tagging** — `tls / reality / ws / grpc / kcp / cdn / xtls-flow / sni`
- 📋 **Results Viewer** — Per-protocol sections with Load-More pagination, Copy, single-config test + inline result (`✅ alive · TCP 210ms`), and **Open Scanned Data in Pinger** to jump straight to pinging the collected configs
- 🔍 **Deduplication** — Content-based keys ignoring fragment/query order; proxy dedup by `protocol|ip:port` (or rawLink hash)
- 🛡️ **Xray Path Management** — Bundled auto-download vs custom path, `PathManager` unified paths, PE/ELF/Mach-O arch check, version ≥ `1.8.0` gate, progress + validation + bundled reset. **The custom Xray path is remembered across restarts** in `~/.vasler/settings.json` and survives unrelated settings saves.
- ⏭️ **Drop Current Repo (Collector tab)** — while a collection is running, press **Drop Repo** to cancel only the repository currently being checked. The active download is aborted immediately, its partial results are skipped, and collection continues with the next repository.
- 🙈 **Hidden Launch (on/off for `Vasler.bat`) with tray icon** — Settings ▸ **Hidden launch** makes the next double-click of the portable `Vasler.bat` start the local server in the background with no console window left open. The on/off marker is `~/.vasler/hidden-launch.on` (written automatically with the setting); turn it off to get the normal console window back.
- 🖥️ **Tray icon in hidden mode** — while Vasler runs hidden, a lightweight notification-area icon (PowerShell + Windows Forms, no Electron) is shown. Double-click it or pick **Open Vasler** to reopen the UI; pick **Stop Vasler & Exit** to shut the server down and remove the icon. Settings ▸ **Stop server** does the same from the browser, and ending the `node.exe` process in Task Manager still works as a last resort if the tray helper cannot start.
- 📋 **Log Panel** — collapsible log with level filter (normalized levels), newest-first autoscroll when at the bottom, "copy visible" respecting the active filter, clear button, clean color-coded entries, and a compact corner strip when collapsed on narrow screens.
- 🌐 **Proxy & Mirror Fallback for Filtered Sources** — optional source proxy (`http://`, `https://`, `socks5://`, optional `user:pass@`) in Settings. GitHub raw/release/version fetches automatically fall back to public mirrors (jsDelivr CDN, allorigins, codetabs, corsproxy, r.jina.ai) when direct access fails; Telegram uses its mirror chain; Xray downloads and master-repo sync also use the proxy. The log shows which route worked.
- ⏱️ **Limits & Time Range** — `maxTotalConfigs / maxConfigsPerSource / maxRunMinutes`; graceful early finalization with partial export
- 🎨 **Dark & Light Themes** — Token-based design system, gradient accents, focus rings, prefers-reduced-motion
- 📤 **Export Results** — Atomic writes to `proxy_output/`: per-source `repositories/<source>/*.txt`, aggregates (`all_proxies_<ts>.txt`, `all_mtproto.txt`, `all_configs.txt`), `summary_*.json`, optional `proxies_*.csv` + `full_export_*.json` when toggled
- ♿ **Accessibility** — `role="tablist"/"tab"` with roving tabindex & arrow keys, `role="log"` + `aria-live`, `progressbar` semantics, `aria-hidden` on dead section
- ⬆️ **Updates** — `version.json` check (now correctly `2.2.0`)
- 🔒 **Security** — Server binds only to `127.0.0.1`, rejects cross-origin calls, whitelisted API channels, strict CSP, HTML-escaped logs, tmp-file registry cleanup, single-instance check
- 📱 **Responsive** — Sidebar → horizontal at ≤720px, log becomes fixed 34vh sheet, content padding compensation

---

## 📸 Screenshots

| Collector | Results | Pinger |
|-----------|---------|--------|
| ![Collector](https://raw.githubusercontent.com/xenonama/vasler/main/assets/screenshot-collector.jpg) | ![Results](https://raw.githubusercontent.com/xenonama/vasler/main/assets/screenshot-results.jpg) | ![Pinger](https://raw.githubusercontent.com/xenonama/vasler/main/assets/screenshot-pinger.jpg) |

| Repositories | Output | Settings |
|--------------|--------|----------|
| ![Repositories](https://raw.githubusercontent.com/xenonama/vasler/main/assets/screenshot-repositories.jpg) | ![Output](https://raw.githubusercontent.com/xenonama/vasler/main/assets/screenshot-output.jpg) | ![Settings](https://raw.githubusercontent.com/xenonama/vasler/main/assets/screenshot-settings.jpg) |

---

## 🚀 Installation

### From Source

```bash
# Clone the repository
git clone https://github.com/xenonama/vasler.git
cd vasler

# Install dependencies
npm install

# Build (tsc)
npm run build

# Build and start the local server (opens the UI in your browser)
npm start

# Build and run without opening the browser
npm run dev
```

The UI is served at `http://127.0.0.1:47821/` (set `VASLER_PORT` to change it).

Requires **Node ≥ 20**. No Electron or other desktop runtime.

### Windows one-click build (`build.bat`)

```bat
build.bat              :: opens an interactive build menu (portable ZIP / smoke test / run)
build.bat --yes        :: no menu: compile + smoke test + portable ZIP
build.bat --zip        :: compile + portable ZIP
build.bat --folder     :: compile + portable folder only
build.bat --test       :: compile + smoke test only (no ZIP)
build.bat --none       :: compile only (no ZIP, no smoke test)
build.bat --clean      :: remove dist\ and release\ first
build.bat --dry-run    :: show tool versions and plan, build nothing
build.bat --help       :: all options
```

Outputs go to `release\`: `release\Vasler-v<version>\` (portable folder with `Vasler.bat`) and `release\Vasler-Portable-v<version>.zip`.

### GitHub Actions workflow

`.github/workflows/build.yml` runs on `windows-latest` for pushes to `main`, `v*` tags and manual dispatches. It installs dependencies with `npm ci`, runs `build.bat --yes` (compile + smoke test + portable ZIP), and uploads the ZIP as a workflow artifact. When a `v*` tag matching `version.json` is pushed, it also publishes a GitHub Release with the portable ZIP attached.

---

## 🛠️ Architecture

```
src/
  types/index.ts         # ConfigTag, Proxy, Config, CollectionPhase, AppSettings, …
  core/
    path-manager.ts      # Single source of truth for every filesystem path
    settings.ts          # SettingsStore (typed load/save/clamp/reset)
    parser.ts            # Strict validation (IP/port/UUID/cipher/secret), tags, dedupe keys, HTML extraction
    validator.ts         # Bounded-concurrency TCP liveness (never kills untested)
    exporter.ts          # Atomic writes, TXT/CSV/JSON gating, 6-col CSV
    xray-manager.ts      # PE/ELF/Mach-O arch check, version gate, buildTestConfig(), tcpPing(), real tests
    net.ts               # Direct/proxy (HTTP CONNECT + SOCKS5) fetch, public mirror + JSON fallbacks
    collector.ts         # Dedupe, limits, deadline, multi-mirror Telegram, drop-current-repo abort, progress, try/finally lifecycle
  server/
    server.ts            # Local HTTP server, /api channels, SSE events, Xray resolve + failover
  renderer/
    index.html           # CSP + semantic tabs
    styles.css           # Token design system, gradients, pulse/sheens, responsive
    app.js               # fmt(), virtual scrolling, tag filter, repo chips, log smart-scroll
```

---

## 📝 Changelog

### v2.2.0 (current)
- **Changed:** Electron-free runtime — local Node.js HTTP server + browser UI, portable `Vasler.bat`, Windows `build.bat` one-click build and a GitHub Actions Windows build/release workflow.
- **Added:** remembered Xray path hardening (quoted/`~` paths normalized, path kept across unrelated saves, saved path shown in Settings even when auto-failover is active).
- **Added:** proxy-aware fetching + public mirror fallbacks (jsDelivr CDN, allorigins, codetabs, corsproxy, r.jina.ai) for GitHub, Telegram and other filtered sources, plus source proxy setting in Settings.
- **Added:** **Drop Repo** button in the Collector tab + `drop-current-repo` API — cancels only the repository being checked (aborts its active fetch) and continues with the next repository.
- **Added:** **Hidden launch** on/off setting — `Vasler.bat` reads `~/.vasler/hidden-launch.on` and starts the server in the background with PowerShell `Start-Process -WindowStyle Hidden` (no console window); the server keeps the marker in sync on save/reset/startup. Falls back to a normal window if the hidden start fails.
- **Added:** **Hidden-mode tray icon** (`scripts/windows/Vasler-tray.ps1`, plain PowerShell + Windows Forms) with **Open Vasler** / **Stop Vasler & Exit**; the server launches it with `--hidden`, plus `shutdown-server` API and Settings ▸ **Stop server** fallback. The icon disappears automatically when the server exits.
- **Added:** **Open Scanned Data** — Pinger button to (re)load the configs received by the last scan, Results button to open the same data straight in the Pinger, and automatic Pinger sync when a collection finishes. Ping All now guards against an empty scan.
- **Removed:** the old inert tray-icon setting from Settings and its `get-tray-status` / `toggle-tray` API channels; legacy `trayEnabled` is stripped from old settings files on load/save. (Replaced by the hidden-mode-only tray helper above.)
- **Changed:** repository auto-sync interval increased from 5 minutes to **3 hours** (label updated).
- **Fixed:** log panel toggle (clear arrow direction, correct scroll position when reopened, compact mobile collapsed strip) and log bugs (normalized levels, duplicate icons removed, filter-aware copy, empty-log copy guard, autoscroll behavior, safe text rendering, stable log text).
- **Removed:** drag-and-drop file import UI and its backend channel.

### v2.1.1
- **Fixed:** collector re-entry lock, empty-repo early return, awaited yields, disabled-repo skipping, `ensureCollector` outputDir sync, main `collector-error` propagation.
- **Fixed:** renderer `lastStatus` null deref, debounced settings save, `fetchSection` null-guard, `More` pagination, pinger IPC cap (200).
- **Fixed:** exporter CSV schema + timestamp dedup, `version.json` false update.
- **Added:** repos multi-select type filter.

### v2.1.0 / v2.0.0
- 39-bug sweep, Telegram 6-mirror chain, single-config test, PathManager, sandboxed IPC, UI redesign — see `version.json` changelog.

---

## 🤝 Contributing

PRs welcome. Run `npx tsc --noEmit && node --check src/renderer/app.js` before submitting.

---

## 📄 License

ISC
