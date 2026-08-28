import * as fs from 'fs';
import * as path from 'path';
import { Proxy, Config, CollectionStats, AppSettings } from '../types';
import { PathManager } from './path-manager';

const MAX_CONFIGS_EXPORT = 5000;
const MAX_PER_PROTOCOL = 10000;

export class Exporter {
    private paths: PathManager;
    public outputDir: string;

    constructor(paths: PathManager, outputDir: string) {
        this.paths = paths;
        // Defensive: heal stale relative or asar-tainted paths before touching FS.
        let safeDir = outputDir;
        if (!safeDir || safeDir.includes('app.asar')) {
            safeDir = this.paths.defaultOutputDir();
        }
        // Extra normalize: if still relative, anchor via PathManager
        if (!path.isAbsolute(safeDir)) {
            safeDir = this.paths.resolveOutput(safeDir);
        }
        this.outputDir = safeDir;
        try {
            this.paths.ensureDirSync(this.outputDir);
        } catch (err: any) {
            // Fallback to default writable location on ENOTDIR
            if (err?.code === 'ENOTDIR' || err?.code === 'ENOTDIR_HEALED') {
                this.outputDir = err.fallback || this.paths.defaultOutputDir();
                this.paths.ensureDirSync(this.outputDir);
            } else {
                throw err;
            }
        }
    }

    async exportAll(proxies: Proxy[], configs: Config[], stats: CollectionStats, settings: AppSettings): Promise<string[]> {
        const written: string[] = [];
        // ms precision — prevents same-second filename collisions between runs
        const timestamp = new Date().toISOString().replace(/[:.]/g, '').slice(0, 18);
        const wantTxt = settings.txtOutput !== false;

        // Per-source/per-protocol breakdown
        if (wantTxt) {
            const bySource = new Map<string, Map<string, Proxy[]>>();
            for (const p of proxies) {
                if (p.rawLink) continue;
                let m = bySource.get(p.source);
                if (!m) { m = new Map(); bySource.set(p.source, m); }
                let list = m.get(p.protocol);
                if (!list) { list = []; m.set(p.protocol, list); }
                list.push(p);
            }
            const repoDir = path.join(this.outputDir, 'repositories');
            this.paths.ensureDirSync(repoDir);
            for (const [source, protoMap] of bySource) {
                const safeName = source.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
                const dir = path.join(repoDir, safeName);
                this.paths.ensureDirSync(dir);
                for (const [protocol, list] of protoMap) {
                    const file = path.join(dir, `${protocol}.txt`);
                    writeAtomic(file, list.map(p => `${p.ip}:${p.port}`).join('\n'));
                    written.push(file);
                }
            }

            // Aggregates
            const allFile = path.join(this.outputDir, `all_proxies_${timestamp}.txt`);
            writeAtomic(allFile, this.generateAllProxies(proxies));
            written.push(allFile);

            const mtproto = proxies.filter(p => p.protocol === 'mtproto' && p.rawLink).map(p => p.rawLink!);
            if (mtproto.length) {
                const f = path.join(this.outputDir, `all_mtproto_${timestamp}.txt`);
                writeAtomic(f, mtproto.join('\n'));
                written.push(f);
            }

            if (configs.length > 0) {
                const limited = configs.slice(0, Math.min(MAX_CONFIGS_EXPORT, settings.maxTotalConfigs || MAX_CONFIGS_EXPORT));
                const f = path.join(this.outputDir, `all_configs_${timestamp}.txt`);
                writeAtomic(f, limited.map(c => c.raw).join('\n'));
                written.push(f);
            }
        }

        // Optional: CSV dump (fixed 6-column schema: ip,port,protocol,alive,latency_ms,source)
        if (settings.csvOutput && (proxies.length > 0 || configs.length > 0)) {
            const csvFile = path.join(this.outputDir, `proxies_${timestamp}.csv`);
            const rows: string[] = ['ip,port,protocol,alive,latency_ms,source'];
            const esc = (v: string) => `"${String(v).replace(/"/g, '""')}"`;
            for (const p of proxies) {
                rows.push([p.ip, String(p.port), p.protocol, p.isAlive ? '1' : '0', String(Math.round(p.latency)), esc(p.source)].join(','));
            }
            for (const c of configs) {
                // config rows carry protocol + source only
                rows.push(['', '', c.protocol, '', '', esc(c.source)].join(','));
            }
            writeAtomic(csvFile, rows.join('\n') + '\n');
            written.push(csvFile);
        }

        // Optional: full JSON dump
        if (settings.fullJson) {
            const fullFile = path.join(this.outputDir, `full_export_${timestamp}.json`);
            writeAtomic(fullFile, JSON.stringify({
                exportedAt: new Date().toISOString(),
                proxies: proxies.map(p => ({ ip: p.ip, port: p.port, protocol: p.protocol, alive: p.isAlive, latency: p.latency, source: p.source })),
                configs: configs.map(c => ({ protocol: c.protocol, raw: c.raw, tags: c.tags || [], source: c.source }))
            }, null, 2));
            written.push(fullFile);
        }

        // Summary JSON
        const jsonPath = path.join(this.outputDir, `summary_${timestamp}.json`);
        writeAtomic(jsonPath, JSON.stringify({
            timestamp, version: '2.0.0',
            summary: {
                totalProxies: stats.totalProxies,
                uniqueProxies: proxies.filter(p => !p.rawLink).length,
                totalConfigs: stats.totalConfigs,
                duplicatesSkipped: stats.duplicatesSkipped,
                rejectedLines: stats.rejectedLines,
                configsExported: Math.min(stats.totalConfigs, MAX_CONFIGS_EXPORT),
                sourcesProcessed: `${stats.successfulSources}/${stats.totalSources}`,
                durationSeconds: ((stats.endTime || new Date()).getTime() - stats.startTime.getTime()) / 1000
            },
            protocols: mapToObj(stats.protocolStats),
            ports: mapToObj(stats.portStats)
        }, null, 2));
        written.push(jsonPath);

        return written;
    }

    private generateAllProxies(proxies: Proxy[]): string {
        const groups = new Map<string, Proxy[]>();
        for (const p of proxies) {
            if (p.rawLink) continue;
            let l = groups.get(p.protocol);
            if (!l) { l = []; groups.set(p.protocol, l); }
            l.push(p);
        }
        let out = `# Vasler export — ${new Date().toISOString()}\n\n`;
        for (const [protocol, list] of groups) {
            out += `\n[${protocol.toUpperCase()}] (${list.length})\n`;
            const uniq = dedupeBy(list.map(p => `${p.ip}:${p.port}`));
            const shown = uniq.slice(0, MAX_PER_PROTOCOL);
            if (uniq.length > MAX_PER_PROTOCOL) out += `# showing ${MAX_PER_PROTOCOL} of ${uniq.length}\n`;
            out += shown.join('\n') + '\n';
        }
        return out;
    }
}

function writeAtomic(file: string, content: string): void {
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, file);
}

function mapToObj(m: Map<any, number>): Record<string, number> {
    const o: Record<string, number> = {};
    for (const [k, v] of m) o[String(k)] = v;
    return o;
}

function dedupeBy(arr: string[]): string[] {
    return Array.from(new Set(arr));
}
