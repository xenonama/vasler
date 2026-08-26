/* ============================================================
   Vasler v2.0 renderer — sandboxed, no node integration.
   All IPC through window.vasler (preload bridge).
   ============================================================ */
'use strict';

const api = window.vasler;
const $ = (id) => document.getElementById(id);

// ============================================================
//  State
// ============================================================
const state = {
    running: false,
    settings: null,
    repositories: {},
    repoStatus: {},
    repoTypeFilter: new Set(),   // multi-select: empty Set = show all
    resultsCache: { vless: [], vmess: [], trojan: [], shadowsocks: [] },
    aliveConfigs: [],
    deadConfigs: [],
    allConfigs: [],
    tagFilter: '',
    loadCounts: {},
    startedAt: 0,
    logExpanded: false,
    autoSyncTimer: null
};

const CURRENT_VERSION = '2.0.0';
const ROW_HEIGHT = 54;

// ============================================================
//  Utils
// ============================================================
function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** compact number badges: 950 → 950, 1500 → 1.5k, 2300000 → 2.3M */
function fmt(n) {
    n = Number(n) || 0;
    if (n >= 1e6) return (n / 1e6).toFixed(n % 1e6 ? 1 : 0) + 'M';
    if (n >= 1e4) return (n / 1e3).toFixed(1) + 'k';
    return String(n);
}

function toast(message, kind = 'info', ms = 4000) {
    const el = document.createElement('div');
    el.className = `toast ${kind === 'success' ? 'ok' : kind === 'error' ? 'err' : 'info'}`;
    el.textContent = message;
    el.title = 'Click to dismiss';
    el.addEventListener('click', () => el.remove());
    $('toasts').appendChild(el);
    setTimeout(() => el.remove(), ms);
}

async function copyText(text) {
    try {
        await navigator.clipboard.writeText(text);
        toast('Copied to clipboard ✓', 'success', 1800);
    } catch {
        const ta = document.createElement('textarea');
        ta.value = text; document.body.appendChild(ta); ta.select();
        try { document.execCommand('copy'); toast('Copied ✓', 'success', 1800); }
        catch { toast('Copy failed', 'error'); }
        ta.remove();
    }
}

// ============================================================
//  Log
// ============================================================
const LOG_ICONS = { info: '📌', success: '✅', error: '❌', warning: '⚠️', debug: '🔍' };

function log(message, level = 'info') {
    const box = $('logContent');
    if (!box) return;
    // smart autoscroll: follow only when user is already near the bottom
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 48;
    const entry = document.createElement('div');
    entry.className = `log-entry level-${escapeHtml(level)}`;
    entry.textContent = `${new Date().toLocaleTimeString()} ${LOG_ICONS[level] || ''} [${level}] ${message}`;
    entry.dataset.level = level;
    const filter = $('logFilter')?.value || 'all';
    if (filter !== 'all' && filter !== level) entry.style.display = 'none';
    box.appendChild(entry);
    while (box.childElementCount > 1500) box.removeChild(box.firstChild); // cap DOM growth
    if (nearBottom) box.scrollTop = box.scrollHeight;
}

$('clearLogBtn').addEventListener('click', () => { $('logContent').textContent = ''; });
$('copyLogBtn').addEventListener('click', () =>
    copyText(Array.from($('logContent').children).map(e => e.textContent).join('\n')));
$('logFilter').addEventListener('change', function () {
    document.querySelectorAll('.log-entry').forEach(e => {
        e.style.display = (this.value === 'all' || e.dataset.level === this.value) ? '' : 'none';
    });
});
$('toggleLogBtn').addEventListener('click', () => setLogExpanded(!state.logExpanded));
// whole header toggles too — bigger hit target
document.querySelector('.log-header').addEventListener('click', (ev) => {
    if (ev.target.closest('button, select')) return;   // don't double-toggle controls
    setLogExpanded(!state.logExpanded);
});
$('logPanel').addEventListener('dblclick', () => setLogExpanded(true));

function setLogExpanded(expand) {
    state.logExpanded = !!expand;
    $('logPanel').classList.toggle('collapsed', !state.logExpanded);
    const btn = $('toggleLogBtn');
    btn.textContent = state.logExpanded ? '▼' : '▲';
    btn.title = state.logExpanded ? 'Collapse log' : 'Expand log';
    btn.setAttribute('aria-expanded', String(state.logExpanded));
}
setLogExpanded(true);   // logs visible on launch — no hidden-panel confusion

// ============================================================
//  Settings
// ============================================================
async function saveSettings(partial) {
    // merge from DOM when no explicit partial given
    const payload = partial || readSettingsFromDom();
    state.settings = { ...(state.settings || {}), ...payload };
    try { await api.invoke('save-settings', payload); } catch (e) { console.error(e); }
}

function readSettingsFromDom() {
    return {
        outputDir: $('outputDir').value.trim() || undefined,
        ports: $('ports').value.split(',').map(s => parseInt(s.trim(), 10)).filter(n => !isNaN(n)),
        pingTimes: parseInt($('pingTimes').value, 10) || 1,
        timeout: parseInt($('timeout').value, 10) || 10,
        maxRunMinutes: parseInt($('maxRunMinutes').value, 10) || 30,
        maxTotalConfigs: parseInt($('maxTotalConfigs').value, 10) || 100000,
        maxConfigsPerSource: parseInt($('maxConfigsPerSource').value, 10) || 20000,
        verifyLiveness: $('verify').checked,
        speedTest: $('speedTest').checked,
        xrayDeepPing: $('xrayDeepPing').checked,
        txtOutput: $('txtOutput').checked,
        csvOutput: $('csv').checked,
        fullJson: $('fullJson').checked,
        theme: $('themeSelect').value,
        trayEnabled: $('trayToggle').checked,
        showDeadConfigs: $('showDeadConfigs').checked,
        protocols: Array.from(document.querySelectorAll('#protocolsContainer input')).filter(c => c.checked).map(c => c.value)
    };
}

