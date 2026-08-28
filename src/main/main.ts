import { app, BrowserWindow, Menu, ipcMain, dialog, shell, Tray, nativeImage, NativeImage } from 'electron';
import * as path from 'path';
import * as fs from 'fs';
import axios from 'axios';
import { spawn } from 'child_process';
import { Collector } from '../core/collector';
import { PathManager } from '../core/path-manager';
import { SettingsStore } from '../core/settings';
import { XrayManager, MIN_XRAY_VERSION, XrayResolution } from '../core/xray-manager';
import { AppSettings, SingleTestResult } from '../types';

// ============================================================
//  Core singletons
// ============================================================
const paths = new PathManager(app.getPath('userData'), app.getAppPath().includes('app.asar') ? app.getPath('userData') : app.getAppPath());
const settingsStore = new SettingsStore(paths);
const xrayManager = new XrayManager(paths);

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let collector: Collector | null = null;
let trayEnabled = true;
let isQuitting = false;

// temp config files registry — cleaned on quit (bugfix: leaked ping_N.json)
const tempFiles = new Set<string>();
function registerTemp(file: string): void { tempFiles.add(file); }
function cleanupTemp(file: string): void {
    try { fs.rmSync(file, { force: true }); } catch {}
    tempFiles.delete(file);
}
function cleanupAllTemp(): void {
    for (const f of Array.from(tempFiles)) cleanupTemp(f);
    try { fs.rmSync(paths.tempDir, { recursive: true, force: true }); } catch {}
}

// ============================================================
//  Xray resolution + auto-failover
// ============================================================
let xrayCache: { resolution: XrayResolution; at: number } | null = null;
const XRAY_CACHE_TTL_MS = 30_000;

function invalidateXrayCache(): void { xrayCache = null; }

async function resolveActiveXray(force = false): Promise<XrayResolution> {
    if (!force && xrayCache && Date.now() - xrayCache.at < XRAY_CACHE_TTL_MS) return xrayCache.resolution;
    const resolution = await xrayManager.resolve(settingsStore.load().xrayPath);
    if (resolution.savedPath && resolution.source === 'auto') {
        sendLog(`⚠️ Saved Xray unusable (${resolution.validation?.reason || '?'}). Auto-failover → bundled binary.`, 'warning');
    }
    xrayCache = { resolution, at: Date.now() };
    return resolution;
}

/** Resolve a usable binary; auto-failover swaps to fallback when repeated spawn errors occur. */
async function requireXray(failoverCounter?: { fails: number }): Promise<string | null> {
    if (failoverCounter && failoverCounter.fails >= 3) {
        failoverCounter.fails = 0;
        const res = await resolveActiveXray(true);
        if (!res.activePath) return null;
        sendLog(`🔁 Auto-failover: switching Xray binary → ${res.activePath}`, 'info');
        return res.activePath;
    }
    const res = await resolveActiveXray();
    if (res.activePath && res.validation?.ok) return res.activePath;
    const reason = res.validation?.detail || res.validation?.reason || 'not found';
    sendLog(`⚠️ No usable Xray (${reason}). Download in Settings or select custom path.`, 'warning');
    return null;
}

function xrayInfoPayload(res: XrayResolution) {
    return {
        savedPath: res.savedPath,
        activePath: res.activePath,
        source: res.source,
        autoDownloadPath: res.autoDownloadPath,
        valid: !!(res.activePath && res.validation?.ok),
        version: res.validation?.version || null,
        reason: res.validation?.reason || null,
        detail: res.validation?.detail || null,
        minVersion: MIN_XRAY_VERSION
    };
}

// ============================================================
//  Helpers
// ============================================================
function sendLog(message: string, level: 'info' | 'success' | 'error' | 'warning' | 'debug'): void {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send('collector-log', { message, level, timestamp: new Date() });
}

