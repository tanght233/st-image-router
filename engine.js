/**
 * st-image-router v2 — imgthink prompt adapter runtime.
 *
 * Flow per new assistant message:
 *   1. Read raw ctx.chat[id].mes, find <image><imgthink>... blocks with our
 *      pending placeholder image###__SIR_IMGTHINK_PENDING__###.
 *   2. Match only configured style fields against human-edited link rules.
 *   3. Ask the configured LLM (default: st-chatu8 llm_profiles['默认'],
 *      deepseek-v4.1-flash) to rewrite each matched imgthink using that rule's
 *      editable promptRule.
 *   4. Replace the placeholder in raw chat text + save chat, update the native
 *      st-chatu8 button's dataset.link, register the target profile, click it.
 *   5. st-chatu8 sends the request; interceptor renders target workflow; host
 *      inserts/persists the resulting image natively.
 */
import {
    SETTINGS_KEY,
    ROUTE_EVENT,
    PENDING_PLACEHOLDER,
    parseImageBlocks,
    extractStyleText,
    buildLlmMessages,
    cleanLlmOutput,
    validateGeneratedPrompt,
    checkReusablePrompt,
    replaceBlockPrompt,
    extractOpenAiContent,
    makeCacheKey,
    replacePendingPlaceholders,
    findPendingPlaceholders,
    ensureUniquePendingTokens,
    normalizeAdapterSettings,
    appendAdapterLog,
    hashText,
    saveBlockDecision,
    getBlockDecision,
    resolveEffectiveBase,
    readCharacterBinding,
    writeCharacterBinding,
    persistCharacterBinding,
} from './adapter.js';
import { registerPendingRoute, getPendingRoutes, canonicalizePromptForMatch } from './interceptor.js';
import { resolveTargetModel, composeRulePrompts, getFallbackNegativePrompt } from './workflow.js';
import {
    prepareRoute,
    resolvePreparedRoute,
    buildRouterMessages,
    parseRouterOutput,
    buildRouterCacheKey,
    buildFullLlmMessages,
    parseFullLlmOutput,
    buildFullLlmCacheKey,
    describeDecision,
    makeManualDecision,
    findRuleById,
    ruleIsUsable,
    ROUTER_ERROR_CODES,
} from './router.js';

const promptCache = new Map();
const inFlightMessages = new Set();
const attemptedMessages = new Set();
const scheduledTimers = new Map();
const routerCache = new Map();
const fullLlmCache = new Map();
const autoProcessControllers = new Map();
const ROUTER_CACHE_LIMIT = 200;
let booted = false;
let listenersBound = false;
let clickGuardBound = false;

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function getCtx() {
    try { return globalThis.SillyTavern?.getContext?.() ?? null; } catch { return null; }
}

function toast(type, message) {
    try {
        if (globalThis.toastr?.[type]) globalThis.toastr[type](message);
    } catch { /* ignore */ }
}

function getProfile(ctx, profileName) {
    const st = ctx?.extensionSettings?.['st-chatu8'];
    const profiles = st?.llm_profiles || {};
    const name = String(profileName || '默认').trim() || '默认';
    const profile = profiles[name];
    if (!profile || typeof profile !== 'object') {
        throw new Error(`找不到可用的 LLM API 配置「${name}」（请在智绘姬 LLM 设置里确认 API 配置）`);
    }
    if (!String(profile.api_url || '').trim()) throw new Error(`LLM API 配置「${name}」缺少 api_url`);
    if (!String(profile.model || '').trim()) throw new Error(`LLM API 配置「${name}」缺少 model`);
    return { name, profile };
}

export function getLlmProfileInfo(ctx) {
    const st = ctx?.extensionSettings?.['st-chatu8'];
    return Object.keys(st?.llm_profiles || {});
}

function parseCustomHeaders(raw) {
    if (!raw) return {};
    try {
        const obj = JSON.parse(raw);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
            return Object.fromEntries(Object.entries(obj).map(([k, v]) => [String(k), String(v)]));
        }
    } catch { /* ignore invalid custom headers */ }
    const headers = {};
    for (const line of String(raw).split(/\r?\n/)) {
        const idx = line.indexOf(':');
        if (idx > 0) headers[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
    return headers;
}

function readErrorBody(text) {
    const raw = String(text ?? '').trim();
    if (!raw) return '';
    try {
        const j = JSON.parse(raw);
        const message = j?.error?.message || j?.message || j?.error || '';
        if (typeof message === 'string') return message.slice(0, 300);
        return JSON.stringify(message).slice(0, 300);
    } catch {
        return raw.slice(0, 300);
    }
}

/** Call the configured OpenAI-compatible chat completion endpoint. */
export async function callChatCompletions({ profile, messages, llmSettings, fetchImpl = globalThis.fetch, signal = null }) {
    const apiUrl = String(profile?.api_url || '').trim().replace(/\/+$/, '');
    if (!apiUrl) throw new Error('LLM API 地址为空');
    const url = /\/chat\/completions$/i.test(apiUrl) ? apiUrl : `${apiUrl}/chat/completions`;
    const headers = {
        'Content-Type': 'application/json',
    };
    if (profile.api_key) headers.Authorization = `Bearer ${profile.api_key}`;
    if (profile.enable_custom_headers === true || profile.enable_custom_headers === 'true') {
        Object.assign(headers, parseCustomHeaders(profile.custom_headers));
    }
    const body = {
        model: profile.model,
        messages,
        stream: false,
        temperature: Number.isFinite(Number(llmSettings?.temperature)) ? Number(llmSettings.temperature) : 0.4,
        max_tokens: Number.isFinite(Number(llmSettings?.maxTokens)) ? Number(llmSettings.maxTokens) : 4096,
    };
    if (profile.reasoning_effort) body.reasoning_effort = profile.reasoning_effort;
    const controller = new AbortController();
    const timeoutMs = Number.isFinite(Number(llmSettings?.timeoutMs)) ? Number(llmSettings.timeoutMs) : 120000;
    const timer = setTimeout(() => controller.abort(new Error('LLM 请求超时')), timeoutMs);
    let externalAbortHandler = null;
    if (signal && typeof signal.addEventListener === 'function') {
        if (signal.aborted) controller.abort(new Error('LLM 请求已取消'));
        else {
            externalAbortHandler = () => controller.abort(new Error('LLM 请求已取消'));
            signal.addEventListener('abort', externalAbortHandler, { once: true });
        }
    }
    try {
        let response;
        try {
            response = await fetchImpl(url, {
                method: 'POST',
                headers,
                body: JSON.stringify(body),
                signal: controller.signal,
            });
        } catch (error) {
            if (signal?.aborted) throw new Error('LLM 请求已取消');
            if (controller.signal.aborted) throw new Error(`LLM 请求超时（${Math.round(timeoutMs / 1000)} 秒）`);
            throw new Error(`LLM 请求失败：${error?.message || error}`);
        }
        if (!response.ok) {
            const text = await response.text().catch(() => '');
            throw new Error(`LLM API HTTP ${response.status}${readErrorBody(text) ? `：${readErrorBody(text)}` : ''}`);
        }
        let json;
        try {
            json = await response.json();
        } catch {
            if (signal?.aborted) throw new Error('LLM 请求已取消');
            if (controller.signal.aborted) throw new Error(`LLM 请求超时（${Math.round(timeoutMs / 1000)} 秒）`);
            throw new Error('LLM API 返回的不是 JSON（请检查网关/模型是否兼容非流式请求）');
        }
        const extracted = extractOpenAiContent(json);
        if (!extracted.content.trim()) {
            throw new Error(`LLM 返回内容为空（finish_reason=${extracted.finishReason || 'unknown'}${extracted.hasReasoning ? `，reasoning=${extracted.reasoningLength}字符` : ''}）`);
        }
        return extracted;
    } finally {
        clearTimeout(timer);
        if (externalAbortHandler && typeof signal?.removeEventListener === 'function') {
            signal.removeEventListener('abort', externalAbortHandler);
        }
    }
}

/** Generate & validate a single model prompt using a human-edited rule. */
export async function generatePromptForRule({
    rule,
    imgthink,
    profile,
    settings,
    fetchImpl = globalThis.fetch,
    cacheKey = '',
    useCache = true,
    onAttempt = null,
    signal = null,
}) {
    if (!rule || !String(rule.promptRule || '').trim()) throw new Error('规则缺少生图提示词规则文本');
    if (!profile) throw new Error('缺少 LLM API 配置');
    const cfg = normalizeAdapterSettings(settings || {});
    const key = cacheKey || makeCacheKey({ chatId: '', messageId: '', blockIndex: '', rule, imgthink });
    if (useCache && cfg.cache && cacheKey && promptCache.has(cacheKey)) {
        const validCached = validateGeneratedPrompt(promptCache.get(cacheKey), rule);
        if (validCached.ok) return { prompt: validCached.prompt, cached: true, attempts: 0 };
        // Never let a cached prompt bypass the current rule's language policy.
        promptCache.delete(cacheKey);
    }
    const baseMessages = buildLlmMessages({ rule, imgthink });
    let messages = baseMessages;
    let lastError = null;
    const attempts = Math.max(1, (cfg.retries || 0) + 1);
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
        if (signal?.aborted) throw new Error('LLM 请求已取消');
        try {
            if (typeof onAttempt === 'function') onAttempt(attempt);
            const result = await callChatCompletions({ profile, messages, llmSettings: cfg.llm, fetchImpl, signal });
            const cleaned = cleanLlmOutput(result.content);
            const valid = validateGeneratedPrompt(cleaned, rule);
            if (!valid.ok) {
                if (attempt < attempts) {
                    // Feed the rejected answer back so the retry can correct
                    // language/format mistakes (e.g. Chinese tags for Anima).
                    messages = [
                        ...baseMessages,
                        { role: 'assistant', content: String(result.content ?? '').slice(0, 4000) },
                        {
                            role: 'user',
                            content: `上一次输出未通过校验：${valid.error}。请严格按系统规则重新生成，只输出最终生图提示词原文，不要解释。`,
                        },
                    ];
                }
                throw new Error(`${valid.error}（finish_reason=${result.finishReason || 'unknown'}）`);
            }
            if (cfg.cache && cacheKey) {
                promptCache.set(cacheKey, valid.prompt);
                if (promptCache.size > 300) {
                    const firstKey = promptCache.keys().next().value;
                    promptCache.delete(firstKey);
                }
            }
            return { prompt: valid.prompt, cached: false, attempts: attempt, finishReason: result.finishReason };
        } catch (error) {
            lastError = error;
            if (signal?.aborted || /已取消/.test(String(error?.message || error))) throw error;
            if (attempt < attempts) await sleep(500 * attempt);
        }
    }
    throw lastError || new Error('LLM 提示词生成失败');
}

export function clearPromptCache() {
    promptCache.clear();
    fullLlmCache.clear();
}

export function getPendingPromptCacheSize() {
    return promptCache.size;
}

function getMessageElement(messageId) {
    if (typeof document === 'undefined') return null;
    const id = String(messageId ?? '');
    try {
        return document.querySelector(`#chat .mes[mesid="${CSS.escape(id)}"]`)
            || document.querySelector(`.mes[mesid="${CSS.escape(id)}"]`);
    } catch {
        return null;
    }
}