function applySettingsToDom(s) {
    if (!s) return;
    if (s.outputDir !== undefined && s.outputDir !== '') $('outputDir').value = s.outputDir;
    if (s.ports) $('ports').value = s.ports.join(',');
    $('pingTimes').value = s.pingTimes ?? 1;
    $('timeout').value = s.timeout ?? 10;
    $('maxRunMinutes').value = s.maxRunMinutes ?? 30;
    $('maxRunMinutesOut').value = s.maxRunMinutes ?? 30;
    $('maxTotalConfigs').value = s.maxTotalConfigs ?? 100000;
    $('maxConfigsPerSource').value = s.maxConfigsPerSource ?? 20000;
    $('verify').checked = s.verifyLiveness !== false;
    $('speedTest').checked = s.speedTest !== false;
    $('xrayDeepPing').checked = s.xrayDeepPing !== false;
    $('txtOutput').checked = s.txtOutput !== false;
    $('csv').checked = !!s.csvOutput;
    $('fullJson').checked = !!s.fullJson;
    $('trayToggle').checked = s.trayEnabled !== false;
    $('showDeadConfigs').checked = !!s.showDeadConfigs;
    setTheme(s.theme === 'light' ? 'light' : 'dark');
    document.querySelectorAll('#protocolsContainer input').forEach(cb => {
        cb.checked = !s.protocols?.length ? ['http', 'socks5'].includes(cb.value) : s.protocols.includes(cb.value);
    });
}

function setTheme(theme) {
    document.body.dataset.theme = theme;
    $('themeSelect').value = theme;
}
$('themeSelect').addEventListener('change', () => {
    setTheme($('themeSelect').value);
    saveSettings({ theme: $('themeSelect').value });
});

$('resetBtn').addEventListener('click', async () => {
    if (!confirm('Reset ALL settings to defaults?')) return;
    try {
        state.settings = await api.invoke('reset-settings');
        applySettingsToDom(state.settings);
        toast('Settings reset', 'info');
        log('🔄 Settings reset to defaults', 'info');
    } catch (e) { toast('Reset failed: ' + e.message, 'error'); }
});

// auto-persist on change — debounced so typing doesn't spam IPC writes
let _saveTimer = null;
function queueSettingsSave() {
    clearTimeout(_saveTimer);
    _saveTimer = setTimeout(() => saveSettings(), 400);
}
document.querySelectorAll('input:not(.repo-select), select, textarea').forEach(el => {
    el.addEventListener('change', () => {
        if (el.id === 'themeSelect') return;      // handled above
        if (el.id === 'autoSyncToggle') return;   // handled separately
        queueSettingsSave();
    });
});

// ============================================================
//  Tabs & title bar  (semantic tabs + keyboard navigation)
// ============================================================
function switchTab(name) {
    const tabs = Array.from(document.querySelectorAll('.sidebar-item'));
    let idx = tabs.findIndex(i => i.dataset.tab === name);
    if (idx === -1) return;
    tabs.forEach((i, k) => {
        const active = k === idx;
        i.classList.toggle('active', active);
        i.setAttribute('aria-selected', String(active));
        i.tabIndex = active ? 0 : -1;              // roving tabindex
    });
    document.querySelectorAll('.tab-content').forEach(t => t.classList.toggle('active', t.id === `tab-${name}`));
    if (name === 'results') refreshResults();
    if (name === 'pinger') renderPinger();
}
const sidebarItems = Array.from(document.querySelectorAll('.sidebar-item'));
sidebarItems.forEach(item => item.addEventListener('click', () => switchTab(item.dataset.tab)));
// W3C tabs pattern: ↑/↓/←/→ move, Home/End jump
$('sidebar').addEventListener('keydown', (ev) => {
    const keys = ['ArrowDown', 'ArrowRight', 'ArrowUp', 'ArrowLeft', 'Home', 'End'];
    if (!keys.includes(ev.key)) return;
    ev.preventDefault();
    const cur = sidebarItems.findIndex(i => i.getAttribute('aria-selected') === 'true');
    let next = cur;
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowRight') next = (cur + 1) % sidebarItems.length;
    else if (ev.key === 'ArrowUp' || ev.key === 'ArrowLeft') next = (cur - 1 + sidebarItems.length) % sidebarItems.length;
    else if (ev.key === 'Home') next = 0;
    else if (ev.key === 'End') next = sidebarItems.length - 1;
    switchTab(sidebarItems[next].dataset.tab);
    sidebarItems[next].focus();
});

api.on('switch-tab', (tab) => switchTab(tab));

$('minimizeBtn').addEventListener('click', () => api.invoke('minimize-window'));
$('maximizeBtn').addEventListener('click', () => api.invoke('maximize-window'));
$('closeBtn').addEventListener('click', () => api.invoke('close-window'));

// ============================================================
//  Collector tab
// ============================================================
function setRunning(run) {
    state.running = run;
    $('startBtn').disabled = run;
    $('stopBtn').disabled = !run;
    // drives CSS: pulsing status dot + progress sheen
    document.body.toggleAttribute('data-running', !!run);
}

let lastStatus = { proxiesFound: 0, configsFound: 0 };
function updateStatus(d) {
    if (!d) return;
    lastStatus = { ...lastStatus, ...d };
    $('statusMessage').textContent = d.message || '';
    $('statusProxies').textContent = `🌐 ${fmt(d.proxiesFound ?? lastStatus.proxiesFound)}`;
    $('statusConfigs').textContent = `📋 ${fmt(d.configsFound ?? lastStatus.configsFound)}`;
    if (d.currentRepo) $('statusRepo').textContent = `📁 ${d.currentRepo}`;

    if (d.total > 0) {
        const pct = Math.min(100, Math.round((d.current / d.total) * 100));
        const fill = $('progressFill');
        fill.style.width = pct + '%';
        fill.setAttribute('aria-valuenow', String(pct));
        $('progressText').textContent = pct + '%';
        if (state.startedAt && pct > 0 && pct < 100) {
            const elapsed = (Date.now() - state.startedAt) / 1000;
            const eta = Math.max(0, Math.round(elapsed / pct * (100 - pct)));
            $('etaText').textContent = `ETA ~${Math.floor(eta / 60)}:${String(eta % 60).padStart(2, '0')}`;
        } else $('etaText').textContent = '';
    }

    const phaseMap = {
        collecting: ['⏳ Collecting…', ''], downloading: ['⏳ Downloading…', ''],
        processing: ['⏳ Processing…', ''], verifying: ['🔍 Verifying…', ''],
        exporting: ['📤 Exporting…', ''], speedtest: ['🚀 Speed test…', ''],
        done: ['✅ Done', 'ok'], error: ['❌ Stopped', 'bad']
    };
    const [label] = phaseMap[d.status] || ['⏸️ Idle', ''];
    $('collectionStatus').textContent = label;
    $('statusIcon').textContent = d.status === 'done' ? '✅' : d.status === 'error' ? '❌' :
        ['collecting', 'downloading', 'processing', 'verifying', 'exporting', 'speedtest'].includes(d.status) ? '⏳' : '⏸️';
}

