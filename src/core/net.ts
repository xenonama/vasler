import * as http from 'http';
import * as net from 'net';
import * as tls from 'tls';
import { URL } from 'url';

/**
 * Network layer — direct fetch, HTTP/HTTPS proxy (CONNECT), SOCKS5 proxy,
 * and public mirror fallbacks for hosts that are filtered on some networks
 * (raw.githubusercontent.com, github.com, t.me, …).
 */

export const NET_USER_AGENT = 'Vasler/2.2.0 (+https://github.com/xenonama/vasler)';
const MAX_RESPONSE_BYTES = 128 * 1024 * 1024;

export type ProxyProtocol = 'http:' | 'https:' | 'socks5:' | 'socks5h:';

export interface ParsedProxy {
    protocol: ProxyProtocol;
    host: string;
    port: number;
    username?: string;
    password?: string;
}

export interface FetchOptions {
    method?: string;
    headers?: Record<string, string>;
    timeoutMs?: number;
    signal?: AbortSignal;
    proxy?: string;
    body?: string;
}

export interface SimpleResponse {
    ok: boolean;
    status: number;
    headers: { get(name: string): string | null };
    text(): Promise<string>;
    buffer(): Promise<Buffer>;
    via: string;
}

export const DEFAULT_PROXY_PORTS: Record<ProxyProtocol, number> = {
    'http:': 8080,
    'https:': 443,
    'socks5:': 1080,
    'socks5h:': 1080
};

/** Parse http://, https://, socks5://, socks5h:// (host:port defaults to http). */
export function parseProxyUrl(raw: string): ParsedProxy | null {
    let s = String(raw || '').trim();
    if (!s) return null;
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = 'http://' + s;
    try {
        const u = new URL(s);
        const protocol = u.protocol.toLowerCase() as ProxyProtocol;
        if (!(protocol in DEFAULT_PROXY_PORTS)) return null;
        if (!u.hostname) return null;
        const port = parseInt(u.port, 10) || DEFAULT_PROXY_PORTS[protocol];
        if (!port || port <= 0 || port > 65535) return null;
        return {
            protocol,
            host: u.hostname.replace(/^\[|\]$/g, ''),
            port,
            username: u.username ? decodeURIComponent(u.username) : undefined,
            password: u.password ? decodeURIComponent(u.password) : undefined
        };
    } catch {
        return null;
    }
}

export function isValidProxyUrl(raw: string): boolean {
    return !String(raw || '').trim() || parseProxyUrl(raw) !== null;
}

// ---------- abort / timeout helper ----------

function combineAbort(signal: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; cleanup: () => void } {
    const ctrl = new AbortController();
    const ms = Math.max(1, timeoutMs);
    const timer = setTimeout(() => ctrl.abort(new Error('Request timed out')), ms);
    const onAbort = () => ctrl.abort(signal?.reason);
    if (signal) {
        if (signal.aborted) ctrl.abort(signal.reason);
        else signal.addEventListener('abort', onAbort, { once: true });
    }
    return {
        signal: ctrl.signal,
        cleanup: () => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
        }
    };
}

function abortReason(signal: AbortSignal): Error {
    const r: any = signal.reason;
    if (r instanceof Error) return r;
    if (typeof r === 'string' && r) return new Error(r);
    return new Error('Request aborted or timed out');
}

// ---------- direct fetch ----------

export async function directFetch(url: string, opts: FetchOptions = {}): Promise<SimpleResponse> {
    const timeoutMs = opts.timeoutMs ?? 15000;
    const { signal, cleanup } = combineAbort(opts.signal, timeoutMs);
    try {
        const res = await fetch(url, {
            method: opts.method || 'GET',
            headers: { 'User-Agent': NET_USER_AGENT, ...(opts.headers || {}) },
            body: opts.body,
            signal,
            redirect: 'follow'
        });
        const buf = Buffer.from(await res.arrayBuffer());
        return {
            ok: res.ok,
            status: res.status,
            headers: { get: (name: string) => res.headers.get(name) },
            text: async () => buf.toString('utf8'),
            buffer: async () => buf,
            via: 'direct'
        };
    } catch (err: any) {
        if (signal.aborted) throw abortReason(signal);
        throw new Error(err?.message || 'Fetch failed');
    } finally {
        cleanup();
    }
}

// ---------- proxy tunnel primitives ----------