function getPendingButtons(messageEl) {
    if (!messageEl) return [];
    return Array.from(messageEl.querySelectorAll('button.image-tag-button')).filter((button) => {
        const link = String(button.dataset?.link || button.dataset?.imageTag || '');
        return link === PENDING_PLACEHOLDER || link.includes('SIR_IMGTHINK_PENDING');
    });
}

function syncRenderedMessage(ctx, messageId, message) {
    if (typeof document === 'undefined') return false;
    const messageEl = getMessageElement(messageId);
    if (!messageEl) return false;
    try {
        const textEl = messageEl.querySelector('.mes_text');
        if (typeof ctx.updateMessageBlock === 'function') {
            ctx.updateMessageBlock(messageId, message);
            // Let st-chatu8's next placeholder pass (e.g. its 80ms post-
            // GENERATION_ENDED retry) re-scan the freshly rendered DOM
            // instead of early-returning on its "already processed" flag.
            if (textEl?.dataset) {
                delete textEl.dataset.chatu8Processed;
                delete textEl.dataset.chatu8ContentLength;
            }
            return true;
        }
        if (typeof ctx.messageFormatting === 'function') {
            if (!textEl) return false;
            textEl.innerHTML = ctx.messageFormatting(
                String(message.mes ?? ''),
                String(message.name ?? message?.extra?.name ?? ''),
                Boolean(message.is_system),
                Boolean(message.is_user),
                messageId,
                {},
                false,
            );
            if (textEl.dataset) {
                delete textEl.dataset.chatu8Processed;
                delete textEl.dataset.chatu8ContentLength;
            }
            return true;
        }
    } catch (error) {
        console.warn('[st-image-router] 同步消息 DOM 失败：', error);
    }
    return false;
}

/**
 * st-chatu8 dedupes native image buttons by normalized data-link. When one
 * assistant message contains several blocks sharing the literal placeholder
 * token it only creates one button and drops the other blocks' text. Renumber
 * duplicate pending tokens in the raw message and the already-rendered DOM so
 * the host's own placeholder scan creates one button per block.
 */
function preparePendingPlaceholderTokens(ctx, messageId) {
    const message = ctx?.chat?.[messageId];
    if (!message || typeof message.mes !== 'string' || message.is_user || message.is_system) {
        return { changed: false, count: 0 };
    }
    const normalized = ensureUniquePendingTokens(message.mes);
    if (!normalized.changed) {
        // Fresh generations already have host-created buttons here; after a
        // chat reload (or a partial legacy state) the pending text can exist
        // in the DOM without buttons. Ask st-chatu8 to rescan in that case.
        if (normalized.count > 0) {
            const messageEl = getMessageElement(messageId);
            if (messageEl && getPendingButtons(messageEl).length < normalized.count) {
                try {
                    const emitted = ctx?.eventSource?.emit?.('js_generation_ended', '');
                    if (emitted && typeof emitted.catch === 'function') {
                        emitted.catch((error) => console.warn('[st-image-router] 宿主重扫占位符事件异常：', error));
                    }
                } catch (error) {
                    console.warn('[st-image-router] 请求宿主重扫占位符失败：', error);
                }
            }
        }
        return normalized;
    }
    message.mes = normalized.text;
    try {
        if (Array.isArray(message.swipes) && message.swipes.length > 0) {
            const swipeId = Number(message.swipe_id ?? 0);
            if (Number.isInteger(swipeId) && swipeId >= 0 && swipeId < message.swipes.length) {
                message.swipes[swipeId] = message.mes;
            }
        }
    } catch { /* ignore */ }
    const domUpdated = syncRenderedMessage(ctx, messageId, message);
    console.info(`[st-image-router] 已为消息 ${messageId} 的 ${normalized.count} 个待处理占位符分配唯一编号（DOM ${domUpdated ? '已同步' : '未渲染'}）`);
    if (domUpdated) {
        try {
            // st-chatu8 listens to this completion event and immediately
            // re-runs its placeholder button scan (auto-click stays off).
            const emitted = ctx?.eventSource?.emit?.('js_generation_ended', '');
            if (emitted && typeof emitted.catch === 'function') {
                emitted.catch((error) => console.warn('[st-image-router] 宿主重扫占位符事件异常：', error));
            }
        } catch (error) {
            console.warn('[st-image-router] 请求宿主重扫占位符失败：', error);
        }
    }
    return { ...normalized, domUpdated };
}

async function waitForMessageAndButtons(messageId, expected, timeoutMs = 20000, signal = null) {
    const started = Date.now();
    let messageEl = null;
    let buttons = [];
    while (Date.now() - started < timeoutMs && !signal?.aborted) {
        messageEl = getMessageElement(messageId);
        if (messageEl) {
            buttons = getPendingButtons(messageEl);
            if (buttons.length >= expected) return { messageEl, buttons, aborted: false };
        }
        await sleep(120);
    }
    return { messageEl, buttons, aborted: Boolean(signal?.aborted) };
}

function log(ctx, entry) {
    try {
        const cfg = ctx?.extensionSettings?.[SETTINGS_KEY];
        if (!cfg) return;
        appendAdapterLog(cfg, entry);
        ctx?.saveSettingsDebounced?.();
        if (typeof document !== 'undefined' && typeof CustomEvent === 'function') {
            document.dispatchEvent(new CustomEvent(ROUTE_EVENT, { detail: { record: entry } }));
        }
    } catch (error) {
        console.warn('[st-image-router] 写日志失败：', error);
    }
}