$('startBtn').addEventListener('click', async () => {
    if (state.running || $('startBtn').disabled) return;   // double-click + flag guards
    $('startBtn').disabled = true;                          // immediate feedback
    try {
        await saveSettings();                               // persist BEFORE starting
        state.startedAt = Date.now();
        $('progressFill').style.width = '0%'; $('progressText').textContent = '0%'; $('etaText').textContent = '';
        setRunning(true);
        await api.invoke('start-collection', state.settings);
    } catch (e) {
        log('❌ Collection error: ' + e.message, 'error');
        toast('Collection failed: ' + (e.message || '').replace(/^Error invoking remote method '[^']+': Error: /, ''), 'error', 6000);
    } finally {
        setRunning(false);                                  // always resync, even on throw
    }
});

$('stopBtn').addEventListener('click', () => api.invoke('stop-collection').catch(() => {}));
$('refreshBtn').addEventListener('click', () => refreshResults());
api.on('collector-log', (d) => log(d.message, d.level));
api.on('collector-status', updateStatus);
api.on('collector-complete', () => {
    setRunning(false);
    updateTraylessState();
    refreshResults();
});
// main failed mid-run (export error, repo load crash…) — resync buttons immediately
api.on('collector-error', (payload) => {
    setRunning(false);
    const msg = typeof payload === 'string' ? payload : (payload?.message || 'unknown error');
    log('❌ Collector error: ' + msg, 'error');
    toast('Collection error: ' + msg, 'error', 6000);
});
api.on('tray-start', () => switchTab('collector'));

function updateTraylessState() { /* hook for tray sync via main; kept for clarity */ }

// ============================================================
//  Results tab (+ single config test)
// ============================================================
const RESULT_SECTIONS = [
    { key: 'vless', listId: 'vlessList', countId: 'vlessCount' },
    { key: 'vmess', listId: 'vmessList', countId: 'vmessCount' },
    { key: 'trojan', listId: 'trojanList', countId: 'trojanCount' },
    { key: 'shadowsocks', listId: 'ssList', countId: 'ssCount' },
    { key: 'http', listId: 'httpList', countId: 'httpCount', proxy: true },
    { key: 'mtproto', listId: 'mtprotoList', countId: 'mtprotoCount', proxy: true }
];

async function fetchSection(key, limit, proxy) {
    try {
        if (proxy) {
            const rows = await api.invoke('get-proxies', key, limit);
            return (Array.isArray(rows) ? rows : []).map(r => typeof r === 'string' ? r : r.raw);
        }
        const rows = await api.invoke('get-configs-by-type', key, limit);
        return (Array.isArray(rows) ? rows : []).map(r => typeof r === 'string' ? r : r.raw);
    } catch (e) {
        log(`⚠️ Failed to load ${key} section: ${e.message}`, 'warning');
        return [];
    }
}

async function refreshResults() {
    try {
        const res = await api.invoke('get-results');
        const empty = (Number(res.totalProxies) + Number(res.totalConfigs)) === 0;
        $('resultsSummary').innerHTML = empty
            ? 'Run a collection to see results…'
            : `📊 <b>${res.totalProxies}</b> proxies · <b>${res.totalConfigs}</b> configs · sources <b>${res.sources}</b> · ${res.duration}s · dupes skipped <b>${res.duplicates}</b> · invalid lines <b>${res.rejected}</b>`;
    } catch { /* ignore */ }

    state.loadCounts = {};
    await Promise.all(RESULT_SECTIONS.map(async (sec) => {
        const items = await fetchSection(sec.key, 100, sec.proxy);
        $(sec.listId).value = items.join('\n');
        $(sec.countId).textContent = fmt(items.length);
        const btn = document.querySelector(`.more-btn[data-type="${sec.key}"]`);
        if (btn) { btn.textContent = `More`; btn.disabled = false; btn.style.opacity = ''; }
    }));
}

document.querySelectorAll('.more-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
        const type = btn.dataset.type;
        const sec = RESULT_SECTIONS.find(s => s.key === type);
        const next = ((state.loadCounts[type] || 100)) + 200;
        state.loadCounts[type] = next;
        try {
            const items = await fetchSection(type, next, sec?.proxy);
            $(sec.listId).value = items.join('\n');
            $(sec.countId).textContent = String(items.length);
            btn.textContent = items.length >= next ? `All ${items.length}` : 'More';
            if (items.length < next) { btn.disabled = true; }
            log(`📄 Loaded ${items.length} ${type}`, 'debug');
        } catch (e) { toast('Load more failed', 'error'); }
    });
});

document.querySelectorAll('.copy-btn[data-target]').forEach(btn => {
    btn.addEventListener('click', () => copyText($(btn.dataset.target).value));
});
$('openResultsFolderBtn').addEventListener('click', () =>
    api.invoke('open-output', $('outputDir').value.trim() || undefined));
$('refreshResultsBtn').addEventListener('click', refreshResults);

// Feature: single config test — tests selected text, else the line under the caret
function pickConfigLine(textareaId) {
    const ta = $(textareaId);
    const val = ta.value;
    const sel = val.substring(ta.selectionStart, ta.selectionEnd).trim();
    if (sel && sel.includes('://')) return sel.split('\n')[0];
    // caret line (works even without an active selection highlight)
    const upto = val.lastIndexOf('\n', Math.max(0, ta.selectionStart - 1)) + 1;
    let end = val.indexOf('\n', ta.selectionStart);
    if (end === -1) end = val.length;
    const caretLine = val.substring(upto, end).trim();
    if (caretLine) return caretLine;
    for (const line of val.split('\n')) if (line.trim()) return line.trim();
    return '';
}