function connectTcp(host: string, port: number, timeoutMs: number, signal: AbortSignal): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
        const socket = net.connect({ host, port });
        socket.setNoDelay(true);
        let settled = false;
        const done = (err?: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal.removeEventListener('abort', onAbort);
            if (err) { socket.destroy(); reject(err); } else resolve(socket);
        };
        const onAbort = () => done(abortReason(signal));
        const timer = setTimeout(() => done(new Error('Proxy connection timed out')), timeoutMs);
        if (signal.aborted) { done(abortReason(signal)); return; }
        signal.addEventListener('abort', onAbort, { once: true });
        socket.once('connect', () => done());
        socket.once('error', (err) => done(err));
    });
}

async function openHttpTunnel(proxy: ParsedProxy, host: string, port: number, timeoutMs: number, signal: AbortSignal): Promise<net.Socket> {
    let socket = await connectTcp(proxy.host, proxy.port, timeoutMs, signal);

    if (proxy.protocol === 'https:') {
        const raw = socket;
        socket = await new Promise<net.Socket>((resolve, reject) => {
            const t = tls.connect({
                socket: raw,
                servername: net.isIP(proxy.host) ? undefined : proxy.host,
                ALPNProtocols: ['http/1.1']
            });
            const onErr = (err: Error) => { t.destroy(); reject(err); };
            const onAbort = () => onErr(abortReason(signal));
            t.once('error', onErr);
            t.once('secureConnect', () => {
                t.removeListener('error', onErr);
                signal.removeEventListener('abort', onAbort);
                resolve(t);
            });
            if (signal.aborted) { onErr(abortReason(signal)); return; }
            signal.addEventListener('abort', onAbort, { once: true });
        });
    }

    await new Promise<void>((resolve, reject) => {
        const target = `${host}:${port}`;
        const lines = [`CONNECT ${target} HTTP/1.1`, `Host: ${target}`, 'Proxy-Connection: keep-alive'];
        if (proxy.username !== undefined) {
            const token = Buffer.from(`${proxy.username}:${proxy.password || ''}`, 'utf8').toString('base64');
            lines.push(`Proxy-Authorization: Basic ${token}`);
        }
        let buf = Buffer.alloc(0);
        let settled = false;
        const cleanup = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', onAbort);
            socket.removeListener('data', onData);
            socket.removeListener('error', onError);
        };
        const fail = (err: Error) => {
            if (settled) return;
            settled = true;
            cleanup();
            socket.destroy();
            reject(err);
        };
        const onAbort = () => fail(abortReason(signal));
        const timer = setTimeout(() => fail(new Error('Proxy CONNECT timed out')), timeoutMs);
        const onError = (err: Error) => fail(err);
        const onData = (chunk: Buffer) => {
            buf = Buffer.concat([buf, chunk]);
            const idx = buf.indexOf('\r\n\r\n');
            if (idx === -1) {
                if (buf.length > 16384) fail(new Error('Proxy CONNECT response too large'));
                return;
            }
            const head = buf.subarray(0, idx).toString('latin1');
            const statusLine = head.split('\r\n')[0] || '';
            const m = statusLine.match(/^HTTP\/\d(?:\.\d)?\s+(\d{3})/);
            if (!m || m[1] !== '200') {
                fail(new Error('Proxy CONNECT failed: ' + (statusLine || 'no response')));
                return;
            }
            const rest = buf.subarray(idx + 4);
            if (rest.length) socket.unshift(rest);
            settled = true;
            cleanup();
            resolve();
        };
        socket.on('data', onData);
        socket.once('error', onError);
        if (signal.aborted) { fail(abortReason(signal)); return; }
        signal.addEventListener('abort', onAbort, { once: true });
        socket.write(lines.join('\r\n') + '\r\n\r\n');
    });

    return socket;
}

