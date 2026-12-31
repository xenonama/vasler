import * as http from 'http';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { spawn } from 'child_process';
import AdmZip from 'adm-zip';
import { Collector } from '../core/collector';
import { PathManager } from '../core/path-manager';
import { SettingsStore } from '../core/settings';
import { XrayManager, MIN_XRAY_VERSION, XrayResolution } from '../core/xray-manager';
import { fetchJsonSmart, smartFetch, isValidProxyUrl } from '../core/net';
import { AppSettings, SingleTestResult } from '../types';

// ============================================================
//  Core singletons (no Electron — plain Node + browser UI)
// ============================================================
const rootDir = path.join(__dirname, '..', '..');
const paths = new PathManager(undefined, rootDir);
const settingsStore = new SettingsStore(paths);
const xrayManager = new XrayManager(paths);

let collector: Collector | null = null;

// temp config files registry — cleaned on quit
const tempFiles = new Set<string>();
function registerTemp(file: string): void { tempFiles.add(file); }
function cleanupTemp(file: string): void {
    try { fs.rmSync(file, { force: true }); } catch { /* noop */ }
    tempFiles.delete(file);
}
function cleanupAllTemp(): void {
    for (const f of Array.from(tempFiles)) cleanupTemp(f);
    try { fs.rmSync(paths.tempDir, { recursive: true, force: true }); } catch { /* noop */ }
}

// ============================================================
//  Browser event bridge (Server-Sent Events)
// ============================================================
const sseClients = new Set<http.ServerResponse>();

function emit(channel: string, payload?: unknown): void {
    if (!sseClients.size) return;
    const frame = `data: ${JSON.stringify({ channel, payload })}\n\n`;
    for (const res of sseClients) {
        try { res.write(frame); } catch { sseClients.delete(res); }
    }
}

