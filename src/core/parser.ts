import * as crypto from 'crypto';
import { Proxy, Config, ProxyProtocol, ConfigTag } from '../types';

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SS_METHODS = /^(aes-128-gcm|aes-256-gcm|chacha20-ietf-poly1305|xchacha20-ietf-poly1305|2022-blake3-aes-128-gcm|2022-blake3-aes-256-gcm|2022-blake3-chacha20-poly1305|rc4-md5|aes-256-cfb)$/i;
// MTProto secrets: legacy 16-hex, modern 32-hex (dd/…), ee-padded 48-hex
const MTPROTO_SECRET_RE = /^[0-9a-f]{16}$|^[0-9a-f]{32}$|^[0-9a-f]{48}$/i;

export interface ParseResult {
    proxies: Proxy[];
    configs: Config[];
    rejected: number;
}

export function decodeBase64(s: string): string | null {
    try {
        let b = s.replace(/-/g, '+').replace(/_/g, '/').trim();
        while (b.length % 4) b += '=';
        const out = Buffer.from(b, 'base64').toString('utf-8');
        // crude validity check: base64 of binary garbage often yields control chars
        // eslint-disable-next-line no-control-regex
        if (/[\u0000-\u0008\u000e-\u001f]/.test(out)) return null;
        return out;
    } catch {
        return null;
    }
}

export function isValidPort(p: number): boolean {
    return Number.isInteger(p) && p >= 1 && p <= 65535;
}

export function isValidIPv4(ip: string): boolean {
    const m = ip.match(IPV4_RE);
    if (!m) return false;
    return m.slice(1).every(o => parseInt(o, 10) <= 255);
}