document.querySelectorAll('.test-btn[data-target]').forEach(btn => {
    btn.addEventListener('click', async () => {
        const raw = pickConfigLine(btn.dataset.target);
        if (!raw) { toast('No config to test', 'error'); return; }
        const section = btn.closest('.result-section');
        let out = section?.querySelector('.test-result');
        if (!out && section) {
            out = document.createElement('span');
            out.className = 'test-result muted';
            section.querySelector('.result-count').after(out);
        }
        btn.disabled = true;
        btn.textContent = '⏳ Testing…';
        if (out) { out.textContent = `testing ${raw.slice(0, 28)}…`; out.className = 'test-result muted'; }
        log(`🧪 Single test: ${raw.slice(0, 60)}…`, 'info');
        try {
            const deep = state.settings?.xrayDeepPing !== false;
            const r = await api.invoke('test-single-config', { raw, deep });
            if (r.valid) {
                toast(`✅ Alive — ${r.detail}`, 'success');
                if (out) { out.textContent = `✅ alive · ${r.detail}`; out.className = 'test-result ok'; }
                log(`🧪 Result: ALIVE (${r.detail})`, 'success');
            } else {
                toast(`❌ Dead/invalid — ${r.detail}`, 'error');
                if (out) { out.textContent = `❌ dead · ${r.detail}`; out.className = 'test-result bad'; }
                log(`🧪 Result: DEAD (${r.detail})`, 'warning');
            }
        } catch (e) {
            toast('Test failed: ' + e.message, 'error');
            if (out) { out.textContent = '⚠ error'; out.className = 'test-result bad'; }
        } finally {
            btn.disabled = false;
            btn.textContent = '🧪 Test';
        }
    });
});

// ============================================================
//  Pinger tab — virtual scrolling + smart tag filter
// ============================================================
class VirtualList {
    constructor(container, rowHeight, renderRow) {
        this.el = container;
        this.spacer = container.querySelector('.vl-spacer');
        this.canvas = container.querySelector('.vl-canvas');
        this.rowH = rowHeight;
        this.items = [];
        this.renderRow = renderRow;
        this.el.addEventListener('scroll', () => this.paint(), { passive: true });
        new ResizeObserver(() => this.paint()).observe(this.el);
    }
    setItems(items) {
        this.items = items;
        this.spacer.style.height = `${items.length * this.rowH}px`;
        this.paint();
    }
    paint() {
        const scrollTop = this.el.scrollTop;
        const viewH = this.el.clientHeight || 320;
        const start = Math.max(0, Math.floor(scrollTop / this.rowH) - 4);
        const visible = Math.ceil(viewH / this.rowH) + 8;
        const slice = this.items.slice(start, start + visible);
        this.canvas.style.transform = `translateY(${start * this.rowH}px)`;
        this.canvas.innerHTML = slice.map((item, i) => this.renderRow(item, start + i)).join('');
        bindRowActions(this.canvas);
    }
}

const aliveList = new VirtualList($('aliveVirtual'), ROW_HEIGHT, (c) => configRowHtml(c, false));
const deadListEl = $('deadVirtual');
const deadVirtual = new VirtualList(deadListEl, ROW_HEIGHT, (c) => configRowHtml(c, true));

function configRowHtml(c, isDead) {
    const tags = (c.tags || []).slice(0, 4)
        .map(t => `<span class="tag-badge">${escapeHtml(t)}</span>`).join('');
    const latency = isDead
        ? `<span class="config-latency bad">❌ dead</span>`
        : `<span class="config-latency ok">✅ ${c.latency}ms</span>`;
    return `<div class="config-item">
        <div class="config-name" title="${escapeHtml(c.raw)}">${escapeHtml(c.name)}</div>
        <div class="config-meta">
            <span class="config-proto">${escapeHtml(c.protocol)}</span>
            ${tags}${latency}
            <button class="row-copy" data-raw="${escapeHtml(c.raw)}" title="Copy">📄</button>
            <button class="row-test" data-raw="${escapeHtml(c.raw)}" data-dead="${isDead}" title="Re-test">🧪</button>
        </div>
    </div>`;
}

/** event delegation for dynamically painted rows */
function bindRowActions(canvas) {
    if (canvas._bound) return;
    canvas._bound = true;
    canvas.addEventListener('click', async (ev) => {
        const btn = ev.target.closest('button');
        if (!btn) return;
        if (btn.classList.contains('row-copy')) {
            copyText(btn.dataset.raw);
        } else if (btn.classList.contains('row-test')) {
            btn.textContent = '⏳';
            try {
                const r = await api.invoke('test-single-config', { raw: btn.dataset.raw, deep: true });
                moveConfigBetweenLists(r.raw, r.valid, r.tcpMs);
                renderPinger();
                toast(r.valid ? `Alive — ${r.detail}` : `Dead — ${r.detail}`, r.valid ? 'success' : 'error');
            } finally { btn.textContent = '🧪'; }
        }
    });
}

function moveConfigBetweenLists(raw, aliveNow, latency) {
    const inDeadIdx = state.deadConfigs.findIndex(c => c.raw === raw);
    const inAliveIdx = state.aliveConfigs.findIndex(c => c.raw === raw);
    let cfg = inDeadIdx !== -1 ? state.deadConfigs[inDeadIdx]
        : inAliveIdx !== -1 ? state.aliveConfigs[inAliveIdx]
        : state.allConfigs.find(c => c.raw === raw);
    if (!cfg) return;
    cfg.latency = latency >= 0 ? latency : cfg.latency;
    state.deadConfigs = state.deadConfigs.filter(c => c.raw !== raw);
    state.aliveConfigs = state.aliveConfigs.filter(c => c.raw !== raw);
    (aliveNow ? state.aliveConfigs : state.deadConfigs).push(cfg);
    if (aliveNow) state.aliveConfigs.sort((a, b) => a.latency - b.latency);
}