function preview(text, max = 110) {
    const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
    return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function disableButton(button, label) {
    if (!button) return;
    button.disabled = true;
    button.dataset.sirManaged = '1';
    button.dataset.sirFailed = '1';
    button.textContent = label;
}

function findLatestAssistantMessageId(ctx) {
    const chat = ctx?.chat;
    if (!Array.isArray(chat)) return -1;
    for (let i = chat.length - 1; i >= 0; i -= 1) {
        if (!chat[i]?.is_user && !chat[i]?.is_system) return i;
    }
    return -1;
}

function classifyRouterError(error) {
    const message = String(error?.message || error || '');
    if (/取消|cancel/i.test(message)) return ROUTER_ERROR_CODES.CANCELLED;
    if (/超时|aborted|abort/i.test(message)) return ROUTER_ERROR_CODES.TIMEOUT;
    if (/HTTP\s+\d+/i.test(message)) return ROUTER_ERROR_CODES.HTTP;
    if (/返回内容为空/.test(message)) return ROUTER_ERROR_CODES.EMPTY;
    return ROUTER_ERROR_CODES.REQUEST;
}

export function clearRouterCache() {
    routerCache.clear();
}

export function getRouterCacheSize() {
    return routerCache.size;
}

export function clearFullLlmCache() {
    fullLlmCache.clear();
}

export function getFullLlmCacheSize() {
    return fullLlmCache.size;
}

/**
 * Call the dedicated fast Router LLM for a prepared stage-3 context.
 * Always resolves (never throws); failures become a structured outcome that
 * resolvePreparedRoute degrades deterministically.
 */
export async function callRouterLlmForPrepared({
    ctx,
    cfg,
    prepared,
    fetchImpl = globalThis.fetch,
    useCache = true,
    signal = null,
}) {
    const started = Date.now();
    const candidates = prepared?.candidates || [];
    if (!candidates.length) {
        return {
            ok: false,
            errorCode: 'router.noCandidates',
            error: '没有可用的候选规则，跳过 Router LLM',
            latencyMs: 0,
            cached: false,
        };
    }
    let profileInfo;
    try {
        profileInfo = getProfile(ctx, cfg.routerLlm.profile);
    } catch (error) {
        return {
            ok: false,
            errorCode: ROUTER_ERROR_CODES.REQUEST,
            error: String(error?.message || error),
            latencyMs: Date.now() - started,
            cached: false,
        };
    }
    const configuredBase = prepared?.baseInfo?.configuredRuleId || '';
    const baseHint = configuredBase && candidates.some((rule) => rule.id === configuredBase) ? configuredBase : '';
    const cacheKey = buildRouterCacheKey({
        parsed: prepared.parsed,
        candidates,
        baseRuleId: baseHint,
        profile: `${cfg.routerLlm.profile}:${profileInfo.profile.model || ''}:${profileInfo.profile.api_url || ''}`,
        routingMode: cfg.routingMode,
    });
    if (useCache && routerCache.has(cacheKey)) {
        return { ...routerCache.get(cacheKey), latencyMs: 0, cached: true };
    }
    const messages = buildRouterMessages({
        parsed: prepared.parsed,
        candidates,
        baseRuleId: baseHint,
    });
    try {
        const routerProfile = { ...profileInfo.profile };
        // Router uses a tiny token budget; never forward a reasoning effort
        // setting from a shared profile or reasoning models may return empty
        // content after spending all tokens on hidden reasoning.
        delete routerProfile.reasoning_effort;
        const result = await callChatCompletions({
            profile: routerProfile,
            messages,
            llmSettings: cfg.routerLlm,
            fetchImpl,
            signal,
        });
        const validation = parseRouterOutput(result.content, candidates, prepared.allRules, {
            excludedRuleIds: prepared.excludedRuleIds || [],
        });
        const latencyMs = Date.now() - started;
        if (!validation.ok) {
            return { ...validation, latencyMs, cached: false };
        }
        const outcome = {
            ok: true,
            ruleId: validation.ruleId,
            reason: validation.reason,
            latencyMs,
            cached: false,
        };
        if (useCache) {
            routerCache.set(cacheKey, { ...outcome });
            while (routerCache.size > ROUTER_CACHE_LIMIT) {
                routerCache.delete(routerCache.keys().next().value);
            }
        }
        return outcome;
    } catch (error) {
        return {
            ok: false,
            errorCode: classifyRouterError(error),
            error: String(error?.message || error),
            latencyMs: Date.now() - started,
            cached: false,
        };
    }
}

/**
 * One-step full LLM for routingMode "llm_full": the Rewriter model receives
 * all candidate capability cards + promptRules and returns {ruleId, reason, prompt}.
 * Never throws; invalid JSON / rule / prompt becomes a structured failure so the
 * caller can degrade to rules + normal Rewriter.
 */
export async function callFullLlmForPrepared({
    ctx,
    cfg,
    prepared,
    fetchImpl = globalThis.fetch,
    useCache = true,
    signal = null,
}) {
    const started = Date.now();
    const candidates = prepared?.candidates || [];
    if (!candidates.length) {
        return {
            ok: false,
            errorCode: 'router.noCandidates',
            error: '没有可用的候选规则，跳过全流程 LLM',
            latencyMs: 0,
            cached: false,
        };
    }
    let profileInfo;
    try {
        profileInfo = getProfile(ctx, cfg.llm.profile);
    } catch (error) {
        return {
            ok: false,
            errorCode: ROUTER_ERROR_CODES.REQUEST,
            error: String(error?.message || error),
            latencyMs: Date.now() - started,
            cached: false,
        };
    }
    const cacheKey = buildFullLlmCacheKey({
        parsed: prepared.parsed,
        candidates,
        profile: `${cfg.llm.profile}:${profileInfo.profile.model || ''}:${profileInfo.profile.api_url || ''}`,
        routingMode: cfg.routingMode,
    });
    if (useCache && fullLlmCache.has(cacheKey)) {
        return { ...fullLlmCache.get(cacheKey), latencyMs: 0, cached: true };
    }
    const messages = buildFullLlmMessages({ parsed: prepared.parsed, candidates });
    try {
        const result = await callChatCompletions({
            profile: profileInfo.profile,
            messages,
            llmSettings: cfg.llm,
            fetchImpl,
            signal,
        });
        const validation = parseFullLlmOutput(result.content, candidates, prepared.allRules, {
            excludedRuleIds: prepared.excludedRuleIds || [],
        });
        const latencyMs = Date.now() - started;
        if (!validation.ok) {
            return { ...validation, latencyMs, cached: false };
        }
        const outcome = {
            ok: true,
            ruleId: validation.ruleId,
            reason: validation.reason,
            prompt: validation.prompt,
            latencyMs,
            cached: false,
        };
        if (useCache) {
            fullLlmCache.set(cacheKey, { ...outcome });
            while (fullLlmCache.size > ROUTER_CACHE_LIMIT) {
                fullLlmCache.delete(fullLlmCache.keys().next().value);
            }
        }
        return outcome;
    } catch (error) {
        return {
            ok: false,
            errorCode: classifyRouterError(error),
            error: String(error?.message || error),
            latencyMs: Date.now() - started,
            cached: false,
        };
    }
}

/** Unified route entry: local stages first, Router LLM only when stage 3 needs it. */
export async function resolveRouteForBlock({
    imgthink,
    cfg,
    ctx,
    baseRuleId = '',
    baseSource = '',
    fetchImpl = globalThis.fetch,
    useRouterCache = true,
    signal = null,
}) {
    const normalizedCfg = normalizeAdapterSettings(cfg || {});
    const prepared = prepareRoute({ imgthink, cfg: normalizedCfg, baseRuleId, baseSource });
    let routerOutcome = null;
    if (prepared.needsLlm) {
        const callLlm = prepared.mode === 'llm_full' ? callFullLlmForPrepared : callRouterLlmForPrepared;
        routerOutcome = await callLlm({
            ctx,
            cfg: normalizedCfg,
            prepared,
            fetchImpl,
            useCache: useRouterCache,
            signal,
        });
    }
    const decision = resolvePreparedRoute(prepared, routerOutcome);
    const rule = decision.rule || findRuleById(normalizedCfg, decision.ruleId) || null;
    const fullPrompt = prepared.mode === 'llm_full' && decision.stage === 'full_llm' && routerOutcome?.ok
        ? String(routerOutcome.prompt || '')
        : '';
    return {
        ok: decision.stage !== 'error' && Boolean(rule),
        prepared,
        decision,
        rule,
        routerOutcome,
        fullPrompt,
    };
}

function explainRouterFailure(decision) {
    if (!decision?.router?.attempted || decision.router.ok !== false) return '';
    return `（智能选择失败：${decision.router.errorCode || 'unknown'}）`;
}

/**
 * Prepare an existing st-chatu8 image button for a reroute / rewrite.
 * The host sends `dataset.change || dataset.link` as the actual prompt, and
 * restores `video`/`activeMode` after prior generations. Replacing only
 * dataset.link leaves the old prompt in dataset.change, so the host would send
 * the stale prompt and the pending target route would not match. Keep
 * dataset.requestId so the existing span with the same id receives the new image.
 */
function prepareNativeButtonForReroute(button, { prompt, ruleId }) {
    if (!button?.dataset) return;
    button.disabled = false;
    button.dataset.link = prompt;
    button.dataset.imageTag = prompt;
    button.dataset.sirRule = ruleId;
    delete button.dataset.change;
    delete button.dataset.video;
    delete button.dataset.activeMode;
    delete button.dataset.videoPrompt;
    delete button.dataset.videoImage;
    delete button.dataset.retouchPrompt;
    delete button.dataset.retouchImage;
    delete button.dataset.sirRewriting;
    delete button.dataset.sirPreparedRoute;
    button.textContent = '生成图片';
}

/**
 * Click the native st-chatu8 button programmatically while marking the click
 * as internal so the capture-phase native-click interceptor lets it through to
 * st-chatu8's own handler (which fetches our already-registered target route).
 */
function clickNativeButtonForReroute(button) {
    if (!button || typeof button.click !== 'function') return;
    if (button.dataset) button.dataset.sirInternalClick = '1';
    try {
        button.click();
    } finally {
        if (button.dataset) delete button.dataset.sirInternalClick;
    }
}

function fixedPromptRouteFields(rule, prompt = '', ctx = null) {
    const stSettings = ctx?.extensionSettings?.['st-chatu8'];
    const hostNegative = rule?.useHostNegative ? getFallbackNegativePrompt(stSettings || {}) : '';
    const composed = composeRulePrompts({
        prompt,
        fixedPositive: rule?.fixedPositive || '',
        fixedPositiveEnd: rule?.fixedPositiveEnd || '',
        fixedNegative: rule?.fixedNegative || '',
        hostNegative,
    });
    return {
        fixedPositive: rule?.fixedPositive || '',
        fixedPositiveEnd: rule?.fixedPositiveEnd || '',
        fixedNegative: rule?.fixedNegative || '',
        useHostNegative: Boolean(rule?.useHostNegative),
        resolvedPositive: composed.positive,
        resolvedNegative: composed.negative,
    };
}

function abortAutoProcessesForMessage(messageId) {
    const target = Number(messageId);
    if (!Number.isFinite(target)) return;
    for (const entry of autoProcessControllers.values()) {
        if (entry.messageId === target) entry.controller.abort();
    }
}

function abortAllAutoProcesses() {
    for (const entry of autoProcessControllers.values()) entry.controller.abort();
}

/**
 * Process one assistant message. Exposed for tests / manual retry.
 * options: { force?: boolean, ctxOverride?: object, fetchImpl?: function, skipSave?: boolean }
 */
export async function processMessage(messageId, options = {}) {
    const ctx = options.ctxOverride || getCtx();
    if (!ctx) return { ok: false, skipped: 'no-context' };
    const cfg = normalizeAdapterSettings(ctx.extensionSettings?.[SETTINGS_KEY] || {});
    if (!cfg.enabled) return { ok: false, skipped: 'disabled' };
    const autoGenerate = cfg.autoGenerate !== false;
    const message = ctx.chat?.[messageId];
    if (!message || typeof message.mes !== 'string' || message.is_user || message.is_system) {
        return { ok: false, skipped: 'not-assistant-message' };
    }
    const chatId = String(ctx.chatId || '');
    const scopeKey = `${chatId}:${messageId}:${hashText(message.mes)}`;
    if (inFlightMessages.has(scopeKey)) return { ok: false, skipped: 'in-flight' };
    if (!options.force && attemptedMessages.has(scopeKey)) return { ok: false, skipped: 'already-attempted' };

    const allBlocks = parseImageBlocks(message.mes);
    const blocks = allBlocks.filter((block) => block.hasPlaceholder);
    if (blocks.length === 0) return { ok: false, skipped: 'no-pending-imgthink-blocks' };
    const pendingTokens = findPendingPlaceholders(message.mes);
    if (pendingTokens.length > 1 && new Set(pendingTokens.map((entry) => entry.token)).size < pendingTokens.length) {
        const duplicateError = `检测到 ${pendingTokens.length} 个旧版重复占位符（st-chatu8 只会生成 1 个按钮），请重新生成/重roll这条回复以应用唯一编号`;
        log(ctx, {
            messageId,
            stage: 'process',
            status: 'error',
            message: `处理消息失败：${duplicateError}`,
        });
        toast('error', `imgthink 适配器：${duplicateError}`);
        return { ok: false, skipped: 'duplicate-legacy-placeholders', error: duplicateError };
    }

    const initialSwipeId = Number(message.swipe_id ?? 0);
    const initialMes = message.mes;
    inFlightMessages.add(scopeKey);
    attemptedMessages.add(scopeKey);
    const autoAbortController = new AbortController();
    autoProcessControllers.set(scopeKey, { controller: autoAbortController, messageId: Number(messageId) });
    if (attemptedMessages.size > 400) attemptedMessages.clear();
    const summary = {
        ok: true,
        messageId,
        chatId,
        blocks: blocks.length,
        ready: 0,
        unmatched: 0,
        failed: 0,
        cancelled: 0,
        autoGenerate,
        awaitingManual: false,
        results: [],
    };
    try {
        const { messageEl, buttons, aborted } = await waitForMessageAndButtons(
            messageId,
            blocks.length,
            20000,
            autoAbortController.signal,
        );
        if (aborted || autoAbortController.signal.aborted) {
            summary.ok = false;
            summary.cancelled = true;
            summary.error = '会话或消息已变化，已取消本次自动改写';
            log(ctx, { messageId, stage: 'process', status: 'info', message: summary.error });
            return summary;
        }
        if (!messageEl || buttons.length < blocks.length) {
            throw new Error(`等待 st-chatu8 图片占位按钮超时（需要 ${blocks.length} 个，只找到 ${buttons.length} 个；请确认占位符已编号去重且 st-chatu8 正常加载，必要时重新生成该回复）`);
        }

        let profileInfo;
        try {
            profileInfo = getProfile(ctx, cfg.llm.profile);
        } catch (error) {
            for (let i = 0; i < blocks.length; i += 1) disableButton(buttons[i], 'LLM 配置不可用');
            throw error;
        }
        const baseBinding = resolveEffectiveBase(ctx);

        const results = new Array(blocks.length).fill(null);
        let cursor = 0;
        const worker = async () => {
            while (cursor < blocks.length) {
                const localIndex = cursor;
                cursor += 1;
                const block = blocks[localIndex];
                const button = buttons[localIndex];
                const baseLog = {
                    messageId,
                    blockIndex: block.index,
                    localIndex,
                    source: 'imgthink-adapter',
                };
                try {
                    const routed = await resolveRouteForBlock({
                        imgthink: block.imgthink,
                        cfg,
                        ctx,
                        baseRuleId: baseBinding.baseRuleId,
                        baseSource: baseBinding.baseSource,
                        fetchImpl: options.fetchImpl || globalThis.fetch,
                        signal: autoAbortController.signal,
                    });
                    if (autoAbortController.signal.aborted) {
                        results[localIndex] = { status: 'cancelled' };
                        summary.cancelled += 1;
                        summary.results.push(results[localIndex]);
                        continue;
                    }
                    const decision = routed.decision;
                    if (!routed.ok || !routed.rule) {
                        results[localIndex] = { status: 'unmatched', reason: 'no-usable-rule', decision };
                        summary.unmatched += 1;
                        disableButton(button, '未匹配规则');
                        log(ctx, {
                            ...baseLog,
                            stage: 'match',
                            status: 'unmatched',
                            routeStage: decision.stage,
                            reasonCode: decision.reasonCode,
                            targetProfile: decision.targetProfile,
                            router: decision.router,
                            message: `${decision.reason || '当前规则集中没有可用规则'}${explainRouterFailure(decision)}`,
                        });
                        summary.results.push(results[localIndex]);
                        continue;
                    }
                    const { rule } = routed;
                    const matchedBy = decision.matchedBy;
                    const token = decision.token;
                    const isFullLlm = decision.stage === 'full_llm' && Boolean(routed.fullPrompt);
                    log(ctx, {
                        ...baseLog,
                        stage: 'match',
                        status: 'matched',
                        ruleId: rule.id,
                        ruleName: rule.name,
                        matchedBy,
                        token,
                        targetProfile: rule.targetProfile,
                        routeStage: decision.stage,
                        reasonCode: decision.reasonCode,
                        reason: decision.reason,
                        evidence: decision.evidence,
                        router: decision.router,
                        message: isFullLlm
                            ? `${describeDecision(decision)}；已一步生成提示词`
                            : `${describeDecision(decision)}；开始调用 LLM 改写提示词`,
                    });
                    let generated;
                    if (isFullLlm) {
                        generated = {
                            prompt: routed.fullPrompt,
                            cached: Boolean(routed.routerOutcome?.cached),
                            attempts: 1,
                            finishReason: 'full_llm',
                        };
                    } else {
                        button.dataset.sirRewriting = '1';
                        button.textContent = '生成提示词中…';
                        const cacheKey = makeCacheKey({
                            chatId,
                            messageId,
                            blockIndex: block.index,
                            rule,
                            imgthink: block.imgthink,
                        });
                        generated = await generatePromptForRule({
                            rule,
                            imgthink: block.imgthink,
                            profile: profileInfo.profile,
                            settings: cfg,
                            fetchImpl: options.fetchImpl || globalThis.fetch,
                            cacheKey,
                            useCache: true,
                            signal: autoAbortController.signal,
                            onAttempt: (attempt) => {
                                log(ctx, {
                                    ...baseLog,
                                    stage: 'llm',
                                    status: 'info',
                                    ruleName: rule.name,
                                    matchedBy,
                                    token,
                                    targetProfile: rule.targetProfile,
                                    message: `调用 LLM（第 ${attempt} 次）…`,
                                });
                            },
                        });
                    }
                    results[localIndex] = {
                        status: 'ready',
                        rule,
                        matchedBy,
                        token,
                        styleText: extractStyleText(block.imgthink, cfg.matchFields).text,
                        decision,
                        prompt: generated.prompt,
                        cached: generated.cached,
                    };
                    summary.ready += 1;
                    log(ctx, {
                        ...baseLog,
                        stage: 'llm',
                        status: 'success',
                        ruleId: rule.id,
                        ruleName: rule.name,
                        matchedBy,
                        token,
                        targetProfile: rule.targetProfile,
                        routeStage: decision.stage,
                        reasonCode: decision.reasonCode,
                        promptPreview: preview(generated.prompt, 140),
                        message: isFullLlm
                            ? (generated.cached
                                ? `全流程 LLM 结果命中缓存，${autoGenerate ? '准备交给本体生图' : '准备写入按钮（自动生图已关闭）'}`
                                : `全流程 LLM 已一步生成提示词（${generated.prompt.length} 字符），${autoGenerate ? '准备交给本体生图' : '准备写入按钮（自动生图已关闭）'}`)
                            : (generated.cached
                                ? `命中提示词缓存，${autoGenerate ? '准备交给本体生图' : '准备写入按钮（自动生图已关闭）'}`
                                : `LLM 改写完成（${generated.prompt.length} 字符），${autoGenerate ? '准备交给本体生图' : '准备写入按钮（自动生图已关闭）'}`),
                    });
                } catch (error) {
                    const errorMessage = String(error?.message || error);
                    if (autoAbortController.signal.aborted || /已取消/.test(errorMessage)) {
                        results[localIndex] = { status: 'cancelled' };
                        summary.cancelled += 1;
                        if (button?.dataset?.sirRewriting === '1') {
                            delete button.dataset.sirRewriting;
                            if (button.textContent === '生成提示词中…') button.textContent = '生成图片';
                        }
                        log(ctx, {
                            ...baseLog,
                            stage: 'llm',
                            status: 'info',
                            message: '会话或消息已变化，已取消该块的自动改写',
                        });
                    } else {
                        results[localIndex] = { status: 'failed', error: errorMessage };
                        summary.failed += 1;
                        disableButton(button, '提示词失败');
                        log(ctx, {
                            ...baseLog,
                            stage: 'llm',
                            status: 'error',
                            message: `提示词生成失败：${errorMessage}`,
                        });
                    }
                }
                summary.results.push(results[localIndex]);
            }
        };
        const workerCount = Math.max(1, Math.min(cfg.concurrency, blocks.length));
        await Promise.all(Array.from({ length: workerCount }, () => worker()));

        const promptMap = new Map();
        for (let i = 0; i < blocks.length; i += 1) {
            const result = results[i];
            if (result?.status === 'ready' && result.prompt) promptMap.set(blocks[i].pendingIndex, result.prompt);
        }
        const isContextCurrent = () => Boolean(
            ctx.chat?.[messageId] === message
            && Number(message.swipe_id ?? 0) === initialSwipeId
            && message.mes === initialMes,
        );
        if (!isContextCurrent()) {
            summary.ok = false;
            summary.cancelled = true;
            summary.error = '会话或消息已变化，已取消本次自动改写';
            log(ctx, { messageId, stage: 'process', status: 'info', message: summary.error });
            return summary;
        }
        if (promptMap.size === 0) {
            summary.ok = false;
            summary.error = summary.cancelled > 0 ? '自动改写已取消' : '没有可用的提示词结果';
            return summary;
        }

        // Persist rewritten prompt into raw chat text BEFORE clicking buttons.
        // This is what lets st-chatu8's native cache/find-image flow recognize the
        // generated image after reloading the chat.
        const replaced = replacePendingPlaceholders(message.mes, promptMap);
        message.mes = replaced.text;
        ctx.chat[messageId].mes = message.mes;
        try {
            if (Array.isArray(message.swipes) && initialSwipeId >= 0 && initialSwipeId < message.swipes.length) {
                message.swipes[initialSwipeId] = message.mes;
            }
        } catch { /* ignore */ }
        for (let i = 0; i < blocks.length; i += 1) {
            const result = results[i];
            if (result?.status !== 'ready') continue;
            saveBlockDecision(message, {
                swipeId: initialSwipeId,
                blockIndex: blocks[i].index,
                imgthink: blocks[i].imgthink,
                prompt: result.prompt,
                decision: result.decision,
                model: resolveTargetModel(ctx?.extensionSettings?.['st-chatu8'], result.rule.targetProfile),
            });
        }
        if (!options.skipSave) {
            try {
                if (typeof ctx.saveChat === 'function') await ctx.saveChat();
                else if (typeof ctx.saveChatConditional === 'function') await ctx.saveChatConditional();
            } catch (error) {
                console.warn('[st-image-router] 保存聊天失败：', error);
            }
        }
        if (autoAbortController.signal.aborted || ctx.chat?.[messageId] !== message || Number(message.swipe_id ?? 0) !== initialSwipeId) {
            summary.ok = false;
            summary.cancelled = true;
            summary.error = '会话或消息已变化，已取消本次自动改写';
            log(ctx, { messageId, stage: 'process', status: 'info', message: summary.error });
            return summary;
        }

        // Update native buttons and click them in order. Interceptor will render
        // each target profile based on the pending route registered here.
        for (let i = 0; i < blocks.length; i += 1) {
            const result = results[i];
            if (result?.status !== 'ready') continue;
            const block = blocks[i];
            const button = buttons[i];
            if (!button || !button.isConnected) {
                summary.failed += 1;
                log(ctx, {
                    messageId,
                    blockIndex: block.index,
                    localIndex: i,
                    stage: 'dispatch',
                    status: 'error',
                    ruleName: result.rule.name,
                    targetProfile: result.rule.targetProfile,
                    message: '图片按钮已不在页面中，无法触发本体生图',
                });
                continue;
            }
            button.dataset.sirManaged = '1';
            prepareNativeButtonForReroute(button, { prompt: result.prompt, ruleId: result.rule.id });
            registerPendingRoute({
                ...fixedPromptRouteFields(result.rule, result.prompt, ctx),
                prompt: result.prompt,
                targetProfile: result.rule.targetProfile,
                model: resolveTargetModel(ctx?.extensionSettings?.['st-chatu8'], result.rule.targetProfile),
                ruleId: result.rule.id,
                ruleName: result.rule.name,
                matchedBy: result.matchedBy,
                token: result.token,
                routeStage: result.decision?.stage || '',
                reasonCode: result.decision?.reasonCode || '',
                messageId,
                blockIndex: block.index,
                chatId,
            });
            if (autoGenerate) {
                try {
                    clickNativeButtonForReroute(button);
                } catch (error) {
                    summary.failed += 1;
                    log(ctx, {
                        messageId,
                        blockIndex: block.index,
                        localIndex: i,
                        stage: 'dispatch',
                        status: 'error',
                        ruleName: result.rule.name,
                        targetProfile: result.rule.targetProfile,
                        message: `触发本体生图按钮失败：${error?.message || error}`,
                    });
                }
                await sleep(40);
            } else {
                // Keep the registered route for the user's first manual click.
                // The capture click guard lets that click reach st-chatu8 once,
                // then clears the marker so later clicks re-route normally.
                button.dataset.sirPreparedRoute = '1';
                summary.awaitingManual = true;
                log(ctx, {
                    messageId,
                    blockIndex: block.index,
                    localIndex: i,
                    stage: 'dispatch',
                    status: 'ready',
                    ruleId: result.rule.id,
                    ruleName: result.rule.name,
                    targetProfile: result.rule.targetProfile,
                    routeStage: result.decision?.stage || '',
                    promptPreview: preview(result.prompt, 140),
                    message: `提示词已写入图片按钮；自动生图已关闭，等待手动点击生图（${result.rule.targetProfile}）`,
                });
            }
        }
        const successCount = summary.ready - summary.failed;
        summary.ok = successCount > 0;
        if (successCount > 0) {
            toast('success', autoGenerate
                ? `imgthink 适配器已改写 ${successCount} 张图的提示词并交给智绘姬生图`
                : `imgthink 适配器已改写 ${successCount} 张图的提示词；自动生图已关闭，请手动点击图片按钮生图`);
        } else {
            toast('error', 'imgthink 适配器没有成功改写任何图片提示词');
        }
        return summary;
    } catch (error) {
        summary.ok = false;
        summary.error = String(error?.message || error);
        log(ctx, {
            messageId,
            stage: 'process',
            status: 'error',
            message: `处理消息失败：${summary.error}`,
        });
        toast('error', `imgthink 适配器：${summary.error}`);
        return summary;
    } finally {
        autoProcessControllers.delete(scopeKey);
        inFlightMessages.delete(scopeKey);
        scheduleRouteRegenSync(180);
    }
}

const ROUTE_REGEN_CLASS = 'sir-route-regen';
const routeRegenBusy = new Set();
const manualRouteControllers = new Map();
let routeRegenSyncTimer = null;
let routeRegenIdleHandle = null;
let routeRegenObserver = null;

function abortManualReroutesForMessage(messageId) {
    const target = Number(messageId);
    if (!Number.isFinite(target)) return;
    for (const entry of manualRouteControllers.values()) {
        if (entry.messageId === target) entry.controller.abort();
    }
}

function abortAllManualReroutes() {
    for (const entry of manualRouteControllers.values()) entry.controller.abort();
}

function getMesIdFromElement(element) {
    try {
        const mesEl = element?.closest?.('.mes');
        const raw = mesEl?.getAttribute?.('mesid') ?? mesEl?.dataset?.mesid;
        const id = Number(raw);
        return Number.isInteger(id) && id >= 0 ? id : -1;
    } catch {
        return -1;
    }
}

function findBlockForNativeButton(blocks, nativeBtn, position) {
    const link = canonicalizePromptForMatch(nativeBtn?.dataset?.link || nativeBtn?.dataset?.imageTag || '');
    if (link) {
        for (const block of blocks) {
            if (block.hasPlaceholder) {
                const token = canonicalizePromptForMatch(block.pendingToken);
                if (link.includes('SIR_IMGTHINK_PENDING') && token && link.includes(token)) return block;
            } else {
                const finalPrompt = canonicalizePromptForMatch(block.originalPrompt);
                if (finalPrompt && (link === finalPrompt || link.includes(finalPrompt))) return block;
            }
        }
    }
    return blocks[position] || null;
}

const ROUTE_REGEN_SPECS = [
    { kind: 'route', label: '路由生图' },
    { kind: 'rewrite', label: '重新改写' },
];
const FALLBACK_NATIVE_BG = { r: 154, g: 108, b: 246 };

function routeRegenTitle(block, kind) {
    if (kind === 'rewrite') {
        return '重新调用 LLM 改写该块的 imgthink 提示词，再按规则路由到目标模型生图（会消耗 LLM 调用）';
    }
    return block.hasPlaceholder
        ? '尚未改写：点击后先按规则调用 LLM 改写，再路由到目标模型生图'
        : '复用已改写的最终提示词，按规则路由到目标模型生图（不调用 LLM；旧提示词不适用当前规则时才会重新改写）';
}

function ensureRouteRegenStyles() {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') return;
    try {
        let style = typeof document.getElementById === 'function' ? document.getElementById('sir-route-regen-style') : null;
        if (!style) {
            style = document.createElement('style');
            style.id = 'sir-route-regen-style';
        }
        const cssText = [
            `button.${ROUTE_REGEN_CLASS}::after{content:attr(data-label);}`,
            '.sir-route-panel{margin:8px 0 0;padding:8px 10px;border:1px solid rgba(128,128,128,.28);border-radius:6px;background:rgba(128,128,128,.08);font-size:12px;line-height:1.6;display:flex;flex-direction:column;gap:6px;color:inherit}',
            '.sir-route-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px}',
            '.sir-route-badge{font-weight:600;opacity:.92}',
            '.sir-route-reason{opacity:.78;flex:1 1 220px;min-width:0;overflow-wrap:anywhere}',
            '.sir-route-select{max-width:260px;font-size:12px;padding:2px 6px;border-radius:4px}',
            '.sir-route-base-btn{font-size:12px;padding:2px 8px;border-radius:4px;cursor:pointer;border:1px solid rgba(128,128,128,.35);background:transparent;color:inherit}',
            '.sir-route-stale{color:#d97706}',
        ].join('\n');
        if (style.textContent !== cssText) style.textContent = cssText;
        const parent = document.head || document.documentElement || document.body;
        if (!style.parentElement && parent && typeof parent.appendChild === 'function') parent.appendChild(style);
    } catch { /* ignore */ }
}

function parseCssRgb(color) {
    const m = String(color || '').match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/i);
    if (!m) return null;
    if (m[4] !== undefined && Number(m[4]) === 0) return null;
    return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]) };
}

