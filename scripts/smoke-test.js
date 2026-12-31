'use strict';
/* ============================================================
   Vasler smoke test — boots the built server on a temporary
   local port in an isolated temp home, checks the UI files,
   the API channels, Xray path persistence, proxy settings,
   the hidden-launch marker, the hidden-mode tray helper,
   removal of the old tray setting, dropping (cancelling) the
   repository being collected, scanned configs being available
   to the Pinger and the graceful shutdown endpoint, then shuts
   it down. Used by build.bat / `npm run smoke`.
   ============================================================ */
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const ENTRY = path.join(ROOT, 'dist', 'server', 'server.js');
const HOST = '127.0.0.1';

function request(port, method, urlPath, body) {
    return new Promise((resolve, reject) => {
        const payload = body === undefined ? null : JSON.stringify(body);
        const req = http.request({
            host: HOST,
            port,
            path: urlPath,
            method,
            agent: false,
            headers: payload
                ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
                : {}
        }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({
                status: res.statusCode,
                body: Buffer.concat(chunks).toString('utf8')
            }));
        });
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function postJson(port, channel, args) {
    const res = await request(port, 'POST', '/api/' + channel, { args: args || [] });
    let parsed = null;
    try { parsed = JSON.parse(res.body); } catch { /* handled by caller */ }
    return { status: res.status, body: res.body, data: parsed };
}

async function testPort(port, homeDir) {
    const child = spawn(process.execPath, [ENTRY, '--no-open'], {
        cwd: ROOT,
        env: { ...process.env, VASLER_PORT: String(port), USERPROFILE: homeDir, HOME: homeDir },
        stdio: ['ignore', 'ignore', 'pipe']
    });
    let exited = false;
    let exitCode = null;
    child.on('exit', (code) => { exited = true; exitCode = code; });
    child.stderr.on('data', () => { /* keep stderr drained */ });

    let slowServer = null;
    const slowSockets = new Set();
    const closeSlow = () => {
        if (slowServer) {
            for (const s of slowSockets) { try { s.destroy(); } catch { /* noop */ } }
            try { slowServer.close(); } catch { /* noop */ }
            slowServer = null;
        }
    };

    try {
        let home = null;
        for (let i = 0; i < 40 && !exited; i++) {
            await sleep(150);
            try {
                home = await request(port, 'GET', '/');
                if (home.status === 200) break;
            } catch { /* server not listening yet */ }
        }
        if (exited || !home || home.status !== 200) {
            return { ok: false, reason: exited ? 'server exited early' : 'server did not respond' };
        }
        if (!/Vasler/i.test(home.body)) {
            return { ok: false, reason: 'GET / did not return the Vasler UI' };
        }
        for (const needle of [
            'dropRepoBtn', 'proxyUrl', 'Auto-sync (3 h)', 'toggleLogBtn',
            'hiddenLaunchToggle', 'openScannedDataBtn', 'pingScannedDataBtn', 'stopServerBtn'
        ]) {
            if (!home.body.includes(needle)) {
                return { ok: false, reason: 'GET / is missing expected UI: ' + needle };
            }
        }
        if (home.body.includes('dropZone')) {
            return { ok: false, reason: 'GET / still contains the removed drag-and-drop file import UI' };
        }
        for (const gone of ['trayToggle', 'Tray icon']) {
            if (home.body.includes(gone)) {
                return { ok: false, reason: 'GET / still contains the removed tray option: ' + gone };
            }
        }

        const app = await request(port, 'GET', '/app.js');
        if (app.status !== 200 || !app.body.includes('EventSource')) {
            return { ok: false, reason: 'GET /app.js failed' };
        }
        for (const needle of [
            'AUTO_SYNC_INTERVAL_MS', 'drop-current-repo', 'setLogExpanded',
            'hiddenLaunch', 'openScannedData', 'shutdown-server'
        ]) {
            if (!app.body.includes(needle)) {
                return { ok: false, reason: 'GET /app.js is missing expected logic: ' + needle };
            }
        }
        if (app.body.includes('import-dropped-file') || app.body.includes('renderDropTargets')) {
            return { ok: false, reason: 'GET /app.js still contains the removed file import logic' };
        }
        for (const gone of ['trayToggle', 'toggle-tray', 'trayStateInit', 'trayEnabled']) {
            if (app.body.includes(gone)) {
                return { ok: false, reason: 'GET /app.js still contains the removed tray logic: ' + gone };
            }
        }

        const css = await request(port, 'GET', '/styles.css');
        if (css.status !== 200 || !css.body.includes('--bg')) {
            return { ok: false, reason: 'GET /styles.css failed' };
        }

        // ---- hidden-mode tray helper (used by Vasler.bat when hidden) ----
        const trayScript = path.join(ROOT, 'scripts', 'windows', 'Vasler-tray.ps1');
        if (!fs.existsSync(trayScript)) {
            return { ok: false, reason: 'scripts/windows/Vasler-tray.ps1 is missing' };
        }
        const trayText = fs.readFileSync(trayScript, 'utf8');
        for (const needle of ['NotifyIcon', 'Open Vasler', 'Stop Vasler', 'shutdown-server']) {
            if (!trayText.includes(needle)) {
                return { ok: false, reason: 'tray helper is missing expected logic: ' + needle };
            }
        }

        const settings = await request(port, 'POST', '/api/get-settings', {});
        if (settings.status !== 200) {
            return { ok: false, reason: 'POST /api/get-settings failed (HTTP ' + settings.status + ')' };
        }
        let parsed = null;
        try { parsed = JSON.parse(settings.body); } catch { /* handled below */ }
        if (!parsed || typeof parsed !== 'object') {
            return { ok: false, reason: 'POST /api/get-settings returned invalid JSON' };
        }

        // ---- Xray path persistence + proxy setting ----
        const testXray = path.join(homeDir, 'fake-xray.exe');
        const testProxy = 'socks5://127.0.0.1:1080';
        const save = await postJson(port, 'save-settings', [{ xrayPath: testXray, proxyUrl: testProxy }]);
        if (save.status !== 200 || save.data !== true) {
            return { ok: false, reason: 'POST /api/save-settings failed for xrayPath/proxyUrl' };
        }
        // An unrelated save must not drop the remembered xray path
        const save2 = await postJson(port, 'save-settings', [{ theme: 'light' }]);
        if (save2.status !== 200) return { ok: false, reason: 'POST /api/save-settings failed for theme' };

        const settings2 = await postJson(port, 'get-settings', []);
        if (!settings2.data || settings2.data.xrayPath !== testXray) {
            return { ok: false, reason: 'xrayPath was not remembered across settings saves' };
        }
        if (settings2.data.proxyUrl !== testProxy) {
            return { ok: false, reason: 'proxyUrl was not saved in settings' };
        }
        const xrayApi = await postJson(port, 'get-xray-path', []);
        if (xrayApi.data !== testXray) {
            return { ok: false, reason: 'get-xray-path did not return the saved path' };
        }
        const settingsFile = path.join(homeDir, '.vasler', 'settings.json');
        if (!fs.existsSync(settingsFile)) {
            return { ok: false, reason: 'settings.json was not written to the user data dir' };
        }
        const onDisk = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
        if (onDisk.xrayPath !== testXray) {
            return { ok: false, reason: 'xrayPath is missing from settings.json on disk' };
        }
        if (onDisk.proxyUrl !== testProxy) {
            return { ok: false, reason: 'proxyUrl is missing from settings.json on disk' };
        }

        // Invalid proxy URLs must be rejected by the server
        const badProxy = await postJson(port, 'save-settings', [{ proxyUrl: 'ftp://not-a-proxy' }]);
        if (badProxy.status === 200) {
            return { ok: false, reason: 'invalid proxyUrl was accepted' };
        }
        // Clear the proxy before the local collection test (no proxy needed on loopback).
        await postJson(port, 'save-settings', [{ proxyUrl: '' }]);

        // ---- hidden-launch on/off marker read by the portable Vasler.bat ----
        const flagFile = path.join(homeDir, '.vasler', 'hidden-launch.on');
        const hidOn = await postJson(port, 'save-settings', [{ hiddenLaunch: true }]);
        if (hidOn.status !== 200 || hidOn.data !== true) {
            return { ok: false, reason: 'save-settings failed for hiddenLaunch: ' + hidOn.body };
        }
        if (!fs.existsSync(flagFile)) {
            return { ok: false, reason: 'hiddenLaunch=true did not create the launcher marker file' };
        }
        const hidSet = await postJson(port, 'get-settings', []);
        if (!hidSet.data || hidSet.data.hiddenLaunch !== true) {
            return { ok: false, reason: 'hiddenLaunch=true was not saved in settings' };
        }
        const hidOnDisk = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
        if (hidOnDisk.hiddenLaunch !== true) {
            return { ok: false, reason: 'hiddenLaunch is missing from settings.json on disk' };
        }
        const hidOff = await postJson(port, 'save-settings', [{ hiddenLaunch: false }]);
        if (hidOff.status !== 200 || fs.existsSync(flagFile)) {
            return { ok: false, reason: 'hiddenLaunch=false did not remove the launcher marker file' };
        }
        // Legacy tray option must be ignored and never persisted; the tray API is gone.
        await postJson(port, 'save-settings', [{ hiddenLaunch: true, trayEnabled: true }]);
        if (!fs.existsSync(flagFile)) {
            return { ok: false, reason: 'hiddenLaunch=true did not recreate the launcher marker file' };
        }
        const legacy = await postJson(port, 'get-settings', []);
        if (!legacy.data || legacy.data.hiddenLaunch !== true) {
            return { ok: false, reason: 'hiddenLaunch was lost together with a legacy trayEnabled save' };
        }
        if (Object.prototype.hasOwnProperty.call(legacy.data, 'trayEnabled')) {
            return { ok: false, reason: 'legacy trayEnabled is still returned by get-settings' };
        }
        const legacyDisk = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
        if (Object.prototype.hasOwnProperty.call(legacyDisk, 'trayEnabled')) {
            return { ok: false, reason: 'legacy trayEnabled is still written to settings.json' };
        }
        const reset = await postJson(port, 'reset-settings', []);
        if (reset.status !== 200 || fs.existsSync(flagFile)) {
            return { ok: false, reason: 'reset-settings did not clear the hidden-launch marker file' };
        }
        for (const ch of ['get-tray-status', 'toggle-tray']) {
            const r = await request(port, 'POST', '/api/' + ch, { args: [] });
            if (r.status !== 404) {
                return { ok: false, reason: ch + ' should no longer exist (HTTP ' + r.status + ')' };
            }
        }

        // ---- removed dropped-file import endpoint must be gone ----
        const removed = await request(port, 'POST', '/api/import-dropped-file', { args: [] });
        if (removed.status !== 404) {
            return { ok: false, reason: 'import-dropped-file should no longer exist (HTTP ' + removed.status + ')' };
        }

        // ---- drop-current-repo while idle ----
        const idleDrop = await postJson(port, 'drop-current-repo', []);
        if (idleDrop.status !== 200 || !idleDrop.data || idleDrop.data.dropped !== null) {
            return { ok: false, reason: 'drop-current-repo should return dropped:null while idle: ' + idleDrop.body };
        }

        // ---- drop-current-repo mid-collection (cancels only the current repo) ----
        let slowHit = false;
        slowServer = http.createServer((req, res) => {
            slowHit = true;
            // Deliberately never respond so the fetch only ends when dropped.
        });
        slowServer.on('connection', (s) => {
            slowSockets.add(s);
            s.on('close', () => slowSockets.delete(s));
        });
        await new Promise((resolve, reject) => {
            slowServer.once('error', reject);
            slowServer.listen(0, HOST, resolve);
        });
        const slowPort = slowServer.address().port;

        // Wait for repositories to load, then replace them with one slow local repo.
        let repos = null;
        for (let i = 0; i < 20; i++) {
            const r = await postJson(port, 'get-repositories', []);
            if (r.data && typeof r.data === 'object' && Object.keys(r.data).length > 0) { repos = r.data; break; }
            await sleep(100);
        }
        if (!repos) return { ok: false, reason: 'repositories were not loaded on startup' };
        for (const name of Object.keys(repos)) {
            await postJson(port, 'remove-repository', [name]);
        }
        const slowUrl = `http://${HOST}:${slowPort}/slow.txt`;
        const added = await postJson(port, 'add-repository', ['slow-repo', { type: 'proxy_list', files: [slowUrl] }]);
        if (added.status !== 200 || !added.data || !added.data.success) {
            return { ok: false, reason: 'add-repository failed for the drop test: ' + added.body };
        }

        const collectionSettings = {
            protocols: ['http'], ports: [], verifyLiveness: false, speedTest: false,
            txtOutput: true, csvOutput: false, fullJson: false,
            maxTotalConfigs: 100000, maxConfigsPerSource: 20000, maxRunMinutes: 1
        };
        const startPromise = postJson(port, 'start-collection', [collectionSettings]);

        // Wait until the collector is actually fetching the slow repo.
        for (let i = 0; i < 40 && !slowHit; i++) await sleep(50);
        if (!slowHit) {
            return { ok: false, reason: 'collector never requested the slow repo before drop' };
        }
        const t0 = Date.now();
        const dropped = await postJson(port, 'drop-current-repo', []);
        if (dropped.status !== 200 || !dropped.data || dropped.data.dropped !== 'slow-repo') {
            return { ok: false, reason: 'drop-current-repo did not cancel slow-repo: ' + dropped.body };
        }
        const started = await Promise.race([
            startPromise,
            sleep(8000).then(() => ({ status: 0, body: 'timed out waiting for dropped collection to finish' }))
        ]);
        if (started.status !== 200) {
            return { ok: false, reason: 'collection did not finish promptly after drop: ' + started.body };
        }
        const elapsed = Date.now() - t0;
        if (elapsed > 5000) {
            return { ok: false, reason: `collection took ${elapsed}ms to stop after drop (expected prompt abort)` };
        }
        const resData = (await postJson(port, 'get-results', [])).data;
        if (!resData || Number(resData.totalProxies) !== 0 || Number(resData.totalConfigs) !== 0) {
            return { ok: false, reason: 'dropped repo should not contribute results: ' + JSON.stringify(resData) };
        }

        // ---- scanned configs are collected and available to the Pinger ----
        closeSlow();
        const vlessRaw = 'vless://11111111-2222-3333-4444-555555555555@127.0.0.1:443?encryption=none&security=tls&type=ws&host=example.com&path=%2Fws#smoke';
        const cfgServer = http.createServer((req, res) => {
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end(vlessRaw + '\n');
        });
        await new Promise((resolve, reject) => {
            cfgServer.once('error', reject);
            cfgServer.listen(0, HOST, resolve);
        });
        const cfgPort = cfgServer.address().port;
        try {
            const existing = (await postJson(port, 'get-repositories', [])).data || {};
            for (const name of Object.keys(existing)) {
                await postJson(port, 'remove-repository', [name]);
            }
            const addCfg = await postJson(port, 'add-repository', ['v2ray-smoke', {
                type: 'v2ray', files: [`http://${HOST}:${cfgPort}/configs.txt`]
            }]);
            if (addCfg.status !== 200 || !addCfg.data || !addCfg.data.success) {
                return { ok: false, reason: 'add-repository failed for the config scan test: ' + addCfg.body };
            }
            const cfgCollection = {
                protocols: ['v2ray'], ports: [], verifyLiveness: false, speedTest: false,
                txtOutput: true, csvOutput: false, fullJson: false,
                maxTotalConfigs: 100000, maxConfigsPerSource: 20000, maxRunMinutes: 1
            };
            const cfgRun = await Promise.race([
                postJson(port, 'start-collection', [cfgCollection]),
                sleep(10000).then(() => ({ status: 0, body: 'timed out waiting for config collection' }))
            ]);
            if (cfgRun.status !== 200) {
                return { ok: false, reason: 'config collection failed: ' + cfgRun.body };
            }
            const cfgRows = await postJson(port, 'get-configs-by-type', ['vless', 100]);
            if (cfgRows.status !== 200 || !Array.isArray(cfgRows.data) ||
                cfgRows.data.length !== 1 || cfgRows.data[0].raw !== vlessRaw) {
                return { ok: false, reason: 'collected vless config is not available to the Pinger: ' + cfgRows.body };
            }
            if (!Array.isArray(cfgRows.data[0].tags) || !cfgRows.data[0].tags.includes('ws')) {
                return { ok: false, reason: 'collected config is missing smart tags: ' + cfgRows.body };
            }
            const allRows = await postJson(port, 'get-configs-by-type', ['all', 100]);
            if (allRows.status !== 200 || !Array.isArray(allRows.data) || allRows.data.length !== 1) {
                return { ok: false, reason: 'get-configs-by-type(all) did not return the scanned config' };
            }
            const cfgResults = (await postJson(port, 'get-results', [])).data;
            if (!cfgResults || Number(cfgResults.totalConfigs) !== 1) {
                return { ok: false, reason: 'scanned config was not counted in results: ' + JSON.stringify(cfgResults) };
            }
        } finally {
            try { cfgServer.close(); } catch { /* noop */ }
        }

        const unknown = await request(port, 'POST', '/api/__no_such_channel__', {});
        if (unknown.status !== 404) {
            return { ok: false, reason: 'unknown API channel was not rejected' };
        }

        // ---- graceful shutdown (used by tray "Stop Vasler & Exit" and Settings ▸ Stop server) ----
        const shut = await postJson(port, 'shutdown-server', []);
        if (shut.status !== 200 || !shut.data || shut.data.ok !== true) {
            return { ok: false, reason: 'shutdown-server failed: ' + shut.body };
        }
        for (let i = 0; i < 40 && !exited; i++) await sleep(100);
        if (!exited) {
            return { ok: false, reason: 'shutdown-server did not stop the server process' };
        }
        if (exitCode !== 0) {
            return { ok: false, reason: 'shutdown-server exited with code ' + exitCode };
        }

        return { ok: true, port };
    } catch (err) {
        return { ok: false, reason: err.message };
    } finally {
        closeSlow();
        try { child.kill(); } catch { /* noop */ }
    }
}

(async () => {
    if (!fs.existsSync(ENTRY)) {
        console.error('  [ERR] missing build output: ' + ENTRY);
        process.exit(1);
    }
    let lastReason = 'no port tried';
    for (let attempt = 0; attempt < 3; attempt++) {
        const port = 47900 + Math.floor(Math.random() * 500);
        const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vasler-smoke-'));
        const result = await testPort(port, homeDir);
        await sleep(150);
        try { fs.rmSync(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* noop */ }
        if (result.ok) {
            console.log('  [ok] smoke test passed (UI + API + xray path + proxy + hidden launch + tray helper + scanned data + drop current repo + shutdown on ' + HOST + ':' + port + ')');
            process.exit(0);
        }
        lastReason = result.reason;
    }
    console.error('  [ERR] smoke test failed: ' + lastReason);
    process.exit(1);
})();
