# 🚀 Vasler v2.1.1 — Professional Proxy & Config Collector

> **Vasler v2.1.1** is a secure, high-performance desktop app built with **Electron 44 + TypeScript** for collecting, validating and exporting proxies & V2Ray configs from GitHub, Telegram and custom sources — with **39 bug fixes, 3 new features, sandbox-hardened IPC and a full UI redesign**.

---

## ✨ What's New in v2.1.1

- **Collector re-entry fixed** — `Collector.start()` can now be run repeatedly (deadlock-free `try/finally` + `collector-error` channel; export/verification exceptions no longer brick the Start button).
- **Repositories multi-filter** — type chips (`All / Proxy lists / V2Ray / MTProto / Telegram / GFW`) are multi-select; shows `N of M shown`, preserves enable/disable per repo.
- **Smarter Telegram collector** — 6-way mirror chain (`t.me` live → Wayback snapshot → reader-view → allorigins/corsproxy/codetabs proxy views → Google cache), preferred-mirror promotion, correct MTProto `dd` secret handling, visible success logs.
- **Exports honoured** — `TXT / CSV / JSON` toggles actually gate file creation; timestamp collisions fixed; CSV schema now correct 6-column quoted output.
- **UX fixes** — inline two-click delete (no native `confirm()` quirk), explicit add-repo status line, black-screen renderer fallback, SVG window controls, smart log autoscroll + live region, disabled-repo aware totals.

See `version.json` / `CHANGELOG.md` for the full list.

---

## ✨ Features

- 📥 **Proxy Collection** — HTTP, HTTPS, SOCKS4, SOCKS5, MTProto (validated secrets)
- 🛸 **V2Ray Configs** — VMess (base64-JSON + URL), VLess, Trojan, Shadowsocks (SIP002 + plain)
- 📂 **Repository Manager** — Add / remove / sync from GitHub, per-repo enable/disable, **multi-type filter**, Telegram channels, per-URL copy chips, bulk delete (two-click confirm)
- 🔄 **GitHub Sync** — Master repo list at `xenonama/vasler-repo-list`; detects new repos (`new-repositories-available`)
- ✅ **Liveness Verification** — bounded-concurrency TCP handshakes, never marks untested proxies dead
- 🚀 **Speed Test** — Fastest 10 of top-100 proxies, latency shown
- 📡 **Config Pinger** — Xray-core powered: single-config test (Results tab 🧪), Ping All / Deep Scan, retry/revive dead, tag-aware virtual list (320px), Xray auto-failover after 3 spawn errors, real TCP probe latency fallback
- 🏷️ **Smart Tagging** — `tls / reality / ws / grpc / kcp / cdn / xtls-flow / sni`
- 📋 **Results Viewer** — Per-protocol sections with Load-More pagination, Copy, single-config test + inline result (`✅ alive · TCP 210ms`)
- 🔍 **Deduplication** — Content-based keys ignoring fragment/query order; proxy dedup by `protocol|ip:port` (or rawLink hash)
- 🛡️ **Xray Path Management** — Bundled auto-download vs custom path, `PathManager` unified paths, PE/ELF/Mach-O arch check, version ≥ `1.8.0` gate, progress + validation + bundled reset
- ⏱️ **Limits & Time Range** — `maxTotalConfigs / maxConfigsPerSource / maxRunMinutes`; graceful early finalization with partial export
- 🎨 **Dark & Light Themes** — Token-based design system, gradient accents, focus rings, prefers-reduced-motion
- 🖥️ **System Tray** — Click/hide, context menu with live counts, respects `trayEnabled`
- 📤 **Export Results** — Atomic writes to `proxy_output/`: per-source `repositories/<source>/*.txt`, aggregates (`all_proxies_<ts>.txt`, `all_mtproto.txt`, `all_configs.txt`), `summary_*.json`, optional `proxies_*.csv` + `full_export_*.json` when toggled
- ♿ **Accessibility** — `role="tablist"/"tab"` with roving tabindex & arrow keys, `role="log"` + `aria-live`, `progressbar` semantics, `aria-hidden` on dead section
- ⬆️ **Updates** — `version.json` check (now correctly `2.1.1`)
- 🔒 **Security** — Sandboxed renderer (`contextIsolation:true`, `sandbox:true`, `preload.js` whitelist), CSP hardened, `will-navigate` denied, HTML-escaped logs, tmp-file registry cleanup, single-instance lock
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

# Build (tsc + renderer asset copy with syntax gate)
npm run build

# Start the application
npm start
# Development mode (with DevTools)
npm run dev
```

### Packaged

```bash
npm run pack      # —dir (unpacked)
npm run dist      # platform package
npm run build:win # Windows NSIS
npm run build:mac # macOS DMG
npm run build:linux # Linux AppImage
```

Requires **Node ≥ 20**, **Electron 44**.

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
    collector.ts         # Dedupe, limits, deadline, multi-mirror Telegram, progress, try/finally lifecycle
  main/
    preload.ts → preload.js  # contextBridge whitelist (invoke + on)
    main.ts              # Window/tray/menu, Xray resolve + failover, temp registry, IPC surface
  renderer/
    index.html           # CSP + semantic tabs
    styles.css           # Token design system, gradients, pulse/sheens, responsive
    app.js               # fmt(), virtual scrolling, tag filter, repo chips, log smart-scroll
```

---

## 📝 Changelog

### v2.1.1 (current)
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