function safeExternal(url: string): boolean {
    try { return /^https?:\/\//i.test(new URL(url).protocol); } catch { return false; }
}

// ============================================================
//  Real Xray ping with spawn-failure reporting (for failover)
// ============================================================
const SPAWN_ARG_VARIANTS: ((cfg: string) => string[])[] = [
    cfg => ['test', '-c', cfg],
    cfg => ['-test', '-c', cfg],
    cfg => ['-config', cfg]
];

async function pingWithXray(rawConfig: string, xrayPath: string, timeoutMs = 3000,
                            onError?: () => void): Promise<number> {
    let configFile = '';
    return new Promise((resolve) => {
        let settled = false;
        const done = (v: number) => { if (!settled) { settled = true; resolve(v); } };
        try {
            const configObj = XrayManager.buildTestConfig(rawConfig);
            if (!configObj) { done(-1); return; }

            paths.ensureDirSync(paths.tempDir);
            configFile = path.join(paths.tempDir, `ping_${Date.now()}_${Math.random().toString(36).slice(2)}.json`);
            registerTemp(configFile);
            fs.writeFileSync(configFile, JSON.stringify(configObj));

            // Fast path first: real TCP handshake to actual server
            const hp = XrayManager.extractHostPort(rawConfig);
            let variantIdx = 0;

            const runVariant = (): void => {
                if (settled) return;
                const args = SPAWN_ARG_VARIANTS[variantIdx](configFile);
                const proc = spawn(xrayPath, args);
                let output = '';
                let timer: NodeJS.Timeout | null = setTimeout(() => {
                    timer = null;
                    try { proc.kill(); } catch {}
                    cleanupTemp(configFile);
                    done(-1);
                }, timeoutMs + 1500);

                proc.stdout.on('data', (d) => { output += d.toString(); });
                proc.stderr.on('data', (d) => { output += d.toString(); });
                proc.on('error', () => {
                    if (timer) clearTimeout(timer);
                    cleanupTemp(configFile);
                    onError?.();          // signal failover counter
                    done(-1);
                });
                proc.on('close', (code) => {
                    if (timer) clearTimeout(timer);
                    timer = null;
                    cleanupTemp(configFile);
                    if (settled) return;
                    if (code !== 0 && variantIdx < SPAWN_ARG_VARIANTS.length - 1) { variantIdx++; runVariant(); return; }
                    if (code !== 0) { done(-1); return; }
                    const m = output.match(/latency\s*[:=]\s*([\d.]+)/i) || output.match(/([\d.]+)\s*ms/i);
                    if (hp && !m) {
                        // config OK but no timing reported — use real TCP latency
                        XrayManager.tcpPing(hp.host, hp.port, timeoutMs).then(done);
                        return;
                    }
                    done(m ? Math.round(parseFloat(m[1])) : -1);
                });
            };

            if (hp) {
                XrayManager.tcpPing(hp.host, hp.port, Math.min(timeoutMs, 2500)).then((tcpMs) => {
                    if (settled) return;
                    if (tcpMs > 0) { done(tcpMs); cleanupTemp(configFile); return; }   // server dead fast-path
                    runVariant();
                });
            } else {
                runVariant();
            }
        } catch {
            cleanupTemp(configFile);
            done(-1);
        }
    });
}

/** Feature: single-config deep test (xray validity + real TCP latency) */
async function testSingleConfig(raw: string, deep = false): Promise<SingleTestResult> {
    const result: SingleTestResult = { raw, valid: false, tcpMs: -1, xrayOk: false, detail: '' };
    const xrayPath = await requireXray();
    const hp = XrayManager.extractHostPort(raw);
    result.tcpMs = hp ? await XrayManager.tcpPing(hp.host, hp.port, deep ? 5000 : 3000) : -1;

    const cfg = XrayManager.buildTestConfig(raw);
    if (!xrayPath) { result.detail = 'No usable Xray binary'; return result; }
    if (!cfg) { result.detail = 'Malformed config link'; return result; }

    const ok = await new Promise<boolean>((resolve) => {
        paths.ensureDirSync(paths.tempDir);
        const file = path.join(paths.tempDir, `single_${Date.now()}.json`);
        registerTemp(file);
        try { fs.writeFileSync(file, JSON.stringify(cfg)); } catch { resolve(false); return; }
        const proc = spawn(xrayPath, ['test', '-c', file]);
        const killTimer = setTimeout(() => { try { proc.kill(); } catch {} resolve(false); }, 6000);
        proc.on('error', () => { clearTimeout(killTimer); resolve(false); });
        proc.on('close', (code) => { clearTimeout(killTimer); cleanupTemp(file); resolve(code === 0); });
    });

    result.xrayOk = ok;
    result.valid = ok && result.tcpMs >= 0;
    result.detail = ok
        ? (result.tcpMs >= 0 ? `TCP ${result.tcpMs}ms` : 'config valid, server unreachable')
        : 'Xray rejected config';
    return result;
}

// ============================================================
//  Window / tray
// ============================================================
function createTray(): Tray {
    let icon: NativeImage;
    try {
        const iconPath = path.join(app.getAppPath(), 'assets/icon.png');
        icon = fs.existsSync(iconPath)
            ? nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 })
            : nativeImage.createEmpty();
    } catch { icon = nativeImage.createEmpty(); }
    tray = new Tray(icon);
    tray.setToolTip('🚀 Vasler — Proxy Collector');
    updateTrayMenu();
    tray.on('click', toggleMainWindow);
    tray.on('double-click', showMainWindow);
    return tray;
}

