import * as fs from 'fs';
import * as path from 'path';
import { EventEmitter } from 'events';
import * as crypto from 'crypto';
import { Proxy, Config, Repository, CollectionStats, StatusPayload, AppSettings } from '../types';
import { Parser } from './parser';
import { Validator } from './validator';
import { Exporter } from './exporter';
import { PathManager } from './path-manager';
import { fetchTextSmart, smartFetch } from './net';

const FETCH_TIMEOUT_MS = 15000;
const TELEGRAM_CHANNELS_DEFAULT = ['mtproxy', 'proxy_mtm', 'MTProtoProxies'];

interface TelegramRepo extends Repository {
    type: 'telegram';
    files: string[];
}

export class Collector extends EventEmitter {
    public proxies: Map<string, Map<string, Proxy>>;   // protocol -> key -> proxy (content dedup)
    public configs: Config[];                          // deduped by content
    public stats: CollectionStats;
    public outputDir: string;

    private paths: PathManager;
    private repositories: Map<string, Repository>;
    private configKeys: Set<string>;
    /** per-repo enabled map — false means skip during collection */
    private enabledStatus: Record<string, boolean> = {};
    private reposLoaded = false;
    private isRunning = false;
    private stopFlag = false;
    private dropCurrentFlag = false;
    private currentRepoName: string | null = null;
    private activeAbort: AbortController | null = null;
    private settings: AppSettings | null = null;
    private repoFile: string;
    private deadline: number | null = null;

    constructor(paths: PathManager, repoFile: string) {
        super();
        this.paths = paths;
        this.repoFile = repoFile;
        this.proxies = new Map();
        this.configs = [];
        this.configKeys = new Set();
        this.stats = this.freshStats();
        this.repositories = new Map();
        this.outputDir = paths.defaultOutputDir();
        for (const p of ['http', 'https', 'socks4', 'socks5', 'mtproto']) this.proxies.set(p, new Map());
    }

    private freshStats(): CollectionStats {
        return {
            totalSources: 0,
            successfulSources: 0,
            totalProxies: 0,
            totalConfigs: 0,
            duplicatesSkipped: 0,
            rejectedLines: 0,
            startTime: new Date(),
            portStats: new Map(),
            protocolStats: new Map()
        };
    }

    // ================= repositories =================

    private static isMetaKey(k: string): boolean {
        return ['status', 'version', 'lastUpdated', '_comment', 'meta', 'repositories'].includes(k);
    }

    async loadRepositories(): Promise<void> {
        let parsed: any = null;
        try {
            const raw = await fs.promises.readFile(this.repoFile, 'utf-8');
            parsed = JSON.parse(raw);
        } catch {
            parsed = null; // missing or corrupt → seed defaults
        }

        if (parsed === null) {
            const defaults = Collector.getDefaultRepositories();
            for (const [name, repo] of Object.entries(defaults)) this.repositories.set(name, repo as Repository);
            await this.saveRepositories().catch(() => {});
            this.log('📁 Created default repository list', 'info');
            this.reposLoaded = true;
            return;
        }

        // File readable — accept it even if the user deleted every repo (no data-resurrection)
        const repos = parsed.repositories && typeof parsed.repositories === 'object' ? parsed.repositories : parsed;
        let count = 0;
        for (const [name, repo] of Object.entries(repos)) {
            if (Collector.isMetaKey(name)) continue;
            const r = repo as Repository;
            if (r && typeof r === 'object' && Array.isArray(r.files) && r.files.length) {
                this.repositories.set(name, r);
                count++;
            }
        }
        // restore enabled/disabled state
        this.enabledStatus = {};
        if (parsed.status && typeof parsed.status === 'object') {
            for (const [k, v] of Object.entries(parsed.status)) {
                if (typeof v === 'boolean') this.enabledStatus[k] = v;
            }
        }
        this.log(`✅ Loaded ${count} repositories (${Object.values(this.enabledStatus).filter(v => v === false).length} disabled)`, 'success');
        this.reposLoaded = true;
    }

