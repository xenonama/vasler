import * as fs from 'fs';
import * as path from 'path';
import * as net from 'net';
import { spawn } from 'child_process';
import { PathManager } from './path-manager';

export const MIN_XRAY_VERSION = '1.8.0';

export type XraySource = 'settings' | 'auto' | 'none';

export interface XrayValidation {
    ok: boolean;
    reason?: 'not_found' | 'not_file' | 'no_permission' | 'arch_mismatch' | 'exec_failed' | 'version_unsupported' | 'unknown';
    detail?: string;
    version?: string | null;
}

export interface XrayResolution {
    activePath: string | null;
    source: XraySource;
    validation: XrayValidation | null;
    savedPath: string | null;
    autoDownloadPath: string;
}

interface DownloadInfo { url: string; fileName: string; }

function archToCanonical(arch: string): string {
    return ({ x64: 'x86_64', arm64: 'arm64', ia32: 'i386', arm: 'arm' } as Record<string, string>)[arch] || arch;
}

export class XrayManager {
    private paths: PathManager;

    constructor(paths: PathManager) {
        this.paths = paths;
    }

    get defaultDir(): string { return this.paths.xrayDir; }

    get autoDownloadPath(): string {
        return path.join(this.defaultDir, process.platform === 'win32' ? 'xray.exe' : 'xray');
    }

    // ---------- version helpers ----------

    static parseVersion(output: string): string | null {
        const m = output.match(/Xray\s+(v?\d+\.\d+\.\d+)/i) || output.match(/\bv?(\d+\.\d+\.\d+)\b/);
        return m ? m[1].replace(/^v/i, '') : null;
    }