function showMainWindow(): void {
    if (!mainWindow) return;
    mainWindow.show(); mainWindow.focus(); updateTrayMenu();
}
function hideMainWindow(): void { mainWindow?.hide(); updateTrayMenu(); }
function toggleMainWindow(): void {
    if (!mainWindow) return;
    mainWindow.isVisible() ? hideMainWindow() : showMainWindow();
}

function updateTrayMenu(): void {
    if (!tray) return;
    const visible = mainWindow?.isVisible() ?? false;
    tray.setContextMenu(Menu.buildFromTemplate([
        { label: '🚀 Vasler v2.1.1', enabled: false },
        { type: 'separator' },
        { label: visible ? '🔽 Hide' : '🔼 Show', click: toggleMainWindow },
        { label: '⏹️ Stop Collection', enabled: collector?.running ?? false, click: () => collector?.stop() },
        { type: 'separator' },
        { label: `📊 Proxies: ${collector?.stats.totalProxies ?? 0}`, enabled: false },
        { label: `📋 Configs: ${collector?.stats.totalConfigs ?? 0}`, enabled: false },
        { type: 'separator' },
        { label: '⚙️ Settings', click: () => { showMainWindow(); mainWindow?.webContents.send('switch-tab', 'settings'); } },
        { label: '❌ Quit', click: () => { isQuitting = true; app.quit(); } }
    ]));
}

