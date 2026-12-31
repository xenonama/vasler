import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

/**
 * PathManager — single source of truth for every filesystem location
 * the app touches. No component may build its own paths.
 */
export class PathManager {
    private userData: string;
    private cwd: string;

    constructor(userDataDir?: string, workingDir?: string) {
        this.userData = userDataDir || path.join(os.homedir(), '.vasler');
        const rawCwd = workingDir || process.cwd();
        // In packaged builds app.getAppPath() === .../resources/app.asar (a FILE).
        // Using that as cwd makes every relative resolve land inside app.asar ->
        // ENOTDIR: not a directory. Detect and redirect to a writable location.
        if (rawCwd.includes('app.asar')) {
            // relative outputs should go to userData (always writable), never
            // to Program Files/resources which also needs admin.
            this.cwd = this.userData;
        } else {
            this.cwd = rawCwd;
        }
    }

    get userDataDir(): string {
        return this.userData;
    }

    get settingsFile(): string {
        return path.join(this.userData, 'settings.json');
    }

    get repositoriesFile(): string {
        return path.join(this.userData, 'repositories.json');
    }

    /** Marker read by the portable Vasler.bat launcher: when present, start hidden. */
    get hiddenLaunchFlag(): string {
        return path.join(this.userData, 'hidden-launch.on');
    }

    get xrayDir(): string {
        return path.join(this.userData, 'xray');
    }

    get tempDir(): string {
        return path.join(this.userData, 'temp');
    }

    defaultOutputDir(): string {
        // Packaged builds must never return a path inside app.asar (ENOTDIR).
        // If cwd is tainted, force userData even in dev-like checks.
        const insideAsar = this.cwd.includes('app.asar');
        if (!insideAsar && process.env.VASLER_DEV) {
            return path.join(this.cwd, 'proxy_output');
        }
        return path.join(this.userData, 'proxy_output');
    }

    resolveOutput(dir: string): string {
        if (!dir) return this.defaultOutputDir();
        const trimmed = String(dir).trim();
        if (!trimmed) return this.defaultOutputDir();
        if (path.isAbsolute(trimmed)) return path.normalize(trimmed);
        // Guard: a stale settings.json may contain "proxy_output" or "./proxy_output"
        // from dev. In packaged build that would resolve to app.asar/proxy_output -> ENOTDIR.
        // Anchor relative outputs to a writable base.
        if (this.cwd.includes('app.asar')) {
            return path.join(this.userData, trimmed);
        }
        // Strip leading ./ or .\ for cleanliness
        const cleaned = trimmed.replace(/^\.[\\/]/, '');
        return path.resolve(this.cwd, cleaned);
    }

    /** Ensure a directory exists, healing ENOTDIR/file-in-the-way cases */
    ensureDirSync(dir: string): void {
        try {
            if (fs.existsSync(dir)) {
                const s = fs.statSync(dir);
                if (!s.isDirectory()) {
                    // A file blocks the directory — back it up and replace
                    const backup = `${dir}.bak-${Date.now()}`;
                    try { fs.renameSync(dir, backup); } catch { fs.rmSync(dir, { force: true }); }
                } else {
                    return; // already a directory
                }
            }
            fs.mkdirSync(dir, { recursive: true });
        } catch (err: any) {
            // Last resort: if ENOTDIR bubbles, force userData fallback for proxy_output
            if (err?.code === 'ENOTDIR' && dir.includes('proxy_output')) {
                const fallback = path.join(this.userData, 'proxy_output');
                fs.mkdirSync(fallback, { recursive: true });
                throw Object.assign(new Error(`ENOTDIR healing: redirected ${dir} -> ${fallback}`), { code: 'ENOTDIR_HEALED', fallback });
            }
            // If the dir itself contains app.asar, redirect to userData variant
            if (err?.code === 'ENOTDIR' && dir.includes('app.asar')) {
                const fallback = path.join(this.userData, 'proxy_output');
                fs.mkdirSync(fallback, { recursive: true });
                throw Object.assign(new Error(`ENOTDIR healing: redirected asar ${dir} -> ${fallback}`), { code: 'ENOTDIR_HEALED', fallback });
            }
            throw err;
        }
    }
}
