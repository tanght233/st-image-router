/**
 * st-image-router v2 — fetch interception for adapter-generated prompts.
 *
 * st-chatu8 builds a ComfyUI request using its currently active workflow and
 * the prompt attached to the clicked image button. Our prompt adapter updates
 * that button's prompt and registers the intended target profile BEFORE
 * clicking it; here we replace the outgoing graph with the target profile's
 * template rendered with that rewritten prompt. st-chatu8 then receives the
 * image response exactly as before and inserts/persists it natively.
 */
import {
    SETTINGS_KEY,
    ROUTE_EVENT,
    PENDING_PLACEHOLDER,
    appendAdapterLog,
} from './adapter.js';
import {
    extractWorkflowPromptFields,
    getActiveProfileTemplate,
    getFallbackNegativePrompt,
    graphSignature,
    renderTargetWorkflow,
    toTrimmedString,
    composeRulePrompts,
} from './workflow.js';

export const ROUTER_INSTALL_FLAG = '__stImageRouterFetchInstalled';
export const ABORT_PROBE_FLAG = '__stImageRouterAbortProbeInstalled';
export const ROUTED_MODEL_MAP_KEY = '__SIR_MODEL_BY_PROMPT__';
export const ROUTED_PROMPT_INFO_MAP_KEY = '__SIR_ROUTE_INFO_BY_PROMPT__';
export { ROUTE_EVENT };

const signalOriginStacks = new WeakMap();
const BODY_ORIGIN_MARKER = 'startGenerationProcess';
const pendingRoutes = [];

function isTrue(value) {
    return value === true || value === 'true';
}

/** Register the target profile for the next host generation request carrying `prompt`. */
export function registerPendingRoute(entry) {
    if (!entry || typeof entry !== 'object') return null;
    const record = {
        prompt: String(entry.prompt ?? '').trim(),
        targetProfile: String(entry.targetProfile ?? '').trim(),
        model: String(entry.model ?? '').trim(),
        modelOverride: String(entry.modelOverride ?? '').trim(),
        workerOverrideId: String(entry.workerOverrideId ?? '').trim(),
        ruleId: String(entry.ruleId ?? ''),
        ruleName: String(entry.ruleName ?? ''),
        matchedBy: String(entry.matchedBy ?? ''),
        token: String(entry.token ?? ''),
        routeStage: String(entry.routeStage ?? ''),
        reasonCode: String(entry.reasonCode ?? ''),
        fixedPositive: String(entry.fixedPositive ?? '').trim(),
        fixedPositiveEnd: String(entry.fixedPositiveEnd ?? '').trim(),
        fixedNegative: String(entry.fixedNegative ?? '').trim(),
        useHostNegative: entry.useHostNegative === true || entry.useHostNegative === 'true',
        resolvedPositive: String(entry.resolvedPositive ?? ''),
        resolvedNegative: String(entry.resolvedNegative ?? ''),
        messageId: entry.messageId,
        blockIndex: entry.blockIndex,
        chatId: String(entry.chatId ?? ''),
        registeredAt: Date.now(),
    };
    pendingRoutes.push(record);
    if (pendingRoutes.length > 80) pendingRoutes.splice(0, pendingRoutes.length - 80);
    registerRoutedModel(record.prompt, record.model);
    registerRoutedPromptInfo(record);
    return record;
}

/**
 * Share prompt -> actual model with st-chatu8's buildGenParams (when the host
 * patch is installed) so the saved/viewed genParams.model reflects the target
 * profile instead of the host's top-level MODEL_NAME.
 */
function registerRoutedModel(prompt, model) {
    try {
        const key = canonicalizePromptForMatch(prompt);
        const value = String(model ?? '').trim();
        if (!key || !value) return;
        if (!globalThis[ROUTED_MODEL_MAP_KEY] || typeof globalThis[ROUTED_MODEL_MAP_KEY] !== 'object') {
            globalThis[ROUTED_MODEL_MAP_KEY] = {};
        }
        const map = globalThis[ROUTED_MODEL_MAP_KEY];
        map[key] = value;
        const keys = Object.keys(map);
        if (keys.length > 150) {
            for (let i = 0; i < keys.length - 150; i += 1) delete map[keys[i]];
        }
    } catch { /* ignore */ }
}

/**
 * Share the final composed prompt/negative/rule with st-chatu8's
 * buildGenParams() host patch (V3). buildGenParams runs BEFORE the fetch
 * interceptor rewrites the ComfyUI graph, so it must be registered when the
 * pending route is created. Keyed by the raw pending prompt; the host patch
 * matches it as a substring of the host-composed outgoing prompt.
 */
