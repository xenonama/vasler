import { contextBridge, ipcRenderer, IpcRendererEvent } from 'electron';

/**
 * Secure preload bridge. The renderer has NO node integration;
 * every interaction goes through this whitelisted API surface.
 */

const INVOKE_CHANNELS = new Set([
    'minimize-window', 'maximize-window', 'close-window',
    'toggle-tray', 'get-tray-status',
    'get-settings', 'save-settings', 'reset-settings',
    'get-xray-path', 'set-xray-path', 'xray-get-info', 'xray-validate', 'xray-reset',
    'download-xray', 'select-xray-file',
    'load-repositories', 'add-repository', 'remove-repository', 'get-repositories',
    'save-repositories-status', 'get-repositories-status', 'sync-repositories',
    'start-collection', 'stop-collection',
    'get-results', 'get-proxies', 'get-configs-by-type',
    'ping-all-configs', 'ping-single-config', 'deep-scan-configs', 'ping-single-config-deep',
    'test-single-config',
    'select-directory', 'open-output', 'open-external', 'check-update'
]);

const EVENT_CHANNELS = new Set([
    'collector-log', 'collector-status', 'collector-complete', 'collector-error',
    'tray-start', 'switch-tab', 'menu-import', 'menu-export',
    'xray-download-progress', 'repositories-loaded', 'new-repositories-available'
]);

contextBridge.exposeInMainWorld('vasler', {
    invoke: (channel: string, ...args: unknown[]): Promise<unknown> => {
        if (!INVOKE_CHANNELS.has(channel)) {
            return Promise.reject(new Error(`Channel not allowed: ${channel}`));
        }
        return ipcRenderer.invoke(channel, ...args);
    },
    on: (channel: string, callback: (...args: unknown[]) => void): (() => void) => {
        if (!EVENT_CHANNELS.has(channel)) return () => {};
        const listener = (_e: IpcRendererEvent, ...args: unknown[]) => callback(...args);
        ipcRenderer.on(channel, listener);
        return () => { ipcRenderer.removeListener(channel, listener); };
    }
});
