/**
 * st-image-router — entry point (v2 imgthink prompt adapter).
 * Loaded by SillyTavern as a standalone third-party extension.
 */
import { installPromptAdapterFetch } from './interceptor.js';
import { installPromptAdapterEngine } from './engine.js';
import { initRouterUI } from './ui.js';

let booted = false;
let retryCount = 0;

function boot() {
    if (booted) return;
    const hasContext = Boolean(globalThis.SillyTavern?.getContext);
    if (!hasContext) {
        if (retryCount++ < 40) setTimeout(boot, 250);
        else console.warn('[st-image-router] SillyTavern context 不可用，插件未启动');
        return;
    }
    booted = true;
    try {
        // Probe + fetch wrapper must be installed before the first host generation.
        installPromptAdapterFetch(globalThis);
        installPromptAdapterEngine(globalThis);
        initRouterUI();
        console.info('[st-image-router] imgthink 提示词适配器已加载');
    } catch (error) {
        console.error('[st-image-router] 初始化失败：', error);
    }
}

if (typeof document === 'undefined') {
    // Non-browser import (e.g., unit tests): do not auto-boot.
} else if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
} else {
    boot();
}