function registerRoutedPromptInfo(record) {
    try {
        const key = canonicalizePromptForMatch(record?.prompt || '');
        const model = String(record?.model ?? '').trim();
        const prompt = String(record?.resolvedPositive ?? '').trim() || String(record?.prompt ?? '').trim();
        if (!key || (!prompt && !model)) return;
        if (!globalThis[ROUTED_PROMPT_INFO_MAP_KEY] || typeof globalThis[ROUTED_PROMPT_INFO_MAP_KEY] !== 'object') {
            globalThis[ROUTED_PROMPT_INFO_MAP_KEY] = {};
        }
        const map = globalThis[ROUTED_PROMPT_INFO_MAP_KEY];
        map[key] = {
            model,
            prompt,
            negative: String(record?.resolvedNegative ?? '').trim(),
            ruleId: String(record?.ruleId ?? ''),
            ruleName: String(record?.ruleName ?? ''),
            targetProfile: String(record?.targetProfile ?? ''),
        };
        const keys = Object.keys(map);
        if (keys.length > 150) {
            for (let i = 0; i < keys.length - 150; i += 1) delete map[keys[i]];
        }
    } catch { /* ignore */ }
}

export function clearPendingRoutes() {
    pendingRoutes.length = 0;
    try { delete globalThis[ROUTED_PROMPT_INFO_MAP_KEY]; } catch { /* ignore */ }
}

export function getPendingRoutes() {
    return pendingRoutes.slice();
}