async function loadConfigsForPinger() {
    const protocols = ['vless', 'vmess', 'trojan', 'shadowsocks'];
    const all = [];
    for (const proto of protocols) {
        const rows = await api.invoke('get-configs-by-type', proto, 20000);
        for (const row of rows) {
            const raw = typeof row === 'string' ? row : row.raw;
            const tags = typeof row === 'string' ? [] : (row.tags || []);
            all.push({ raw, protocol: proto, tags, latency: -1, name: makeName(raw, proto) });
        }
    }
    state.allConfigs = all;
    state.aliveConfigs = []; state.deadConfigs = [];
    buildTagFilter();
    renderPinger();
}

function makeName(raw, proto) {
    try {
        const hp = raw.split('#')[0].split('?')[0];
        const at = hp.lastIndexOf('@');
        const hostPart = at !== -1 ? hp.substring(at + 1) : hp.split('://')[1] || proto;
        const host = hostPart.split(':')[0].substring(0, 32);
        const port = hostPart.split(':')[1] || '';
        return `${host}${port ? ':' + port : ''}` || `${proto}-${Math.random().toString(36).slice(2, 6)}`;
    } catch { return `${proto}-${Math.random().toString(36).slice(2, 6)}`; }
}

function buildTagFilter() {
    const tags = new Set();
    for (const c of state.allConfigs) (c.tags || []).forEach(t => tags.add(t));
    const sel = $('tagFilter');
    const current = sel.value;
    sel.innerHTML = `<option value="">🏷 All tags</option>` +
        Array.from(tags).sort().map(t => `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`).join('');
    sel.value = current;
}

function filtered(list) {
    if (!state.tagFilter) return list;
    return list.filter(c => (c.tags || []).includes(state.tagFilter));
}

function renderPinger() {
    const showDead = $('showDeadConfigs').checked;
    const alive = filtered(state.aliveConfigs);
    const dead = filtered(state.deadConfigs);
    $('aliveCount').textContent = fmt(alive.length);
    $('deadCount').textContent = fmt(dead.length);
    $('pingerAlive').textContent = fmt(state.aliveConfigs.length);
    $('pingerDead').textContent = fmt(state.deadConfigs.length);
    $('pingerTotal').textContent = fmt(state.allConfigs.length);
    const deadVisible = !!(showDead && state.deadConfigs.length);
    $('deadSection').style.display = deadVisible ? 'block' : 'none';
    $('deadSection').setAttribute('aria-hidden', String(!deadVisible));
    $('reviveDeadBtn').disabled = state.deadConfigs.length === 0;
    aliveList.setItems(alive);
    deadVirtual.setItems(showDead ? dead : []);
}

$('tagFilter').addEventListener('change', function () { state.tagFilter = this.value; renderPinger(); });

async function runPing(handler, label) {
    if (!state.allConfigs.length) await loadConfigsForPinger();
    $('pingAllBtn').disabled = true; $('deepScanBtn').disabled = true;
    $('pingerStatus').textContent = label;
    log(label, 'info');
    // main truncates to 200 anyway — snapshot AND cap here so we never ship
    // megabytes of raw strings over IPC and the list can't mutate mid-ping
    const PING_CAP = 200;
    const batch = state.allConfigs.slice(0, PING_CAP).map(c => c.raw);
    if (state.allConfigs.length > PING_CAP) {
        log(`ℹ️ Pinger tests first ${PING_CAP} of ${state.allConfigs.length} configs`, 'info');
    }
    try {
        const result = await api.invoke(handler, batch);
        const latencies = result.latencies || {};
        const tested = new Set(batch);
        state.aliveConfigs = []; state.deadConfigs = [];
        for (const c of state.allConfigs) {
            c.latency = tested.has(c.raw) ? (latencies[c.raw] ?? -1) : c.latency;
            (c.latency > 0 ? state.aliveConfigs : state.deadConfigs).push(c);
        }
        state.aliveConfigs.sort((a, b) => a.latency - b.latency);
        const msg = `Done: ${state.aliveConfigs.length} alive · ${state.deadConfigs.length} dead`;
        $('pingerStatus').textContent = msg;
        log('📡 ' + msg, 'success');
        renderPinger();
    } catch (e) {
        $('pingerStatus').textContent = '❌ Error';
        log('❌ Ping error: ' + e.message, 'error');
    } finally {
        $('pingAllBtn').disabled = false; $('deepScanBtn').disabled = false;
    }
}
$('pingAllBtn').addEventListener('click', () => runPing('ping-all-configs', '📡 Pinging all…'));
$('deepScanBtn').addEventListener('click', () => runPing('deep-scan-configs', '🔥 Deep scan…'));

$('retryDeadBtn').addEventListener('click', async () => {
    if (!state.deadConfigs.length) return;
    $('retryDeadBtn').disabled = true;
    $('pingerStatus').textContent = '⏳ Retrying dead…';
    try {
        const res = await api.invoke('ping-all-configs', state.deadConfigs.map(c => c.raw));
        const revived = [];
        for (const c of state.deadConfigs) {
            const ms = (res.latencies || {})[c.raw] ?? -1;
            c.latency = ms;
            if (ms > 0) { revived.push(c); const a = state.allConfigs.find(x => x.raw === c.raw); if (a) a.latency = ms; }
        }
        state.deadConfigs = state.deadConfigs.filter(c => c.latency <= 0);
        state.aliveConfigs.push(...revived);
        state.aliveConfigs.sort((a, b) => a.latency - b.latency);
        $('pingerStatus').textContent = `Revived ${revived.length}, still dead ${state.deadConfigs.length}`;
        renderPinger();
    } finally { $('retryDeadBtn').disabled = false; }
});

$('reviveDeadBtn').addEventListener('click', async () => {
    if (!state.deadConfigs.length) { toast('No dead configs', 'info'); return; }
    $('reviveDeadBtn').disabled = true; $('pingerStatus').textContent = '⏳ Reviving…';
    try {
        const res = await api.invoke('deep-scan-configs', state.deadConfigs.map(c => c.raw));
        const revived = [];
        for (const c of state.deadConfigs) {
            const ms = (res.latencies || {})[c.raw] ?? -1;
            if (ms > 0) { c.latency = ms; revived.push(c); }
        }
        state.deadConfigs = state.deadConfigs.filter(c => !(res.latencies || {})[c.raw]);
        state.aliveConfigs.push(...revived);
        state.aliveConfigs.sort((a, b) => a.latency - b.latency);
        $('pingerStatus').textContent = `Revived ${revived.length}`;
        renderPinger();
    } finally { $('reviveDeadBtn').disabled = false; }
});