function openSocks5Tunnel(proxy: ParsedProxy, host: string, port: number, timeoutMs: number, signal: AbortSignal): Promise<net.Socket> {
    return connectTcp(proxy.host, proxy.port, timeoutMs, signal).then((socket) => new Promise<net.Socket>((resolve, reject) => {
        let state: 'greet' | 'auth' | 'reply' = 'greet';
        let buf = Buffer.alloc(0);
        let settled = false;

        const cleanup = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', onAbort);
            socket.removeListener('data', onData);
            socket.removeListener('error', onError);
        };
        const fail = (err: Error) => {
            if (settled) return;
            settled = true;
            cleanup();
            socket.destroy();
            reject(err);
        };
        const onAbort = () => fail(abortReason(signal));
        const timer = setTimeout(() => fail(new Error('SOCKS5 handshake timed out')), timeoutMs);
        const onError = (err: Error) => fail(err);

        const sendConnect = () => {
            const portBuf = Buffer.alloc(2);
            portBuf.writeUInt16BE(port, 0);
            let addr: Buffer;
            if (net.isIPv4(host)) {
                addr = Buffer.concat([Buffer.from([0x01]), Buffer.from(host.split('.').map(n => parseInt(n, 10)))]);
            } else {
                const hb = Buffer.from(host, 'utf8');
                addr = Buffer.concat([Buffer.from([0x03, hb.length]), hb]);
            }
            socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addr, portBuf]));
            state = 'reply';
        };

        const processBuf = () => {
            while (!settled) {
                if (state === 'greet') {
                    if (buf.length < 2) return;
                    if (buf[0] !== 0x05) return fail(new Error('Invalid SOCKS5 proxy response'));
                    const method = buf[1];
                    buf = buf.subarray(2);
                    if (method === 0x00) {
                        sendConnect();
                    } else if (method === 0x02) {
                        if (proxy.username === undefined) return fail(new Error('SOCKS5 proxy requires username/password'));
                        const u = Buffer.from(proxy.username, 'utf8');
                        const p = Buffer.from(proxy.password || '', 'utf8');
                        socket.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]));
                        state = 'auth';
                    } else {
                        return fail(new Error('SOCKS5 proxy rejected authentication methods'));
                    }
                } else if (state === 'auth') {
                    if (buf.length < 2) return;
                    if (buf[1] !== 0x00) return fail(new Error('SOCKS5 authentication failed'));
                    buf = buf.subarray(2);
                    sendConnect();
                } else {
                    if (buf.length < 4) return;
                    if (buf[0] !== 0x05) return fail(new Error('Invalid SOCKS5 reply'));
                    if (buf[1] !== 0x00) return fail(new Error('SOCKS5 connect failed (code ' + buf[1] + ')'));
                    const atyp = buf[3];
                    let need = 4;
                    if (atyp === 0x01) need += 4;
                    else if (atyp === 0x04) need += 16;
                    else if (atyp === 0x03) {
                        if (buf.length < 5) return;
                        need += 1 + buf[4];
                    } else {
                        return fail(new Error('Invalid SOCKS5 address type'));
                    }
                    need += 2;
                    if (buf.length < need) return;
                    const rest = buf.subarray(need);
                    if (rest.length) socket.unshift(rest);
                    settled = true;
                    cleanup();
                    resolve(socket);
                    return;
                }
            }
        };

        const onData = (chunk: Buffer) => {
            buf = Buffer.concat([buf, chunk]);
            processBuf();
        };
        socket.on('data', onData);
        socket.once('error', onError);
        if (signal.aborted) { fail(abortReason(signal)); return; }
        signal.addEventListener('abort', onAbort, { once: true });
        const methods = proxy.username !== undefined ? [0x00, 0x02] : [0x00];
        socket.write(Buffer.from([0x05, methods.length, ...methods]));
    }));
}

function openProxyTunnel(proxy: ParsedProxy, host: string, port: number, timeoutMs: number, signal: AbortSignal): Promise<net.Socket> {
    if (proxy.protocol === 'http:' || proxy.protocol === 'https:') {
        return openHttpTunnel(proxy, host, port, timeoutMs, signal);
    }
    return openSocks5Tunnel(proxy, host, port, timeoutMs, signal);
}

// ---------- proxy fetch ----------

