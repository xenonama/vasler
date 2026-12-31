// ============================================================
//  Type Definitions — Vasler v2.0
// ============================================================

export type ProxyProtocol = 'http' | 'https' | 'socks4' | 'socks5' | 'mtproto' | 'v2ray' | 'unknown';

export type RepoType = 'proxy_list' | 'mtproto' | 'v2ray' | 'telegram' | 'gfwlist' | string;

/** Smart tags derived from config attributes */
export type ConfigTag =
    | 'tls'
    | 'reality'
    | 'ws'
    | 'grpc'
    | 'kcp'
    | 'tcp'
    | 'httpupgrade'
    | 'cdn'
    | 'xtls-flow'
    | 'sni'
    | 'invalid-id';

export interface Proxy {
    ip: string;
    port: number;
    protocol: ProxyProtocol | string;
    source: string;
    isAlive: boolean;
    latency: number;
    rawLink?: string;
}

export interface Config {
    name: string;
    protocol: string;
    raw: string;
    source: string;
    /** deduplication key (content-based, fragment/name-insensitive) */
    dedupeKey?: string;
    tags?: ConfigTag[];
    addedAt?: number;
}

export interface Repository {
    type: RepoType | RepoType[];
    files: string[];
    enabled?: boolean;
}

export interface RepositoryConfig {
    [key: string]: Repository;
}

export interface CollectionStats {
    totalSources: number;
    successfulSources: number;
    totalProxies: number;
    totalConfigs: number;
    duplicatesSkipped: number;
    rejectedLines: number;
    startTime: Date;
    endTime?: Date;
    portStats: Map<number, number>;
    protocolStats: Map<string, number>;
}

export type CollectionPhase = 'idle' | 'collecting' | 'downloading' | 'processing' | 'verifying' | 'exporting' | 'speedtest' | 'done' | 'error';

export interface StatusPayload {
    message: string;
    status: CollectionPhase;
    phase?: CollectionPhase;
    current?: number;
    total?: number;
    proxiesFound?: number;
    configsFound?: number;
    currentRepo?: string;
    startedAt?: number;
}

export interface AppSettings {
    outputDir: string;
    verifyLiveness: boolean;
    csvOutput: boolean;
    fullJson: boolean;
    txtOutput: boolean;
    speedTest: boolean;
    protocols: string[];
    ports: number[];
    pingTimes: number;
    timeout: number;
    language: 'en' | 'fa';
    theme: 'dark' | 'light';
    /** Start the portable Vasler.bat in the background without a console window */
    hiddenLaunch: boolean;
    showDeadConfigs: boolean;
    xrayPath?: string;
    /** Optional network proxy for source downloads (http://, https://, socks5://) */
    proxyUrl?: string;
    /** Feature: limit / time range */
    maxTotalConfigs: number;
    maxConfigsPerSource: number;
    maxRunMinutes: number;
    autoSyncEnabled: boolean;
    xrayDeepPing: boolean;
}

export interface XrayInfo {
    savedPath: string | null;
    activePath: string | null;
    source: 'settings' | 'auto' | 'none';
    autoDownloadPath: string;
    valid: boolean;
    version: string | null;
    reason: string | null;
    detail: string | null;
    minVersion: string;
}

export interface SingleTestResult {
    raw: string;
    valid: boolean;
    tcpMs: number;
    xrayOk: boolean;
    detail: string;
}

export interface LogMessage {
    message: string;
    level: 'info' | 'success' | 'error' | 'warning' | 'debug';
    timestamp: Date;
}
