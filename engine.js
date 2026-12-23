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
    resolveRuleForStyle,
    buildLlmMessages,
    cleanLlmOutput,
    validateGeneratedPrompt,
    replaceBlockPrompt,
    extractOpenAiContent,
    makeCacheKey,
    replacePendingPlaceholders,
    findPendingPlaceholders,
    ensureUniquePendingTokens,
    normalizeAdapterSettings,
    appendAdapterLog,
    hashText,
} from './adapter.js';
import { registerPendingRoute, getPendingRoutes, canonicalizePromptForMatch } from './interceptor.js';
import { resolveTargetModel } from './workflow.js';

const promptCache = new Map();
const inFlightMessages = new Set();
const attemptedMessages = new Set();
const scheduledTimers = new Map();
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
export async function callChatCompletions({ profile, messages, llmSettings, fetchImpl = globalThis.fetch }) {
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
            throw new Error('LLM API 返回的不是 JSON（请检查网关/模型是否兼容非流式请求）');
        }
        const extracted = extractOpenAiContent(json);
        if (!extracted.content.trim()) {
            throw new Error(`LLM 返回内容为空（finish_reason=${extracted.finishReason || 'unknown'}${extracted.hasReasoning ? `，reasoning=${extracted.reasoningLength}字符` : ''}）`);
        }
        return extracted;
    } finally {
        clearTimeout(timer);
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
}) {
    if (!rule || !String(rule.promptRule || '').trim()) throw new Error('规则缺少生图提示词规则文本');
    if (!profile) throw new Error('缺少 LLM API 配置');
    const cfg = normalizeAdapterSettings(settings || {});
    const key = cacheKey || makeCacheKey({ chatId: '', messageId: '', blockIndex: '', rule, imgthink });
    if (useCache && cfg.cache && cacheKey && promptCache.has(cacheKey)) {
        return { prompt: promptCache.get(cacheKey), cached: true, attempts: 0 };
    }
    const baseMessages = buildLlmMessages({ rule, imgthink });
    let messages = baseMessages;
    let lastError = null;
    const attempts = Math.max(1, (cfg.retries || 0) + 1);
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
        try {
            if (typeof onAttempt === 'function') onAttempt(attempt);
            const result = await callChatCompletions({ profile, messages, llmSettings: cfg.llm, fetchImpl });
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
            if (attempt < attempts) await sleep(500 * attempt);
        }
    }
    throw lastError || new Error('LLM 提示词生成失败');
}