    static getDefaultRepositories(): Record<string, Repository | TelegramRepo> {
        return {
            'fvyrf/fresh-proxy-list': {
                type: 'proxy_list',
                files: [
                    'https://raw.githubusercontent.com/fyvri/fresh-proxy-list/archive/storage/classic/http.txt',
                    'https://raw.githubusercontent.com/fyvri/fresh-proxy-list/archive/storage/classic/https.txt',
                    'https://raw.githubusercontent.com/fyvri/fresh-proxy-list/archive/storage/classic/socks4.txt',
                    'https://raw.githubusercontent.com/fyvri/fresh-proxy-list/archive/storage/classic/socks5.txt'
                ]
            },
            'SoliSpirit/mtproto': { type: 'mtproto', files: ['https://raw.githubusercontent.com/SoliSpirit/mtproto/master/all_proxies.txt'] },
            'Grim1313/mtproto-for-telegram': { type: 'mtproto', files: ['https://raw.githubusercontent.com/Grim1313/mtproto-for-telegram/master/all_proxies.txt'] },
            'barry-far/V2ray-Config': { type: 'v2ray', files: ['https://raw.githubusercontent.com/barry-far/V2ray-config/main/All_Configs_Sub.txt'] },
            'mahdibland/V2RayAggregator': { type: 'v2ray', files: ['https://raw.githubusercontent.com/mahdibland/ShadowsocksAggregator/master/Eternity'] },
            'telegram-channels': {
                type: 'telegram',
                files: TELEGRAM_CHANNELS_DEFAULT
            } as TelegramRepo
        };
    }

    getRepositories(): Map<string, Repository> { return this.repositories; }

    /** Memory-only status sync (main IPC keeps this fresh); persisted on next save */
    applyStatusMap(status: Record<string, boolean>): void {
        if (!status || typeof status !== 'object') return;
        for (const [k, v] of Object.entries(status)) {
            if (typeof v === 'boolean') this.enabledStatus[k] = v;
        }
    }

    getEnabledStatus(): Record<string, boolean> {
        const out: Record<string, boolean> = {};
        // only entries for repos that still exist — prunes deleted-repo leftovers
        for (const name of this.repositories.keys()) {
            out[name] = this.enabledStatus[name] !== false;
        }
        return out;
    }

    isRepoEnabled(name: string): boolean {
        return this.enabledStatus[name] !== false;
    }

    async addRepository(name: string, repo: Repository): Promise<void> {
        this.repositories.set(name, repo);
        await this.saveRepositories();
    }

    async removeRepository(name: string): Promise<void> {
        this.repositories.delete(name);
        await this.saveRepositories();
    }

    async saveRepositories(): Promise<void> {
        const reposObj: Record<string, Repository> = {};
        for (const [name, repo] of this.repositories) reposObj[name] = repo;
        // Ensure parent dir exists (fresh installs have no userData dir yet)
        try {
            await fs.promises.mkdir(path.dirname(this.repoFile), { recursive: true });
        } catch { /* ignore */ }
        await fs.promises.writeFile(this.repoFile, JSON.stringify({
            repositories: reposObj,
            status: this.getEnabledStatus()
        }, null, 2));
    }

    // ================= collection =================

    async start(settings: AppSettings): Promise<void> {
        if (this.isRunning) throw new Error('Collection already running');
        this.isRunning = true;
        this.stopFlag = false;
        this.dropCurrentFlag = false;
        this.currentRepoName = null;
        this.activeAbort = null;
        this.settings = settings;

        // GUARANTEE state cleanup on ANY exit path — a throw mid-run must never
        // leave isRunning=true (that is what permanently locked the Start button)
        try {
            await this.runCollection(settings);
        } finally {
            this.isRunning = false;
            this.deadline = null;
            this.currentRepoName = null;
            this.dropCurrentFlag = false;
            this.activeAbort = null;
        }
    }