$('clearDeadBtn').addEventListener('click', () => {
    if (!state.deadConfigs.length) return;
    if (!confirm(`Remove ${state.deadConfigs.length} dead configs from the list?`)) return;
    const deadRaws = new Set(state.deadConfigs.map(c => c.raw));
    state.allConfigs = state.allConfigs.filter(c => !deadRaws.has(c.raw));
    state.deadConfigs = [];
    renderPinger();
    log('🗑 Cleared dead configs', 'info');
});

$('copyAliveBtn').addEventListener('click', () =>
    copyText(filtered(state.aliveConfigs).map(c => c.raw).join('\n')));

$('showDeadConfigs').addEventListener('change', renderPinger);

// ============================================================
//  Repositories
// ============================================================
async function loadRepositories() {
    state.repositories = await api.invoke('get-repositories') || {};
    state.repoStatus = await api.invoke('get-repositories-status') || {};
    for (const name of Object.keys(state.repositories))
        if (state.repoStatus[name] === undefined) state.repoStatus[name] = true;
    await persistRepoStatus();
    renderRepoList();
}

async function persistRepoStatus() {
    try { await api.invoke('save-repositories-status', state.repoStatus); } catch {}
}

// Feature: multi-select repo type filter (mtproto + v2ray + …)
function repoMatchesTypeFilter(repo) {
    if (!state.repoTypeFilter.size) return true;               // no filter = everything
    const types = Array.isArray(repo.type) ? repo.type.map(String) : [String(repo.type || '')];
    return types.some(t => state.repoTypeFilter.has(t));
}

document.querySelectorAll('.filter-chip').forEach(chip => {
    chip.addEventListener('click', () => {
        const type = chip.dataset.ftype;
        if (!type) {                                           // "All" clears the filter
            state.repoTypeFilter.clear();
        } else {
            state.repoTypeFilter.has(type)
                ? state.repoTypeFilter.delete(type)
                : state.repoTypeFilter.add(type);
        }
        syncFilterChips();
        renderRepoList();
    });
});

function syncFilterChips() {
    document.querySelectorAll('.filter-chip').forEach(chip => {
        // "All" is active when nothing else is selected; type chips when present in the set
        const on = chip.dataset.ftype
            ? state.repoTypeFilter.has(chip.dataset.ftype)
            : state.repoTypeFilter.size === 0;
        chip.classList.toggle('active', on);
        chip.setAttribute('aria-pressed', String(on));
    });
}

function renderRepoList() {
    const list = $('repoList');
    list.innerHTML = '';
    let entries = Object.entries(state.repositories).sort((a, b) => a[0].localeCompare(b[0]));
    const total = entries.length;
    entries = entries.filter(([, repo]) => repo && repoMatchesTypeFilter(repo));

    const countEl = $('repoFilterCount');
    if (countEl) {
        countEl.textContent = state.repoTypeFilter.size
            ? `${entries.length} of ${total} shown`
            : (total ? `${total} repositor${total === 1 ? 'y' : 'ies'}` : '');
    }

    if (!entries.length) {
        list.innerHTML = total
            ? `<div class="empty-note">No repositories match the selected filter${state.repoTypeFilter.size ? 's (' + Array.from(state.repoTypeFilter).join(' + ') + ')' : ''}.</div>`
            : `<div class="empty-note">No repositories. Press “🔄 Sync Now” or add one above.</div>`;
        return;
    }
    for (const [name, repo] of entries) {
        const enabled = state.repoStatus[name] !== false;
        const types = Array.isArray(repo.type) ? repo.type.join(',') : String(repo.type || '?');
        const files = (repo.files || []).slice(0, 6);
        const div = document.createElement('div');
        div.className = 'repo-item';
        div.innerHTML = `
            <input type="checkbox" class="repo-select" data-name="${escapeHtml(name)}" ${enabled ? 'checked' : ''}>
            <div class="repo-info">
                <div class="repo-line1">
                    <span class="repo-name">${escapeHtml(name)}</span>
                    <span class="repo-type">[${escapeHtml(types)}]</span>
                    <span class="repo-badge ${enabled ? 'on' : 'off'}">${enabled ? '✅ active' : '⛔ off'}</span>
                </div>
                <div class="repo-urls">${files.map(f => {
                    const name = String(f).split('/').pop() || f;
                    return `<span class="repo-url-chip" data-url="${escapeHtml(f)}" title="Click to copy:\n${escapeHtml(f)}">${escapeHtml(name)}</span>`;
                }).join('')}</div>
            </div>
            <div class="repo-actions-btns">
                ${files.length ? `<button class="ri-copy" title="Copy all link(s)">📋</button>` : ''}
                <button class="ri-toggle" title="Enable/disable">${enabled ? '⏸️' : '▶️'}</button>
                <button class="ri-delete" title="Delete">🗑️</button>
            </div>`;
        list.appendChild(div);

        // Feature: copy repo links
        div.querySelectorAll('.repo-url-chip').forEach(chip => {
            chip.addEventListener('click', () => copyText(chip.dataset.url));
        });
        const copyAllBtn = div.querySelector('.ri-copy');
        if (copyAllBtn) copyAllBtn.addEventListener('click', () => copyText(files.join('\n')));

        // Inline two-click delete — no native confirm() (unreliable in sandboxed renderers)
        const delBtn = div.querySelector('.ri-delete');
        let armed = false, disarmTimer = null;
        delBtn.addEventListener('click', async () => {
            if (!armed) {
                armed = true;
                delBtn.textContent = '❓ Sure?';
                delBtn.classList.add('arm-delete');
                disarmTimer = setTimeout(() => {
                    armed = false;
                    delBtn.textContent = '🗑️';
                    delBtn.classList.remove('arm-delete');
                }, 3000);
                return;
            }
            clearTimeout(disarmTimer);
            armed = false;
            delBtn.disabled = true;
            try {
                const ok = await api.invoke('remove-repository', name);
                if (ok) {
                    delete state.repoStatus[name];
                    await persistRepoStatus();
                    setRepoStatusLine(`Deleted "${truncate(name, 28)}"`, 'info');
                    log(`🗑 Repository "${name}" deleted`, 'success');
                } else {
                    setRepoStatusLine(`Delete failed for "${truncate(name, 28)}"`, 'bad');
                }
            } catch (e) {
                setRepoStatusLine('Delete error: ' + e.message, 'bad');
                log('❌ Delete failed: ' + e.message, 'error');
            }
            await loadRepositories();
        });
        div.querySelector('.ri-toggle').addEventListener('click', async () => {
            state.repoStatus[name] = !enabled;
            await persistRepoStatus(); renderRepoList();
        });
        div.querySelector('.repo-select').addEventListener('change', async function () {
            state.repoStatus[name] = this.checked;
            await persistRepoStatus(); renderRepoList();
        });
    }
}