function sendLog(message: string, level: 'info' | 'success' | 'error' | 'warning' | 'debug'): void {
    emit('collector-log', { message, level, timestamp: new Date() });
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
function openWithSystem(target: string): void {
    try {
        if (process.platform === 'win32') {
            spawn('explorer', [target], { detached: true, stdio: 'ignore' }).unref();
        } else if (process.platform === 'darwin') {
            spawn('open', [target], { detached: true, stdio: 'ignore' }).unref();
        } else {
            spawn('xdg-open', [target], { detached: true, stdio: 'ignore' }).unref();
        }
    } catch { /* noop */ }
}

function safeExternal(url: string): boolean {
    try { return /^https?:$/.test(new URL(url).protocol); } catch { return false; }
}

// ============================================================
//  Hidden-mode tray helper (Windows only, no Electron)
//  When Vasler.bat starts the server hidden (--hidden), a tiny PowerShell
//  WinForms helper adds a notification-area icon so the user can open the UI
//  or stop the server without Task Manager. If it cannot start, the Settings
//  "Stop server" button and Task Manager still work.
// ============================================================
const HIDDEN_MODE = process.argv.includes('--hidden');
let trayProc: ReturnType<typeof spawn> | null = null;

function startTrayHelper(port: number): void {
    if (!HIDDEN_MODE || process.platform !== 'win32' || trayProc) return;
    const script = path.join(rootDir, 'scripts', 'windows', 'Vasler-tray.ps1');
    if (!fs.existsSync(script)) {
        console.error(`Tray helper not found: ${script}`);
        return;
    }
    try {
        const child = spawn('powershell.exe', [
            '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
            '-File', script, '-ServerPid', String(process.pid), '-Port', String(port)
        ], { cwd: rootDir, stdio: 'ignore', windowsHide: true });
        // Note: not detached — detached PowerShell exits before running the script.
        // The helper watches our PID and closes itself if the server goes away.
        child.on('error', (err) => { console.error('Tray helper failed to start:', err.message); });
        child.unref();
        trayProc = child;
        // No kill on shutdown: the helper notices our PID is gone and removes
        // its icon cleanly (a killed PowerShell can leave a ghost tray icon).
    } catch (err: any) {
        console.error('Tray helper failed to start:', err?.message || err);
    }
}

/**
 * Mirror the "Hidden launch" setting into a tiny marker file that the portable
 * Vasler.bat checks on startup. The .bat cannot parse settings.json, so this
 * on/off flag is what makes double-clicking it start the server without a
 * console window.
 */
function syncHiddenLaunchFlag(hidden: boolean): void {
    try {
        paths.ensureDirSync(paths.userDataDir);
        if (hidden) fs.writeFileSync(paths.hiddenLaunchFlag, 'on\r\n', 'utf-8');
        else fs.rmSync(paths.hiddenLaunchFlag, { force: true });
    } catch (err) {
        console.error('Failed to update hidden-launch flag:', err);
    }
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
                    try { proc.kill(); } catch { /* noop */ }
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
        const killTimer = setTimeout(() => { try { proc.kill(); } catch { /* noop */ } resolve(false); }, 6000);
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
//  Collector wiring
// ============================================================
function ensureCollector(outputDir?: string): Collector {
    if (!collector) {
        collector = new Collector(paths, paths.repositoriesFile);
        collector.on('log', d => emit('collector-log', d));
        collector.on('status', s => emit('collector-status', s));
        collector.on('complete', stats => emit('collector-complete', stats));
        collector.on('error', e => emit('collector-error', e));
    }
    // keep output dir in sync with Settings, but never yank it mid-run
    if (outputDir && !collector.running) {
        let resolved = paths.resolveOutput(outputDir);
        if (resolved.includes('app.asar')) resolved = paths.defaultOutputDir();
        try { paths.ensureDirSync(resolved); } catch { resolved = paths.defaultOutputDir(); try { paths.ensureDirSync(resolved); } catch { /* noop */ } }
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
        checkForNewRepositories().catch(() => { /* noop */ });
    } catch (err) {
        console.error('init repos failed:', err);
    }
}

function pushRepositories(): void {
    if (!collector) return;
    const obj: Record<string, unknown> = {};
    for (const [name, repo] of collector.getRepositories()) obj[name] = repo;
    emit('repositories-loaded', obj);
}

const MASTER_REPO_URL = 'https://raw.githubusercontent.com/xenonama/vasler-repo-list/refs/heads/main/repositories.json';
async function fetchMasterRepos(): Promise<Record<string, any> | null> {
    try {
        const { data, via } = await fetchJsonSmart(MASTER_REPO_URL, {
            proxy: settingsStore.load().proxyUrl,
            timeoutMs: 15000
        });
        if (via !== 'direct' && via !== 'proxy') sendLog(`🌐 Master repo list fetched via ${via}`, 'debug');
        if (!data || typeof data !== 'object') return null;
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
    if (Object.keys(fresh).length) {
        emit('new-repositories-available', { count: Object.keys(fresh).length, repositories: fresh });
    }
}

// ============================================================
//  API surface (HTTP POST /api/<channel>)
// ============================================================
type Handler = (...args: any[]) => unknown | Promise<unknown>;
const handlers: Record<string, Handler> = {

    // ---- settings ----
    'get-settings': () => settingsStore.load(),
    'save-settings': (partial: Partial<AppSettings>) => {
        if (!partial || typeof partial !== 'object') return false;
        if (partial.proxyUrl !== undefined && partial.proxyUrl !== null && !isValidProxyUrl(String(partial.proxyUrl))) {
            throw new Error('Invalid proxy URL — use http://host:port or socks5://host:port');
        }
        const saved = settingsStore.save(partial);
        if (partial.hiddenLaunch !== undefined) syncHiddenLaunchFlag(saved.hiddenLaunch);
        return true;
    },
    'reset-settings': () => {
        const fresh = settingsStore.reset();
        syncHiddenLaunchFlag(fresh.hiddenLaunch);
        return fresh;
    },

    // ---- repositories ----
    'load-repositories': async () => { await ensureCollector().loadRepositories(); pushRepositories(); return true; },
    'add-repository': async (name: string, repo: any) => {
        if (typeof name !== 'string' || !name.trim()) return { success: false, error: 'Name is empty' };
        if (name.length > 120) return { success: false, error: 'Name too long (max 120)' };
        if (!repo || !Array.isArray(repo.files) || !repo.files.length) return { success: false, error: 'No URLs/channels provided' };
        const files = repo.files.map(String).map((s: string) => s.trim()).filter(Boolean);
        if (!files.length) return { success: false, error: 'All links were blank' };
        const c = ensureCollector();
        if (c.getRepositories().size === 0) await c.loadRepositories();
        const replaced = c.getRepositories().has(name.trim());
        await c.addRepository(name.trim(), { type: String(repo.type || 'proxy_list'), files });
        pushRepositories();
        return { success: true, replaced };
    },
    'remove-repository': async (name: string) => {
        await ensureCollector().removeRepository(String(name)); pushRepositories(); return true;
    },
    'get-repositories': () => {
        const obj: Record<string, unknown> = {};
        for (const [n, r] of ensureCollector().getRepositories()) obj[n] = r;
        return obj;
    },
    'save-repositories-status': (status: Record<string, boolean>) => {
        try {
            if (!status || typeof status !== 'object') return false;
            const file = paths.repositoriesFile;
            let repos: Record<string, unknown> = {};
            if (fs.existsSync(file)) {
                const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
                repos = data.repositories || data; // wrapper or legacy flat
                if (repos === data) {
                    for (const k of Object.keys(repos)) {
                        if (['version', 'lastUpdated', '_comment', 'meta', 'status', 'repositories'].includes(k)) delete (repos as any)[k];
                    }
                }
            }
            fs.mkdirSync(paths.userDataDir, { recursive: true });
            fs.writeFileSync(file, JSON.stringify({ repositories: repos, status }, null, 2));
            if (collector && collector.getRepositories().size > 0) {
                collector.applyStatusMap(status);
            }
            return true;
        } catch { return false; }
    },
    'get-repositories-status': () => {
        try {
            const file = paths.repositoriesFile;
            if (!fs.existsSync(file)) return {};
            return JSON.parse(fs.readFileSync(file, 'utf-8')).status || {};
        } catch { return {}; }
    },
    'sync-repositories': async () => {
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
    },

    // ---- collection ----
    'start-collection': async (userSettings: Partial<AppSettings>) => {
        const merged = settingsStore.save(userSettings || {});
        const c = ensureCollector(merged.outputDir);
        try {
            await c.loadRepositories();
            sendLog('🚀 Starting collection…', 'info');
            await c.start(merged);
        } catch (err: any) {
            sendLog(`❌ Collection failed: ${err.message}`, 'error');
            emit('collector-error', { message: err.message });
            throw err;
        }
    },
    'stop-collection': () => { collector?.stop(); return true; },
    // Drop (cancel) the repository currently being checked; collection moves on to the next one.
    'drop-current-repo': () => {
        if (!collector || !collector.running) return { dropped: null, error: 'No collection is running' };
        const active = collector.activeRepoName;
        if (!active) return { dropped: null, error: 'No repository is currently being checked' };
        const dropped = collector.dropCurrentRepo();
        if (!dropped) return { dropped: null, error: `"${active}" is already being dropped` };
        return { dropped };
    },

    'get-results': () => {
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
    },

    'get-proxies': (type: string, limit: number) => {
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
    },

    'get-configs-by-type': (protocol: string, limit: number) => {
        if (!collector) return [];
        const cap = Math.max(1, Math.min(Number(limit) || 20000, 200000));
        let configs = collector.configs;
        if (protocol !== 'all') configs = configs.filter(c => c.protocol === protocol);
        return configs.slice(0, cap).map(c => ({ raw: c.raw, tags: c.tags || [] }));
    },

    // ---- pinger / testing ----
    'ping-all-configs': async (configs: string[]) => {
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
    },

    'ping-single-config': async (raw: string) => {
        const xrayPath = await requireXray();
        if (!xrayPath) return { latency: -1 };
        return { latency: await pingWithXray(String(raw), xrayPath, 3000) };
    },

    'deep-scan-configs': async (configs: string[]) => {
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
    },

    'ping-single-config-deep': async (raw: string) => {
        const xrayPath = await requireXray();
        if (!xrayPath) return { latency: -1 };
        let best = -1;
        for (let attempt = 0; attempt < 3; attempt++) {
            const ms = await pingWithXray(String(raw), xrayPath, 5000);
            if (ms > 0) best = best === -1 ? ms : Math.min(best, ms);
            if (best > 0 && best < 100) break;
        }
        return { latency: best };
    },

    /** Feature: single config test */
    'test-single-config': async (payload: { raw: string; deep?: boolean } | string) => {
        const raw = typeof payload === 'string' ? payload : String(payload?.raw || '');
        const deep = typeof payload === 'object' && !!payload?.deep;
        if (!raw) return { raw: '', valid: false, tcpMs: -1, xrayOk: false, detail: 'empty input' };
        return testSingleConfig(raw.slice(0, 4096), deep);
    },

    // ---- xray management ----
    'get-xray-path': () => settingsStore.load().xrayPath || null,
    'set-xray-path': async (candidate: string) => {
        let p = String(candidate ?? '').trim();
        if ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'"))) p = p.slice(1, -1).trim();
        if (!p) return { success: false, error: 'Empty path' };
        if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) p = path.join(os.homedir(), p.slice(1));
        p = path.resolve(p);
        const fc = xrayManager.validateFile(p);
        if (!fc.ok) return { success: false, error: `${fc.reason}: ${fc.detail}` };
        const full = await xrayManager.validateFull(p);
        if (!full.ok) return { success: false, error: `${full.reason}: ${full.detail}` };
        settingsStore.patch('xrayPath', p);
        invalidateXrayCache();
        return { success: true, path: p, version: full.version };
    },
    'xray-get-info': async (force?: boolean) => xrayInfoPayload(await resolveActiveXray(!!force)),
    'xray-validate': async () => xrayInfoPayload(await resolveActiveXray(true)),
    'xray-reset': async () => {
        settingsStore.remove('xrayPath');
        invalidateXrayCache();
        return xrayInfoPayload(await resolveActiveXray(true));
    },
    // Browser cannot hand out local paths; the UI asks the user to type the path.
    'select-xray-file': () => null,
    'select-directory': () => '',

    'download-xray': async () => {
        try {
            const info = xrayManager.getDownloadInfo(process.platform);
            if (!info) return { success: false, error: `Unsupported platform ${process.platform}/${process.arch}` };
            const dir = xrayManager.ensureDefaultDir();
            const zipPath = path.join(dir, 'xray.zip');
            emit('xray-download-progress', { progress: 0, status: 'start' });

            // Proxy-aware download (falls back to direct automatically)
            const res = await smartFetch(info.url, {
                proxy: settingsStore.load().proxyUrl,
                timeoutMs: 120000
            });
            if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
            emit('xray-download-progress', { progress: 10, status: 'downloading' });
            const buf = await res.buffer();
            if (!buf.length) throw new Error('Download failed: empty file');
            fs.writeFileSync(zipPath, buf);
            emit('xray-download-progress', { progress: 70, status: 'downloading' });
            if (res.via !== 'direct') sendLog(`⬇ Xray archive downloaded via ${res.via}`, 'debug');

            new AdmZip(zipPath).extractAllTo(dir, true);
            fs.rmSync(zipPath, { force: true });
            if (process.platform !== 'win32') { try { fs.chmodSync(path.join(dir, info.fileName), '755'); } catch { /* noop */ } }

            invalidateXrayCache();
            const validation = await xrayManager.validateFull(path.join(dir, info.fileName));
            emit('xray-download-progress', { progress: 100, status: 'done' });
            if (!validation.ok) return { success: false, error: `Post-download validation failed (${validation.reason})` };
            return { success: true, path: path.join(dir, info.fileName), version: validation.version };
        } catch (err: any) {
            emit('xray-download-progress', { progress: 0, status: 'error', error: err.message });
            return { success: false, error: err.message };
        }
    },

    // ---- misc ----
    // Shut the whole local server down (tray menu / Settings "Stop server").
    // Respond first, then exit shortly after so the caller gets a clean reply.
    'shutdown-server': () => {
        setTimeout(() => shutdown(), 200);
        return { ok: true };
    },
    'open-output': (dir: string) => {
        const p = paths.resolveOutput(String(dir || ''));
        if (fs.existsSync(p)) openWithSystem(p);
    },
    'open-external': (url: string) => {
        if (safeExternal(String(url))) openWithSystem(String(url));
    },
    'check-update': async (currentVersion: string) => {
        try {
            const { data } = await fetchJsonSmart('https://raw.githubusercontent.com/xenonama/vasler/main/version.json', {
                proxy: settingsStore.load().proxyUrl,
                timeoutMs: 15000
            });
            if (!data || typeof data !== 'object') return { hasUpdate: false, error: 'Invalid response' };
            const latest = String(data.version || '0.0.0');
            return {
                hasUpdate: latest !== String(currentVersion),
                latestVersion: latest,
                changelog: data.changelog || '',
                downloadUrl: data.downloadUrl || 'https://github.com/xenonama/vasler/releases/latest'
            };
        } catch (err: any) { return { hasUpdate: false, error: err.message }; }
    }
};

// ============================================================
//  HTTP server: static renderer + /api + /events (SSE)
// ============================================================
const MIME: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.ico': 'image/x-icon'
};

const rendererDir = path.join(rootDir, 'src', 'renderer');
const assetsDir = path.join(rootDir, 'assets');

function serveFile(res: http.ServerResponse, filePath: string): void {
    fs.stat(filePath, (err, stat) => {
        if (err || !stat.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); return; }
        res.writeHead(200, {
            'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
            'Content-Length': stat.size,
            'Cache-Control': 'no-cache',
            'X-Content-Type-Options': 'nosniff'
        });
        fs.createReadStream(filePath).pipe(res);
    });
}