    private async runCollection(settings: AppSettings): Promise<void> {
        // full reset per run
        this.proxies.forEach(m => m.clear());
        this.configs = [];
        this.configKeys.clear();
        this.stats = this.freshStats();

        // Feature: time range — hard deadline
        this.deadline = settings.maxRunMinutes > 0 ? Date.now() + settings.maxRunMinutes * 60_000 : null;

        this.emitStatus('🚀 Initializing collection…', 'collecting', { startedAt: Date.now() });

        const typeFiltered = this.filterRepositories(settings.protocols || []);

        // Feature fix: honour per-repo enable/disable toggles
        const filtered = new Map<string, Repository>();
        let skippedDisabled = 0;
        for (const [name, repo] of typeFiltered) {
            if (!this.isRepoEnabled(name)) { skippedDisabled++; continue; }
            filtered.set(name, repo);
        }
        if (skippedDisabled > 0) {
            this.log(`⏭️ Skipping ${skippedDisabled} disabled repositor${skippedDisabled === 1 ? 'y' : 'ies'}`, 'info');
        }
        // Nothing to do — stop here instead of "exporting" an empty run
        if (filtered.size === 0) {
            const why = this.repositories.size === 0
                ? 'No repositories configured. Add or sync some in the Repositories tab.'
                : 'All repositories are disabled or filtered out by protocol selection.';
            this.emitStatus(`⚠️ ${why}`, 'error');
            this.log(`⚠️ ${why}`, 'warning');
            return;
        }

        this.stats.totalSources = filtered.size;
        const parser = new Parser(settings);
        const validator = new Validator(settings);
        const exporter = new Exporter(this.paths, this.outputDir);

        let done = 0;
        let stopped = false;
        for (const [name, repo] of filtered) {
            if (this.stopFlag || this.timedOut()) { stopped = true; break; }
            done++;
            this.currentRepoName = name;
            this.dropCurrentFlag = false;
            let dropped = false;
            this.emitStatus(`📥 ${name}`, 'downloading', { current: done, total: filtered.size, currentRepo: name });
            this.log(`📥 (${done}/${filtered.size}) ${name}`, 'info');

            try {
                let contents: { label: string; text: string }[] = [];
                if (String(repo.type) === 'telegram') {
                    contents = await this.fetchTelegram(repo as TelegramRepo, name);
                    if (this.dropCurrentFlag) dropped = true;
                } else {
                    contents = [];
                    for (const url of repo.files || []) {
                        if (this.stopFlag || this.timedOut()) { stopped = true; break; }
                        if (this.dropCurrentFlag) { dropped = true; break; }
                        const text = await this.fetchUrl(url);
                        if (this.dropCurrentFlag) { dropped = true; break; }
                        if (text) contents.push({ label: url.split('/').pop() || url, text });
                        else this.log(`  ❌ Fetch failed: ${url}`, 'error');
                        await this.yield(); // keep UI responsive
                    }
                }

                let srcProxies = 0, srcConfigs = 0, rejected = 0;
                for (const { text } of dropped ? [] : contents) {
                    if (this.stopFlag || this.timedOut()) { stopped = true; break; }
                    if (this.dropCurrentFlag) { dropped = true; break; }
                    const result = parser.parse(text, name);
                    rejected += result.rejected;
                    for (const p of result.proxies) { if (this.addProxy(p, settings)) srcProxies++; else this.stats.duplicatesSkipped++; }
                    let hitGlobalLimit = false;
                    for (const c of result.configs) {
                        if (this.dropCurrentFlag) { dropped = true; break; }
                        if (this.stats.totalConfigs >= (settings.maxTotalConfigs || Infinity)) { hitGlobalLimit = true; break; }
                        if (srcConfigs >= (settings.maxConfigsPerSource || Infinity)) break;
                        if (this.addConfig(c)) srcConfigs++; else this.stats.duplicatesSkipped++;
                    }
                    if (dropped) break;
                    if (hitGlobalLimit) {
                        this.log(`📦 Global config limit reached (${settings.maxTotalConfigs}) — stopping collection`, 'warning');
                        stopped = true;
                        break;
                    }
                    this.emitStatus(`🔍 Parsing…`, 'processing', { current: done, total: filtered.size, currentRepo: name });
                    await this.yield();
                }

                // No longer cancellable once this repo's download/parse is over.
                this.currentRepoName = null;
                if (dropped) {
                    this.log(`⏭️ ${name}: dropped — moving to the next repository`, 'warning');
                    this.emitStatus(`⏭️ ${name} dropped`, 'processing', { current: done, total: filtered.size, currentRepo: '' });
                } else {
                    if (contents.length) this.stats.successfulSources++;
                    this.stats.rejectedLines += rejected;
                    this.log(`  ✅ ${name}: +${srcProxies} proxies, +${srcConfigs} configs` +
                        (rejected ? `, ${rejected} invalid lines skipped` : ''), srcProxies + srcConfigs > 0 ? 'success' : 'debug');
                    this.emitStatus(`✅ ${name}`, 'processing', { current: done, total: filtered.size, currentRepo: '' });
                }
            } catch (err: any) {
                this.currentRepoName = null;
                if (this.dropCurrentFlag) {
                    this.log(`⏭️ ${name}: dropped — moving to the next repository`, 'warning');
                    this.emitStatus(`⏭️ ${name} dropped`, 'processing', { current: done, total: filtered.size, currentRepo: '' });
                } else {
                    this.log(`  ❌ ${name}: ${err.message}`, 'error');
                }
            }
            this.currentRepoName = null;
            this.dropCurrentFlag = false;
            await this.yield();
        }

        this.currentRepoName = null;
        this.dropCurrentFlag = false;

        // Stop / timeout paths still deliver results collected so far
        if (stopped) {
            const reason = this.stopFlag ? '⏹️ Stopped by user' : `⏱️ Time range reached (${settings.maxRunMinutes} min)`;
            this.log(`${reason} — finalizing with partial results`, 'warning');
        }

        const allProxies = this.getAllProxies();

        if (settings.verifyLiveness && allProxies.some(p => !p.rawLink)) {
            this.emitStatus('🔍 Verifying liveness…', 'verifying');
            this.log('🔍 Verifying proxy liveness…', 'info');
            await validator.verifyAll(allProxies, (d, t) => {
                this.emitStatus(`🔍 Liveness ${d}/${t}`, 'verifying', { current: d, total: t });
            });
        }

        this.emitStatus('📤 Exporting…', 'exporting');
        this.log('📤 Exporting results…', 'info');
        this.stats.endTime = new Date();
        const written = await exporter.exportAll(allProxies, this.configs, this.stats, settings);
        this.log(`📁 Wrote ${written.length} output files to ${this.outputDir}`, 'success');

        if (!stopped && settings.speedTest) {
            this.emitStatus('🚀 Speed test…', 'speedtest');
            const fastest = await this.speedTest(allProxies.filter(p => !p.rawLink).slice(0, 100), 10);
            fastest.forEach((p, i) =>
                this.log(`  🏆 ${i + 1}. ${p.ip}:${p.port} — ${p.latency.toFixed(1)}ms`, 'success'));
        }

        this.emitStatus(
            `${stopped ? '⏹️ Finished (partial)' : '✅ Done!'} ${this.stats.totalProxies} proxies · ${this.stats.totalConfigs} configs · ${this.stats.duplicatesSkipped} duplicates skipped`,
            stopped ? 'error' : 'done',
            { current: filtered.size, total: filtered.size }
        );
        // ALWAYS fire complete so the UI resets even after Stop/timeout
        this.emit('complete', this.stats);
    }