async function proxyRequestOnce(targetUrl: string, proxy: ParsedProxy, opts: FetchOptions): Promise<SimpleResponse> {
    const u = new URL(targetUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Unsupported URL protocol');
    const isHttps = u.protocol === 'https:';
    const targetHost = u.hostname.replace(/^\[|\]$/g, '');
    const targetPort = parseInt(u.port, 10) || (isHttps ? 443 : 80);
    const timeoutMs = opts.timeoutMs ?? 15000;
    const { signal, cleanup } = combineAbort(opts.signal, timeoutMs);
    let socket: net.Socket | null = null;

    try {
        socket = await openProxyTunnel(proxy, targetHost, targetPort, timeoutMs, signal);

        if (isHttps) {
            const raw = socket;
            socket = await new Promise<net.Socket>((resolve, reject) => {
                const t = tls.connect({
                    socket: raw,
                    servername: net.isIP(targetHost) ? undefined : targetHost,
                    ALPNProtocols: ['http/1.1']
                });
                const onErr = (err: Error) => { t.destroy(); reject(err); };
                const onAbort = () => onErr(abortReason(signal));
                t.once('error', onErr);
                t.once('secureConnect', () => {
                    t.removeListener('error', onErr);
                    signal.removeEventListener('abort', onAbort);
                    resolve(t);
                });
                if (signal.aborted) { onErr(abortReason(signal)); return; }
                signal.addEventListener('abort', onAbort, { once: true });
            });
        }

        const method = (opts.method || 'GET').toUpperCase();
        const res = await new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
            const headers: Record<string, string | number> = {
                'User-Agent': NET_USER_AGENT,
                'Accept': '*/*',
                'Accept-Encoding': 'identity',
                'Connection': 'close',
                ...(opts.headers || {})
            };
            if (opts.body !== undefined) headers['Content-Length'] = Buffer.byteLength(opts.body);

            const req = http.request({
                host: targetHost,
                port: targetPort,
                method,
                path: u.pathname + u.search,
                headers,
                createConnection: () => socket as net.Socket
            }, (r) => {
                const chunks: Buffer[] = [];
                let size = 0;
                r.on('data', (c: Buffer) => {
                    size += c.length;
                    if (size > MAX_RESPONSE_BYTES) { req.destroy(new Error('Response too large')); return; }
                    chunks.push(c);
                });
                r.on('end', () => resolve({ status: r.statusCode || 0, headers: r.headers, body: Buffer.concat(chunks) }));
                r.on('error', reject);
            });
            req.on('error', reject);
            const onAbort = () => req.destroy(abortReason(signal));
            signal.addEventListener('abort', onAbort, { once: true });
            req.on('close', () => signal.removeEventListener('abort', onAbort));
            if (opts.body !== undefined) req.write(opts.body);
            req.end();
        });

        const headerGetter = {
            get(name: string): string | null {
                const v = res.headers[String(name).toLowerCase()];
                if (v === undefined) return null;
                return Array.isArray(v) ? v.join(', ') : String(v);
            }
        };
        return {
            ok: res.status >= 200 && res.status < 300,
            status: res.status,
            headers: headerGetter,
            text: async () => res.body.toString('utf8'),
            buffer: async () => res.body,
            via: 'proxy'
        };
    } catch (err: any) {
        if (signal.aborted) throw abortReason(signal);
        throw new Error(err?.message || 'Proxy request failed');
    } finally {
        cleanup();
        try { socket?.destroy(); } catch { /* noop */ }
    }
}

/** Fetch a URL strictly through the given parsed proxy (follows redirects). */
export async function proxyFetch(targetUrl: string, proxy: ParsedProxy, opts: FetchOptions = {}): Promise<SimpleResponse> {
    let currentUrl = targetUrl;
    let method = (opts.method || 'GET').toUpperCase();
    let reqOpts: FetchOptions = { ...opts, method };
    for (let redirects = 0; redirects <= 5; redirects++) {
        const res = await proxyRequestOnce(currentUrl, proxy, reqOpts);
        if ([301, 302, 303, 307, 308].includes(res.status)) {
            const loc = res.headers.get('location');
            if (loc && redirects < 5) {
                const next = new URL(loc, currentUrl).toString();
                if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
                    method = 'GET';
                    reqOpts = { ...reqOpts, method, body: undefined };
                }
                currentUrl = next;
                continue;
            }
        }
        return res;
    }
    throw new Error('Too many redirects');
}

/**
 * Proxy first when configured, otherwise direct. A non-2xx proxy response or a
 * proxy failure falls back to direct; the proxy response is kept only if direct
 * also fails. Never throws while another route can still answer.
 */
export async function smartFetch(url: string, opts: FetchOptions = {}): Promise<SimpleResponse> {
    const proxyRaw = String(opts.proxy || '').trim();
    let proxyError: Error | null = null;
    let proxyRes: SimpleResponse | null = null;
    if (proxyRaw) {
        const proxy = parseProxyUrl(proxyRaw);
        if (proxy) {
            try {
                const res = await proxyFetch(url, proxy, opts);
                if (res.ok) return res;
                proxyRes = res;
            } catch (err: any) {
                proxyError = err;
                if (opts.signal?.aborted) throw err;
            }
        }
    }
    try {
        return await directFetch(url, opts);
    } catch (err: any) {
        if (proxyRes) return proxyRes;
        if (proxyError) throw new Error(`proxy: ${proxyError.message}; direct: ${err?.message || 'failed'}`);
        throw err;
    }
}

// ---------- mirror fallback for filtered hosts ----------