/** Stable content key for dedup: ignores name/fragment, sorts query params */
export function configDedupeKey(raw: string): string {
    const stripped = raw.split('#')[0];
    const protoMatch = stripped.match(/^([a-z0-9]+):\/\//i);
    const protocol = protoMatch ? protoMatch[1].toLowerCase() : 'raw';
    let body = stripped.substring(stripped.indexOf('://') + 3);

    if (protocol === 'vmess' && !body.includes('@')) {
        const decoded = decodeBase64(body.split('?')[0]);
        if (decoded && decoded.trim().startsWith('{')) {
            try {
                const j = JSON.parse(decoded);
                const core = { add: String(j.add || '').toLowerCase(), port: String(j.port || ''), id: String(j.id || j.uuid || '').toLowerCase(), net: j.net || '', tls: j.tls || '' };
                return `vmess|${core.add}|${core.port}|${core.id}|${core.net}|${core.tls}`;
            } catch { /* fallthrough */ }
        }
    }

    const qIndex = body.indexOf('?');
    let queryPart = '';
    if (qIndex !== -1) {
        queryPart = body.substring(qIndex + 1);
        body = body.substring(0, qIndex);
    }
    const params = new URLSearchParams(queryPart);
    const sorted: string[] = [];
    const keys = Array.from(params.keys()).sort();
    for (const k of keys) {
        const v = params.get(k) || '';
        if (k === 'sni' || k === 'host') sorted.push(`${k}=${v.toLowerCase()}`);
        else sorted.push(`${k}=${v}`);
    }
    return `${protocol}|${body.toLowerCase()}|${sorted.join('&')}`;
}

export function extractTags(raw: string): ConfigTag[] {
    const tags: ConfigTag[] = [];
    const qIndex = raw.indexOf('?');
    const hashIndex = raw.indexOf('#');
    const queryEnd = hashIndex > qIndex ? hashIndex : raw.length;
    const query = qIndex !== -1 ? raw.substring(qIndex + 1, queryEnd) : '';
    const params = new URLSearchParams(query);
    const security = (params.get('security') || '').toLowerCase();
    const type = (params.get('type') || '').toLowerCase();

    if (security === 'tls') tags.push('tls');
    if (security === 'reality') tags.push('reality');
    if (type === 'ws') tags.push('ws');
    if (type === 'grpc') tags.push('grpc');
    if (type === 'kcp') tags.push('kcp');
    if (type === 'httpupgrade') tags.push('httpupgrade');
    if (!type || type === 'tcp') tags.push('tcp');
    if (params.get('host')) tags.push('cdn');
    const flow = params.get('flow') || '';
    if (flow.startsWith('xtls-rprx')) tags.push('xtls-flow');
    if (params.get('sni')) tags.push('sni');
    return [...new Set(tags)];
}

export class Parser {
    private settings: any;

    constructor(settings: any) {
        this.settings = settings;
    }

    parse(text: string, source: string): ParseResult {
        const proxies: Proxy[] = [];
        const configs: Config[] = [];
        let rejected = 0;
        const seenConfigs = new Set<string>();
        const lines = text.split(/\r?\n/);

        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) continue;

            // Telegram MTProto links
            if (/^(https?:\/\/t\.me\/proxy\?|tg:\/\/proxy\?)/i.test(trimmed)) {
                const proxy = this.parseMtprotoLink(trimmed, source);
                if (proxy) proxies.push(proxy); else rejected++;
                continue;
            }
            // Telegram channel posts may embed v2ray links too
            const v2rayMatch = trimmed.match(/^(vmess|vless|trojan|ss|shadowsocks|ssr):\/\//i);
            if (v2rayMatch) {
                let protocol = v2rayMatch[1].toLowerCase();
                if (protocol === 'shadowsocks') protocol = 'shadowsocks';
                if (protocol === 'ssr') { rejected++; continue; } // xray-core dropped SSR support
                const cfg = this.parseV2rayConfig(trimmed, protocol, source);
                if (cfg) {
                    const key = cfg.dedupeKey!;
                    if (!seenConfigs.has(key)) {
                        seenConfigs.add(key);
                        configs.push(cfg);
                    }
                } else rejected++;
                continue;
            }

            const proxy = this.parseProxyLine(trimmed, source);
            if (proxy) proxies.push(proxy); else rejected++;
        }

        return { proxies, configs, rejected };
    }

    private parseMtprotoLink(link: string, source: string): Proxy | null {
        try {
            const url = new URL(link.replace(/^tg:/, 'https:'));
            const server = url.searchParams.get('server') || '';
            const portRaw = parseInt(url.searchParams.get('port') || '', 10);
            const secret = (url.searchParams.get('secret') || '').toLowerCase();
            if (!server || !isValidPort(portRaw)) return null;
            if (secret && !MTPROTO_SECRET_RE.test(secret)) return null;
            return { ip: server, port: portRaw, protocol: 'mtproto', source, isAlive: true, latency: 0, rawLink: link };
        } catch {
            return null;
        }
    }

    /** Validates and enriches a v2ray-style config link */
    private parseV2rayConfig(raw: string, protocol: string, source: string): Config | null {
        let tags: ConfigTag[] = [];
        let validId = true;

        if (protocol === 'vmess') {
            const body = raw.substring(raw.indexOf('://') + 3).split('#')[0];
            if (body.includes('@')) {
                const id = body.split('@')[0];
                validId = UUID_RE.test(id);
            } else {
                const decoded = decodeBase64(body.split('?')[0]);
                if (decoded && decoded.trim().startsWith('{')) {
                    try {
                        const j = JSON.parse(decoded);
                        validId = UUID_RE.test(String(j.id || j.uuid || ''));
                        if (String(j.net || '').toLowerCase() === 'ws') tags.push('ws');
                        if (String(j.tls || '') === 'tls') tags.push('tls');
                        if (j.sni) tags.push('sni');
                        if (j.host) tags.push('cdn');
                    } catch { return null; }
                } else {
                    validId = UUID_RE.test(body);
                }
            }
        } else if (protocol === 'vless') {
            const body = raw.substring(raw.indexOf('://') + 3).split('?')[0].split('#')[0];
            const at = body.lastIndexOf('@');
            if (at === -1) return null;
            validId = UUID_RE.test(decodeURIComponent(body.substring(0, at)));
        } else if (protocol === 'trojan') {
            const body = raw.substring(raw.indexOf('://') + 3).split('?')[0].split('#')[0];
            if (!body.includes('@')) return null;
        } else if (protocol === 'shadowsocks') {
            const body = raw.substring(raw.indexOf('://') + 3).split('#')[0];
            let method = '';
            if (body.includes('@')) {
                let cred = body.substring(0, body.indexOf('@'));
                if (!cred.includes(':')) {
                    const dec = decodeBase64(cred);
                    if (dec && dec.includes(':')) cred = dec;
                }
                method = cred.includes(':') ? cred.split(':')[0] : '';
            } else {
                const dec = decodeBase64(body);
                if (dec && dec.includes('@') && dec.includes(':')) {
                    method = dec.substring(0, dec.indexOf('@')).split(':')[0];
                } else return null;
            }
            if (!SS_METHODS.test(method)) return null;
        }

        tags = tags.concat(extractTags(raw));
        if (!validId) tags.push('invalid-id');

        const dedupeKey = configDedupeKey(raw);
        const host = this.extractHostForName(raw);
        return {
            name: `${protocol}_${host}`,
            protocol,
            raw,
            source,
            dedupeKey,
            tags,
            addedAt: Date.now()
        };
    }

    private extractHostForName(raw: string): string {
        try {
            const body = raw.substring(raw.indexOf('://') + 3).split('?')[0].split('#')[0];
            if (body.includes('@')) {
                const hp = body.substring(body.lastIndexOf('@') + 1);
                return hp.split(':')[0].substring(0, 32);
            }
            const decoded = decodeBase64(body);
            if (decoded && decoded.trim().startsWith('{')) {
                const j = JSON.parse(decoded);
                return String(j.add || '').substring(0, 32);
            }
        } catch {}
        return Math.floor(Math.random() * 100000).toString(36);
    }

    parseProxyLine(line: string, source: string): Proxy | null {
        let clean = line.trim();
        let protocol: ProxyProtocol = 'unknown';

        if (clean.startsWith('http://')) { clean = clean.substring(7); protocol = 'http'; }
        else if (clean.startsWith('https://')) { clean = clean.substring(8); protocol = 'https'; }
        else if (clean.startsWith('socks4://')) { clean = clean.substring(9); protocol = 'socks4'; }
        else if (clean.startsWith('socks5://')) { clean = clean.substring(9); protocol = 'socks5'; }
        else if (clean.startsWith('socks://')) { clean = clean.substring(8); protocol = 'socks5'; }

        clean = clean.split('#')[0].split('?')[0];
        if (clean.includes('@')) clean = clean.substring(clean.lastIndexOf('@') + 1);
        clean = clean.split(/[\s,;|]/)[0].split('/')[0];

        const m = clean.match(/^(\d{1,3}(?:\.\d{1,3}){3}):(\d+)$/);
        if (!m) return null;                       // IPv6 / hostname lists skipped by design
        if (!isValidIPv4(m[1])) return null;
        const port = parseInt(m[2], 10);
        if (!isValidPort(port)) return null;
        if (protocol === 'unknown') protocol = 'http';

        if (this.settings.ports?.length && !this.settings.ports.includes(port)) return null;
        if (this.settings.protocols?.length && !this.settings.protocols.includes(protocol)) return null;

        return { ip: m[1], port, protocol, source, isAlive: true, latency: 0 };
    }
}