function readJsonBody(req: http.IncomingMessage, limit = 20 * 1024 * 1024): Promise<any> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        req.on('data', (c: Buffer) => {
            size += c.length;
            if (size > limit) { reject(new Error('Body too large')); req.destroy(); return; }
            chunks.push(c);
        });
        req.on('end', () => {
            if (!chunks.length) { resolve({}); return; }
            try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8'))); }
            catch { reject(new Error('Invalid JSON')); }
        });
        req.on('error', reject);
    });
}

const server = http.createServer(async (req, res) => {
    try {
        const url = new URL(req.url || '/', 'http://127.0.0.1');

        // Reject cross-origin requests (keeps the local API private to this UI)
        const origin = req.headers.origin;
        if (origin) {
            let same = false;
            try { same = new URL(origin).host === req.headers.host; } catch { /* noop */ }
            if (!same) { res.writeHead(403); res.end('Forbidden'); return; }
        }

        if (url.pathname === '/events' && req.method === 'GET') {
            res.writeHead(200, {
                'Content-Type': 'text/event-stream; charset=utf-8',
                'Cache-Control': 'no-cache',
                'Connection': 'keep-alive',
                'X-Accel-Buffering': 'no'
            });
            res.write('retry: 3000\n\n');
            sseClients.add(res);
            const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* noop */ } }, 25000);
            req.on('close', () => { clearInterval(ping); sseClients.delete(res); });
            return;
        }

        if (url.pathname.startsWith('/api/') && req.method === 'POST') {
            const channel = url.pathname.slice('/api/'.length);
            const handler = handlers[channel];
            if (!handler) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: `Unknown channel: ${channel}` })); return; }
            let body: any;
            try { body = await readJsonBody(req); }
            catch (e: any) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: e.message })); return; }
            try {
                const args = Array.isArray(body?.args) ? body.args : [];
                const result = await handler(...args);
                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify(result === undefined ? null : result));
            } catch (err: any) {
                res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ error: err?.message || 'Internal error' }));
            }
            return;
        }

        // Static files: / -> index.html, /assets/* -> assets/, else renderer/
        let rel = decodeURIComponent(url.pathname);
        if (rel === '/') rel = '/index.html';
        let base = rendererDir;
        if (rel.startsWith('/assets/')) { base = assetsDir; rel = rel.slice('/assets'.length); }
        const resolved = path.normalize(path.join(base, rel));
        if (!resolved.startsWith(base)) { res.writeHead(403); res.end('Forbidden'); return; }
        if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end('Method not allowed'); return; }
        serveFile(res, resolved);
    } catch (err: any) {
        try { res.writeHead(500, { 'Content-Type': 'text/plain' }); res.end('Server error: ' + (err?.message || '')); } catch { /* noop */ }
    }
});