export function buildMirrorUrls(url: string): { url: string; label: string }[] {
    let u: URL;
    try { u = new URL(url); } catch { return []; }
    const host = u.hostname.toLowerCase();
    const filteredHosts = ['raw.githubusercontent.com', 'github.com', 'gist.githubusercontent.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'];
    if (!filteredHosts.includes(host)) return [];
    const enc = encodeURIComponent(url);
    const out: { url: string; label: string }[] = [];
    // jsDelivr CDN mirror for raw GitHub files (fast and widely reachable)
    if (host === 'raw.githubusercontent.com') {
        const parts = u.pathname.replace(/^\/+/, '').split('/');
        if (parts.length >= 4) {
            let branch = parts[2];
            let restStart = 3;
            if (parts[2] === 'refs' && (parts[3] === 'heads' || parts[3] === 'tags') && parts.length >= 6) {
                branch = parts[4];
                restStart = 5;
            }
            const rest = parts.slice(restStart).join('/');
            if (branch && rest) {
                out.push({ url: `https://cdn.jsdelivr.net/gh/${parts[0]}/${parts[1]}@${branch}/${rest}${u.search}`, label: 'jsDelivr CDN mirror' });
            }
        }
    }
    out.push(
        { url: `https://api.allorigins.win/raw?url=${enc}`, label: 'allorigins mirror' },
        { url: `https://api.codetabs.com/v1/proxy?quest=${enc}`, label: 'codetabs mirror' },
        { url: `https://corsproxy.io/?${enc}`, label: 'corsproxy mirror' },
        { url: `https://r.jina.ai/${url}`, label: 'r.jina.ai mirror' }
    );
    return out;
}

/**
 * Fetch text: proxy (when configured) → direct → public mirrors for filtered
 * hosts. Returns the text and which route worked ("direct", "proxy", or a
 * mirror label).
 */
export async function fetchTextSmart(url: string, opts: {
    proxy?: string;
    headers?: Record<string, string>;
    html?: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
    mirrors?: boolean;
} = {}): Promise<{ text: string; via: string; status: number }> {
    const headers: Record<string, string> = {
        ...(opts.html ? { Accept: 'text/html,application/xhtml+xml' } : {}),
        ...(opts.headers || {})
    };
    const timeoutMs = opts.timeoutMs ?? 15000;
    let lastErr: any = null;

    try {
        const res = await smartFetch(url, { proxy: opts.proxy, headers, timeoutMs, signal: opts.signal });
        if (res.ok) return { text: await res.text(), via: res.via, status: res.status };
        lastErr = new Error('HTTP ' + res.status);
    } catch (err) {
        lastErr = err;
    }

    if (opts.mirrors !== false && !opts.signal?.aborted) {
        for (const m of buildMirrorUrls(url)) {
            if (opts.signal?.aborted) break;
            try {
                const res = await directFetch(m.url, {
                    headers,
                    timeoutMs: Math.min(timeoutMs, 10000),
                    signal: opts.signal
                });
                if (res.ok) {
                    const text = await res.text();
                    if (text && text.length > 0) {
                        // Some mirrors return an HTML error/challenge page instead of the file.
                        if (!opts.html && /^\s*<(!doctype|html|head|body)\b/i.test(text)) continue;
                        return { text, via: m.label, status: res.status };
                    }
                }
            } catch { /* try next mirror */ }
        }
    }
    throw lastErr || new Error('Fetch failed');
}

/** Fetch + parse JSON with proxy → direct → mirror fallback (validates JSON per route). */
export async function fetchJsonSmart(url: string, opts: {
    proxy?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
} = {}): Promise<{ data: any; via: string }> {
    const timeoutMs = opts.timeoutMs ?? 15000;
    const headers = { Accept: 'application/json, text/plain, */*' };
    let lastErr: any = null;

    const parseLoose = (text: string): any | null => {
        try { return JSON.parse(text); } catch { /* try extracting an embedded JSON block */ }
        const start = text.indexOf('{');
        const end = text.lastIndexOf('}');
        if (start !== -1 && end > start) {
            try { return JSON.parse(text.slice(start, end + 1)); } catch { /* noop */ }
        }
        return null;
    };

    try {
        const res = await smartFetch(url, { proxy: opts.proxy, headers, timeoutMs, signal: opts.signal });
        if (res.ok) {
            const data = parseLoose(await res.text());
            if (data !== null) return { data, via: res.via };
            lastErr = new Error('Invalid JSON via ' + res.via);
        } else {
            lastErr = new Error('HTTP ' + res.status);
        }
    } catch (err) { lastErr = err; }

    if (!opts.signal?.aborted) {
        for (const m of buildMirrorUrls(url)) {
            if (opts.signal?.aborted) break;
            try {
                const res = await directFetch(m.url, { headers, timeoutMs: Math.min(timeoutMs, 10000), signal: opts.signal });
                if (!res.ok) continue;
                const data = parseLoose(await res.text());
                if (data !== null) return { data, via: m.label };
            } catch { /* try next mirror */ }
        }
    }
    throw lastErr || new Error('Fetch failed');
}