$('addRepoBtn').addEventListener('click', async () => {
    const name = $('repoNameInput').value.trim();
    const type = $('repoTypeSelect').value;
    const files = $('repoUrlsInput').value.split('\n').map(s => s.trim()).filter(Boolean);
    if (!name || !files.length) { setRepoStatusLine('Need a name and at least one URL/channel', 'bad'); return; }
    const addBtn = $('addRepoBtn');
    addBtn.disabled = true;
    try {
        // main returns {success, error?, replaced?}
        const res = await api.invoke('add-repository', name, { type, files });
        const ok = !!(res && res.success);
        if (ok) {
            toast(res.replaced ? `Repository "${truncate(name, 24)}" updated ✓` : `Repository "${truncate(name, 24)}" added ✓`, 'success');
            setRepoStatusLine(`${res.replaced ? 'Updated' : 'Added'} "${truncate(name, 28)}" with ${files.length} link${files.length === 1 ? '' : 's'}`, 'info');
            log(`➕ Repository "${name}" ${res.replaced ? 'updated' : 'added'} (${type}, ${files.length} links)`, 'success');
            $('repoNameInput').value = ''; $('repoUrlsInput').value = '';
            await loadRepositories();
        } else {
            const why = (res && res.error) || 'invalid input';
            setRepoStatusLine(`Add failed: ${why}`, 'bad');
            toast('Cannot add repository: ' + why, 'error', 6000);
            log('❌ Add repository failed: ' + why, 'error');
        }
    } catch (e) {
        setRepoStatusLine('Add error: ' + e.message, 'bad');
        toast('Add failed: ' + e.message, 'error');
    } finally {
        addBtn.disabled = false;
    }
});

// Enter key submits the add form
['repoNameInput', 'repoUrlsInput'].forEach(id => {
    $(id).addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' && ev.target.tagName !== 'TEXTAREA') $('addRepoBtn').click();
    });
});