// ============================================================
//  Bootstrap
// ============================================================
const requestedPort = parseInt(process.env.VASLER_PORT || '47821', 10) || 47821;
const HOST = '127.0.0.1';
const openBrowser = !process.argv.includes('--no-open') && !process.env.VASLER_NO_OPEN;

// Keep the launcher marker in sync with the saved setting (heals stale/missing flags).
syncHiddenLaunchFlag(settingsStore.load().hiddenLaunch);

function launch(port: number): void {
    const url = `http://${HOST}:${port}/`;
    console.log(`\n  🚀 Vasler server running: ${url}\n  Press Ctrl+C to stop.\n`);
    if (HIDDEN_MODE) console.log('  Hidden mode: use the tray icon (Open Vasler / Stop Vasler & Exit) to control the server.\n');
    if (openBrowser) openBrowserTo(url);
    startTrayHelper(port);
}

/** Open the UI in the default browser (no shell; direct OS launcher). */
function openBrowserTo(url: string): void {
    try {
        // Launch from the home folder so the browser does not inherit the app's
        // working directory (which would lock a portable release folder on rebuild).
        if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', url], { cwd: os.homedir(), detached: true, stdio: 'ignore' }).unref();
        else openWithSystem(url);
    } catch { /* noop */ }
}

server.once('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
        // Another instance is already running — just show it.
        const url = `http://${HOST}:${requestedPort}/`;
        console.log(`  Vasler is already running on ${url}`);
        if (openBrowser) openBrowserTo(url);
        process.exit(0);
    }
    console.error('Server error:', err);
    process.exit(1);
});

server.listen(requestedPort, HOST, () => {
    paths.ensureDirSync(paths.userDataDir);
    launch(requestedPort);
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

let shuttingDown = false;
function shutdown(): void {
    if (shuttingDown) return;
    shuttingDown = true;
    try { collector?.stop(); } catch { /* noop */ }
    cleanupAllTemp();
    for (const res of sseClients) { try { res.end(); } catch { /* noop */ } }
    sseClients.clear();
    try { server.close(); } catch { /* noop */ }
    setTimeout(() => process.exit(0), 100);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('exit', () => { try { cleanupAllTemp(); } catch { /* noop */ } });