/** Invert one RGB channel in every rgb()/rgba() color found in a CSS value (gradients included). */
function invertCssChannel(value, channel) {
    return String(value || '').replace(
        /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(\s*,\s*[\d.]+%?\s*)?\)/gi,
        (match, r, g, b, alpha) => {
            const vals = [Number(r), Number(g), Number(b)];
            const idx = channel === 'g' ? 1 : 0;
            vals[idx] = 255 - vals[idx];
            const a = alpha ? alpha.replace(/^\s*,\s*/, '').trim() : '';
            return a
                ? `rgba(${vals[0]}, ${vals[1]}, ${vals[2]}, ${a})`
                : `rgb(${vals[0]}, ${vals[1]}, ${vals[2]})`;
        },
    );
}

/**
 * Clone the native st-chatu8 "生成图片" button look (padding, radius, font,
 * border, shadow, size) and change ONLY the background color channel + label:
 *   route   (2nd button): native RGB with R inverted
 *   rewrite (3rd button): native RGB with G inverted
 */
function styleCompanionButton(nativeBtn, btn, kind) {
    if (!btn || !btn.style) return;
    const channel = kind === 'rewrite' ? 'g' : 'r';
    const fb = { ...FALLBACK_NATIVE_BG };
    if (channel === 'g') fb.g = 255 - fb.g;
    else fb.r = 255 - fb.r;
    btn.style.margin = '0 5px';
    btn.style.padding = '8px 12px';
    btn.style.borderRadius = '4px';
    btn.style.border = 'none';
    btn.style.backgroundColor = `rgb(${fb.r}, ${fb.g}, ${fb.b})`;
    btn.style.backgroundImage = 'none';
    btn.style.color = '#ffffff';
    btn.style.fontSize = '14px';
    btn.style.fontWeight = 'inherit';
    btn.style.fontFamily = 'inherit';
    btn.style.lineHeight = 'inherit';
    btn.style.cursor = 'pointer';
    btn.style.display = 'inline-flex';
    btn.style.alignItems = 'center';
    btn.style.justifyContent = 'center';
    btn.style.whiteSpace = 'nowrap';
    btn.style.verticalAlign = 'middle';
    btn.style.boxSizing = 'border-box';
    btn.style.opacity = '1';
    try {
        if (typeof getComputedStyle !== 'function' || !nativeBtn) return;
        const cs = getComputedStyle(nativeBtn);
        if (!cs) return;
        for (const prop of [
            'fontSize', 'fontWeight', 'fontFamily', 'lineHeight', 'letterSpacing', 'textTransform', 'textShadow',
            'display', 'alignItems', 'justifyContent', 'height', 'minHeight', 'boxSizing', 'transition', 'whiteSpace',
        ]) {
            if (cs[prop]) btn.style[prop] = cs[prop];
        }
        if (cs.paddingTop && cs.paddingRight && cs.paddingBottom && cs.paddingLeft) {
            btn.style.padding = `${cs.paddingTop} ${cs.paddingRight} ${cs.paddingBottom} ${cs.paddingLeft}`;
        }
        if (cs.borderTopLeftRadius) btn.style.borderRadius = cs.borderTopLeftRadius;
        if (cs.borderStyle && cs.borderStyle !== 'none' && cs.borderWidth) {
            btn.style.border = `${cs.borderWidth} ${cs.borderStyle} ${cs.borderColor}`;
        } else {
            btn.style.border = 'none';
        }
        if (cs.margin) btn.style.margin = cs.margin;
        if (cs.boxShadow && cs.boxShadow !== 'none') btn.style.boxShadow = cs.boxShadow;
        if (cs.color) btn.style.color = cs.color;
        btn.style.cursor = cs.cursor && cs.cursor !== 'default' ? cs.cursor : 'pointer';
        // Background color: recolor native gradient (if any) or solid background.
        const bgImg = String(cs.backgroundImage || '');
        if (bgImg && bgImg !== 'none' && /rgb/i.test(bgImg)) {
            btn.style.backgroundImage = invertCssChannel(bgImg, channel);
            btn.style.backgroundColor = 'transparent';
        } else {
            const solid = parseCssRgb(cs.backgroundColor);
            if (solid) {
                const vals = [solid.r, solid.g, solid.b];
                const idx = channel === 'g' ? 1 : 0;
                vals[idx] = 255 - vals[idx];
                btn.style.backgroundColor = `rgb(${vals[0]}, ${vals[1]}, ${vals[2]})`;
                btn.style.backgroundImage = 'none';
            }
        }
    } catch { /* keep fallback palette */ }
}