    stop(): void {
        this.stopFlag = true;
        try { this.activeAbort?.abort(); } catch { /* noop */ }
        this.emitStatus('⏹️ Stopping…', 'error');
        this.log('⏹️ Stop requested…', 'warning');
    }

    /** Skip the repository currently being checked and continue with the next one. */
    dropCurrentRepo(): string | null {
        if (!this.isRunning || !this.currentRepoName || this.dropCurrentFlag) return null;
        const name = this.currentRepoName;
        this.dropCurrentFlag = true;
        try { this.activeAbort?.abort(); } catch { /* noop */ }
        this.log(`⏭️ Drop requested for ${name}…`, 'warning');
        return name;
    }

    get running(): boolean { return this.isRunning; }

    /** Name of the repository currently being checked, or null when idle/between repos. */
    get activeRepoName(): string | null { return this.currentRepoName; }

    // ================= internals =================

    private timedOut(): boolean {
        return this.deadline !== null && Date.now() > this.deadline;
    }

    private yield(): Promise<void> {
        return new Promise(r => setImmediate(r));
    }

    private filterRepositories(protocols: string[]): Map<string, Repository> {
        if (!protocols.length) return this.repositories;
        const allowed = new Set<string>();
        if (protocols.some(p => ['vless', 'vmess', 'trojan', 'shadowsocks', 'v2ray'].includes(p))) {
            allowed.add('v2ray');
            allowed.add('telegram');   // telegram channels also carry vless/vmess/trojan posts
        }
        if (protocols.includes('mtproto')) { allowed.add('mtproto'); allowed.add('telegram'); }
        if (protocols.some(p => ['http', 'https', 'socks4', 'socks5'].includes(p))) allowed.add('proxy_list');
        if (!allowed.size) ['v2ray', 'mtproto', 'telegram', 'proxy_list'].forEach(t => allowed.add(t));

        const out = new Map<string, Repository>();
        for (const [name, repo] of this.repositories) {
            const types = Array.isArray(repo.type) ? repo.type : [repo.type];
            if ((types as string[]).some(t => allowed.has(t))) out.set(name, repo);
        }
        return out;
    }

