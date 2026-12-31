import * as fs from 'fs';
import * as path from 'path';
import { AppSettings } from '../types';
import { PathManager } from './path-manager';

export const DEFAULT_SETTINGS: Omit<AppSettings, 'outputDir'> & { outputDir?: string } = {
    outputDir: '',
    protocols: ['http', 'socks5'],
    ports: [],
    pingTimes: 1,
    timeout: 10,
    verifyLiveness: true,
    csvOutput: false,
    fullJson: false,
    txtOutput: true,
    speedTest: true,
    language: 'en',
    theme: 'dark',
    hiddenLaunch: false,
    showDeadConfigs: false,
    maxTotalConfigs: 100000,
    maxConfigsPerSource: 20000,
    maxRunMinutes: 30,
    autoSyncEnabled: false,
    xrayDeepPing: true,
    proxyUrl: ''
};

/** Typed settings store backed by PathManager.settingsFile. Merges over defaults. */
export class SettingsStore {
    private paths: PathManager;
    private cache: AppSettings | null = null;

    constructor(paths: PathManager) {
        this.paths = paths;
    }

    get file(): string {
        return this.paths.settingsFile;
    }

    defaults(): AppSettings {
        return { ...DEFAULT_SETTINGS, outputDir: this.paths.defaultOutputDir() } as AppSettings;
    }

    load(force = false): AppSettings {
        if (this.cache && !force) return this.cache;
        let loaded: Partial<AppSettings> = {};
        try {
            if (fs.existsSync(this.file)) {
                loaded = JSON.parse(fs.readFileSync(this.file, 'utf-8'));
            }
        } catch {
            loaded = {};
        }
        // Drop null/undefined so defaults survive; never persist a broken partial
        for (const k of Object.keys(loaded) as (keyof AppSettings)[]) {
            if ((loaded as any)[k] === undefined || (loaded as any)[k] === null) delete (loaded as any)[k];
        }
        // Legacy: the system-tray option was removed — migrate old settings files silently.
        delete (loaded as any).trayEnabled;
        // Heal stale relative outputDir (e.g. "proxy_output" or "./proxy_output" saved
        // in dev, or an app.asar-tainted path from a previous packaged build).
        if (typeof (loaded as any).outputDir === 'string') {
            const od = String((loaded as any).outputDir).trim();
            if (od && (od.includes('app.asar') || !path.isAbsolute(od))) {
                // Relative or asar-tainted -> re-anchor or discard so defaults() wins
                const healed = this.paths.resolveOutput(od);
                if (healed.includes('app.asar')) {
                    delete (loaded as any).outputDir;
                } else {
                    (loaded as any).outputDir = healed;
                }
            }
        }
        this.cache = { ...this.defaults(), ...loaded };
        return this.cache;
    }

    save(settings: Partial<AppSettings>): AppSettings {
        const merged = { ...this.load(), ...settings };
        // sanitize — heal outputDir before persisting
        if (typeof merged.outputDir === 'string') {
            const od = String(merged.outputDir).trim();
            if (!od) {
                merged.outputDir = this.paths.defaultOutputDir();
            } else if (od.includes('app.asar') || !path.isAbsolute(od)) {
                merged.outputDir = this.paths.resolveOutput(od);
            } else {
                merged.outputDir = path.normalize(od);
            }
        }
        // sanitize
        if (!Array.isArray(merged.protocols)) merged.protocols = [];
        if (!Array.isArray(merged.ports)) merged.ports = [];
        merged.pingTimes = clampInt(merged.pingTimes, 1, 5, 1);
        merged.timeout = clampInt(merged.timeout, 3, 60, 10);
        merged.maxTotalConfigs = clampInt(merged.maxTotalConfigs, 1000, 2_000_000, 100000);
        merged.maxConfigsPerSource = clampInt(merged.maxConfigsPerSource, 500, 500_000, 20000);
        merged.maxRunMinutes = clampInt(merged.maxRunMinutes, 1, 1440, 30);
        if (merged.theme !== 'light' && merged.theme !== 'dark') merged.theme = 'dark';
        merged.hiddenLaunch = !!merged.hiddenLaunch;
        delete (merged as any).trayEnabled;   // removed option — never persist it again
        // remember a trimmed xray path; drop it only when explicitly emptied/null
        const rawXray = (merged as any).xrayPath;
        if (rawXray !== undefined) {
            const clean = rawXray == null ? '' : String(rawXray).trim();
            if (clean) merged.xrayPath = clean;
            else delete (merged as any).xrayPath;
        }
        merged.proxyUrl = typeof merged.proxyUrl === 'string' ? merged.proxyUrl.trim() : '';
        this.cache = merged;
        try {
            fs.mkdirSync(this.paths.userDataDir, { recursive: true });
            fs.writeFileSync(this.file, JSON.stringify(merged, null, 2));
        } catch (err) {
            console.error('Failed to save settings:', err);
        }
        return merged;
    }

    /** Update one key (e.g., xrayPath) without clobbering others */
    patch(key: keyof AppSettings, value: unknown): AppSettings {
        return this.save({ [key]: value } as Partial<AppSettings>);
    }

    remove(key: keyof AppSettings): AppSettings {
        const s = this.load();
        delete (s as any)[key];
        return this.save(s);
    }

    reset(): AppSettings {
        this.cache = null;
        try { fs.rmSync(this.file, { force: true }); } catch {}
        return this.load(true);
    }
}

function clampInt(v: unknown, min: number, max: number, dflt: number): number {
    const n = typeof v === 'number' ? v : parseInt(String(v), 10);
    if (isNaN(n)) return dflt;
    return Math.min(max, Math.max(min, Math.round(n)));
}