/**
 * Host structure for a pending image block is:
 *   <button class="image-tag-button">生成图片</button><span class="st-chatu8-image-span"></span>
 * st-chatu8 finds the associated button via span.previousElementSibling when
 * the image arrives. NEVER insert our buttons between those two nodes, or
 * generated images lose click-preview / long-press editing. Our companions go
 * AFTER the span (or after the button if no span exists yet). Their visible
 * label is drawn with ::after from data-label, so they add no text to the
 * message DOM that st-chatu8 hashes as logical text.
 */
function resolveRouteAnchor(nativeBtn) {
    const next = nativeBtn?.nextElementSibling;
    if (next && next.classList?.contains('st-chatu8-image-span')) return next;
    return nativeBtn;
}

const STAGE_LABELS = {
    override: '硬覆盖',
    base: '基底',
    rule: '规则',
    llm: 'LLM 路由',
    full_llm: '全流程 LLM',
    fallback: '兜底',
    manual: '手动指定',
    error: '无可用规则',
};

function escapeHtmlText(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function getCtxCharacter(ctx) {
    if (ctx?.groupId !== null && ctx?.groupId !== undefined && ctx?.groupId !== '') return null;
    const rawId = ctx?.characterId;
    if (rawId === null || rawId === undefined || rawId === '') return null;
    const id = Number(rawId);
    return Number.isInteger(id) ? (ctx.characters?.[id] ?? null) : null;
}

function bindRoutePanelEvents(panel) {
    if (panel.dataset.sirBound === '1') return;
    panel.dataset.sirBound = '1';
    panel.addEventListener('change', (event) => {
        const target = event.target;
        const select = target?.closest?.('.sir-route-select');
        if (!select) return;
        const ruleId = String(select.value || '').trim();
        if (!ruleId) return;
        const messageId = Number(panel.dataset.sirMessageId);
        const blockIndex = Number(select.dataset.blockIndex);
        const nativeBtn = panel._sirNativeBtns?.get(blockIndex) || null;
        panel.dataset.sirBusy = '1';
        select.disabled = true;
        handleRouteRegenClick(messageId, blockIndex, nativeBtn, null, { targetRuleId: ruleId })
            .catch((error) => console.warn('[st-image-router] 指定规则重画异常：', error))
            .finally(() => {
                delete panel.dataset.sirBusy;
                select.disabled = false;
                select.value = '';
                scheduleRouteRegenSync(140);
            });
    });
    panel.addEventListener('click', async (event) => {
        const target = event.target;
        const btn = target?.closest?.('.sir-route-base-btn');
        if (!btn) return;
        const ctx = getCtx();
        const messageId = Number(panel.dataset.sirMessageId);
        const blockIndex = Number(btn.dataset.blockIndex);
        const ruleId = String(btn.dataset.sirRuleId || '');
        const message = ctx?.chat?.[messageId];
        const block = message ? parseImageBlocks(message.mes).find((entry) => entry.index === blockIndex) : null;
        if (!ctx || !message || !block) return;
        const info = getBlockDecision(message, {
            swipeId: Number(message.swipe_id ?? 0),
            blockIndex,
            imgthink: block.imgthink,
            prompt: block.originalPrompt,
        });
        if (!info || info.stale || info.record.ruleId !== ruleId) {
            toast('warning', '该图的决策已变化，请刷新后再设为角色基底');
            scheduleRouteRegenSync(120);
            return;
        }
        const character = getCtxCharacter(ctx);
        if (!character) {
            toast('warning', '当前没有可绑定的角色卡');
            return;
        }
        writeCharacterBinding(character, ruleId);
        const saved = await persistCharacterBinding(ctx, ctx.characterId);
        if (saved) toast('success', `已将「${info.record.ruleName || ruleId}」设为当前角色的基底规则`);
        else toast('error', '保存角色卡基底失败，请查看控制台日志');
        scheduleRouteRegenSync(100);
    });
}

/**
 * Per-message decision panel placed AFTER .mes_text (never inside it), so the
 * visible badge/select/button text cannot pollute st-chatu8's logical text key.
 */
function syncRoutePanel({ ctx, cfg, mesEl, messageId, message, blocks, blockButtons }) {
    const textEl = mesEl.querySelector('.mes_text');
    // In SillyTavern .mes_text lives inside .mes_block, so the panel inserted
    // after .mes_text is usually NOT a direct child of .mes. Query descendants
    // and require that the panel belongs to this message DOM node.
    let panel = Array.from(mesEl.querySelectorAll?.('.sir-route-panel') || []).find((child) => (
        child.dataset?.sirMessageId === String(messageId) && child.closest?.('.mes') === mesEl
    )) || null;
    const swipeId = Number(message.swipe_id ?? 0);
    const rows = [];
    for (const block of blocks) {
        if (block.hasPlaceholder) continue;
        const info = getBlockDecision(message, {
            swipeId,
            blockIndex: block.index,
            imgthink: block.imgthink,
            prompt: block.originalPrompt,
        });
        if (!info && !blockButtons.has(block.index)) continue;
        rows.push({ block, info });
    }
    if (!rows.length) {
        if (panel) panel.remove();
        return null;
    }
    if (!panel) {
        panel = document.createElement('div');
        panel.className = 'sir-route-panel';
        panel.dataset.sirMessageId = String(messageId);
        bindRoutePanelEvents(panel);
    }
    if (textEl) {
        if (panel.previousElementSibling !== textEl) textEl.insertAdjacentElement('afterend', panel);
    } else if (panel.parentElement !== mesEl) {
        mesEl.appendChild(panel);
    }
    panel._sirNativeBtns = blockButtons;
    const character = getCtxCharacter(ctx);
    const characterBase = readCharacterBinding(character).baseRuleId;
    const usableRules = cfg.rules.filter(ruleIsUsable);
    const signature = hashText(JSON.stringify({
        swipeId,
        characterBase,
        rules: usableRules.map((r) => [r.id, r.name, r.targetProfile]),
        rows: rows.map(({ block, info }) => [
            block.index,
            info?.record?.ruleId || '',
            info?.record?.ruleName || '',
            info?.record?.stage || '',
            info?.record?.reason || '',
            info?.record?.reasonCode || '',
            Boolean(info?.stale),
            info ? info.staleReasons.join(',') : '',
        ]),
    }));
    if (panel.dataset.sirSignature === signature && panel.innerHTML.trim()) {
        if (panel.dataset.sirBusy !== '1') {
            panel.querySelectorAll?.('.sir-route-select').forEach((select) => { select.disabled = false; });
        }
        return panel;
    }
    panel.dataset.sirSignature = signature;
    panel.innerHTML = rows.map(({ block, info }) => {
        const record = info?.record || null;
        const stale = Boolean(info?.stale);
        const rule = record?.ruleId ? findRuleById(cfg, record.ruleId) : null;
        const ruleName = record?.ruleName || rule?.name || '';
        const stageLabel = record ? (STAGE_LABELS[record.stage] || record.stage || '未知阶段') : '';
        let statusNote = '';
        if (!record) statusNote = '历史图片：没有决策记录';
        else if (stale) statusNote = '决策已过期（imgthink 或提示词已改动）';
        else if (!rule || !ruleIsUsable(rule)) statusNote = '该规则当前已不可用';
        const badge = record
            ? `图 ${block.index + 1} · ${escapeHtmlText(ruleName || record.ruleId)} · ${escapeHtmlText(stageLabel)}${rule && rule.id === characterBase ? ' · 角色基底' : ''}`
            : `图 ${block.index + 1} · 历史图片`;
        const reason = record?.reason || record?.reasonCode || '';
        const reasonLine = [statusNote, reason].filter(Boolean).join(' · ');
        const options = usableRules.map((r) => (
            `<option value="${escapeHtmlText(r.id)}">${escapeHtmlText(r.name || r.id)} → ${escapeHtmlText(r.targetProfile)}</option>`
        )).join('');
        const canSetBase = Boolean(record && !stale && rule && ruleIsUsable(rule) && character && rule.id !== characterBase);
        return `<div class="sir-route-row" data-block-index="${block.index}">
          <span class="sir-route-badge">${badge}</span>
          <span class="sir-route-reason${stale ? ' sir-route-stale' : ''}">${escapeHtmlText(reasonLine)}</span>
          <select class="sir-route-select" data-block-index="${block.index}" aria-label="改用其他规则重画">${'<option value="">改用其他规则重画…</option>'}${options}</select>
          ${canSetBase ? `<button type="button" class="sir-route-base-btn" data-block-index="${block.index}" data-sir-rule-id="${escapeHtmlText(rule.id)}">设为角色基底</button>` : ''}
        </div>`;
    }).join('');
    return panel;
}

/**
 * Add two companion buttons after every native st-chatu8 image button group:
 *   route   (R channel inverted)  -> reuse stored final prompt / route
 *   rewrite (G channel inverted)  -> always re-run LLM rewrite, then route
 */
export function syncRouteRegenButtons(ctxOverride = null) {
    if (typeof document === 'undefined') return 0;
    const ctx = ctxOverride || getCtx();
    const root = document.getElementById('chat') || document;
    const cfg = normalizeAdapterSettings(ctx?.extensionSettings?.[SETTINGS_KEY] || {});
    const showDecisionPanel = cfg.showDecisionPanel !== false;
    const allOwn = Array.from(root.querySelectorAll(`button.${ROUTE_REGEN_CLASS}`));
    if (!ctx || !cfg.enabled) {
        allOwn.forEach((btn) => btn.remove());
        root.querySelectorAll('.sir-route-panel').forEach((panel) => panel.remove());
        return 0;
    }
    ensureRouteRegenStyles();
    if (!showDecisionPanel) {
        root.querySelectorAll('.sir-route-panel').forEach((panel) => panel.remove());
    }
    const used = new Set();
    const usedPanels = new Set();
    let created = 0;
    for (const mesEl of root.querySelectorAll('.mes')) {
        const messageId = getMesIdFromElement(mesEl);
        if (messageId < 0) continue;
        const message = ctx.chat?.[messageId];
        if (!message || message.is_user || message.is_system || typeof message.mes !== 'string') continue;
        const blocks = parseImageBlocks(message.mes);
        if (!blocks.length) continue;
        const textEl = mesEl.querySelector('.mes_text') || mesEl;
        const nativeButtons = Array.from(textEl.querySelectorAll('button.image-tag-button'));
        if (!nativeButtons.length) continue;
        const blockButtons = new Map();
        nativeButtons.forEach((nativeBtn, position) => {
            const block = findBlockForNativeButton(blocks, nativeBtn, position);
            if (!block) return;
            blockButtons.set(block.index, nativeBtn);
            const anchor = resolveRouteAnchor(nativeBtn);
            const ownByKind = {};
            for (const spec of ROUTE_REGEN_SPECS) {
                const existing = Array.from(textEl.querySelectorAll(`button.${ROUTE_REGEN_CLASS}`)).find((candidate) => (
                    candidate.dataset.sirKind === spec.kind
                    && candidate.dataset.sirMessageId === String(messageId)
                    && candidate.dataset.sirBlockIndex === String(block.index)
                ));
                let btn = existing || null;
                if (!btn) {
                    btn = document.createElement('button');
                    btn.type = 'button';
                    btn.className = ROUTE_REGEN_CLASS;
                    btn.textContent = '';
                    btn.dataset.sirMessageId = String(messageId);
                    btn.dataset.sirBlockIndex = String(block.index);
                    btn.dataset.sirKind = spec.kind;
                    btn.dataset.sirBaseLabel = spec.label;
                    btn.dataset.label = spec.label;
                    try { btn.setAttribute('aria-label', spec.label); } catch { /* ignore */ }
                    btn.addEventListener('click', (event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        const kind = spec.kind;
                        const clickNative = btn._sirNativeBtn || nativeBtn;
                        handleRouteRegenClick(messageId, block.index, clickNative, btn, { forceLlm: kind === 'rewrite' }).catch((error) => {
                            console.warn('[st-image-router] 手动路由按钮异常：', error);
                        });
                    });
                    created += 1;
                }
                btn._sirNativeBtn = nativeBtn;
                if (btn.dataset.sirBusy !== '1') {
                    if (btn.disabled) btn.disabled = false;
                    if (btn.dataset.label !== spec.label) btn.dataset.label = spec.label;
                    if (btn.dataset.sirBaseLabel !== spec.label) btn.dataset.sirBaseLabel = spec.label;
                }
                const mode = block.hasPlaceholder ? 'pending' : (spec.kind === 'rewrite' ? 'rewrite' : 'reuse');
                if (btn.dataset.sirMode !== mode) btn.dataset.sirMode = mode;
                const title = routeRegenTitle(block, spec.kind);
                if (btn.title !== title) btn.title = title;
                // getComputedStyle() forces a synchronous style/layout flush.
                // Style once per native button instead of on every chat sync.
                if (btn._sirStyledNative !== nativeBtn || btn._sirStyleKind !== spec.kind) {
                    styleCompanionButton(nativeBtn, btn, spec.kind);
                    btn._sirStyledNative = nativeBtn;
                    btn._sirStyleKind = spec.kind;
                }
                ownByKind[spec.kind] = btn;
                used.add(btn);
            }
            const routeBtn = ownByKind.route;
            const rewriteBtn = ownByKind.rewrite;
            if (routeBtn) {
                if (routeBtn.previousElementSibling !== anchor) anchor.insertAdjacentElement('afterend', routeBtn);
            }
            if (rewriteBtn) {
                if (!routeBtn || rewriteBtn.previousElementSibling !== routeBtn) {
                    (routeBtn || anchor).insertAdjacentElement('afterend', rewriteBtn);
                }
            }
        });
        if (showDecisionPanel) {
            const panel = syncRoutePanel({ ctx, cfg, mesEl, messageId, message, blocks, blockButtons });
            if (panel) usedPanels.add(panel);
        }
    }
    for (const own of root.querySelectorAll(`button.${ROUTE_REGEN_CLASS}`)) {
        if (!used.has(own)) own.remove();
    }
    for (const panel of root.querySelectorAll('.sir-route-panel')) {
        if (!showDecisionPanel || !usedPanels.has(panel)) panel.remove();
    }
    return created;
}

function scheduleRouteRegenSync(delay = 140) {
    if (typeof document === 'undefined') return;
    if (routeRegenSyncTimer) clearTimeout(routeRegenSyncTimer);
    if (routeRegenIdleHandle !== null && typeof globalThis.cancelIdleCallback === 'function') {
        globalThis.cancelIdleCallback(routeRegenIdleHandle);
        routeRegenIdleHandle = null;
    }
    routeRegenSyncTimer = setTimeout(() => {
        routeRegenSyncTimer = null;
        const run = () => {
            routeRegenIdleHandle = null;
            try { syncRouteRegenButtons(); } catch (error) { console.warn('[st-image-router] 同步路由生图按钮失败：', error); }
        };
        // Run during idle time when available so generation/progress DOM work
        // and image open/close animations are not blocked by our sync pass.
        if (typeof globalThis.requestIdleCallback === 'function') {
            routeRegenIdleHandle = globalThis.requestIdleCallback(run, { timeout: 700 });
        } else {
            run();
        }
    }, delay);
}

const ROUTE_OWN_UI_SELECTOR = 'button.sir-route-regen, .sir-route-panel, #sir-route-regen-style';
const ROUTE_OBSERVER_RELEVANT_SELECTOR = '.mes, button.image-tag-button';

function nodeMayAffectRouteUi(node) {
    if (!node || node.nodeType !== 1) return false;
    if (node.matches?.(ROUTE_OBSERVER_RELEVANT_SELECTOR)) return true;
    return Boolean(node.querySelector?.(ROUTE_OBSERVER_RELEVANT_SELECTOR));
}

/** Ignore our own DOM writes and image preview / progress mutations that cannot add or remove image buttons. */
function mutationsRequireRouteSync(mutations) {
    for (const mutation of mutations) {
        if (mutation.type !== 'childList') continue;
        const targetEl = mutation.target?.nodeType === 1 ? mutation.target : mutation.target?.parentElement;
        if (targetEl?.closest?.(ROUTE_OWN_UI_SELECTOR)) continue;
        for (const node of mutation.addedNodes || []) {
            if (nodeMayAffectRouteUi(node)) return true;
        }
        for (const node of mutation.removedNodes || []) {
            if (nodeMayAffectRouteUi(node)) return true;
        }
    }
    return false;
}

async function handleRouteRegenClick(messageId, blockIndex, nativeBtn, ownBtn, options = {}) {
    const forceLlm = options.forceLlm === true;
    const targetRuleId = String(options.targetRuleId || '').trim();
    const ctx = getCtx();
    if (!ctx) {
        toast('error', 'SillyTavern 上下文不可用');
        return;
    }
    const cfg = normalizeAdapterSettings(ctx.extensionSettings?.[SETTINGS_KEY] || {});
    if (!cfg.enabled) {
        toast('warning', 'imgthink 适配器未启用');
        return;
    }
    const message = ctx.chat?.[messageId];
    if (!message || typeof message.mes !== 'string') {
        toast('error', '找不到对应消息');
        return;
    }
    const initialSwipeId = Number(message.swipe_id ?? 0);
    const busyKey = `${String(ctx.chatId || '')}:${messageId}:${initialSwipeId}:${blockIndex}`;
    if (routeRegenBusy.has(busyKey)) return;
    const block = parseImageBlocks(message.mes).find((entry) => entry.index === blockIndex);
    if (!block) {
        toast('error', '找不到该生图块，请刷新页面后重试');
        return;
    }

    if (block.hasPlaceholder) {
        if (targetRuleId) {
            toast('info', '该图尚未自动改写，请等待自动处理完成后再改用其他规则');
            return;
        }
        toast('info', cfg.autoGenerate === false
            ? 'imgthink 适配器：该块尚未改写，正在调用 LLM 改写提示词（自动生图已关闭）…'
            : 'imgthink 适配器：该块尚未改写，正在调用 LLM 改写并按规则生图…');
        await processMessage(messageId, { force: true, ctxOverride: ctx });
        scheduleRouteRegenSync();
        return;
    }

    const initialImgthinkHash = hashText(block.imgthink);
    const initialPromptText = String(block.originalPrompt || '');
    const isContextCurrent = () => {
        if (ctx.chat?.[messageId] !== message) return false;
        if (Number(message.swipe_id ?? 0) !== initialSwipeId) return false;
        const currentBlock = parseImageBlocks(message.mes).find((entry) => entry.index === blockIndex);
        return Boolean(
            currentBlock
            && hashText(currentBlock.imgthink) === initialImgthinkHash
            && String(currentBlock.originalPrompt || '') === initialPromptText,
        );
    };

    routeRegenBusy.add(busyKey);
    const abortController = new AbortController();
    manualRouteControllers.set(busyKey, { controller: abortController, messageId: Number(messageId) });
    const baseLabel = ownBtn?.dataset?.sirBaseLabel || ownBtn?.dataset?.label || ownBtn?.textContent || (forceLlm ? '重新改写' : '路由生图');
    const setOwnLabel = (label) => {
        if (!ownBtn) return;
        if (ownBtn.dataset) ownBtn.dataset.label = label;
        if (!ownBtn.dataset || !ownBtn.dataset.sirKind) ownBtn.textContent = label;
    };
    try {
        let rule;
        let decision;
        let fullPrompt = '';
        if (targetRuleId) {
            rule = findRuleById(cfg, targetRuleId);
            if (!rule || !ruleIsUsable(rule)) {
                const errorText = `指定规则不存在、已停用或缺少目标档案 / 提示词规则：${targetRuleId}`;
                toast('error', errorText);
                log(ctx, {
                    messageId,
                    blockIndex,
                    stage: 'manual-route',
                    status: 'error',
                    message: `改用规则失败：${errorText}`,
                });
                return;
            }
            decision = makeManualDecision(rule, {
                ruleSetId: cfg.activeRuleSetId,
                reason: `用户指定规则「${rule.name || rule.id}」重画（跳过自动路由）`,
            });
        } else {
            const baseBinding = resolveEffectiveBase(ctx);
            const routed = await resolveRouteForBlock({
                imgthink: block.imgthink,
                cfg,
                ctx,
                baseRuleId: baseBinding.baseRuleId,
                baseSource: baseBinding.baseSource,
                fetchImpl: globalThis.fetch,
                signal: abortController.signal,
            });
            decision = routed.decision;
            rule = routed.rule;
            fullPrompt = routed.fullPrompt || '';
            if (!routed.ok || !rule) {
                const errorText = `${decision.reason || '当前规则集中没有可用规则'}${explainRouterFailure(decision)}`;
                toast('error', errorText);
                log(ctx, {
                    messageId,
                    blockIndex,
                    stage: 'manual-route',
                    status: 'error',
                    routeStage: decision.stage,
                    reasonCode: decision.reasonCode,
                    router: decision.router,
                    message: `手动路由失败：${errorText}`,
                });
                return;
            }
        }
        if (abortController.signal.aborted) {
            const stale = new Error('聊天内容或滑动位置已变化，已取消本次重画');
            stale.code = 'STALE_CONTEXT';
            throw stale;
        }
        const matchedBy = decision.matchedBy;
        const token = decision.token || '';
        const forceRewrite = forceLlm || Boolean(targetRuleId);
        let prompt = String(block.originalPrompt || '').trim();
        let reused = true;
        const validation = fullPrompt
            ? { ok: false, error: '全流程 LLM 已生成新提示词' }
            : (forceRewrite
                ? { ok: false, error: targetRuleId ? '指定规则重画：要求重新调用 LLM 生成提示词' : '重新改写：要求重新调用 LLM 生成提示词' }
                : checkReusablePrompt(message, {
                    swipeId: initialSwipeId,
                    blockIndex: block.index,
                    imgthink: block.imgthink,
                    prompt,
                    rule,
                }));
        if (!validation.ok) {
            reused = false;
            if (ownBtn) ownBtn.disabled = true;
            if (ownBtn?.dataset) ownBtn.dataset.sirBusy = '1';
            setOwnLabel('改写中…');
            if (fullPrompt) {
                prompt = fullPrompt;
                log(ctx, {
                    messageId,
                    blockIndex: block.index,
                    stage: 'manual-route',
                    status: 'info',
                    ruleName: rule.name,
                    targetProfile: rule.targetProfile,
                    routeStage: decision.stage,
                    reasonCode: decision.reasonCode,
                    message: `全流程 LLM 已一步选模并生成提示词：${rule.name || rule.id}`,
                });
            } else {
                const { profile } = getProfile(ctx, cfg.llm.profile);
                log(ctx, {
                    messageId,
                    blockIndex: block.index,
                    stage: 'manual-route',
                    status: 'info',
                    ruleName: rule.name,
                    targetProfile: rule.targetProfile,
                    routeStage: decision.stage,
                    reasonCode: decision.reasonCode,
                    message: targetRuleId
                        ? `改用规则「${rule.name || rule.id}」重画：开始调用 LLM 重新生成提示词`
                        : (forceLlm
                            ? '重新改写并路由：开始调用 LLM 重新生成提示词'
                            : `手动路由：已存提示词不适用当前规则（${validation.error}），重新调用 LLM 改写`),
                });
                const generated = await generatePromptForRule({
                    rule,
                    imgthink: block.imgthink,
                    profile,
                    settings: cfg,
                    fetchImpl: globalThis.fetch,
                    useCache: false,
                    signal: abortController.signal,
                });
                prompt = generated.prompt;
            }
        }
        if (!isContextCurrent()) {
            const stale = new Error('聊天内容或滑动位置已变化，已取消本次重画');
            stale.code = 'STALE_CONTEXT';
            throw stale;
        }
        const stSettings = ctx.extensionSettings?.['st-chatu8'];
        const model = resolveTargetModel(stSettings, rule.targetProfile);
        if (!model) throw new Error(`目标档案「${rule.targetProfile}」未配置可解析的模型`);
        if (!nativeBtn?.isConnected) throw new Error('对应的本体生图按钮已不在页面中，请刷新后重试');
        if (!reused) {
            const replaced = replaceBlockPrompt(message.mes, block.index, prompt);
            if (replaced.changed) {
                message.mes = replaced.text;
                try {
                    if (Array.isArray(message.swipes) && initialSwipeId >= 0 && initialSwipeId < message.swipes.length) {
                        message.swipes[initialSwipeId] = message.mes;
                    }
                } catch { /* ignore */ }
            }
        }
        saveBlockDecision(message, {
            swipeId: initialSwipeId,
            blockIndex: block.index,
            imgthink: block.imgthink,
            prompt,
            decision,
            model,
        });
        try {
            if (typeof ctx.saveChat === 'function') await ctx.saveChat();
            else if (typeof ctx.saveChatConditional === 'function') await ctx.saveChatConditional();
        } catch (error) {
            console.warn('[st-image-router] 手动路由改写后保存聊天失败：', error);
        }
        registerPendingRoute({
            ...fixedPromptRouteFields(rule, prompt, ctx),
            prompt,
            targetProfile: rule.targetProfile,
            model,
            ruleId: rule.id,
            ruleName: rule.name,
            matchedBy,
            token,
            routeStage: decision.stage,
            reasonCode: decision.reasonCode,
            messageId,
            blockIndex: block.index,
            chatId: String(ctx.chatId || ''),
        });
        prepareNativeButtonForReroute(nativeBtn, { prompt, ruleId: rule.id });
        clickNativeButtonForReroute(nativeBtn);
        const modePrefix = targetRuleId
            ? `改用规则「${rule.name || rule.id}」重画`
            : (forceLlm ? '重新改写并路由' : '手动路由生图');
        const decisionNote = describeDecision(decision);
        log(ctx, {
            messageId,
            blockIndex: block.index,
            stage: 'manual-route',
            status: 'success',
            ruleId: rule.id,
            ruleName: rule.name,
            matchedBy,
            token,
            targetProfile: rule.targetProfile,
            routeStage: decision.stage,
            reasonCode: decision.reasonCode,
            reason: decision.reason,
            evidence: decision.evidence,
            router: decision.router,
            promptPreview: preview(prompt),
            message: reused
                ? `${modePrefix}：复用已改写提示词（未调用 LLM）；${decisionNote}`
                : `${modePrefix}：已重新调用 LLM 生成提示词；${decisionNote}`,
        });
        toast('success', reused
            ? `已复用现有提示词，按「${rule.name}」路由到「${rule.targetProfile}」`
            : `${targetRuleId ? '已改用指定规则改写' : (forceLlm ? '已重新调用 LLM 改写' : '已重新改写')}提示词，按「${rule.name}」路由到「${rule.targetProfile}」`);
    } catch (error) {
        const rawMessageText = String(error?.message || error);
        const stale = error?.code === 'STALE_CONTEXT' || abortController.signal.aborted || /已取消/.test(rawMessageText);
        const messageText = stale ? '聊天内容或滑动位置已变化，已取消本次重画' : rawMessageText;
        log(ctx, {
            messageId,
            blockIndex,
            stage: 'manual-route',
            status: stale ? 'info' : 'error',
            message: stale ? messageText : `手动路由失败：${messageText}`,
        });
        toast(stale ? 'info' : 'error', stale ? messageText : `路由生图失败：${messageText}`);
    } finally {
        routeRegenBusy.delete(busyKey);
        manualRouteControllers.delete(busyKey);
        if (ownBtn) ownBtn.disabled = false;
        if (ownBtn?.dataset) delete ownBtn.dataset.sirBusy;
        setOwnLabel(baseLabel);
    }
}

function scheduleMessage(messageId, delay = 120) {
    const id = Number(messageId);
    if (!Number.isFinite(id)) return;
    if (scheduledTimers.has(id)) clearTimeout(scheduledTimers.get(id));
    scheduledTimers.set(id, setTimeout(() => {
        scheduledTimers.delete(id);
        processMessage(id).catch((error) => console.warn('[st-image-router] 自动处理异常：', error)).finally(() => scheduleRouteRegenSync(220));
    }, delay));
}

function scheduleLatestAssistant(delay = 500) {
    const ctx = getCtx();
    if (!ctx) return;
    const id = findLatestAssistantMessageId(ctx);
    if (id >= 0) scheduleMessage(id, delay);
}

function scanRecentMessages() {
    const ctx = getCtx();
    if (!ctx) return;
    const chat = ctx.chat || [];
    for (let i = Math.max(0, chat.length - 6); i < chat.length; i += 1) {
        if (chat[i]?.is_user || chat[i]?.is_system) continue;
        if (typeof chat[i]?.mes === 'string' && findPendingPlaceholders(chat[i].mes).length > 0) {
            preparePendingPlaceholderTokens(ctx, i);
            scheduleMessage(i, 200);
        }
    }
}

export function installPromptAdapterEngine(win = globalThis) {
    if (booted) return true;
    booted = true;
    const bind = () => {
        const ctx = getCtx();
        if (!ctx) return false;
        if (listenersBound) return true;
        const es = ctx.eventSource;
        const et = ctx.eventTypes || {};
        if (!es || typeof es.on !== 'function') return false;
        listenersBound = true;
        const onMessage = (id) => {
            preparePendingPlaceholderTokens(ctx, id);
            scheduleMessage(id, 160);
            scheduleRouteRegenSync(260);
        };
        es.on(et.MESSAGE_RECEIVED || 'message_received', onMessage);
        es.on(et.CHARACTER_MESSAGE_RENDERED || 'character_message_rendered', onMessage);
        es.on(et.MESSAGE_SWIPED || 'message_swiped', (id) => {
            const targetId = id ?? findLatestAssistantMessageId(ctx);
            abortAutoProcessesForMessage(targetId);
            abortManualReroutesForMessage(targetId);
            preparePendingPlaceholderTokens(ctx, targetId);
            scheduleMessage(targetId, 250);
            scheduleRouteRegenSync(320);
        });
        es.on(et.MESSAGE_EDITED || 'message_edited', (id) => {
            if (id !== null && id !== undefined) abortAutoProcessesForMessage(id);
            if (id !== null && id !== undefined) abortManualReroutesForMessage(id);
            preparePendingPlaceholderTokens(ctx, id);
            scheduleMessage(id, 250);
            scheduleRouteRegenSync(320);
        });
        es.on(et.GENERATION_ENDED || 'generation_ended', () => {
            // In streaming mode SillyTavern emits GENERATION_ENDED right
            // before MESSAGE_RECEIVED; st-chatu8 re-scans placeholders 80ms
            // after this event. Normalize here so its retry sees unique
            // tokens regardless of listener ordering.
            const latestId = findLatestAssistantMessageId(ctx);
            if (latestId >= 0) preparePendingPlaceholderTokens(ctx, latestId);
            scheduleLatestAssistant(450);
            scheduleRouteRegenSync(600);
        });
        es.on(et.CHAT_CHANGED || 'chat_changed', () => {
            abortAllAutoProcesses();
            abortAllManualReroutes();
            setTimeout(() => {
                scanRecentMessages();
                scheduleRouteRegenSync(250);
            }, 900);
        });

        if (!clickGuardBound && typeof document !== 'undefined') {
            clickGuardBound = true;
            document.addEventListener('click', (event) => {
                const target = event.target;
                if (!target || typeof target.closest !== 'function') return;
                const button = target.closest('button.image-tag-button');
                if (!button) return;
                const link = String(button.dataset?.link || '');
                if (link.includes(PENDING_PLACEHOLDER) || link.includes('SIR_IMGTHINK_PENDING') || button.dataset?.sirRewriting === '1') {
                    event.preventDefault();
                    event.stopImmediatePropagation();
                    event.stopPropagation();
                    toast('info', 'imgthink 适配器正在改写提示词，请稍候…');
                    return;
                }
                // Programmatic clicks from the adapter itself must reach st-chatu8
                // with the pending route already registered.
                if (button.dataset?.sirInternalClick === '1') return;
                // Auto-rewrite with 「自动生图」 off already prepared the route and
                // button; let the user's first manual click consume it directly.
                if (button.dataset?.sirPreparedRoute === '1') {
                    delete button.dataset.sirPreparedRoute;
                    return;
                }
                // Direct clicks on the native st-chatu8 button previously bypassed
                // all routing: the host used its active profile + global anima
                // prompt preset (e.g. Qwen model with "masterpiece, best quality,
                // score_7, safe" prefix). Route them through the adapter instead.
                const ctx = getCtx();
                if (!ctx) return;
                const cfg = normalizeAdapterSettings(ctx.extensionSettings?.[SETTINGS_KEY] || {});
                if (!cfg.enabled) return;
                const messageId = getMesIdFromElement(button);
                if (messageId < 0) return;
                const message = ctx.chat?.[messageId];
                if (!message || typeof message.mes !== 'string') return;
                const blocks = parseImageBlocks(message.mes);
                if (!blocks.length) return;
                const mesEl = button.closest?.('.mes');
                const textEl = mesEl?.querySelector?.('.mes_text') || mesEl;
                let position = -1;
                try {
                    const allButtons = textEl?.querySelectorAll ? Array.from(textEl.querySelectorAll('button.image-tag-button')) : [];
                    position = allButtons.indexOf(button);
                } catch { /* ignore */ }
                const block = findBlockForNativeButton(blocks, button, position);
                if (!block) return;
                event.preventDefault();
                event.stopImmediatePropagation();
                event.stopPropagation();
                handleRouteRegenClick(messageId, block.index, button, null, {}).catch((error) => {
                    console.warn('[st-image-router] 原生按钮路由拦截异常：', error);
                });
            }, true);
        }
        if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined' && !routeRegenObserver) {
            const observeRoot = document.getElementById('chat') || document.body;
            if (observeRoot) {
                routeRegenObserver = new MutationObserver((mutations) => {
                    if (mutationsRequireRouteSync(mutations)) scheduleRouteRegenSync(280);
                });
                routeRegenObserver.observe(observeRoot, { childList: true, subtree: true });
            }
        }
        setTimeout(() => {
            scanRecentMessages();
            scheduleRouteRegenSync(80);
        }, 1300);
        console.info('[st-image-router] imgthink 适配器引擎已启动');
        return true;
    };
    if (!bind()) {
        let tries = 0;
        const timer = setInterval(() => {
            if (bind() || ++tries > 40) clearInterval(timer);
        }, 250);
    }
    return true;
}