    /** content-level dedupe for proxies */
    private addProxy(p: Proxy, settings: AppSettings): boolean {
        let protocol = p.protocol === 'unknown' ? 'http' : p.protocol;
        p.protocol = protocol;
        if (settings.protocols?.length && !settings.protocols.includes(protocol)) return false;
        if (settings.ports?.length && !settings.ports.includes(p.port)) return false;

        const key = `${protocol}|${p.rawLink ? crypto.createHash('sha1').update(p.rawLink).digest('hex') : p.ip + ':' + p.port}`;
        const bucket = this.proxies.get(protocol) || new Map<string, Proxy>();
        if (bucket.has(key)) return false;
        bucket.set(key, p);
        this.proxies.set(protocol, bucket);

        this.stats.totalProxies++;
        this.stats.protocolStats.set(protocol, (this.stats.protocolStats.get(protocol) || 0) + 1);
        if (p.port) this.stats.portStats.set(p.port, (this.stats.portStats.get(p.port) || 0) + 1);
        return true;
    }

    /** content-level dedupe for configs */
    private addConfig(c: Config): boolean {
        const key = c.dedupeKey || `${c.protocol}|${c.raw}`;
        if (this.configKeys.has(key)) return false;
        this.configKeys.add(key);
        this.configs.push(c);
        this.stats.totalConfigs++;
        return true;
    }

    /**
     * Feature: Telegram collector — reads PUBLIC channel web previews through an
     * ordered mirror chain ("Google view" style): live t.me → reader-view mirror →
     * Wayback snapshot → legacy Google cache. First mirror yielding links wins.
     */
    private async fetchTelegram(repo: TelegramRepo, sourceName: string): Promise<{ label: string; text: string }[]> {
        const channels = (repo.files?.length ? repo.files : TELEGRAM_CHANNELS_DEFAULT).slice(0, 25);
        const out: { label: string; text: string }[] = [];
        let preferredLabel: string | null = null; // mirror that worked — try first for the rest of the run

        for (let i = 0; i < channels.length; i++) {
            if (this.stopFlag || this.timedOut() || this.dropCurrentFlag) break;
            const ch = sanitizeChannel(channels[i]);
            if (!ch) continue;

            this.emitStatus(`📡 Telegram ${i + 1}/${channels.length}: @${ch}`, 'downloading', { currentRepo: sourceName });

            const mirrors = [...buildTelegramMirrors(ch)];
            // dynamic Wayback snapshot slot (after live view)
            const archive = await waybackSnapshotUrl(`https://t.me/s/${ch}`, this.settings?.proxyUrl);
            if (archive) mirrors.splice(1, 0, archive);
            // promote previously-successful mirror
            if (preferredLabel) {
                const idx = mirrors.findIndex(m => m.label === preferredLabel);
                if (idx > 0) mirrors.unshift(...mirrors.splice(idx, 1));
            }

            let got = false;
            for (const m of mirrors) {
                if (this.stopFlag || this.dropCurrentFlag) break;
                const text = await this.fetchUrl(m.url, true, false);
                if (this.stopFlag || this.dropCurrentFlag) break;
                if (text && text.length > 120) {
                    const extracted = extractLinksFromHtml(text);
                    if (extracted.length) {
                        out.push({ label: `tg:@${ch}`, text: extracted.join('\n') });
                        // visible without Debug filter — users must see the mirror that worked
                        this.log(`  📡 @${ch}: ${extracted.length} links via ${m.label}`, 'success');
                        preferredLabel = m.label;
                        got = true;
                        break;
                    }
                }
            }
            if (!got && !this.stopFlag && !this.dropCurrentFlag) {
                this.log(`  ⚠️ @${ch}: unreachable on every mirror (${mirrors.length} tried, private/blocked?)`, 'warning');
            }
            await this.yield();
        }
        return out;
    }

    private getAllProxies(): Proxy[] {
        const all: Proxy[] = [];
        for (const m of this.proxies.values()) for (const p of m.values()) all.push(p);
        return all;
    }

    private async speedTest(proxies: Proxy[], count: number): Promise<Proxy[]> {
        const results: { p: Proxy; ms: number }[] = [];
        const net = require('net') as typeof import('net');
        for (const proxy of proxies) {
            if (this.stopFlag) break;
            try {
                const start = Date.now();
                await new Promise<void>((resolve, reject) => {
                    const s = new net.Socket();
                    const t = setTimeout(() => { s.destroy(); reject(new Error('timeout')); }, 2000);
                    s.once('error', () => { clearTimeout(t); s.destroy(); reject(new Error()); });
                    s.connect(proxy.port, proxy.ip, () => { clearTimeout(t); s.destroy(); resolve(); });
                });
                results.push({ p: proxy, ms: Date.now() - start });
            } catch { /* dead */ }
        }
        results.sort((a, b) => a.ms - b.ms);
        return results.slice(0, count).map(({ p, ms }) => { p.latency = ms; return p; });
    }