function truncate(s, n) {
    s = String(s);
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

/** small status line under the repo form so every operation is visible */
function setRepoStatusLine(text, kind) {
    const el = $('repoStatusLine');
    if (!el) return;
    el.textContent = text;
    el.style.color = kind === 'bad' ? 'var(--bad)' : kind === 'ok' ? 'var(--ok)' : 'var(--muted)';
    clearTimeout(setRepoStatusLine._t);
    setRepoStatusLine._t = setTimeout(() => { el.textContent = ''; }, 6000);
}

$('enableAllBtn').addEventListener('click', async () => {
    Object.keys(state.repositories).forEach(n => state.repoStatus[n] = true);
    await persistRepoStatus(); renderRepoList();
});
$('disableAllBtn').addEventListener('click', async () => {
    Object.keys(state.repositories).forEach(n => state.repoStatus[n] = false);
    await persistRepoStatus(); renderRepoList();
});
$('deleteSelectedBtn').addEventListener('click', async () => {
    const names = Array.from(document.querySelectorAll('.repo-select:checked')).map(c => c.dataset.name);
    if (!names.length) { toast('Nothing selected', 'info'); return; }
    const btn = $('deleteSelectedBtn');
    if (btn.dataset.armed !== '1') {
        btn.dataset.armed = '1';
        btn.textContent = `❓ Delete ${names.length}?`;
        setTimeout(() => { btn.dataset.armed = ''; btn.textContent = '🗑 Delete selected'; }, 3000);
        return;
    }
    btn.dataset.armed = '';
    btn.textContent = '🗑 Delete selected';
    btn.disabled = true;
    let n = 0;
    for (const name of names) {
        try {
            if (await api.invoke('remove-repository', name)) { delete state.repoStatus[name]; n++; }
        } catch (e) { log(`❌ Delete "${name}": ${e.message}`, 'error'); }
    }
    await persistRepoStatus();
    setRepoStatusLine(`Deleted ${n} repositor${n === 1 ? 'y' : 'ies'}`, 'info');
    log(`🗑 Deleted ${n} repositories`, 'success');
    btn.disabled = false;
    await loadRepositories();
});

$('syncRepoBtn').addEventListener('click', syncRepositories);
async function syncRepositories() {
    const btn = $('syncRepoBtn');
    btn.disabled = true; btn.textContent = '⏳ Syncing…';
    try {
        const res = await api.invoke('sync-repositories');
        if (res.success) {
            toast(`Synced ${res.count} new repositories`, 'success');
            log(`🔄 Sync complete: +${res.count}`, 'success');
            $('syncStatus').textContent = `Last sync: ${new Date().toLocaleTimeString()}`;
            await loadRepositories();
            await refreshResults();
        } else toast('Sync failed: ' + (res.error || '?'), 'error');
    } finally { btn.disabled = false; btn.textContent = '🔄 Sync Now'; }
}

$('autoSyncToggle').addEventListener('change', function () {
    if (this.checked) {
        state.autoSyncTimer = setInterval(syncRepositories, 300000);
        toast('Auto-sync on (5 min)', 'info');
    } else {
        clearInterval(state.autoSyncTimer); state.autoSyncTimer = null;
        toast('Auto-sync off', 'info');
    }
    saveSettings({ autoSyncEnabled: this.checked });
});

api.on('new-repositories-available', (data) => {
    toast(`🌐 ${data.count} new repositories available on the master list — press Sync Now`, 'info', 8000);
});

// main pushes the fresh map after add/remove/sync — keep state + UI in sync
api.on('repositories-loaded', async (repos) => {
    if (!repos || typeof repos !== 'object') return;
    state.repositories = repos;
    for (const name of Object.keys(repos)) {
        if (state.repoStatus[name] === undefined) state.repoStatus[name] = true;
    }
    await persistRepoStatus();
    renderRepoList();
});

$('browseBtn').addEventListener('click', async () => {
    const dir = await api.invoke('select-directory');
    if (dir) { $('outputDir').value = dir; saveSettings(); }
});

// keep duplicated limit inputs in sync (Collector tab ↔ Output tab)
function mirrorLimit(srcId, dstId) {
    const src = $(srcId), dst = $(dstId);
    if (!src || !dst) return;
    src.addEventListener('change', () => {
        dst.value = src.value;
        saveSettings();
    });
}
mirrorLimit('maxRunMinutes', 'maxRunMinutesOut');
mirrorLimit('maxRunMinutesOut', 'maxRunMinutes');

// ============================================================
//  Xray panel
// ============================================================
function applyXrayInfo(info) {
    if (!info) return;
    const srcLabel = info.source === 'auto' ? 'bundled' : info.source === 'settings' ? 'custom path' : '—';
    const st = $('xrayStatus'), ver = $('xrayVersionInfo'), pd = $('xrayPathDisplay');
    if (info.valid) { st.textContent = `✅ Ready (${srcLabel})`; st.style.color = 'var(--ok)'; }
    else if (info.reason === 'version_unsupported') { st.textContent = `⚠️ Too old (${info.version})`; st.style.color = 'var(--warn)'; }
    else if (info.reason) { st.textContent = `❌ ${String(info.reason).replace(/_/g, ' ')}`; st.style.color = 'var(--bad)'; }
    else { st.textContent = '❌ Not installed'; st.style.color = 'var(--bad)'; }
    ver.textContent = info.valid ? info.version : '–';
    pd.textContent = info.activePath || info.savedPath || '–';
    pd.title = info.detail || info.activePath || '';
}

async function loadXrayInfo(force = true) {
    try { applyXrayInfo(await api.invoke('xray-get-info', force)); }
    catch (e) { log('❌ Xray info failed: ' + e.message, 'error'); }
}

$('downloadXrayBtn').addEventListener('click', async () => {
    $('downloadXrayBtn').disabled = true;
    $('xrayProgressRow').style.display = 'flex';
    $('xrayProgressFill').style.width = '0%';
    $('xrayProgressText').textContent = '0%';
    try {
        const res = await api.invoke('download-xray');
        if (res.success) { toast(`Xray ${res.version || ''} installed ✓`, 'success'); log('✅ Xray downloaded', 'success'); }
        else { toast(res.error, 'error'); log('❌ Xray download: ' + res.error, 'error'); }
    } finally {
        $('downloadXrayBtn').disabled = false;
        setTimeout(() => $('xrayProgressRow').style.display = 'none', 2500);
        loadXrayInfo(true);
    }
});

api.on('xray-download-progress', (d) => {
    $('xrayProgressFill').style.width = d.progress + '%';
    $('xrayProgressText').textContent = d.progress + '%';
});

$('selectXrayBtn').addEventListener('click', async () => {
    const file = await api.invoke('select-xray-file');
    if (!file) return;
    const res = await api.invoke('set-xray-path', file);
    if (res.success) { toast(`Xray v${res.version} saved ✓`, 'success'); log(`📂 Xray path saved: ${file}`, 'success'); }
    else { toast('Rejected: ' + res.error, 'error', 7000); log('❌ Xray rejected: ' + res.error, 'error'); }
    loadXrayInfo(true);
});

$('validateXrayBtn').addEventListener('click', async () => {
    const info = await api.invoke('xray-validate');
    applyXrayInfo(info);
    toast(info.valid ? `Valid — v${info.version}` : `Failed: ${info.detail || info.reason}`,
        info.valid ? 'success' : 'error');
});

$('resetXrayBtn').addEventListener('click', async () => {
    const info = await api.invoke('xray-reset');
    applyXrayInfo(info);
    toast(info.activePath ? `Using bundled binary` : 'No bundled binary found', info.activePath ? 'success' : 'warning');
    log(`♻ Reset → ${info.activePath || 'none'} (${info.source})`, 'info');
});

// ============================================================
//  Updates
// ============================================================
$('checkUpdateBtn').addEventListener('click', async () => {
    try {
        const res = await api.invoke('check-update', CURRENT_VERSION);
        if (res.hasUpdate) {
            $('updateInfo').textContent = `v${res.latestVersion} available!`;
            if (confirm(`Vasler v${res.latestVersion} is available.\nOpen releases page?`))
                api.invoke('open-external', res.downloadUrl);
        } else {
            $('updateInfo').textContent = res.error ? `check failed (${res.error})` : 'Up to date ✓';
        }
    } catch (e) { $('updateInfo').textContent = 'Check failed'; }
});

api.on('menu-export', () => toast('Use Results ▸ Copy buttons to export configs', 'info'));

// ============================================================
//  Boot
// ============================================================
(async function init() {
    try {
        state.settings = await api.invoke('get-settings');
        applySettingsToDom(state.settings);
    } catch { setTheme('dark'); }

    $('versionDisplay').textContent = 'v' + CURRENT_VERSION;
    trayStateInit();
    loadXrayInfo(false);
    await loadRepositories();
    await loadConfigsForPinger();

    log(`🚀 Vasler v${CURRENT_VERSION} ready`, 'success');
    log('💡 Pick protocols ▸ Start Collection. Use 🧪 Test buttons to check single configs.', 'info');

    if (state.settings?.autoSyncEnabled) {
        $('autoSyncToggle').checked = true;
        state.autoSyncTimer = setInterval(syncRepositories, 300000);
    }
})();

async function trayStateInit() {
    try { $('trayToggle').checked = await api.invoke('get-tray-status'); } catch {}
}

$('trayToggle').addEventListener('change', async function () {
    await api.invoke('toggle-tray', this.checked);
    log('🖥 Tray ' + (this.checked ? 'on' : 'off'), 'info');
    saveSettings({ trayEnabled: this.checked });
});