/** Test a pasted imgthink against current settings (used by the UI rule tester). */
export async function testImgthinkWithLlm({ imgthink, ctxOverride = null, fetchImpl = globalThis.fetch }) {
    const ctx = ctxOverride || getCtx();
    if (!ctx) return { ok: false, error: 'SillyTavern context 不可用' };
    const cfg = normalizeAdapterSettings(ctx.extensionSettings?.[SETTINGS_KEY] || {});
    const style = extractStyleText(imgthink, cfg.matchFields);
    const baseBinding = resolveEffectiveBase(ctx);
    const routed = await resolveRouteForBlock({
        imgthink,
        cfg,
        ctx,
        baseRuleId: baseBinding.baseRuleId,
        baseSource: baseBinding.baseSource,
        fetchImpl,
        useRouterCache: false,
    });
    const decision = routed.decision;
    const parsed = routed.prepared?.parsed || { fields: {}, entries: [], unparsed: [] };
    if (!routed.ok || !routed.rule) {
        return {
            ok: false,
            error: `${decision.reason || '当前规则集中没有可用规则'}${explainRouterFailure(decision)}`,
            style,
            parsed,
            decision,
            matched: null,
        };
    }
    const matched = { rule: routed.rule, decision, matchedBy: decision.matchedBy, token: decision.token, isFallback: Boolean(decision.isFallback) };
    if (routed.fullPrompt) {
        return {
            ok: true,
            style,
            parsed,
            rule: { id: matched.rule.id, name: matched.rule.name, targetProfile: matched.rule.targetProfile },
            decision,
            matchedBy: matched.matchedBy,
            token: matched.token,
            isFallback: Boolean(matched.isFallback),
            router: decision.router,
            prompt: routed.fullPrompt,
            elapsedMs: decision.router.latencyMs || 0,
            attempts: 1,
            finishReason: 'full_llm',
            usedFullLlm: true,
        };
    }
    try {
        const { profile } = getProfile(ctx, cfg.llm.profile);
        const started = Date.now();
        const generated = await generatePromptForRule({
            rule: matched.rule,
            imgthink,
            profile,
            settings: cfg,
            fetchImpl,
            useCache: false,
        });
        return {
            ok: true,
            style,
            parsed,
            rule: { id: matched.rule.id, name: matched.rule.name, targetProfile: matched.rule.targetProfile },
            decision,
            matchedBy: matched.matchedBy,
            token: matched.token,
            isFallback: Boolean(matched.isFallback),
            router: decision.router,
            prompt: generated.prompt,
            elapsedMs: Date.now() - started,
            attempts: generated.attempts,
            finishReason: generated.finishReason,
        };
    } catch (error) {
        return {
            ok: false,
            error: String(error?.message || error),
            style,
            parsed,
            decision,
            rule: matched.rule,
            matchedBy: matched.matchedBy,
            token: matched.token,
        };
    }
}

export const __engineTest__ = {
    getPendingPromptCacheSize,
    clearPromptCache,
    getPendingRoutes,
    getRouterCacheSize,
    clearRouterCache,
    getFullLlmCacheSize,
    clearFullLlmCache,
    handleRouteRegenClick,
    mutationsRequireRouteSync,
};