    private async fetchUrl(url: string, html = false, allowMirrors = true): Promise<string | null> {
        const controller = new AbortController();
        this.activeAbort = controller;
        try {
            const res = await fetchTextSmart(url, {
                proxy: this.settings?.proxyUrl || '',
                html,
                timeoutMs: FETCH_TIMEOUT_MS,
                signal: controller.signal,
                mirrors: allowMirrors
            });
            if (res.via !== 'direct' && res.via !== 'proxy') {
                try { this.log(`  🌐 ${new URL(url).hostname}: fetched via ${res.via}`, 'debug'); } catch { /* noop */ }
            }
            return res.text;
        } catch {
            return null;
        } finally {
            if (this.activeAbort === controller) this.activeAbort = null;
        }
    }

    private emitStatus(message: string, status: StatusPayload['status'], extra: Partial<StatusPayload> = {}): void {
        this.emit('status', {
            message,
            status,
            phase: status,
            proxiesFound: this.stats.totalProxies,
            configsFound: this.stats.totalConfigs,
            // Always present (empty when no repo is active) so the UI can clear it.
            currentRepo: this.currentRepoName || '',
            ...extra
        });
    }

    private log(message: string, level: 'info' | 'success' | 'error' | 'warning' | 'debug'): void {
        this.emit('log', { message, level, timestamp: new Date() });
    }
}

/** Pull proxy/config links out of an HTML page (Telegram web preview / mirrors). */
export function extractLinksFromHtml(html: string): string[] {
    const found = new Set<string>();
    const patterns = [
        /(?:https?:\/\/t\.me\/proxy\?|tg:\/\/proxy\?)[^\s"'<>]+/gi,
        /\b(vmess|vless|trojan|ss|ssr):\/\/[A-Za-z0-9+/=_?@:#&%.\-]+/gi
    ];
    // decode common HTML entities that break base64 payloads
    const text = html.replace(/&amp;/g, '&').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(parseInt(n, 10)));
    for (const re of patterns) {
        const matches = text.match(re);
        if (matches) for (const m of matches) found.add(m.replace(/[.,;)\]]+$/, ''));
    }
    return Array.from(found);
}

/**
 * Public for testing: ordered mirror candidates ("view from outside") used to
 * read a public Telegram channel when t.me is unreachable locally.
 * A working mirror gets promoted to first place for the rest of the run.
 */
export function buildTelegramMirrors(channel: string): { url: string; label: string }[] {
    const ch = sanitizeChannel(channel);
    if (!ch) return [];
    const target = `https://t.me/s/${ch}`;
    const enc = encodeURIComponent(target);
    return [
        { url: target, label: 't.me live view' },
        { url: `https://r.jina.ai/${target}`, label: 'reader-view mirror' },
        { url: `https://api.allorigins.win/raw?url=${enc}`, label: 'allorigins proxy view' },
        { url: `https://corsproxy.io/?${enc}`, label: 'corsproxy view' },
        { url: `https://api.codetabs.com/v1/proxy?quest=${enc}`, label: 'codetabs proxy view' },
        { url: `https://webcache.googleusercontent.com/search?q=cache:t.me/s/${ch}`, label: 'google cache view' }
    ];
}

export function sanitizeChannel(raw: string): string {
    let ch = String(raw || '').trim().replace(/^@/, '')
        .replace(/^https?:\/\/t\.me\//i, '').replace(/^s\//i, '');
    return /^[A-Za-z0-9_]{3,64}$/.test(ch) ? ch : '';
}

/** Latest Wayback Machine snapshot for a target URL, if any */
async function waybackSnapshotUrl(target: string, proxy?: string): Promise<{ url: string; label: string } | null> {
    try {
        const api = `https://archive.org/wayback/available?url=${encodeURIComponent(target)}`;
        const res = await smartFetch(api, { proxy, timeoutMs: 8000 });
        if (!res.ok) return null;
        const j: any = JSON.parse(await res.text());
        const snap = j?.archived_snapshots?.closest;
        if (!snap?.url || snap.available === false) return null;
        const url = snap.url.startsWith('http') ? snap.url : `https:${snap.url}`;
        return { url, label: 'web-archive snapshot' };
    } catch {
        return null;
    }
}