function createMenu(): void {
    Menu.setApplicationMenu(Menu.buildFromTemplate([
        { label: 'File', submenu: [
            { label: 'Import Profile', click: () => mainWindow?.webContents.send('menu-import') },
            { label: 'Export Profile', click: () => mainWindow?.webContents.send('menu-export') },
            { type: 'separator' },
            { label: 'Toggle Tray', click: () => { trayEnabled = !trayEnabled; applyTrayState(); settingsStore.patch('trayEnabled', trayEnabled); } },
            { type: 'separator' }, { role: 'quit' }
        ]},
        { label: 'View', submenu: [
            { role: 'reload' }, { role: 'toggleDevTools' },
            { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
            { type: 'separator' }, { role: 'togglefullscreen' }
        ]},
        { label: 'Help', submenu: [{ label: 'About Vasler', click: showAbout }] }
    ]));
}

function applyTrayState(): void {
    if (trayEnabled) { if (!tray) createTray(); }
    else if (tray) { tray.destroy(); tray = null; }
}

function showAbout(): void {
    dialog.showMessageBox(mainWindow!, {
        type: 'info', title: 'About Vasler',
        message: 'Vasler v2.1.1\nProfessional Proxy & Config Collector',
        detail: 'Electron • TypeScript • contextIsolation'
    });
}

// ============================================================
//  Collector wiring
// ============================================================
function ensureCollector(outputDir?: string): Collector {
    if (!collector) {
        collector = new Collector(paths, paths.repositoriesFile);
        collector.on('log', d => { if (!mainWindow || mainWindow.isDestroyed()) return; mainWindow.webContents.send('collector-log', d); });
        collector.on('status', s => { if (!mainWindow || mainWindow.isDestroyed()) return; mainWindow.webContents.send('collector-status', s); });
        collector.on('complete', stats => {
            if (!mainWindow || mainWindow.isDestroyed()) return;
            mainWindow.webContents.send('collector-complete', stats);
            if (tray) { tray.setToolTip(`🚀 Vasler — ${stats.totalProxies} proxies`); updateTrayMenu(); }
        });
        collector.on('error', e => { if (!mainWindow || mainWindow.isDestroyed()) return; mainWindow.webContents.send('collector-error', e); });
    }
    // keep output dir in sync with Settings, but never yank it mid-run
    if (outputDir && !collector.running) {
        let resolved = paths.resolveOutput(outputDir);
        // Final guard: if somehow still inside app.asar, force default
        if (resolved.includes('app.asar')) resolved = paths.defaultOutputDir();
        try { paths.ensureDirSync(resolved); } catch { resolved = paths.defaultOutputDir(); try { paths.ensureDirSync(resolved); } catch {} }
        collector.outputDir = resolved;
    }
    return collector;
}

async function initializeRepositories(): Promise<void> {
    try {
        const c = ensureCollector();
        await c.loadRepositories();
        c.outputDir = paths.defaultOutputDir();
        pushRepositories();
        checkForNewRepositories().catch(() => {});
    } catch (err) {
        console.error('init repos failed:', err);
    }
}

function pushRepositories(): void {
    if (!collector || !mainWindow || mainWindow.isDestroyed()) return;
    const obj: Record<string, unknown> = {};
    for (const [name, repo] of collector.getRepositories()) obj[name] = repo;
    mainWindow.webContents.send('repositories-loaded', obj);
}

const MASTER_REPO_URL = 'https://raw.githubusercontent.com/xenonama/vasler-repo-list/refs/heads/main/repositories.json';
async function fetchMasterRepos(): Promise<Record<string, any> | null> {
    try {
        const res = await fetch(MASTER_REPO_URL);
        if (!res.ok) return null;
        const data: any = await res.json();
        const repos = data.repositories && typeof data.repositories === 'object' ? data.repositories : data;
        const out: Record<string, any> = {};
        for (const [name, repo] of Object.entries(repos)) {
            if (['version', 'lastUpdated', '_comment', 'meta', 'repositories'].includes(name)) continue;
            const files = (repo as any)?.files;
            if (Array.isArray(files) && files.length) out[name] = { type: (repo as any).type || 'proxy_list', files };
        }
        return Object.keys(out).length ? out : null;
    } catch { return null; }
}

async function checkForNewRepositories(): Promise<void> {
    if (!collector) return;
    const master = await fetchMasterRepos();
    if (!master) return;
    const fresh: Record<string, any> = {};
    for (const [name, repo] of Object.entries(master)) {
        if (!collector.getRepositories().has(name)) fresh[name] = repo;
    }
    if (Object.keys(fresh).length && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('new-repositories-available', { count: Object.keys(fresh).length, repositories: fresh });
    }
}

// ============================================================
//  IPC surface
// ============================================================
function setupIpcHandlers(): void {

    // ---- window ----
    ipcMain.handle('minimize-window', () => { trayEnabled && tray ? hideMainWindow() : mainWindow?.minimize(); });
    ipcMain.handle('maximize-window', () => { if (mainWindow?.isMaximized()) mainWindow.unmaximize(); else mainWindow?.maximize(); });
    ipcMain.handle('close-window', () => { trayEnabled && tray ? hideMainWindow() : (isQuitting = true, mainWindow?.close()); });

    // ---- tray ----
    ipcMain.handle('toggle-tray', (_e, enabled: boolean) => {
        trayEnabled = !!enabled; applyTrayState(); settingsStore.patch('trayEnabled', trayEnabled);
        return trayEnabled;
    });
    ipcMain.handle('get-tray-status', () => trayEnabled);

    // ---- settings ----
    ipcMain.handle('get-settings', () => settingsStore.load());
    ipcMain.handle('save-settings', (_e, partial: Partial<AppSettings>) => {
        if (!partial || typeof partial !== 'object') return false;
        const saved = settingsStore.save(partial);
        if (typeof saved.trayEnabled === 'boolean' && saved.trayEnabled !== trayEnabled) {
            trayEnabled = saved.trayEnabled; applyTrayState();
        }
        return true;
    });
    ipcMain.handle('reset-settings', () => { settingsStore.reset(); return settingsStore.load(); });

    // ---- repositories ----
    ipcMain.handle('load-repositories', async () => { await ensureCollector().loadRepositories(); pushRepositories(); return true; });
    ipcMain.handle('add-repository', async (_e, name: string, repo: any) => {
        if (typeof name !== 'string' || !name.trim()) return { success: false, error: 'Name is empty' };
        if (name.length > 120) return { success: false, error: 'Name too long (max 120)' };
        if (!repo || !Array.isArray(repo.files) || !repo.files.length) return { success: false, error: 'No URLs/channels provided' };
        const files = repo.files.map(String).map((s: string) => s.trim()).filter(Boolean);
        if (!files.length) return { success: false, error: 'All links were blank' };
        const c = ensureCollector();
        // a fresh collector that was never loaded must not overwrite the file with an empty map
        if (c.getRepositories().size === 0) await c.loadRepositories();
        const replaced = c.getRepositories().has(name.trim());
        await c.addRepository(name.trim(), { type: String(repo.type || 'proxy_list'), files });
        pushRepositories();
        return { success: true, replaced };
    });
    ipcMain.handle('remove-repository', async (_e, name: string) => {
        await ensureCollector().removeRepository(String(name)); pushRepositories(); return true;
    });
    ipcMain.handle('get-repositories', () => {
        const obj: Record<string, unknown> = {};
        for (const [n, r] of ensureCollector().getRepositories()) obj[n] = r;
        return obj;
    });
    ipcMain.handle('save-repositories-status', async (_e, status: Record<string, boolean>) => {
        try {
            if (!status || typeof status !== 'object') return false;
            const file = paths.repositoriesFile;
            let repos: Record<string, unknown> = {};
            if (fs.existsSync(file)) {
                const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
                repos = data.repositories || data; // wrapper or legacy flat
                if (repos === data) {
                    // flat: strip meta keys
                    for (const k of Object.keys(repos)) {
                        if (['version', 'lastUpdated', '_comment', 'meta', 'status', 'repositories'].includes(k)) delete (repos as any)[k];
                    }
                }
            }
            fs.writeFileSync(file, JSON.stringify({ repositories: repos, status }, null, 2));
            // live-sync so an immediate Start Collection honours the toggles
            if (collector && collector.getRepositories().size > 0) {
                collector.applyStatusMap(status);
            }
            return true;
        } catch { return false; }
    });
    ipcMain.handle('get-repositories-status', async () => {
        try {
            const file = paths.repositoriesFile;
            if (!fs.existsSync(file)) return {};
            return JSON.parse(fs.readFileSync(file, 'utf-8')).status || {};
        } catch { return {}; }
    });
    ipcMain.handle('sync-repositories', async () => {
        try {
            const master = await fetchMasterRepos();
            if (!master) return { success: false, count: 0, error: 'Fetch failed' };
            let count = 0;
            const c = ensureCollector();
            for (const [name, repo] of Object.entries(master)) {
                if (!c.getRepositories().has(name)) { await c.addRepository(name, repo as any); count++; }
            }
            pushRepositories();
            return { success: true, count };
        } catch (err: any) { return { success: false, count: 0, error: err.message }; }
    });

    // ---- collection ----
    ipcMain.handle('start-collection', async (_e, userSettings: Partial<AppSettings>) => {
        const merged = settingsStore.save(userSettings || {});
        const c = ensureCollector(merged.outputDir);
        try {
            await c.loadRepositories();
            sendLog('🚀 Starting collection…', 'info');
            await c.start(merged);
        } catch (err: any) {
            // surface the failure to the renderer so Start/Stop buttons resync
            sendLog(`❌ Collection failed: ${err.message}`, 'error');
            if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('collector-error', { message: err.message });
            }
            throw err; // invoke() rejection lets renderer catch{} reset its own state
        } finally {
            updateTrayMenu();
        }
    });
    ipcMain.handle('stop-collection', async () => {
        collector?.stop();
        updateTrayMenu();
        return true;
    });

    ipcMain.handle('get-results', () => {
        if (!collector) return { totalProxies: 0, totalConfigs: 0, sources: '0/0', duration: '0', duplicates: 0, rejected: 0 };
        const s = collector.stats;
        return {
            totalProxies: s.totalProxies,
            totalConfigs: s.totalConfigs,
            sources: `${s.successfulSources}/${s.totalSources}`,
            duration: (((s.endTime || new Date()).getTime() - s.startTime.getTime()) / 1000).toFixed(1),
            duplicates: s.duplicatesSkipped,
            rejected: s.rejectedLines
        };
    });

    ipcMain.handle('get-proxies', (_e, type: string, limit: number) => {
        if (!collector) return [];
        const cap = Math.max(1, Math.min(Number(limit) || 20000, 200000));
        if (String(type) === 'configs') return collector.configs.slice(0, cap).map(c => c.raw);
        const bucket = collector.proxies.get(String(type));
        if (!bucket) return [];
        const out: string[] = [];
        for (const p of bucket.values()) {
            if (out.length >= cap) break;
            out.push(p.rawLink || `${p.ip}:${p.port}`);
        }
        return out;
    });

    ipcMain.handle('get-configs-by-type', (_e, protocol: string, limit: number) => {
        if (!collector) return [];
        const cap = Math.max(1, Math.min(Number(limit) || 20000, 200000));
        let configs = collector.configs;
        if (protocol !== 'all') configs = configs.filter(c => c.protocol === protocol);
        return configs.slice(0, cap).map(c => ({ raw: c.raw, tags: c.tags || [] }));
    });

    // ---- pinger / testing ----
    ipcMain.handle('ping-all-configs', async (_e, configs: string[]) => {
        const latencies: Record<string, number> = {};
        const failover = { fails: 0 };
        const list = (Array.isArray(configs) ? configs : []).map(String).slice(0, 200);
        const xrayBase = await requireXray();
        if (!xrayBase) { for (const raw of list) latencies[raw] = -1; return { latencies }; }
        let current = xrayBase;
        let i = 0;
        for (const raw of list) {
            i++;
            if (i % 10 === 0) sendLog(`⏳ Ping ${i}/${list.length}…`, 'debug');
            const ms = await pingWithXray(raw, current, 3000, () => { failover.fails++; });
            latencies[raw] = ms;
            if (ms === -1) failover.fails++; else failover.fails = 0;
            const swapped = await requireXray(failover);
            if (swapped && swapped !== current) current = swapped;
        }
        sendLog(`✅ Ping complete: ${list.length} tested`, 'success');
        return { latencies };
    });

    ipcMain.handle('ping-single-config', async (_e, raw: string) => {
        const xrayPath = await requireXray();
        if (!xrayPath) return { latency: -1 };
        return { latency: await pingWithXray(String(raw), xrayPath, 3000) };
    });

    ipcMain.handle('deep-scan-configs', async (_e, configs: string[]) => {
        const latencies: Record<string, number> = {};
        const failover = { fails: 0 };
        const list = (Array.isArray(configs) ? configs : []).map(String).slice(0, 200);
        let current = await requireXray();
        if (!current) { for (const raw of list) latencies[raw] = -1; return { latencies }; }
        let i = 0;
        for (const raw of list) {
            i++;
            if (i % 10 === 0) sendLog(`🔥 Deep scan ${i}/${list.length}…`, 'debug');
            let best = -1;
            for (let attempt = 0; attempt < 3; attempt++) {
                const ms = await pingWithXray(raw, current, 5000, () => { failover.fails++; });
                if (ms > 0) { best = best === -1 ? ms : Math.min(best, ms); failover.fails = 0; }
                else failover.fails++;
                if (best > 0 && best < 100) break;
                const swapped = await requireXray(failover);
                if (swapped && swapped !== current) { current = swapped; sendLog(`🔁 Failover → ${swapped}`, 'info'); }
            }
            latencies[raw] = best;
        }
        sendLog(`🔥 Deep scan complete: ${list.length} tested`, 'success');
        return { latencies };
    });

    ipcMain.handle('ping-single-config-deep', async (_e, raw: string) => {
        const xrayPath = await requireXray();
        if (!xrayPath) return { latency: -1 };
        let best = -1;
        for (let attempt = 0; attempt < 3; attempt++) {
            const ms = await pingWithXray(String(raw), xrayPath, 5000);
            if (ms > 0) best = best === -1 ? ms : Math.min(best, ms);
            if (best > 0 && best < 100) break;
        }
        return { latency: best };
    });

    /** Feature: single config test */
    ipcMain.handle('test-single-config', async (_e, payload: { raw: string; deep?: boolean }) => {
        const raw = typeof payload === 'string' ? payload : String(payload?.raw || '');
        const deep = typeof payload === 'object' && !!payload?.deep;
        if (!raw) return { raw: '', valid: false, tcpMs: -1, xrayOk: false, detail: 'empty input' };
        return testSingleConfig(raw.slice(0, 4096), deep);
    });

    // ---- xray management ----
    ipcMain.handle('get-xray-path', () => settingsStore.load().xrayPath || null);
    ipcMain.handle('set-xray-path', async (_e, candidate: string) => {
        const p = String(candidate || '');
        if (!p) return { success: false, error: 'Empty path' };
        const fc = xrayManager.validateFile(p);
        if (!fc.ok) return { success: false, error: `${fc.reason}: ${fc.detail}` };
        const full = await xrayManager.validateFull(p);
        if (!full.ok) return { success: false, error: `${full.reason}: ${full.detail}` };
        settingsStore.patch('xrayPath', p);
        invalidateXrayCache();
        return { success: true, version: full.version };
    });
    ipcMain.handle('xray-get-info', async (_e, force?: boolean) =>
        xrayInfoPayload(await resolveActiveXray(!!force)));
    ipcMain.handle('xray-validate', async () =>
        xrayInfoPayload(await resolveActiveXray(true)));
    ipcMain.handle('xray-reset', async () => {
        settingsStore.remove('xrayPath');
        invalidateXrayCache();
        return xrayInfoPayload(await resolveActiveXray(true));
    });
    ipcMain.handle('select-xray-file', async () => {
        const res = await dialog.showOpenDialog(mainWindow!, {
            title: 'Select Xray executable',
            properties: ['openFile'],
            filters: process.platform === 'win32'
                ? [{ name: 'Executable', extensions: ['exe'] }, { name: 'All Files', extensions: ['*'] }]
                : [{ name: 'All Files', extensions: ['*'] }]
        });
        return (!res.canceled && res.filePaths.length) ? res.filePaths[0] : null;
    });

    ipcMain.handle('download-xray', async () => {
        const win = mainWindow; if (!win) return { success: false, error: 'No window' };
        try {
            const info = xrayManager.getDownloadInfo(process.platform);
            if (!info) return { success: false, error: `Unsupported platform ${process.platform}/${process.arch}` };
            const dir = xrayManager.ensureDefaultDir();
            const zipPath = path.join(dir, 'xray.zip');
            win.webContents.send('xray-download-progress', { progress: 0, status: 'start' });

            const res = await axios({ method: 'get', url: info.url, responseType: 'stream', timeout: 120000 });
            const total = parseInt((res.headers['content-length'] as string) || '0', 10);
            let loaded = 0;
            res.data.on('data', (chunk: Buffer) => {
                loaded += chunk.length;
                win.webContents.send('xray-download-progress', {
                    progress: total ? Math.round(loaded * 100 / total) : 0, status: 'downloading'
                });
            });
            const writer = fs.createWriteStream(zipPath);
            res.data.pipe(writer);
            await new Promise<void>((resolve, reject) => { writer.on('finish', resolve); writer.on('error', reject); });

            const AdmZip = require('adm-zip');
            new AdmZip(zipPath).extractAllTo(dir, true);
            fs.rmSync(zipPath, { force: true });
            if (process.platform !== 'win32') { try { fs.chmodSync(path.join(dir, info.fileName), '755'); } catch {} }

            invalidateXrayCache();
            const validation = await xrayManager.validateFull(path.join(dir, info.fileName));
            win.webContents.send('xray-download-progress', { progress: 100, status: 'done' });
            if (!validation.ok) return { success: false, error: `Post-download validation failed (${validation.reason})` };
            return { success: true, path: path.join(dir, info.fileName), version: validation.version };
        } catch (err: any) {
            win.webContents.send('xray-download-progress', { progress: 0, status: 'error', error: err.message });
            return { success: false, error: err.message };
        }
    });

    // ---- misc ----
    ipcMain.handle('select-directory', async () => {
        const res = await dialog.showOpenDialog(mainWindow!, { properties: ['openDirectory'] });
        return res.filePaths[0] || '';
    });
    ipcMain.handle('open-output', (_e, dir: string) => {
        const p = paths.resolveOutput(String(dir || ''));
        if (fs.existsSync(p)) shell.openPath(p);
    });
    ipcMain.handle('open-external', (_e, url: string) => {
        if (safeExternal(String(url))) return shell.openExternal(String(url));
    });
    ipcMain.handle('check-update', async (_e, currentVersion: string) => {
        try {
            const res = await fetch('https://raw.githubusercontent.com/xenonama/vasler/main/version.json');
            if (!res.ok) return { hasUpdate: false, error: `HTTP ${res.status}` };
            const data: any = await res.json();
            const latest = String(data.version || '0.0.0');
            return {
                hasUpdate: latest !== String(currentVersion),
                latestVersion: latest,
                changelog: data.changelog || '',
                downloadUrl: data.downloadUrl || 'https://github.com/xenonama/vasler/releases/latest'
            };
        } catch (err: any) { return { hasUpdate: false, error: err.message }; }
    });
}