export function clearPromptCache() {
    promptCache.clear();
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

async function waitForMessageAndButtons(messageId, expected, timeoutMs = 20000) {
    const started = Date.now();
    let messageEl = null;
    let buttons = [];
    while (Date.now() - started < timeoutMs) {
        messageEl = getMessageElement(messageId);
        if (messageEl) {
            buttons = getPendingButtons(messageEl);
            if (buttons.length >= expected) return { messageEl, buttons };
        }
        await sleep(120);
    }
    return { messageEl, buttons };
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

/**
 * Process one assistant message. Exposed for tests / manual retry.
 * options: { force?: boolean, ctxOverride?: object, fetchImpl?: function, skipSave?: boolean }
 */
export async function processMessage(messageId, options = {}) {
    const ctx = options.ctxOverride || getCtx();
    if (!ctx) return { ok: false, skipped: 'no-context' };
    const cfg = normalizeAdapterSettings(ctx.extensionSettings?.[SETTINGS_KEY] || {});
    if (!cfg.enabled) return { ok: false, skipped: 'disabled' };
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

    inFlightMessages.add(scopeKey);
    attemptedMessages.add(scopeKey);
    if (attemptedMessages.size > 400) attemptedMessages.clear();
    const summary = { ok: true, messageId, chatId, blocks: blocks.length, ready: 0, unmatched: 0, failed: 0, results: [] };
    try {
        const { messageEl, buttons } = await waitForMessageAndButtons(messageId, blocks.length);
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
                    const style = extractStyleText(block.imgthink, cfg.matchFields);
                    if (!style.text) {
                        results[localIndex] = { status: 'unmatched', reason: 'no-style-fields', style };
                        summary.unmatched += 1;
                        disableButton(button, '未找到风格字段');
                        log(ctx, {
                            ...baseLog,
                            stage: 'match',
                            status: 'unmatched',
                            message: `imgthink 中未找到匹配字段（${cfg.matchFields.join('、') || '整段 imgthink'}）`,
                        });
                        summary.results.push(results[localIndex]);
                        continue;
                    }
                    const matched = resolveRuleForStyle(cfg, style.text);
                    if (!matched) {
                        results[localIndex] = { status: 'unmatched', reason: 'no-rule', styleText: style.text };
                        summary.unmatched += 1;
                        const unmatchedMessage = cfg.unmatched === 'fallback'
                            ? '未命中任何启用规则，且默认规则未选择或无效（请在设置→全局设置里配置默认规则）'
                            : '未命中任何启用规则（可在设置→全局设置里启用默认规则处理）';
                        disableButton(button, '未匹配规则');
                        log(ctx, {
                            ...baseLog,
                            stage: 'match',
                            status: 'unmatched',
                            message: `风格字段「${preview(style.text, 80)}」${unmatchedMessage}`,
                        });
                        summary.results.push(results[localIndex]);
                        continue;
                    }
                    const { rule } = matched;
                    log(ctx, {
                        ...baseLog,
                        stage: 'match',
                        status: 'matched',
                        ruleId: rule.id,
                        ruleName: rule.name,
                        matchedBy: matched.matchedBy,
                        token: matched.token,
                        targetProfile: rule.targetProfile,
                        message: matched.isFallback
                            ? `未命中链接规则，使用默认规则「${rule.name}」改写并路由`
                            : '规则匹配成功，开始调用 LLM 改写提示词',
                    });
                    button.dataset.sirRewriting = '1';
                    button.textContent = '生成提示词中…';
                    const cacheKey = makeCacheKey({
                        chatId,
                        messageId,
                        blockIndex: block.index,
                        rule,
                        imgthink: block.imgthink,
                    });
                    const generated = await generatePromptForRule({
                        rule,
                        imgthink: block.imgthink,
                        profile: profileInfo.profile,
                        settings: cfg,
                        fetchImpl: options.fetchImpl || globalThis.fetch,
                        cacheKey,
                        useCache: true,
                        onAttempt: (attempt) => {
                            log(ctx, {
                                ...baseLog,
                                stage: 'llm',
                                status: 'info',
                                ruleName: rule.name,
                                matchedBy: matched.matchedBy,
                                token: matched.token,
                                targetProfile: rule.targetProfile,
                                message: `调用 LLM（第 ${attempt} 次）…`,
                            });
                        },
                    });
                    results[localIndex] = {
                        status: 'ready',
                        rule,
                        matchedBy: matched.matchedBy,
                        token: matched.token,
                        styleText: style.text,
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
                        matchedBy: matched.matchedBy,
                        token: matched.token,
                        targetProfile: rule.targetProfile,
                        promptPreview: preview(generated.prompt, 140),
                        message: generated.cached ? '命中提示词缓存，准备交给本体生图' : `LLM 改写完成（${generated.prompt.length} 字符），准备交给本体生图`,
                    });
                } catch (error) {
                    results[localIndex] = { status: 'failed', error: String(error?.message || error) };
                    summary.failed += 1;
                    disableButton(button, '提示词失败');
                    log(ctx, {
                        ...baseLog,
                        stage: 'llm',
                        status: 'error',
                        message: `提示词生成失败：${error?.message || error}`,
                    });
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
        if (promptMap.size === 0) {
            summary.ok = false;
            summary.error = '没有可用的提示词结果';
            return summary;
        }

        // Persist rewritten prompt into raw chat text BEFORE clicking buttons.
        // This is what lets st-chatu8's native cache/find-image flow recognize the
        // generated image after reloading the chat.
        const replaced = replacePendingPlaceholders(message.mes, promptMap);
        ctx.chat[messageId].mes = replaced.text;
        if (!options.skipSave) {
            try {
                if (typeof ctx.saveChat === 'function') await ctx.saveChat();
                else if (typeof ctx.saveChatConditional === 'function') await ctx.saveChatConditional();
            } catch (error) {
                console.warn('[st-image-router] 保存聊天失败：', error);
            }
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
            button.disabled = false;
            button.dataset.link = result.prompt;
            button.dataset.imageTag = result.prompt;
            button.dataset.sirManaged = '1';
            button.dataset.sirRule = result.rule.id;
            delete button.dataset.sirRewriting;
            button.textContent = '生成图片';
            registerPendingRoute({
                prompt: result.prompt,
                targetProfile: result.rule.targetProfile,
                model: resolveTargetModel(ctx?.extensionSettings?.['st-chatu8'], result.rule.targetProfile),
                ruleId: result.rule.id,
                ruleName: result.rule.name,
                matchedBy: result.matchedBy,
                token: result.token,
                messageId,
                blockIndex: block.index,
                chatId,
            });
            try {
                button.click();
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
        }
        const successCount = summary.ready - summary.failed;
        summary.ok = successCount > 0;
        toast(successCount > 0 ? 'success' : 'error', successCount > 0
            ? `imgthink 适配器已改写 ${successCount} 张图的提示词并交给智绘姬生图`
            : 'imgthink 适配器没有成功改写任何图片提示词');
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
        inFlightMessages.delete(scopeKey);
        scheduleRouteRegenSync(180);
    }
}

const ROUTE_REGEN_CLASS = 'sir-route-regen';
const routeRegenBusy = new Set();
let routeRegenSyncTimer = null;
let routeRegenObserver = null;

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
        if (typeof document.getElementById === 'function' && document.getElementById('sir-route-regen-style')) return;
        const style = document.createElement('style');
        style.id = 'sir-route-regen-style';
        style.textContent = `button.${ROUTE_REGEN_CLASS}::after{content:attr(data-label);}`;
        const parent = document.head || document.documentElement || document.body;
        if (parent && typeof parent.appendChild === 'function') parent.appendChild(style);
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
    const allOwn = Array.from(root.querySelectorAll(`button.${ROUTE_REGEN_CLASS}`));
    if (!ctx || !cfg.enabled) {
        allOwn.forEach((btn) => btn.remove());
        return 0;
    }
    ensureRouteRegenStyles();
    const used = new Set();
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
        nativeButtons.forEach((nativeBtn, position) => {
            const block = findBlockForNativeButton(blocks, nativeBtn, position);
            if (!block) return;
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
                    btn.disabled = false;
                    btn.dataset.label = spec.label;
                    btn.dataset.sirBaseLabel = spec.label;
                }
                btn.dataset.sirMode = block.hasPlaceholder ? 'pending' : (spec.kind === 'rewrite' ? 'rewrite' : 'reuse');
                btn.title = routeRegenTitle(block, spec.kind);
                styleCompanionButton(nativeBtn, btn, spec.kind);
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
    }
    for (const own of root.querySelectorAll(`button.${ROUTE_REGEN_CLASS}`)) {
        if (!used.has(own)) own.remove();
    }
    return created;
}

function scheduleRouteRegenSync(delay = 140) {
    if (typeof document === 'undefined') return;
    if (routeRegenSyncTimer) clearTimeout(routeRegenSyncTimer);
    routeRegenSyncTimer = setTimeout(() => {
        routeRegenSyncTimer = null;
        try { syncRouteRegenButtons(); } catch (error) { console.warn('[st-image-router] 同步路由生图按钮失败：', error); }
    }, delay);
}

async function handleRouteRegenClick(messageId, blockIndex, nativeBtn, ownBtn, options = {}) {
    const forceLlm = options.forceLlm === true;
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
    const busyKey = `${messageId}:${blockIndex}`;
    if (routeRegenBusy.has(busyKey)) return;
    const message = ctx.chat?.[messageId];
    if (!message || typeof message.mes !== 'string') {
        toast('error', '找不到对应消息');
        return;
    }
    const block = parseImageBlocks(message.mes).find((entry) => entry.index === blockIndex);
    if (!block) {
        toast('error', '找不到该生图块，请刷新页面后重试');
        return;
    }

    if (block.hasPlaceholder) {
        toast('info', 'imgthink 适配器：该块尚未改写，正在调用 LLM 改写并按规则生图…');
        await processMessage(messageId, { force: true, ctxOverride: ctx });
        scheduleRouteRegenSync();
        return;
    }

    const style = extractStyleText(block.imgthink, cfg.matchFields);
    if (!style.text) {
        toast('error', `imgthink 中没有找到匹配字段：${cfg.matchFields.join('、') || '（整段）'}`);
        return;
    }
    const matched = resolveRuleForStyle(cfg, style.text);
    if (!matched) {
        const errorText = cfg.unmatched === 'fallback'
            ? '该图未命中任何启用规则，且默认规则未选择或无效（请在设置→全局设置里选择默认规则）'
            : '该图未命中任何启用规则（可在设置→全局设置里启用「使用默认规则」）';
        toast('error', errorText);
        log(ctx, { messageId, blockIndex, stage: 'manual-route', status: 'error', message: `手动路由：${errorText}` });
        return;
    }
    const rule = matched.rule;
    routeRegenBusy.add(busyKey);
    const baseLabel = ownBtn.dataset?.sirBaseLabel || ownBtn.dataset?.label || ownBtn.textContent || (forceLlm ? '重新改写' : '路由生图');
    const setOwnLabel = (label) => {
        if (ownBtn.dataset) ownBtn.dataset.label = label;
        if (!ownBtn.dataset || !ownBtn.dataset.sirKind) ownBtn.textContent = label;
    };
    try {
        let prompt = String(block.originalPrompt || '').trim();
        let reused = true;
        const validation = forceLlm
            ? { ok: false, error: '重新改写：要求重新调用 LLM 生成提示词' }
            : validateGeneratedPrompt(prompt, rule);
        if (!validation.ok) {
            reused = false;
            ownBtn.disabled = true;
            if (ownBtn.dataset) ownBtn.dataset.sirBusy = '1';
            setOwnLabel('改写中…');
            const { profile } = getProfile(ctx, cfg.llm.profile);
            log(ctx, {
                messageId,
                blockIndex: block.index,
                stage: 'manual-route',
                status: 'info',
                ruleName: rule.name,
                targetProfile: rule.targetProfile,
                message: forceLlm
                    ? '重新改写并路由：开始调用 LLM 重新生成提示词'
                    : `手动路由：已存提示词不适用当前规则（${validation.error}），重新调用 LLM 改写`,
            });
            const generated = await generatePromptForRule({
                rule,
                imgthink: block.imgthink,
                profile,
                settings: cfg,
                fetchImpl: globalThis.fetch,
                useCache: false,
            });
            prompt = generated.prompt;
            const replaced = replaceBlockPrompt(message.mes, block.index, prompt);
            if (replaced.changed) {
                message.mes = replaced.text;
                try {
                    const sid = Number(message.swipe_id ?? 0);
                    if (Array.isArray(message.swipes) && sid >= 0 && sid < message.swipes.length) {
                        message.swipes[sid] = message.mes;
                    }
                } catch { /* ignore */ }
                try {
                    if (typeof ctx.saveChat === 'function') await ctx.saveChat();
                    else if (typeof ctx.saveChatConditional === 'function') await ctx.saveChatConditional();
                } catch (error) {
                    console.warn('[st-image-router] 手动路由改写后保存聊天失败：', error);
                }
            }
        }
        const stSettings = ctx.extensionSettings?.['st-chatu8'];
        const model = resolveTargetModel(stSettings, rule.targetProfile);
        if (!model) throw new Error(`目标档案「${rule.targetProfile}」未配置可解析的模型`);
        if (!nativeBtn?.isConnected) throw new Error('对应的本体生图按钮已不在页面中，请刷新后重试');
        registerPendingRoute({
            prompt,
            targetProfile: rule.targetProfile,
            model,
            ruleId: rule.id,
            ruleName: rule.name,
            matchedBy: matched.matchedBy,
            token: matched.token,
            messageId,
            blockIndex: block.index,
            chatId: String(ctx.chatId || ''),
        });
        nativeBtn.dataset.link = prompt;
        nativeBtn.dataset.imageTag = prompt;
        nativeBtn.dataset.sirRule = rule.id;
        nativeBtn.disabled = false;
        delete nativeBtn.dataset.sirRewriting;
        nativeBtn.click();
        const modePrefix = forceLlm ? '重新改写并路由' : '手动路由生图';
        const fallbackNote = matched.isFallback ? `（未命中，使用默认规则「${rule.name}」）` : '';
        log(ctx, {
            messageId,
            blockIndex: block.index,
            stage: 'manual-route',
            status: 'success',
            ruleId: rule.id,
            ruleName: rule.name,
            matchedBy: matched.matchedBy,
            token: matched.token,
            targetProfile: rule.targetProfile,
            promptPreview: preview(prompt),
            message: reused
                ? `${modePrefix}${fallbackNote}：复用已改写提示词（未调用 LLM），已交给目标档案`
                : `${modePrefix}${fallbackNote}：已重新调用 LLM ${forceLlm ? '生成新的提示词' : '改写'}，已交给目标档案`,
        });
        const via = matched.isFallback ? `默认规则「${rule.name}」` : '规则';
        toast('success', reused
            ? `已复用现有提示词，按${via}路由到「${rule.targetProfile}」`
            : `${forceLlm ? '已重新调用 LLM 改写' : '已重新改写'}提示词，按${via}路由到「${rule.targetProfile}」`);
    } catch (error) {
        const messageText = String(error?.message || error);
        log(ctx, {
            messageId,
            blockIndex: block.index,
            stage: 'manual-route',
            status: 'error',
            ruleName: rule.name,
            targetProfile: rule.targetProfile,
            message: `手动路由失败：${messageText}`,
        });
        toast('error', `路由生图失败：${messageText}`);
    } finally {
        routeRegenBusy.delete(busyKey);
        ownBtn.disabled = false;
        if (ownBtn.dataset) delete ownBtn.dataset.sirBusy;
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
            preparePendingPlaceholderTokens(ctx, targetId);
            scheduleMessage(targetId, 250);
            scheduleRouteRegenSync(320);
        });
        es.on(et.MESSAGE_EDITED || 'message_edited', (id) => {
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
        es.on(et.CHAT_CHANGED || 'chat_changed', () => setTimeout(() => {
            scanRecentMessages();
            scheduleRouteRegenSync(250);
        }, 900));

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
                }
            }, true);
        }
        if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined' && !routeRegenObserver) {
            const observeRoot = document.getElementById('chat') || document.body;
            if (observeRoot) {
                routeRegenObserver = new MutationObserver(() => scheduleRouteRegenSync(180));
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
    if (!style.text) {
        return { ok: false, error: `imgthink 中没有找到匹配字段：${cfg.matchFields.join('、') || '（整段）'}`, style };
    }
    const matched = resolveRuleForStyle(cfg, style.text);
    if (!matched) {
        const error = cfg.unmatched === 'fallback'
            ? `风格字段「${preview(style.text, 80)}」没有命中任何启用规则，且默认规则未选择或无效`
            : `风格字段「${preview(style.text, 80)}」没有命中任何启用规则`;
        return { ok: false, error, style, matched: null };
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
            rule: { id: matched.rule.id, name: matched.rule.name, targetProfile: matched.rule.targetProfile },
            matchedBy: matched.matchedBy,
            token: matched.token,
            isFallback: Boolean(matched.isFallback),
            prompt: generated.prompt,
            elapsedMs: Date.now() - started,
            attempts: generated.attempts,
            finishReason: generated.finishReason,
        };
    } catch (error) {
        return { ok: false, error: String(error?.message || error), style, rule: matched.rule, matchedBy: matched.matchedBy, token: matched.token };
    }
}

export const __engineTest__ = {
    getPendingPromptCacheSize,
    clearPromptCache,
    getPendingRoutes,
};