function normalizeForMatch(text) {
    return String(text ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * st-chatu8 runs normalizePromptTag() on the button's data-link before building
 * the ComfyUI request: newlines are removed, 《》 become <>, and fullwidth
 * ，；： become ASCII ,;: . The prompt registered here is the raw LLM output,
 * so both sides must be canonicalized the same way or a perfectly valid
 * route (e.g. Chinese punctuation in an LLM answer) silently falls through to
 * the host's top-level worker/MODEL_NAME.
 */
export function canonicalizePromptForMatch(text) {
    return normalizeForMatch(text)
        .replaceAll('《', '<')
        .replaceAll('》', '>')
        .replace(/，/g, ',')
        .replace(/；/g, ';')
        .replace(/：/g, ':');
}

/** Consume the oldest pending target whose prompt is carried by the host graph. */
export function takePendingRouteForPrompt(prompt) {
    const norm = canonicalizePromptForMatch(prompt);
    if (!norm) return null;
    for (let i = 0; i < pendingRoutes.length; i += 1) {
        const candidate = canonicalizePromptForMatch(pendingRoutes[i].prompt);
        if (!candidate) continue;
        if (norm === candidate || norm.includes(candidate)) {
            const [entry] = pendingRoutes.splice(i, 1);
            return entry;
        }
    }
    return null;
}

export function installAbortControllerProbe(win = globalThis) {
    try {
        if (!win || typeof win.AbortController !== 'function') return false;
        if (win[ABORT_PROBE_FLAG]) return false;
        const NativeAbortController = win.AbortController;
        const Host = win.SillyTavern ?? globalThis.SillyTavern;
        const AdapterAbortController = class StImageRouterAbortController extends NativeAbortController {
            constructor(...args) {
                super(...args);
                try {
                    const ctx = Host?.getContext?.() ?? null;
                    const cfg = ctx?.extensionSettings?.[SETTINGS_KEY];
                    if (cfg?.enabled) {
                        const stack = new Error().stack || '';
                        signalOriginStacks.set(this.signal, stack);
                    }
                } catch { /* never break AbortController */ }
            }
        };
        win.AbortController = AdapterAbortController;
        win[ABORT_PROBE_FLAG] = true;
        return true;
    } catch (error) {
        console.warn('[st-image-router] 安装 AbortController 来源探针失败：', error);
        return false;
    }
}

export function isBodyImageOriginStack(stack) {
    return typeof stack === 'string' && stack.includes(BODY_ORIGIN_MARKER);
}

function previewText(text, max = 110) {
    const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
    return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

/**
 * Pure planner for an intercepted ComfyUI request. Returns:
 *   passthrough | rewrite | block, optional record and reason.
 */
export function planAdapterRequest({
    urlStr,
    method = 'POST',
    bodyText,
    stack = '',
    originStack = '',
    stSettings,
    adapterSettings,
}) {
    const config = adapterSettings || {};
    if (!config.enabled) return { action: 'passthrough', reason: 'adapter-disabled' };
    if (!stSettings || stSettings.mode !== 'comfyui') return { action: 'passthrough', reason: 'not-comfyui' };
    if (!isTrue(stSettings.scriptEnabled)) return { action: 'passthrough', reason: 'host-disabled' };
    if (String(method || '').toUpperCase() !== 'POST') return { action: 'passthrough', reason: 'not-post' };
    if (typeof bodyText !== 'string' || !bodyText.trim()) return { action: 'passthrough', reason: 'unsupported-body' };
    let url;
    try {
        url = new URL(urlStr, 'http://st-image-router.invalid/');
    } catch {
        return { action: 'passthrough', reason: 'bad-url' };
    }
    const pathname = url.pathname.replace(/\/+$/, '');
    const isJiu = pathname === '/api/sd/comfy/generate';
    let isBrowser = false;
    if (!isJiu) {
        try {
            const base = new URL(toTrimmedString(stSettings.comfyuiUrl), 'http://st-image-router.invalid/');
            const basePath = base.pathname.replace(/\/+$/, '');
            isBrowser = url.origin === base.origin && pathname === `${basePath}/prompt`;
        } catch {
            isBrowser = false;
        }
    }
    if (!isJiu && !isBrowser) return { action: 'passthrough', reason: 'not-target-endpoint' };
    if (!isBodyImageOriginStack(originStack)) return { action: 'passthrough', reason: 'not-body-image-request' };
    if (isBrowser && !String(stack).includes('generateComfyUIImage')) return { action: 'passthrough', reason: 'not-image-call' };

    let outer;
    let inner;
    let graph;
    try {
        outer = JSON.parse(bodyText);
        if (isJiu) {
            if (typeof outer?.prompt !== 'string') return { action: 'passthrough', reason: 'bad-jiuguan-body' };
            inner = JSON.parse(outer.prompt);
            graph = inner?.prompt;
        } else {
            inner = outer;
            graph = inner?.prompt;
        }
    } catch {
        return { action: 'passthrough', reason: 'bad-json' };
    }
    if (!graph || typeof graph !== 'object' || Array.isArray(graph)) return { action: 'passthrough', reason: 'no-graph' };

    const source = isJiu ? 'jiuguan' : 'browser';
    const activeInfo = getActiveProfileTemplate(stSettings);
    if (!activeInfo.ok) return { action: 'passthrough', reason: 'active-template-error' };
    if (graphSignature(graph) !== activeInfo.signature) return { action: 'passthrough', reason: 'not-active-image-workflow' };

    const fields = extractWorkflowPromptFields(graph, activeInfo);
    if (!fields.ok) return { action: 'passthrough', reason: 'prompt-unknown' };

    const rawPositive = String(fields.positive || '');
    if (rawPositive.includes('SIR_IMGTHINK_PENDING') || rawPositive.includes(PENDING_PLACEHOLDER)) {
        return {
            action: 'block',
            reason: 'imgthink placeholder was sent before prompt rewrite completed',
            record: {
                stage: 'route',
                status: 'error',
                message: '拦截到尚未改写的 imgthink 占位提示词，已阻止发送到 ComfyUI',
            },
        };
    }

    const pending = takePendingRouteForPrompt(rawPositive);
    if (!pending) return { action: 'passthrough', reason: 'no-pending-target' };

    const hostNegative = pending.useHostNegative ? getFallbackNegativePrompt(stSettings) : '';
    const composed = composeRulePrompts({
        prompt: pending.prompt,
        fixedPositive: pending.fixedPositive,
        fixedPositiveEnd: pending.fixedPositiveEnd,
        fixedNegative: pending.fixedNegative,
        hostNegative,
    });
    const rendered = renderTargetWorkflow({
        stSettings,
        target: {
            profileId: pending.targetProfile,
            modelOverride: pending.modelOverride || '',
            workerOverrideId: pending.workerOverrideId || '',
        },
        prompt: composed.positive,
        negativePrompt: composed.negative,
    });
    if (!rendered || !rendered.ok) {
        return {
            action: 'passthrough',
            reason: 'target-render-failed',
            record: {
                stage: 'route',
                status: 'error',
                ruleName: pending.ruleName,
                ruleId: pending.ruleId,
                matchedBy: pending.matchedBy,
                token: pending.token,
                targetProfile: pending.targetProfile,
                promptPreview: previewText(composed.positive),
                message: `目标工作流渲染失败：${rendered?.error || '未知错误'}（已回退宿主原请求）`,
            },
        };
    }

    let rewrittenBody;
    if (isJiu) {
        outer.prompt = JSON.stringify({ ...inner, prompt: rendered.graph });
        rewrittenBody = JSON.stringify(outer);
    } else {
        inner.prompt = rendered.graph;
        rewrittenBody = JSON.stringify(inner);
    }

    const record = {
        stage: 'route',
        status: 'success',
        source,
        ruleId: pending.ruleId,
        ruleName: pending.ruleName,
        matchedBy: pending.matchedBy,
        token: pending.token,
        targetProfile: rendered.profileId,
        workerId: rendered.workerId,
        workerSource: rendered.workerSource,
        model: rendered.effectiveModel || '',
        promptPreview: previewText(composed.positive),
        message: '已按目标档案渲染并发送至 ComfyUI',
    };
    return { action: 'rewrite', bodyText: rewrittenBody, record };
}

function commitRecord(ctx, record) {
    if (!record) return;
    try {
        const cfg = ctx?.extensionSettings?.[SETTINGS_KEY];
        if (cfg) appendAdapterLog(cfg, record);
        ctx?.saveSettingsDebounced?.();
    } catch { /* ignore */ }
    try {
        console.info(`[st-image-router] ${record.status === 'error' ? '⚠' : '✓'} ${record.message || ''}${record.ruleName ? ` | 规则「${record.ruleName}」` : ''}${record.token ? ` | 命中 ${record.token}` : ''}${record.targetProfile ? ` | 档案 ${record.targetProfile}` : ''}`);
        if (typeof globalThis.document !== 'undefined' && typeof globalThis.CustomEvent === 'function') {
            globalThis.document.dispatchEvent(new CustomEvent(ROUTE_EVENT, { detail: { record } }));
        }
    } catch { /* ignore */ }
}

export function createPromptAdapterFetch(originalFetch, deps = {}) {
    const getContext = deps.getContext || (() => {
        try { return globalThis.SillyTavern?.getContext?.() ?? null; } catch { return null; }
    });
    const getOriginStack = deps.getOriginStack || ((init) => {
        try { return signalOriginStacks.get(init?.signal) || ''; } catch { return ''; }
    });

    return async function stImageRouterFetch(input, init) {
        let ctx = null;
        try { ctx = getContext(); } catch { /* ignore */ }
        try {
            const cfg = ctx?.extensionSettings?.[SETTINGS_KEY];
            if (!cfg?.enabled) return originalFetch(input, init);
            const stSettings = ctx.extensionSettings?.['st-chatu8'];
            if (!stSettings || stSettings.mode !== 'comfyui' || !isTrue(stSettings.scriptEnabled)) {
                return originalFetch(input, init);
            }
            const initObj = init && typeof init === 'object' ? init : {};
            const method = String(initObj.method || input?.method || 'GET').toUpperCase();
            if (method !== 'POST') return originalFetch(input, init);
            let urlStr = '';
            if (typeof input === 'string') urlStr = input;
            else if (typeof URL !== 'undefined' && input instanceof URL) urlStr = input.href;
            else if (input && typeof input.url === 'string') urlStr = input.url;
            if (!urlStr || typeof initObj.body !== 'string') return originalFetch(input, init);

            const plan = planAdapterRequest({
                urlStr,
                method,
                bodyText: initObj.body,
                stack: new Error().stack || '',
                originStack: getOriginStack(initObj) || '',
                stSettings,
                adapterSettings: cfg,
            });
            if (plan.record) commitRecord(ctx, plan.record);
            if (plan.action === 'block') {
                return new Response(JSON.stringify({ error: plan.reason || 'pending imgthink placeholder' }), {
                    status: 409,
                    headers: { 'Content-Type': 'application/json' },
                });
            }
            if (plan.action === 'rewrite' && typeof plan.bodyText === 'string') {
                return originalFetch(input, { ...initObj, body: plan.bodyText });
            }
            return originalFetch(input, init);
        } catch (error) {
            console.warn('[st-image-router] 拦截处理异常，已回退原 fetch：', error);
            return originalFetch(input, init);
        }
    };
}

export function installPromptAdapterFetch(win = globalThis) {
    try {
        if (!win || typeof win.fetch !== 'function') return false;
        if (win[ROUTER_INSTALL_FLAG]) return false;
        installAbortControllerProbe(win);
        const previous = win.fetch.bind(win);
        const wrapped = createPromptAdapterFetch(previous);
        win.fetch = wrapped;
        win[ROUTER_INSTALL_FLAG] = true;
        console.info('[st-image-router] 提示词适配 fetch 拦截层已安装');
        return true;
    } catch (error) {
        console.warn('[st-image-router] 安装 fetch 拦截层失败：', error);
        return false;
    }
}