// ============================================================
//  Window bootstrap
// ============================================================
function createWindow(): void {
    trayEnabled = settingsStore.load().trayEnabled !== false;

    mainWindow = new BrowserWindow({
        width: 1180, height: 820, minWidth: 720, minHeight: 560,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            spellcheck: false
        },
        backgroundColor: '#0d1117',
        frame: false, show: false,
        icon: path.join(app.getAppPath(), 'assets/icon.png')
    });

    // dist/renderer (copied by build) first, src/renderer fallback for dev without copy
    const rendererCandidates = [
        path.join(__dirname, '../renderer/index.html'),
        path.join(app.getAppPath(), 'src/renderer/index.html')
    ];
    const indexHtml = rendererCandidates.find(p => fs.existsSync(p)) || rendererCandidates[0];
    mainWindow.loadFile(indexHtml);

    mainWindow.once('ready-to-show', () => {
        mainWindow?.show();
        if (trayEnabled) createTray();
        initializeRepositories();
        setTimeout(async () => {
            const res = await resolveActiveXray(true);
            if (res.activePath) {
                sendLog(`✅ Xray ready: v${res.validation?.version} (${res.source === 'auto' ? 'bundled' : 'custom'} @ ${res.activePath})`, 'success');
            } else {
                sendLog(`⚠️ No Xray binary (${res.validation?.detail || 'not found'}). Use ⬇ Download or 📂 Change Path in Settings.`, 'warning');
            }
        }, 1500);
    });

    if (process.argv.includes('--dev')) mainWindow.webContents.openDevTools();

    mainWindow.on('closed', () => { mainWindow = null; });
    mainWindow.on('minimize', (...args: unknown[]) => {
        if (trayEnabled && tray) {
            (args[0] as any)?.preventDefault?.();
            mainWindow?.hide();
        }
    });
    mainWindow.on('close', (event) => {
        if (!isQuitting && trayEnabled && tray) { event.preventDefault(); mainWindow?.hide(); }
    });

    createMenu();
    setupIpcHandlers();

    // hardening: block popups/window.open
    mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
}

// ============================================================
//  App lifecycle
// ============================================================
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
    app.quit();
} else {
    app.on('second-instance', showMainWindow);
    app.whenReady().then(createWindow);
}

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('activate', () => { if (!mainWindow) createWindow(); });
app.on('before-quit', () => {
    isQuitting = true;
    collector?.stop();
    if (tray) { tray.destroy(); tray = null; }
    cleanupAllTemp();
});