    static compareVersions(a: string, b: string): number {
        const pa = a.split('.').map(n => parseInt(n, 10) || 0);
        const pb = b.split('.').map(n => parseInt(n, 10) || 0);
        for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
            if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0) ? -1 : 1;
        }
        return 0;
    }

    static decodeBase64(s: string): string | null {
        try {
            let b = s.replace(/-/g, '+').replace(/_/g, '/').trim();
            while (b.length % 4) b += '=';
            const out = Buffer.from(b, 'base64').toString('utf-8');
            // eslint-disable-next-line no-control-regex
            if (/[\u0000-\u0008\u000e-\u001f]/.test(out)) return null;
            return out;
        } catch { return null; }
    }

    /** Extract real server host:port from any supported link (for TCP probe). */
    static extractHostPort(raw: string): { host: string; port: number } | null {
        const stripped = raw.split('#')[0];
        const pm = stripped.match(/^(vmess|vless|trojan|shadowsocks|ss):\/\//i);
        if (!pm) return null;
        let body = stripped.substring(stripped.indexOf('://') + 3);
        const proto = pm[1].toLowerCase();

        if (proto === 'vmess' && !body.includes('@')) {
            const dec = XrayManager.decodeBase64(body.split('?')[0]);
            if (dec && dec.trim().startsWith('{')) {
                try {
                    const j = JSON.parse(dec);
                    const port = parseInt(j.port, 10);
                    if (j.add && port > 0) return { host: String(j.add), port };
                } catch { /* noop */ }
            }
        }
        if ((proto === 'ss' || proto === 'shadowsocks') && !body.includes('@')) {
            const dec = XrayManager.decodeBase64(body.split('?')[0]);
            if (dec && dec.includes('@')) body = dec.split('?')[0];
        }

        const qIdx = body.indexOf('?');
        if (qIdx !== -1) body = body.substring(0, qIdx);
        const at = body.lastIndexOf('@');
        const hp = at !== -1 ? body.substring(at + 1) : body;
        const colon = hp.lastIndexOf(':');
        if (colon === -1) return null;
        const port = parseInt(hp.substring(colon + 1), 10);
        if (!port || port <= 0 || port > 65535) return null;
        return { host: hp.substring(0, colon).replace(/^\[|\]$/g, ''), port };
    }

    /** Build an xray-core test config for one link. Returns null when malformed. */
    static buildTestConfig(raw: string): any | null {
        const stripped = raw.split('#')[0];
        const pm = stripped.match(/^(vmess|vless|trojan|shadowsocks|ss):\/\//i);
        if (!pm) return null;
        const protocol = pm[1] === 'ss' ? 'shadowsocks' : pm[1].toLowerCase();
        let encoded = stripped.substring(stripped.indexOf('://') + 3);

        const configObj: any = {
            log: { loglevel: 'warning' },
            inbounds: [],
            outbounds: [{ protocol: 'freedom', tag: 'direct' }],
            routing: { rules: [{ type: 'field', outboundTag: 'proxy', network: 'tcp,udp' }] }
        };
        const outbound: any = { protocol, tag: 'proxy', settings: {} };

        const parseUserHost = (body: string): { user: string; host: string; port: number } => {
            const at = body.lastIndexOf('@');
            const creds = at !== -1 ? body.substring(0, at) : '';
            const hp = (at !== -1 ? body.substring(at + 1) : body).split('/')[0];
            const colon = hp.lastIndexOf(':');
            const port = colon !== -1 ? parseInt(hp.substring(colon + 1), 10) || 443 : 443;
            return { user: decodeURIComponent(creds), host: hp.substring(0, colon === -1 ? undefined : colon), port };
        };

        try {
            if (protocol === 'vmess' && !encoded.includes('@')) {
                const dec = XrayManager.decodeBase64(encoded.split('?')[0]);
                if (!dec || !dec.trim().startsWith('{')) return null;
                const j = JSON.parse(dec);
                const net = String(j.net || 'tcp').toLowerCase();
                outbound.settings = { vnext: [{ address: String(j.add || ''), port: parseInt(j.port, 10) || 443, users: [{ id: String(j.id || ''), security: j.scy || 'auto', level: 0 }] }] };
                const ss: any = { network: net, security: String(j.tls || '') === 'tls' ? 'tls' : 'none' };
                if (ss.security === 'tls') ss.tlsSettings = { serverName: j.sni || j.host || '' };
                if (net === 'ws') ss.wsSettings = { path: j.path || '/', headers: j.host ? { Host: j.host } : {} };
                else if (net === 'grpc') ss.grpcSettings = { serviceName: String(j.path || '').replace(/^\//, '') };
                outbound.streamSettings = ss;
            } else if (protocol === 'vless') {
                const [bodyPart, queryPart] = encoded.split('?');
                const params = new URLSearchParams(queryPart || '');
                const { user, host, port } = parseUserHost(bodyPart.split('/')[0]);
                if (!user || !host) return null;
                outbound.settings = { vnext: [{ address: host, port, users: [{ id: user, encryption: params.get('encryption') || 'none', flow: params.get('flow') || '', level: 0 }] }] };
                const security = (params.get('security') || 'none').toLowerCase();
                const type = (params.get('type') || 'tcp').toLowerCase();
                const ss: any = { network: type, security };
                if (security === 'reality') ss.realitySettings = { publicKey: params.get('pbk') || '', shortId: params.get('sid') || '', serverName: params.get('sni') || '', fingerprint: params.get('fp') || 'chrome' };
                else if (security === 'tls') ss.tlsSettings = { serverName: params.get('sni') || '', fingerprint: params.get('fp') || 'chrome' };
                if (type === 'ws') ss.wsSettings = { path: params.get('path') || '/', headers: params.get('host') ? { Host: params.get('host') } : {} };
                else if (type === 'grpc') ss.grpcSettings = { serviceName: (params.get('path') || '/').replace(/^\//, '') };
                else if (type === 'kcp') ss.kcpSettings = { mtu: 1350, tti: 50, header: { type: 'none' } };
                outbound.streamSettings = ss;
            } else if (protocol === 'trojan') {
                const [bodyPart, queryPart] = encoded.split('?');
                const params = new URLSearchParams(queryPart || '');
                const { user, host, port } = parseUserHost(bodyPart.split('/')[0]);
                if (!user || !host) return null;
                outbound.settings = { servers: [{ address: host, port, password: user, level: 0 }] };
                outbound.streamSettings = { network: (params.get('type') || 'tcp'), security: 'tls', tlsSettings: { serverName: params.get('sni') || host } };
            } else if (protocol === 'shadowsocks') {
                if (!encoded.includes('@')) {
                    const dec = XrayManager.decodeBase64(encoded.split('?')[0]);
                    if (!dec || !dec.includes('@')) return null;
                    encoded = dec;
                }
                const [credPart, hostPart] = encoded.split('@');
                let method = '', password = '';
                let cred = credPart;
                if (!cred.includes(':')) {
                    const dec = XrayManager.decodeBase64(cred);
                    if (dec && dec.includes(':')) cred = dec;
                }
                const ci = cred.indexOf(':');
                if (ci === -1) return null;
                method = cred.substring(0, ci);
                password = cred.substring(ci + 1);
                const colon = hostPart.lastIndexOf(':');
                if (colon === -1) return null;
                outbound.settings = { servers: [{ address: hostPart.substring(0, colon), port: parseInt(hostPart.substring(colon + 1), 10) || 443, method, password, level: 0 }] };
            } else {
                return null;
            }
        } catch {
            return null;
        }

        if (!outbound.settings.vnext && !outbound.settings.servers) return null;
        configObj.outbounds.push(outbound);
        return configObj;
    }

    /** Real connection test: TCP handshake to the actual server. */
    static tcpPing(host: string, port: number, timeoutMs: number): Promise<number> {
        return new Promise((resolve) => {
            const socket = new net.Socket();
            const start = Date.now();
            let settled = false;
            const done = (v: number) => { if (!settled) { settled = true; try { socket.destroy(); } catch {} resolve(v); } };
            const timer = setTimeout(() => done(-1), timeoutMs);
            socket.once('error', () => { clearTimeout(timer); done(-1); });
            socket.connect(port, host, () => { clearTimeout(timer); done(Date.now() - start); });
        });
    }

    // ---------- binary validation ----------

    detectArch(filePath: string): string | null {
        try {
            const fd = fs.openSync(filePath, 'r');
            const buf = Buffer.alloc(4096);
            const read = fs.readSync(fd, buf, 0, 4096, 0);
            fs.closeSync(fd);
            if (read < 20) return null;

            if (buf[0] === 0x4D && buf[1] === 0x5A) {
                const peOff = buf.readUInt32LE(0x3C);
                if (peOff + 6 <= read && buf[peOff] === 0x50 && buf[peOff + 1] === 0x45 && !buf[peOff + 2] && !buf[peOff + 3]) {
                    switch (buf.readUInt16LE(peOff + 4)) {
                        case 0x8664: return 'x86_64';
                        case 0xAA64: return 'arm64';
                        case 0x014C: return 'i386';
                        case 0x01C4: return 'arm';
                        default: return 'unknown-pe';
                    }
                }
                return null;
            }
            if (buf[0] === 0x7F && buf[1] === 0x45 && buf[2] === 0x4C && buf[3] === 0x46) {
                switch (buf.readUInt16LE(18)) {
                    case 62: return 'x86_64';
                    case 183: return 'arm64';
                    case 3: return 'i386';
                    case 40: return 'arm';
                    default: return 'unknown-elf';
                }
            }
            const magic = buf.readUInt32LE(0);
            if (magic === 0xFEEDFACF || magic === 0xCFFAEDFE) {
                switch (buf.readInt32LE(4) & 0x00FFFFFF) {
                    case 0x01000007: return 'x86_64';
                    case 0x0100000C: return 'arm64';
                    default: return 'unknown-macho';
                }
            }
            return null;
        } catch { return null; }
    }

    validateFile(filePath: string): XrayValidation {
        let stat: fs.Stats;
        try {
            if (!fs.existsSync(filePath)) return { ok: false, reason: 'not_found', detail: `File not found: ${filePath}` };
            stat = fs.statSync(filePath);
        } catch (err: any) {
            return { ok: false, reason: 'no_permission', detail: err.message };
        }
        if (!stat.isFile()) return { ok: false, reason: 'not_file', detail: `Not a regular file: ${filePath}` };
        if (process.platform !== 'win32') {
            try { fs.accessSync(filePath, fs.constants.X_OK); }
            catch { return { ok: false, reason: 'no_permission', detail: `Binary is not executable (+x missing)` }; }
        }
        const binArch = this.detectArch(filePath);
        const hostArch = archToCanonical(process.arch);
        if (binArch && binArch.startsWith('unknown')) {
            return { ok: false, reason: 'arch_mismatch', detail: `Unrecognized binary format (${binArch})` };
        }
        if (binArch && binArch !== hostArch) {
            return { ok: false, reason: 'arch_mismatch', detail: `Binary is ${binArch}, system needs ${hostArch}` };
        }
        return { ok: true };
    }

    getVersionAsync(filePath: string, timeoutMs = 5000): Promise<XrayValidation> {
        return new Promise((resolve) => {
            let output = '';
            let settled = false;
            const finish = (v: XrayValidation) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } };
            let proc: ReturnType<typeof spawn>;
            try { proc = spawn(filePath, ['-version']); }
            catch (err: any) { resolve({ ok: false, reason: 'exec_failed', detail: err.message }); return; }
            const timer = setTimeout(() => { try { proc.kill(); } catch {} finish({ ok: false, reason: 'exec_failed', detail: 'Timeout reading version' }); }, timeoutMs);
            proc.stdout!.on('data', (d: Buffer) => { output += d.toString(); });
            proc.stderr!.on('data', (d: Buffer) => { output += d.toString(); });
            proc.on('error', (err: any) => {
                let reason: XrayValidation['reason'] = 'exec_failed';
                if (err.code === 'ENOENT') reason = 'not_found';
                else if (err.code === 'EACCES') reason = 'no_permission';
                else if (process.platform === 'win32' && /not a valid|Win32/i.test(err.message)) reason = 'arch_mismatch';
                finish({ ok: false, reason, detail: err.message });
            });
            proc.on('close', (code) => {
                const version = XrayManager.parseVersion(output);
                if (!version) finish({ ok: false, reason: 'exec_failed', detail: (output.trim() || `exit ${code}`).slice(0, 300) });
                else if (XrayManager.compareVersions(version, MIN_XRAY_VERSION) < 0)
                    finish({ ok: false, reason: 'version_unsupported', version, detail: `Xray ${version} < minimum ${MIN_XRAY_VERSION}` });
                else finish({ ok: true, version });
            });
        });
    }

    async validateFull(filePath: string): Promise<XrayValidation> {
        const fc = this.validateFile(filePath);
        if (!fc.ok) return fc;
        return await this.getVersionAsync(filePath);
    }

    /** saved path first, then auto-downloaded — first fully valid wins */
    async resolve(savedPath?: string | null): Promise<XrayResolution> {
        const res: XrayResolution = {
            activePath: null, source: 'none', validation: null,
            savedPath: savedPath?.trim() ? savedPath : null,
            autoDownloadPath: this.autoDownloadPath
        };
        const candidates: { p: string; s: XraySource }[] = [];
        if (res.savedPath) candidates.push({ p: res.savedPath, s: 'settings' });
        candidates.push({ p: this.autoDownloadPath, s: 'auto' });
        for (const c of candidates) {
            const v = await this.validateFull(c.p);
            if (v.ok) { res.activePath = c.p; res.source = c.s; res.validation = v; return res; }
            if (!res.validation) res.validation = v;
        }
        return res;
    }

    getDownloadInfo(platform: NodeJS.Platform = process.platform): DownloadInfo | null {
        const ver = '1.8.24';
        switch (platform) {
            case 'win32': return { url: `https://github.com/XTLS/Xray-core/releases/download/v${ver}/Xray-windows-64.zip`, fileName: 'xray.exe' };
            case 'linux': return { url: `https://github.com/XTLS/Xray-core/releases/download/v${ver}/Xray-linux-64.zip`, fileName: 'xray' };
            case 'darwin': return { url: `https://github.com/XTLS/Xray-core/releases/download/v${ver}/Xray-macos-64.zip`, fileName: 'xray' };
            default: return null;
        }
    }

    ensureDefaultDir(): string {
        if (!fs.existsSync(this.defaultDir)) fs.mkdirSync(this.defaultDir, { recursive: true });
        return this.defaultDir;
    }
}
