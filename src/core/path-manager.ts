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
        this.cwd = workingDir || process.cwd();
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

    get xrayDir(): string {
        return path.join(this.userData, 'xray');
    }

    get tempDir(): string {
        return path.join(this.userData, 'temp');
    }

    defaultOutputDir(): string {
        // Relative to launch dir for dev convenience; packaged apps use userData
        if (process.defaultApp || process.env.VASLER_DEV) {
            return path.join(this.cwd, 'proxy_output');
        }
        return path.join(this.userData, 'proxy_output');
    }

    resolveOutput(dir: string): string {
        if (!dir) return this.defaultOutputDir();
        if (path.isAbsolute(dir)) return dir;
        return path.resolve(this.cwd, dir);
    }
}
