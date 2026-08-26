import * as net from 'net';
import { Proxy } from '../types';

export class Validator {
    private settings: any;
    private concurrency = 100;

    constructor(settings: any) {
        this.settings = settings;
    }

    /**
     * TCP-handshake liveness check with bounded concurrency.
     * Only proxies actually tested are mutated; untested ones keep isAlive=true
     * (rawLink/mtproto proxies are never TCP-testable and stay alive).
     */
    async verifyAll(proxies: Proxy[], onProgress?: (done: number, total: number) => void): Promise<Proxy[]> {
        const timeoutSec = this.settings.timeout || 3;
        const tries = Math.max(1, Math.min(5, this.settings.pingTimes || 1));
        const maxCheck = Math.min(this.settings.maxVerify || 200, proxies.length);
        const testProxies = proxies.filter(p => !p.rawLink).slice(0, maxCheck);

        let checked = 0;
        const results = await this.mapLimit(testProxies, this.concurrency, async (proxy) => {
            const latency = await this.checkLatency(proxy, timeoutSec, tries);
            proxy.isAlive = latency >= 0;
            if (proxy.isAlive) proxy.latency = latency;
            checked++;
            onProgress?.(checked, testProxies.length);
            return proxy.isAlive ? proxy : null;
        });

        return results.filter((p): p is Proxy => p !== null);
    }

    private async mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
        const out: R[] = new Array(items.length);
        let idx = 0;
        const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
            while (idx < items.length) {
                const i = idx++;
                out[i] = await fn(items[i]);
            }
        });
        await Promise.all(workers);
        return out;
    }

    private async checkLatency(proxy: Proxy, timeoutSec: number, tries: number): Promise<number> {
        let totalTime = 0, success = 0;
        for (let i = 0; i < tries; i++) {
            try {
                const start = Date.now();
                await this.connect(proxy.ip, proxy.port, timeoutSec * 1000);
                totalTime += Date.now() - start;
                success++;
            } catch { /* dead */ }
        }
        return success > 0 ? totalTime / success : -1;
    }

    private connect(host: string, port: number, timeoutMs: number): Promise<void> {
        return new Promise((resolve, reject) => {
            const socket = new net.Socket();
            const timer = setTimeout(() => { socket.destroy(); reject(new Error('timeout')); }, timeoutMs);
            socket.once('error', (err) => { clearTimeout(timer); socket.destroy(); reject(err); });
            socket.connect(port, host, () => { clearTimeout(timer); socket.destroy(); resolve(); });
        });
    }
}
