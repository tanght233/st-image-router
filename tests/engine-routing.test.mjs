import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeAdapterSettings, normalizeRule, parseImageBlocks, saveBlockDecision, makeCacheKey } from '../adapter.js';
import { makeManualDecision } from '../router.js';
import { ROUTED_PROMPT_INFO_MAP_KEY } from '../interceptor.js';
import {
    resolveRouteForBlock,
    processMessage,
    testImgthinkWithLlm,
    clearRouterCache,
    getRouterCacheSize,
    clearPromptCache,
    generatePromptForRule,
    installPromptAdapterEngine,
    syncRouteRegenButtons,
    __engineTest__,
} from '../engine.js';
import { makeFixture } from './fixtures.js';

const ROUTER_PROMPT = 'rewrite router test';
const BASE_RULES = [
    {
        id: 'qwen', name: 'Qwen', enabled: true, priority: 100,
        capabilityCard: '常规写实、中文海报排版；不擅长硬核 R18。',
        match: { fields: ['画风判断'], anyOf: ['写实', '摄影', '海报'] },
        override: { when: { fieldsNonEmpty: ['画面文字'] }, reason: '画面含文字排版' },
        baseReject: { when: { fields: ['服装', '动作'], anyOf: ['硬核', '露骨', 'R18'] }, reason: '基底不适合硬核 R18' },
        fixedPositive: 'cinematic, best quality', fixedPositiveEnd: 'sharp focus',
        fixedNegative: 'deformed, lowres', useHostNegative: false,
        targetProfile: 'qwen', promptRule: 'rewrite qwen',
    },
    {
        id: 'krea', name: 'Krea2', enabled: true, priority: 120,
        capabilityCard: '硬核写实 R18；不擅长中文排版。',
        match: { fields: ['画风判断', '服装', '动作'], allOf: [['写实', '真人', '摄影'], ['硬核', '露骨', 'R18']], exclude: ['二次元'] },
        override: {
            when: { fields: ['画风判断', '服装', '动作'], allOf: [['写实', '真人', '摄影'], ['硬核', '露骨', 'R18']], exclude: ['二次元'] },
            reason: '硬核写实 R18',
        },
        fixedPositive: 'photoreal', fixedPositiveEnd: 'film grain',
        fixedNegative: 'deformed', useHostNegative: false,
        targetProfile: 'krea2', promptRule: 'rewrite krea',
    },
    {
        id: 'anima', name: 'Anima', enabled: true, priority: 80,
        capabilityCard: '日系赛璐璐动漫。',
        match: { fields: ['画风判断'], anyOf: ['二次元', '动漫', '赛璐璐'] },
        targetProfile: 'anima', promptRule: 'rewrite anima',
    },
];

function makeCfg(overrides = {}) {
    return normalizeAdapterSettings({
        version: 3,
        enabled: true,
        routingMode: 'hybrid',
        fallbackRuleId: 'qwen',
        matchFields: ['画风判断', '画风锁'],
        cache: false,
        routerLlm: { profile: '快速路由', maxTokens: 96, temperature: 0, timeoutMs: 4000 },
        llm: { profile: '默认', maxTokens: 4096, temperature: 0.4, timeoutMs: 120000 },
        rules: BASE_RULES,
        ...overrides,
    });
}

function makeCtx(cfg, { characterBase = '', chat = [] } = {}) {
    const st = makeFixture().st;
    st.llm_profiles = {
        '默认': { api_url: 'http://llm.test/v1', model: 'writer-model', api_key: 'test-key' },
        '快速路由': { api_url: 'http://llm.test/v1', model: 'router-model', api_key: 'test-key', reasoning_effort: 'high' },
    };
    return {
        extensionSettings: {
            'st-image-router': cfg,
            'st-chatu8': st,
        },
        chat,
        chatId: 'chat-1',
        chatMetadata: {},
        characters: [{ name: 'Aria', data: { extensions: { 'st-image-router': { baseRuleId: characterBase } } } }],
        characterId: 0,
        saveChat: async () => {},
        saveSettingsDebounced: () => {},
        updateMessageBlock: () => {},
        messageFormatting: () => '',
    };
}

function llmHttp(content) {
    return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content }, finish_reason: 'stop' }] }),
        text: async () => '',
    };
}

function makeFetch(responder) {
    const calls = [];
    const fetchImpl = async (url, options = {}) => {
        const body = JSON.parse(options.body || '{}');
        const record = { url, body, calls };
        calls.push(record);
        const reply = await responder(body, calls.length - 1, record);
        if (reply && reply.__http) return reply.__http;
        if (reply && typeof reply === 'object' && 'content' in reply) return llmHttp(reply.content);
        return llmHttp(reply);
    };
    fetchImpl.calls = calls;
    return fetchImpl;
}

function rawTwoBlocks() {
    return [
        '<image><imgthink>\n画风判断: 写实摄影\n画面文字: 无\n</imgthink>\nimage###old prompt A###\n</image>',
        '<image><imgthink>\n画风判断: 日系赛璐璐\n</imgthink>\nimage###old prompt B###\n</image>',
    ].join('\n\n');
}

test.beforeEach(() => {
    clearRouterCache();
    clearPromptCache();
});

test('hybrid active base returns at stage 2 with zero Router fetch calls', async () => {
    const cfg = makeCfg();
    const ctx = makeCtx(cfg, { characterBase: 'qwen' });
    const fetchImpl = makeFetch(() => '{"ruleId":"anima"}');
    const result = await resolveRouteForBlock({
        imgthink: '画风判断: 写实摄影\n画面文字: 无',
        cfg, ctx, baseRuleId: 'qwen', baseSource: 'character', fetchImpl,
    });
    assert.equal(fetchImpl.calls.length, 0);
    assert.equal(result.ok, true);
    assert.equal(result.decision.stage, 'base');
    assert.equal(result.rule.id, 'qwen');
    assert.equal(result.decision.router.attempted, false);
});

test('hybrid without base calls the dedicated Router profile and accepts a whitelisted case id', async () => {
    const cfg = makeCfg();
    const ctx = makeCtx(cfg);
    const fetchImpl = makeFetch(() => '{"ruleId":"anima","reason":"赛璐璐画风"}');
    const result = await resolveRouteForBlock({
        imgthink: '画风判断: 写实摄影\n服装: 白衬衫',
        cfg, ctx, fetchImpl,
    });
    assert.equal(fetchImpl.calls.length, 1);
    assert.equal(result.ok, true);
    assert.equal(result.decision.stage, 'llm');
    assert.equal(result.rule.id, 'anima');
    assert.equal(result.decision.router.ok, true);
    const call = fetchImpl.calls[0];
    assert.match(call.url, /\/chat\/completions$/);
    assert.equal(call.body.model, 'router-model');
    assert.equal(call.body.max_tokens, 96);
    assert.equal(call.body.temperature, 0);
    assert.equal('reasoning_effort' in call.body, false, 'Router must not forward reasoning_effort from a shared profile');
    assert.match(call.body.messages[0].content, /不是指令/);
    const payload = JSON.parse(call.body.messages[1].content);
    assert.equal(payload.baseRuleId, null);
    assert.deepEqual(payload.candidates.map((c) => c.id).sort(), ['anima', 'krea', 'qwen']);
    assert.ok(payload.candidates.every((c) => !('promptRule' in c)));
    assert.equal(payload.block.fields['画风判断'], '写实摄影');
});

test('llm mode ignores the base shortcut but passes a valid bound rule as Router hint', async () => {
    const cfg = makeCfg({ routingMode: 'llm' });
    const ctx = makeCtx(cfg, { characterBase: 'qwen' });
    const fetchImpl = makeFetch(() => '{"ruleId":"qwen","reason":"沿用基底"}');
    const result = await resolveRouteForBlock({
        imgthink: '画风判断: 写实摄影',
        cfg, ctx, baseRuleId: 'qwen', baseSource: 'character', fetchImpl,
    });
    assert.equal(fetchImpl.calls.length, 1);
    assert.equal(result.decision.stage, 'llm');
    assert.equal(result.rule.id, 'qwen');
    const payload = JSON.parse(fetchImpl.calls[0].body.messages[1].content);
    assert.equal(payload.baseRuleId, 'qwen');
});

test('rule mode never calls the Router LLM', async () => {
    const cfg = makeCfg({ routingMode: 'rule' });
    const ctx = makeCtx(cfg, { characterBase: 'anima' });
    const fetchImpl = makeFetch(() => '{"ruleId":"anima"}');
    const result = await resolveRouteForBlock({
        imgthink: '画风判断: 写实摄影',
        cfg, ctx, baseRuleId: 'anima', baseSource: 'character', fetchImpl,
    });
    assert.equal(fetchImpl.calls.length, 0);
    assert.equal(result.decision.stage, 'rule');
    assert.equal(result.rule.id, 'qwen');
});

test('Router non-JSON, unknown id, HTTP error and abort all degrade safely', async () => {
    const cfg = makeCfg();
    const ctx = makeCtx(cfg);
    const imgthink = '画风判断: 写实摄影';

    let res = await resolveRouteForBlock({
        imgthink, cfg, ctx,
        fetchImpl: makeFetch(() => '这不是 JSON'),
    });
    assert.equal(res.decision.stage, 'rule');
    assert.equal(res.rule.id, 'qwen');
    assert.equal(res.decision.router.errorCode, 'router.nonJson');

    res = await resolveRouteForBlock({
        imgthink, cfg, ctx,
        fetchImpl: makeFetch(() => '{"ruleId":"not-a-rule"}'),
    });
    assert.equal(res.decision.stage, 'rule');
    assert.equal(res.rule.id, 'qwen');
    assert.equal(res.decision.router.errorCode, 'router.unknownRuleId');

    res = await resolveRouteForBlock({
        imgthink, cfg, ctx,
        fetchImpl: makeFetch(() => ({ __http: { ok: false, status: 500, text: async () => '{"error":"boom"}', json: async () => ({}) } })),
    });
    assert.equal(res.decision.stage, 'rule');
    assert.equal(res.decision.router.errorCode, 'router.httpError');

    res = await resolveRouteForBlock({
        imgthink, cfg, ctx,
        fetchImpl: makeFetch(() => { throw new Error('aborted'); }),
    });
    assert.equal(res.decision.stage, 'rule');
    assert.equal(res.decision.router.errorCode, 'router.timeout');
});

test('Router results are cached by fields/cards/base/profile and mark cached decisions', async () => {
    const cfg = makeCfg();
    const ctx = makeCtx(cfg);
    const imgthink = '画风判断: 水彩植物';
    const fetchImpl = makeFetch(() => '{"ruleId":"qwen","reason":"兜底默认"}');
    const first = await resolveRouteForBlock({ imgthink, cfg, ctx, fetchImpl });
    assert.equal(first.decision.stage, 'llm');
    assert.equal(first.decision.router.cached, false);
    const second = await resolveRouteForBlock({ imgthink, cfg, ctx, fetchImpl });
    assert.equal(second.decision.stage, 'llm');
    assert.equal(second.decision.router.cached, true);
    assert.equal(fetchImpl.calls.length, 1);
    assert.equal(getRouterCacheSize(), 1);
});

test('baseReject excludes the rejected base from Router candidates and from re-selection', async () => {
    const cfg = makeCfg({
        rules: BASE_RULES.map((rule) => (rule.id === 'krea' ? { ...rule, override: null, match: {} } : rule)),
    });
    const ctx = makeCtx(cfg);
    const fetchImpl = makeFetch(() => '{"ruleId":"qwen","reason":"错误地选回基底"}');
    const result = await resolveRouteForBlock({
        imgthink: '画风判断: 写实摄影\n服装: 硬核露骨\n动作: R18',
        cfg, ctx, baseRuleId: 'qwen', baseSource: 'character', fetchImpl,
    });
    assert.equal(fetchImpl.calls.length, 1);
    const payload = JSON.parse(fetchImpl.calls[0].body.messages[1].content);
    assert.equal(payload.baseRuleId, null);
    assert.equal(payload.candidates.some((c) => c.id === 'qwen'), false);
    assert.equal(result.decision.router.errorCode, 'router.excludedRuleId');
    assert.equal(result.decision.stage, 'fallback');
    assert.equal(result.decision.reasonCode, 'fallback.forcedAfterReject');
    assert.equal(result.rule.id, 'qwen');
});

test('testImgthinkWithLlm routes with Router then rewrites with that rule promptRule (two separate calls)', async () => {
    const cfg = makeCfg();
    const ctx = makeCtx(cfg);
    const fetchImpl = makeFetch((body, index) => {
        if (index === 0) return '{"ruleId":"anima","reason":"日系赛璐璐"}';
        return 'Anime cel shaded portrait of a test character, detailed line art.';
    });
    const result = await testImgthinkWithLlm({ imgthink: '画风判断: 写实摄影\n服装: 白衬衫', ctxOverride: ctx, fetchImpl });
    assert.equal(result.ok, true);
    assert.equal(result.decision.stage, 'llm');
    assert.equal(result.rule.id, 'anima');
    assert.match(result.prompt, /Anime cel shaded/);
    assert.equal(fetchImpl.calls.length, 2);
    assert.equal(fetchImpl.calls[0].body.model, 'router-model');
    assert.equal(fetchImpl.calls[1].body.model, 'writer-model');
    assert.equal(fetchImpl.calls[1].body.messages[0].content, 'rewrite anima');
    assert.match(fetchImpl.calls[1].body.messages[1].content, /<imgthink>/);
});

test('manual target-rule reroute rewrites only the chosen block, persists decision and avoids Router', async () => {
    const cfg = makeCfg();
    const raw = rawTwoBlocks();
    const message = { mes: raw, swipes: [raw], swipe_id: 0, extra: {} };
    const ctx = makeCtx(cfg, { chat: [message] });
    let saveCount = 0;
    ctx.saveChat = async () => { saveCount += 1; };
    let clicked = 0;
    let internalClickFlag = null;
    const nativeBtn = {
        isConnected: true,
        disabled: true,
        dataset: {
            change: 'old prompt B',
            video: 'old video prompt',
            activeMode: 'video',
            requestId: 'req-manual-1',
            videoPrompt: 'old video template',
            retouchPrompt: 'old retouch template',
        },
        click: () => { clicked += 1; internalClickFlag = nativeBtn.dataset.sirInternalClick; },
    };
    const originalFetch = globalThis.fetch;
    const originalST = globalThis.SillyTavern;
    const fetchImpl = makeFetch(() => 'Krea narrative prompt for the targeted second block.');
    globalThis.fetch = fetchImpl;
    globalThis.SillyTavern = { getContext: () => ctx };
    try {
        await __engineTest__.handleRouteRegenClick(0, 1, nativeBtn, null, { targetRuleId: 'krea' });
        assert.equal(fetchImpl.calls.length, 1, 'only the Rewriter is called; Router is skipped for manual target');
        assert.equal(fetchImpl.calls[0].body.model, 'writer-model');
        assert.equal(fetchImpl.calls[0].body.messages[0].content, 'rewrite krea');
        assert.equal(fetchImpl.calls[0].body.max_tokens, 4096);
        const blocks = parseImageBlocks(message.mes);
        assert.equal(blocks[0].originalPrompt, 'old prompt A', 'untouched block keeps its prompt byte-for-byte');
        assert.equal(blocks[1].originalPrompt, 'Krea narrative prompt for the targeted second block.');
        assert.match(message.mes, /画风判断: 写实摄影/);
        assert.match(message.mes, /画风判断: 日系赛璐璐/);
        assert.equal(message.swipes[0], message.mes);
        assert.equal(saveCount, 1);
        assert.equal(clicked, 1);
        assert.equal(internalClickFlag, '1', 'programmatic native click is marked internal so the capture interceptor lets it through');
        assert.equal('sirInternalClick' in nativeBtn.dataset, false, 'internal click marker is cleaned up after click');
        assert.equal(nativeBtn.dataset.sirRule, 'krea');
        assert.equal(nativeBtn.dataset.link, 'Krea narrative prompt for the targeted second block.');
        assert.equal(nativeBtn.dataset.imageTag, 'Krea narrative prompt for the targeted second block.');
        assert.equal('change' in nativeBtn.dataset, false, 'stale host dataset.change must be cleared so the new prompt is sent');
        assert.equal('video' in nativeBtn.dataset, false);
        assert.equal('activeMode' in nativeBtn.dataset, false);
        assert.equal('videoPrompt' in nativeBtn.dataset, false);
        assert.equal('retouchPrompt' in nativeBtn.dataset, false);
        assert.equal(nativeBtn.dataset.requestId, 'req-manual-1', 'requestId is kept so the existing span receives the new image');
        const pendingManual = __engineTest__.getPendingRoutes().at(-1);
        assert.equal(pendingManual.ruleId, 'krea');
        assert.equal(pendingManual.fixedPositive, 'photoreal');
        assert.equal(pendingManual.fixedPositiveEnd, 'film grain');
        assert.equal(pendingManual.fixedNegative, 'deformed');
        assert.equal(pendingManual.useHostNegative, false);
        const record = message.extra.stImageRouter.blocks['0:1'];
        assert.equal(record.stage, 'manual');
        assert.equal(record.ruleId, 'krea');
        assert.equal(record.reasonCode, 'manual.selectedRule');
        assert.equal(record.router.attempted, false);
        assert.equal(record.model, 'krea-profile-fixture.safetensors');
        assert.equal(record.imgthinkHash.length > 0, true);
        assert.equal(record.promptHash.length > 0, true);
        assert.equal(message.extra.stImageRouter.blocks['0:0'], undefined);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.SillyTavern = originalST;
    }
});

test('manual reroute aborts when the swipe or content changes while Rewriter is pending', async () => {
    const cfg = makeCfg();
    const raw = rawTwoBlocks();
    const message = { mes: raw, swipes: [raw, 'another swipe'], swipe_id: 0, extra: {} };
    const ctx = makeCtx(cfg, { chat: [message] });
    let saveCount = 0;
    ctx.saveChat = async () => { saveCount += 1; };
    let clicked = 0;
    const nativeBtn = { isConnected: true, disabled: true, dataset: {}, click: () => { clicked += 1; } };
    const originalFetch = globalThis.fetch;
    const originalST = globalThis.SillyTavern;
    const fetchImpl = makeFetch(() => {
        message.swipe_id = 1;
        return 'New prompt that must not be applied after swipe change.';
    });
    globalThis.fetch = fetchImpl;
    globalThis.SillyTavern = { getContext: () => ctx };
    try {
        await __engineTest__.handleRouteRegenClick(0, 1, nativeBtn, null, { targetRuleId: 'krea' });
        assert.equal(fetchImpl.calls.length, 1);
        assert.equal(message.mes, raw, 'stale result never mutates message.mes');
        assert.equal(clicked, 0, 'stale result never triggers native generation');
        assert.equal(saveCount, 0);
        assert.equal(message.extra?.stImageRouter?.blocks?.['0:1'], undefined);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.SillyTavern = originalST;
    }
});

test('routing to Anima rewrites an old Qwen natural-language prompt instead of reusing it', async () => {
    const cfg = makeCfg({ routingMode: 'rule' });
    const oldPrompt = 'A serene anime girl in a white dress stands under moonlight, soft cel shading and gentle rim light.';
    const raw = `<image><imgthink>\n画风判断: 日系赛璐璐\n</imgthink>\nimage###${oldPrompt}###\n</image>`;
    const message = { mes: raw, swipes: [raw], swipe_id: 0, extra: {} };
    const ctx = makeCtx(cfg, { chat: [message] });
    const block = parseImageBlocks(message.mes)[0];
    const qwenRule = cfg.rules.find((rule) => rule.id === 'qwen');
    // The block's current prompt was rewritten for Qwen earlier. Its text is
    // valid English, so a generic format check would wrongly treat it as
    // reusable after the user enables and routes to Anima.
    saveBlockDecision(message, {
        swipeId: 0,
        blockIndex: 0,
        imgthink: block.imgthink,
        prompt: oldPrompt,
        decision: makeManualDecision(qwenRule, { ruleSetId: cfg.activeRuleSetId }),
        model: 'qwen-fixture.safetensors',
    });
    let clicked = 0;
    const nativeBtn = { isConnected: true, disabled: true, dataset: {}, click: () => { clicked += 1; } };
    const originalFetch = globalThis.fetch;
    const originalST = globalThis.SillyTavern;
    const tagPrompt = 'masterpiece, best quality, 1girl, solo, white dress, moonlight, cel shading, soft lighting';
    const fetchImpl = makeFetch(() => tagPrompt);
    globalThis.fetch = fetchImpl;
    globalThis.SillyTavern = { getContext: () => ctx };
    try {
        await __engineTest__.handleRouteRegenClick(0, 0, nativeBtn, null, {});
        assert.equal(fetchImpl.calls.length, 1, 'old Qwen prompt must not be reused for Anima');
        assert.equal(fetchImpl.calls[0].body.messages[0].content, 'rewrite anima');
        assert.equal(parseImageBlocks(message.mes)[0].originalPrompt, tagPrompt);
        assert.equal(clicked, 1);
        assert.equal(__engineTest__.getPendingRoutes().at(-1).ruleId, 'anima');
        const record = message.extra.stImageRouter.blocks['0:0'];
        assert.equal(record.ruleId, 'anima');
        assert.equal(typeof record.rulePromptHash, 'string');
        assert.equal(record.rulePromptHash.length > 0, true);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.SillyTavern = originalST;
    }
});

test('same-rule prompt is reused, but editing that rule promptRule invalidates the reuse', async () => {
    const cfg = makeCfg({ routingMode: 'rule' });
    const tagPrompt = 'masterpiece, best quality, 1girl, solo, white dress, moonlight, cel shading, soft lighting';
    const raw = `<image><imgthink>\n画风判断: 日系赛璐璐\n</imgthink>\nimage###${tagPrompt}###\n</image>`;
    const message = { mes: raw, swipes: [raw], swipe_id: 0, extra: {} };
    const ctx = makeCtx(cfg, { chat: [message] });
    const block = parseImageBlocks(message.mes)[0];
    const animaRule = cfg.rules.find((rule) => rule.id === 'anima');
    saveBlockDecision(message, {
        swipeId: 0,
        blockIndex: 0,
        imgthink: block.imgthink,
        prompt: tagPrompt,
        decision: makeManualDecision(animaRule, { ruleSetId: cfg.activeRuleSetId }),
        model: 'anima-fixture-base.safetensors',
    });
    let clicked = 0;
    const nativeBtn = { isConnected: true, disabled: true, dataset: {}, click: () => { clicked += 1; } };
    const originalFetch = globalThis.fetch;
    const originalST = globalThis.SillyTavern;
    const regenerated = ['1girl, solo, white dress, moonlight, cel shading', '1girl, solo, pink hair, night sky, tag prompt v2'];
    const fetchImpl = makeFetch((body, index) => regenerated[index]);
    globalThis.fetch = fetchImpl;
    globalThis.SillyTavern = { getContext: () => ctx };
    try {
        await __engineTest__.handleRouteRegenClick(0, 0, nativeBtn, null, {});
        assert.equal(fetchImpl.calls.length, 0, 'same rule + same promptRule reuses the stored tag prompt');
        assert.equal(parseImageBlocks(message.mes)[0].originalPrompt, tagPrompt);
        assert.equal(clicked, 1);
        assert.equal(__engineTest__.getPendingRoutes().at(-1).ruleId, 'anima');

        // Records written before rulePromptHash existed cannot prove which
        // promptRule text produced the stored prompt -> rewrite once.
        delete message.extra.stImageRouter.blocks['0:0'].rulePromptHash;
        await __engineTest__.handleRouteRegenClick(0, 0, nativeBtn, null, {});
        assert.equal(fetchImpl.calls.length, 1, 'legacy decision record without rulePromptHash must be rewritten');
        assert.equal(parseImageBlocks(message.mes)[0].originalPrompt, regenerated[0]);
        assert.equal(typeof message.extra.stImageRouter.blocks['0:0'].rulePromptHash, 'string');

        // Editing the rule's promptRule text must also invalidate reuse.
        ctx.extensionSettings['st-image-router'].rules.find((rule) => rule.id === 'anima').promptRule = 'rewrite anima v2';
        await __engineTest__.handleRouteRegenClick(0, 0, nativeBtn, null, {});
        assert.equal(fetchImpl.calls.length, 2, 'editing the rule promptRule must force a fresh rewrite');
        assert.equal(fetchImpl.calls[1].body.messages[0].content, 'rewrite anima v2');
        assert.equal(parseImageBlocks(message.mes)[0].originalPrompt, regenerated[1]);
        assert.equal(clicked, 3);
        assert.equal(__engineTest__.getPendingRoutes().at(-1).ruleId, 'anima');
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.SillyTavern = originalST;
    }
});

test('zh rule rejects English Rewriter output, retries and accepts Chinese output', async () => {
    const zhRule = normalizeRule({
        id: 'zh', name: 'QWEN IMG 2.1中文', enabled: true, priority: 100, targetProfile: 'qwen',
        match: { fields: ['画风判断'], anyOf: ['写实', '摄影'] },
        promptRule: '只输出一段单行纯中文画面描述',
        outputLanguage: 'zh',
    });
    const cfg = makeCfg({ routingMode: 'rule', fallbackRuleId: 'zh', rules: [zhRule] });
    const raw = `<image><imgthink>\n画风判断: 写实摄影\n</imgthink>\nimage###old english prompt for this block###\n</image>`;
    const message = { mes: raw, swipes: [raw], swipe_id: 0, extra: {} };
    const ctx = makeCtx(cfg, { chat: [message] });
    let clicked = 0;
    const nativeBtn = { isConnected: true, disabled: true, dataset: {}, click: () => { clicked += 1; } };
    const english = 'Cinematic realistic photography, medium shot, cold rainy night lighting, a young woman on a muddy mountain path.';
    const chinese = '写实摄影风格，中景，冷灰蓝色雨夜光线，一位年轻女子穿着浅紫色衣物站在泥泞山路上，黑发被雨打湿贴在脸颊。';
    const fetchImpl = makeFetch((body, index) => (index === 0 ? english : chinese));
    const originalFetch = globalThis.fetch;
    const originalST = globalThis.SillyTavern;
    globalThis.fetch = fetchImpl;
    globalThis.SillyTavern = { getContext: () => ctx };
    try {
        await __engineTest__.handleRouteRegenClick(0, 0, nativeBtn, null, {});
        assert.equal(fetchImpl.calls.length, 2, 'English output must be rejected once and retried');
        assert.match(JSON.stringify(fetchImpl.calls[1].body.messages), /要求输出中文提示词/);
        assert.equal(parseImageBlocks(message.mes)[0].originalPrompt, chinese);
        assert.equal(message.extra.stImageRouter.blocks['0:0'].ruleId, 'zh');
        assert.equal(clicked, 1);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.SillyTavern = originalST;
    }
});

test('prompt cache hits are revalidated against the current rule language policy', async () => {
    const baseRule = normalizeRule({
        id: 'zh-cache', name: '中文缓存规则', targetProfile: 'qwen',
        promptRule: '按规则写生图提示词',
        outputLanguage: 'auto',
    });
    const zhRule = normalizeRule({ ...baseRule, outputLanguage: 'zh' });
    const cfg = makeCfg({ cache: true, retries: 1 });
    const profile = { api_url: 'http://llm.test/v1', model: 'writer-model', api_key: 'test-key' };
    const english = 'Cinematic realistic photography, medium shot, cold rainy night lighting, a young woman standing on a muddy mountain path.';
    const chinese = '写实摄影风格，中景，冷灰蓝色雨夜光线，一位年轻女子穿着浅紫色衣物站在泥泞山路上，黑发被雨打湿贴在脸颊。';
    const fetchImpl = makeFetch((body, index) => (index === 0 ? english : chinese));
    const cacheKey = makeCacheKey({ chatId: 'c', messageId: 1, blockIndex: 0, rule: baseRule, imgthink: '画风判断: 写实摄影' });

    const first = await generatePromptForRule({
        rule: baseRule, imgthink: '画风判断: 写实摄影', profile, settings: cfg, fetchImpl, cacheKey, useCache: true,
    });
    assert.equal(first.cached, false);
    assert.equal(first.prompt, english);
    assert.equal(fetchImpl.calls.length, 1);

    // Same rule id/promptRule/imgthink, only the policy changed. The key
    // changes in real flows; even if a stale entry is reached, a cache hit
    // must validate against the current rule before being returned.
    const staleKey = 'fixed-policy-cache-key';
    const seedFetch = makeFetch(() => english);
    const seeded = await generatePromptForRule({
        rule: baseRule, imgthink: '画风判断: 写实摄影', profile, settings: cfg, fetchImpl: seedFetch, cacheKey: staleKey, useCache: true,
    });
    assert.equal(seeded.cached, false);
    assert.equal(seedFetch.calls.length, 1);
    const refreshed = await generatePromptForRule({
        rule: zhRule, imgthink: '画风判断: 写实摄影', profile, settings: cfg, fetchImpl: makeFetch(() => chinese), cacheKey: staleKey, useCache: true,
    });
    assert.equal(refreshed.cached, false, 'invalid cached prompt is deleted and regenerated');
    assert.equal(refreshed.prompt, chinese);
    let callsAfterRefresh = 0;
    const cachedAgain = await generatePromptForRule({
        rule: zhRule, imgthink: '画风判断: 写实摄影', profile, settings: cfg,
        fetchImpl: makeFetch(() => { callsAfterRefresh += 1; return chinese; }), cacheKey: staleKey, useCache: true,
    });
    assert.equal(cachedAgain.cached, true);
    assert.equal(cachedAgain.prompt, chinese);
    assert.equal(callsAfterRefresh, 0);
});

test('old English prompt stored under a zh rule is not reused on reroute', async () => {
    const zhRule = normalizeRule({
        id: 'qwen', name: 'QWEN IMG 2.1中文', enabled: true, priority: 100, targetProfile: 'qwen',
        match: { fields: ['画风判断'], anyOf: ['写实', '摄影'] },
        promptRule: '按规则写生图提示词', outputLanguage: 'zh',
    });
    const cfg = makeCfg({ routingMode: 'rule', fallbackRuleId: 'qwen', rules: [zhRule] });
    const oldPrompt = 'Cinematic realistic photography, medium shot, cold rainy night lighting, a young woman standing on a muddy mountain path.';
    const raw = `<image><imgthink>\n画风判断: 写实摄影\n</imgthink>\nimage###${oldPrompt}###\n</image>`;
    const message = { mes: raw, swipes: [raw], swipe_id: 0, extra: {} };
    const ctx = makeCtx(cfg, { chat: [message] });
    const block = parseImageBlocks(message.mes)[0];
    saveBlockDecision(message, {
        swipeId: 0, blockIndex: 0, imgthink: block.imgthink, prompt: oldPrompt,
        decision: makeManualDecision(zhRule, { ruleSetId: cfg.activeRuleSetId }),
        model: 'qwen-fixture.safetensors',
    });
    const chinese = '写实摄影风格，中景，冷灰蓝色雨夜光线，一位年轻女子穿着浅紫色衣物站在泥泞山路上，黑发被雨打湿贴在脸颊。';
    const fetchImpl = makeFetch(() => chinese);
    let clicked = 0;
    const nativeBtn = { isConnected: true, disabled: true, dataset: {}, click: () => { clicked += 1; } };
    const originalFetch = globalThis.fetch;
    const originalST = globalThis.SillyTavern;
    globalThis.fetch = fetchImpl;
    globalThis.SillyTavern = { getContext: () => ctx };
    try {
        await __engineTest__.handleRouteRegenClick(0, 0, nativeBtn, null, {});
        assert.equal(fetchImpl.calls.length, 1, 'old English prompt under zh rule must be rewritten');
        assert.equal(parseImageBlocks(message.mes)[0].originalPrompt, chinese);
        assert.equal(clicked, 1);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.SillyTavern = originalST;
    }
});

function installFakeDom(messageId) {
    const previousDocument = globalThis.document;
    const previousCss = globalThis.CSS;
    let clickCount = 0;
    const clicks = [];
    const button = {
        dataset: {
            link: 'image###__SIR_IMGTHINK_PENDING__###',
            change: 'stale host change prompt',
            video: 'stale video prompt',
            activeMode: 'video',
            requestId: 'req-auto-0',
        },
        disabled: false,
        isConnected: true,
        textContent: '生成图片',
        click() {
            clickCount += 1;
            clicks.push({ ...button.dataset });
        },
    };
    const messageEl = {
        querySelectorAll(selector) {
            return String(selector).includes('button.image-tag-button') ? [button] : [];
        },
    };
    globalThis.document = {
        querySelector(selector) {
            return String(selector).includes(`mesid="${messageId}"`) ? messageEl : null;
        },
        querySelectorAll() { return []; },
        getElementById() { return null; },
        addEventListener() {},
        dispatchEvent() {},
    };
    globalThis.CSS = { escape: (value) => String(value) };
    const restore = () => {
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
        if (previousCss === undefined) delete globalThis.CSS;
        else globalThis.CSS = previousCss;
    };
    return {
        button,
        get clickCount() { return clickCount; },
        get lastClick() { return clicks.at(-1) || null; },
        restore,
    };
}

test('processMessage auto flow: active base skips Router, rewrites, stores decision and clicks native button', async () => {
    const cfg = makeCfg();
    const raw = '<image><imgthink>\n画风判断: 写实摄影\n服装: 白衬衫\n</imgthink>\nimage###__SIR_IMGTHINK_PENDING__###\n</image>';
    const message = { mes: raw, swipes: [raw], swipe_id: 0, extra: {} };
    const ctx = makeCtx(cfg, { characterBase: 'qwen', chat: [message] });
    let saved = 0;
    ctx.saveChat = async () => { saved += 1; };
    const fetchImpl = makeFetch(() => 'A realistic cinematic photo of a woman in a white shirt, soft studio light.');
    const dom = installFakeDom(0);
    try {
        const summary = await processMessage(0, { ctxOverride: ctx, fetchImpl });
        assert.equal(summary.ok, true);
        assert.equal(summary.ready, 1);
        assert.equal(fetchImpl.calls.length, 1, 'base route must not call Router');
        assert.equal(fetchImpl.calls[0].body.model, 'writer-model');
        assert.equal(fetchImpl.calls[0].body.messages[0].content, 'rewrite qwen');
        assert.equal(dom.clickCount, 1);
        assert.equal(dom.button.dataset.sirRule, 'qwen');
        assert.match(dom.lastClick.link, /^A realistic cinematic photo/);
        assert.equal(dom.lastClick.link, dom.button.dataset.link);
        assert.equal('change' in dom.lastClick, false, 'auto reroute click must not carry a stale dataset.change');
        assert.equal('video' in dom.lastClick, false);
        assert.equal('activeMode' in dom.lastClick, false);
        assert.equal(dom.lastClick.requestId, 'req-auto-0');
        assert.equal(dom.lastClick.sirInternalClick, '1');
        assert.equal('sirInternalClick' in dom.button.dataset, false);
        assert.equal(dom.button.textContent, '生成图片');
        assert.equal(saved >= 1, true);
        const record = message.extra.stImageRouter.blocks['0:0'];
        assert.equal(record.stage, 'base');
        assert.equal(record.ruleId, 'qwen');
        assert.equal(record.reasonCode, 'base.preferred');
        assert.equal(record.model.endsWith('fixture_qwen.safetensors'), true);
        assert.equal(record.router.attempted, false);
        assert.equal(message.mes.includes('__SIR_IMGTHINK_PENDING__'), false);
        assert.equal(message.swipes[0], message.mes, 'automatic rewrite must sync swipes[swipe_id]');
        assert.match(message.mes, /image###A realistic cinematic photo/);
        const pending = __engineTest__.getPendingRoutes().at(-1);
        assert.equal(pending.ruleId, 'qwen');
        assert.equal(pending.targetProfile, 'qwen');
        assert.equal(pending.routeStage, 'base');
        assert.equal(pending.fixedPositive, 'cinematic, best quality');
        assert.equal(pending.fixedPositiveEnd, 'sharp focus');
        assert.equal(pending.fixedNegative, 'deformed, lowres');
        assert.equal(pending.useHostNegative, false);
        const infoMap = globalThis[ROUTED_PROMPT_INFO_MAP_KEY] || {};
        const infoEntry = Object.values(infoMap).find((info) => info.ruleId === 'qwen' && String(info.prompt || '').includes('A realistic cinematic photo'));
        assert.ok(infoEntry, 'rich prompt info should be registered for the host genParams patch');
        assert.equal(infoEntry.model, pending.model);
        assert.equal(infoEntry.prompt, 'cinematic, best quality, A realistic cinematic photo of a woman in a white shirt, soft studio light., sharp focus');
        assert.equal(infoEntry.negative, 'deformed, lowres');
        assert.equal(infoEntry.ruleName, 'Qwen');
        assert.equal(infoEntry.targetProfile, 'qwen');
    } finally {
        dom.restore();
    }
});

test('processMessage auto flow: no base calls Router then Rewriter and degrades/records LLM stage', async () => {
    const cfg = makeCfg();
    const raw = '<image><imgthink>\n画风判断: 写实摄影\n服装: 白衬衫\n</imgthink>\nimage###__SIR_IMGTHINK_PENDING__###\n</image>';
    const message = { mes: raw, swipes: [raw], swipe_id: 0, extra: {} };
    const ctx = makeCtx(cfg, { chat: [message] });
    ctx.saveChat = async () => {};
    const fetchImpl = makeFetch((body, index) => {
        if (index === 0) return '{"ruleId":"krea","reason":"写实摄影质感更合适"}';
        return 'Krea style photorealistic portrait of a woman in a white shirt, soft cinematic lighting.';
    });
    const dom = installFakeDom(0);
    try {
        const summary = await processMessage(0, { ctxOverride: ctx, fetchImpl, force: true });
        assert.equal(summary.ok, true);
        assert.equal(fetchImpl.calls.length, 2);
        assert.equal(fetchImpl.calls[0].body.model, 'router-model');
        assert.equal(fetchImpl.calls[1].body.model, 'writer-model');
        assert.equal(fetchImpl.calls[1].body.messages[0].content, 'rewrite krea');
        assert.equal(dom.clickCount, 1);
        assert.equal(dom.button.dataset.sirRule, 'krea');
        const record = message.extra.stImageRouter.blocks['0:0'];
        assert.equal(message.swipes[0], message.mes, 'automatic rewrite must sync swipes[swipe_id]');
        assert.equal(record.stage, 'llm');
        assert.equal(record.ruleId, 'krea');
        assert.equal(record.router.ok, true);
        assert.equal(record.router.attempted, true);
        assert.equal(__engineTest__.getPendingRoutes().at(-1).targetProfile, 'krea2');
    } finally {
        dom.restore();
    }
});

test('processMessage with autoGenerate=false rewrites and prepares the native route without clicking generate', async () => {
    const cfg = makeCfg({ autoGenerate: false });
    const raw = '<image><imgthink>\n画风判断: 写实摄影\n服装: 白衬衫\n</imgthink>\nimage###__SIR_IMGTHINK_PENDING__###\n</image>';
    const message = { mes: raw, swipes: [raw], swipe_id: 0, extra: {} };
    const ctx = makeCtx(cfg, { characterBase: 'qwen', chat: [message] });
    let saved = 0;
    ctx.saveChat = async () => { saved += 1; };
    const fetchImpl = makeFetch(() => 'A realistic cinematic photo of a woman in a white shirt, soft studio light.');
    const dom = installFakeDom(0);
    try {
        const summary = await processMessage(0, { ctxOverride: ctx, fetchImpl, force: true });
        assert.equal(summary.ok, true);
        assert.equal(summary.ready, 1);
        assert.equal(summary.autoGenerate, false);
        assert.equal(summary.awaitingManual, true);
        assert.equal(fetchImpl.calls.length, 1, 'prompt rewriting still runs once');
        assert.equal(fetchImpl.calls[0].body.model, 'writer-model');
        assert.equal(dom.clickCount, 0, 'autoGenerate=false must never auto-click the native ComfyUI button');
        assert.equal(dom.button.dataset.sirPreparedRoute, '1', 'first manual click uses the already-registered route');
        assert.equal(dom.button.dataset.sirRule, 'qwen');
        assert.equal(dom.button.dataset.link, 'A realistic cinematic photo of a woman in a white shirt, soft studio light.');
        assert.equal(dom.button.dataset.imageTag, dom.button.dataset.link);
        assert.equal('change' in dom.button.dataset, false);
        assert.equal('video' in dom.button.dataset, false);
        assert.equal('activeMode' in dom.button.dataset, false);
        assert.equal(dom.button.textContent, '生成图片');
        assert.equal(saved >= 1, true);
        assert.equal(message.mes.includes('__SIR_IMGTHINK_PENDING__'), false, 'placeholder is replaced so manual click sees the rewritten prompt');
        assert.match(message.mes, /image###A realistic cinematic photo/);
        assert.equal(message.swipes[0], message.mes);
        const record = message.extra.stImageRouter.blocks['0:0'];
        assert.equal(record.stage, 'base');
        assert.equal(record.ruleId, 'qwen');
        const pending = __engineTest__.getPendingRoutes().at(-1);
        assert.equal(pending.ruleId, 'qwen');
        assert.equal(pending.targetProfile, 'qwen');
        assert.equal(pending.prompt, dom.button.dataset.link);
        assert.equal(pending.fixedPositive, 'cinematic, best quality');
        const logs = ctx.extensionSettings['st-image-router'].logs || [];
        assert.ok(logs.some((entry) => entry.stage === 'dispatch' && entry.status === 'ready' && /等待手动点击生图/.test(entry.message || '')));
    } finally {
        dom.restore();
    }
});

test('processMessage auto flow discards results when swipe/content changes while LLM is pending', async () => {
    const cfg = makeCfg();
    const raw = '<image><imgthink>\n画风判断: 写实摄影\n服装: 白衬衫\n</imgthink>\nimage###__SIR_IMGTHINK_PENDING__###\n</image>';
    const message = { mes: raw, swipes: [raw, 'swipe one content'], swipe_id: 0, extra: {} };
    const ctx = makeCtx(cfg, { characterBase: 'qwen', chat: [message] });
    let saved = 0;
    ctx.saveChat = async () => { saved += 1; };
    const fetchImpl = makeFetch(() => {
        // Simulate the user switching swipe while Rewriter is pending.
        message.swipe_id = 1;
        message.mes = 'swipe one content';
        return 'A realistic cinematic photo that must not be applied to the old or new swipe.';
    });
    const dom = installFakeDom(0);
    try {
        const summary = await processMessage(0, { ctxOverride: ctx, fetchImpl, force: true });
        assert.equal(summary.ok, false);
        assert.equal(summary.cancelled, true);
        assert.equal(fetchImpl.calls.length, 1);
        assert.equal(message.mes, 'swipe one content', 'new swipe content stays untouched');
        assert.equal(message.swipes[0], raw, 'old swipe keeps its original pending text');
        assert.equal(message.swipes[1], 'swipe one content');
        assert.equal(dom.clickCount, 0);
        assert.equal(saved, 0);
        assert.equal(message.extra?.stImageRouter?.blocks?.['0:0'], undefined);
        assert.equal(message.extra?.stImageRouter?.blocks?.['1:0'], undefined);
    } finally {
        dom.restore();
    }
});

test('external AbortSignal cancels an in-flight Router request and degrades with router.cancelled', async () => {
    const cfg = makeCfg({ routingMode: 'llm' });
    const ctx = makeCtx(cfg);
    const controller = new AbortController();
    let observedSignal = null;
    const fetchImpl = (url, options = {}) => {
        observedSignal = options.signal;
        return new Promise((resolve, reject) => {
            options.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
    };
    const pending = resolveRouteForBlock({
        imgthink: '画风判断: 写实摄影',
        cfg, ctx, fetchImpl, signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(observedSignal?.aborted, false);
    controller.abort();
    const result = await pending;
    assert.equal(observedSignal.aborted, true);
    assert.equal(result.decision.router.attempted, true);
    assert.equal(result.decision.router.ok, false);
    assert.equal(result.decision.router.errorCode, 'router.cancelled');
    assert.equal(result.decision.stage, 'rule');
    assert.equal(result.rule.id, 'qwen');
});

test('llm_full mode calls the Rewriter model once with candidate promptRules and accepts {ruleId, prompt}', async () => {
    const cfg = makeCfg({ routingMode: 'llm_full' });
    const ctx = makeCtx(cfg, { characterBase: 'anima' });
    const fetchImpl = makeFetch(() => JSON.stringify({
        ruleId: 'anima',
        reason: '赛璐璐标签更合适',
        prompt: 'Anime style portrait, cel shaded, test character, detailed line art.',
    }));
    const result = await resolveRouteForBlock({
        imgthink: '画风判断: 写实摄影\n服装: 白衬衫',
        cfg, ctx, baseRuleId: 'anima', baseSource: 'character', fetchImpl,
    });
    assert.equal(fetchImpl.calls.length, 1, 'one call handles both routing and rewriting');
    const call = fetchImpl.calls[0];
    assert.equal(call.body.model, 'writer-model');
    assert.equal(call.body.max_tokens, 4096);
    const payload = JSON.parse(call.body.messages[1].content);
    assert.equal(payload.candidates.find((c) => c.id === 'qwen').promptRule, 'rewrite qwen');
    assert.equal(payload.candidates.some((c) => c.id === 'krea'), true);
    assert.match(call.body.messages[0].content, /只输出一个 JSON 对象/);
    assert.equal(result.ok, true);
    assert.equal(result.decision.stage, 'full_llm');
    assert.equal(result.decision.matchedBy, 'full_llm');
    assert.equal(result.rule.id, 'anima');
    assert.match(result.fullPrompt, /Anime style portrait/);
    assert.equal(result.decision.router.attempted, true);
    assert.equal(result.decision.router.ok, true);
    assert.equal(result.prepared.baseInfo.status, 'skippedByMode');
});

test('llm_full invalid prompt or non-JSON degrades to the rule engine and returns no fullPrompt', async () => {
    const rules = BASE_RULES.map((rule) => (rule.id === 'krea' ? { ...rule, promptRule: '只输出英文提示词', outputLanguage: 'en' } : rule));
    const cfg = makeCfg({ routingMode: 'llm_full', rules });
    const ctx = makeCtx(cfg);
    let fetchImpl = makeFetch(() => JSON.stringify({ ruleId: 'krea', reason: '选它', prompt: '写实画面，中文提示词' }));
    let result = await resolveRouteForBlock({ imgthink: '画风判断: 写实摄影', cfg, ctx, fetchImpl });
    assert.equal(fetchImpl.calls.length, 1);
    assert.equal(result.decision.stage, 'rule');
    assert.equal(result.decision.ruleId, 'qwen');
    assert.equal(result.decision.router.errorCode, 'full.invalidPrompt');
    assert.equal(result.fullPrompt, '');
    assert.match(result.decision.reason, /全流程 LLM 失败/);

    fetchImpl = makeFetch(() => '不是 JSON');
    result = await resolveRouteForBlock({ imgthink: '画风判断: 写实摄影', cfg, ctx, fetchImpl });
    assert.equal(result.decision.stage, 'rule');
    assert.equal(result.decision.ruleId, 'qwen');
    assert.equal(result.decision.router.errorCode, 'router.nonJson');
    assert.equal(result.fullPrompt, '');
});

test('llm_full results are cached including prompts and invalidate when a promptRule changes', async () => {
    const cfg = makeCfg({ routingMode: 'llm_full' });
    const ctx = makeCtx(cfg);
    const fetchImpl = makeFetch(() => JSON.stringify({
        ruleId: 'qwen', reason: '写实', prompt: 'A realistic cinematic photo of a woman in a white shirt, soft light.',
    }));
    const imgthink = '画风判断: 写实摄影';
    const first = await resolveRouteForBlock({ imgthink, cfg, ctx, fetchImpl });
    const second = await resolveRouteForBlock({ imgthink, cfg, ctx, fetchImpl });
    assert.equal(first.decision.stage, 'full_llm');
    assert.equal(second.decision.stage, 'full_llm');
    assert.equal(second.decision.router.cached, true);
    assert.equal(second.fullPrompt, first.fullPrompt);
    assert.equal(fetchImpl.calls.length, 1);

    const changedCfg = makeCfg({
        routingMode: 'llm_full',
        rules: BASE_RULES.map((rule) => (rule.id === 'qwen' ? { ...rule, promptRule: 'rewrite qwen changed' } : rule)),
    });
    await resolveRouteForBlock({ imgthink, cfg: changedCfg, ctx, fetchImpl });
    assert.equal(fetchImpl.calls.length, 2, 'promptRule change must invalidate full LLM cache');

    const zhPrompt = '写实摄影风格，中景，冷灰蓝色雨夜光线，一位年轻女子穿着浅紫色衣物站在泥泞山路上，黑发被雨打湿贴在脸颊。';
    const zhCfg = makeCfg({
        routingMode: 'llm_full',
        rules: BASE_RULES.map((rule) => (rule.id === 'qwen' ? { ...rule, outputLanguage: 'zh' } : rule)),
    });
    const zhFetch = makeFetch(() => JSON.stringify({ ruleId: 'qwen', reason: '写实', prompt: zhPrompt }));
    const zhFirst = await resolveRouteForBlock({ imgthink, cfg: zhCfg, ctx, fetchImpl: zhFetch });
    assert.equal(zhFirst.decision.stage, 'full_llm');
    assert.equal(zhFirst.fullPrompt, zhPrompt);
    assert.equal(zhFetch.calls.length, 1, 'outputLanguage change must invalidate full LLM cache');
    const zhSecond = await resolveRouteForBlock({ imgthink, cfg: zhCfg, ctx, fetchImpl: zhFetch });
    assert.equal(zhSecond.decision.router.cached, true);
    assert.equal(zhFetch.calls.length, 1);
});

test('processMessage llm_full auto flow makes one LLM call, stores full_llm decision and clicks native button', async () => {
    const cfg = makeCfg({ routingMode: 'llm_full' });
    const raw = '<image><imgthink>\n画风判断: 写实摄影\n服装: 白衬衫\n</imgthink>\nimage###__SIR_IMGTHINK_PENDING__###\n</image>';
    const message = { mes: raw, swipes: [raw], swipe_id: 0, extra: {} };
    const ctx = makeCtx(cfg, { chat: [message] });
    let saved = 0;
    ctx.saveChat = async () => { saved += 1; };
    const fetchImpl = makeFetch(() => JSON.stringify({
        ruleId: 'anima', reason: '赛璐璐', prompt: 'Anime cel shaded portrait of a test character, detailed line art.',
    }));
    const dom = installFakeDom(0);
    try {
        const summary = await processMessage(0, { ctxOverride: ctx, fetchImpl, force: true });
        assert.equal(summary.ok, true);
        assert.equal(summary.ready, 1);
        assert.equal(fetchImpl.calls.length, 1, 'full mode must not make a second Rewriter call');
        assert.equal(fetchImpl.calls[0].body.model, 'writer-model');
        assert.equal(fetchImpl.calls[0].body.max_tokens, 4096);
        assert.equal(dom.clickCount, 1);
        assert.equal(dom.button.dataset.sirRule, 'anima');
        assert.equal(saved >= 1, true);
        assert.equal(message.swipes[0], message.mes);
        const record = message.extra.stImageRouter.blocks['0:0'];
        assert.equal(record.stage, 'full_llm');
        assert.equal(record.ruleId, 'anima');
        assert.equal(record.router.ok, true);
        assert.match(message.mes, /Anime cel shaded portrait/);
    } finally {
        dom.restore();
    }
});

test('testImgthinkWithLlm llm_full uses one call and reports usedFullLlm without a second Rewriter call', async () => {
    const cfg = makeCfg({ routingMode: 'llm_full' });
    const ctx = makeCtx(cfg);
    const fetchImpl = makeFetch(() => JSON.stringify({
        ruleId: 'anima', reason: '日系赛璐璐', prompt: 'Anime cel shaded portrait of a test character, detailed line art.',
    }));
    const result = await testImgthinkWithLlm({ imgthink: '画风判断: 写实摄影', ctxOverride: ctx, fetchImpl });
    assert.equal(result.ok, true);
    assert.equal(result.decision.stage, 'full_llm');
    assert.equal(result.usedFullLlm, true);
    assert.equal(fetchImpl.calls.length, 1);
    assert.match(result.prompt, /Anime cel shaded portrait/);
});

test('syncRouteRegenButtons removes existing decision panels when showDecisionPanel=false', () => {
    const removed = [];
    const alive = new Set();
    const panels = [0, 1].map((id) => {
        const panel = { id, remove() { removed.push(id); alive.delete(panel); } };
        alive.add(panel);
        return panel;
    });
    const root = {
        querySelectorAll(selector) {
            if (selector === '.sir-route-panel') return [...alive];
            return [];
        },
    };
    const style = { id: '', textContent: '', parentElement: null };
    const head = { appendChild(node) { node.parentElement = head; } };
    const fakeDoc = {
        getElementById(id) {
            if (id === 'chat') return root;
            if (id === 'sir-route-regen-style') return style;
            return null;
        },
        createElement(tag) { return { tagName: String(tag).toUpperCase(), style: {}, dataset: {}, appendChild() {} }; },
        head,
        documentElement: head,
        body: head,
    };
    const previousDocument = globalThis.document;
    globalThis.document = fakeDoc;
    try {
        const ctx = makeCtx(makeCfg({ showDecisionPanel: false }));
        const created = syncRouteRegenButtons(ctx);
        assert.equal(created, 0);
        assert.equal(removed.length, 2, 'every existing decision panel is removed immediately');
        assert.equal(alive.size, 0);
    } finally {
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    }
});

test('route DOM mutation filter ignores own UI and image preview changes but accepts new messages or image buttons', () => {
    const { mutationsRequireRouteSync } = __engineTest__;
    const chatTarget = { nodeType: 1, closest: () => null };
    const ownTarget = { nodeType: 1, closest: (selector) => (String(selector).includes('sir-route-panel') ? {} : null) };
    const makeEl = ({ matches = () => false, query = () => null } = {}) => ({ nodeType: 1, matches, querySelector: query });
    const previewOverlay = makeEl();
    const messageEl = makeEl({ matches: (selector) => String(selector).includes('.mes') });
    const nativeButton = makeEl({ matches: (selector) => String(selector).includes('button.image-tag-button') });
    const wrapperWithButton = makeEl({ query: (selector) => (String(selector).includes('button.image-tag-button') ? nativeButton : null) });
    const record = (target, added = [], removed = []) => ({ type: 'childList', target, addedNodes: added, removedNodes: removed });

    assert.equal(mutationsRequireRouteSync([record(chatTarget, [previewOverlay])]), false, 'image expand/collapse overlay does not trigger route sync');
    assert.equal(mutationsRequireRouteSync([record(ownTarget, [nativeButton])]), false, 'mutation target inside our own UI is ignored');
    assert.equal(mutationsRequireRouteSync([record(chatTarget, [makeEl({ matches: (selector) => String(selector).includes('sir-route-regen') })])]), false, 'our companion button insertion is ignored');
    assert.equal(mutationsRequireRouteSync([record(chatTarget, [], [previewOverlay])]), false, 'removing a preview node is ignored');
    assert.equal(mutationsRequireRouteSync([record(chatTarget, [messageEl])]), true, 'adding a new chat message triggers sync');
    assert.equal(mutationsRequireRouteSync([record(chatTarget, [nativeButton])]), true, 'adding a native image button triggers sync');
    assert.equal(mutationsRequireRouteSync([record(chatTarget, [wrapperWithButton])]), true, 'wrapper containing a native image button triggers sync');
    assert.equal(mutationsRequireRouteSync([{ type: 'attributes', target: chatTarget, addedNodes: [], removedNodes: [] }]), false, 'attribute changes are not observed');
});

test('native click guard lets the first prepared-route click through once, then routes later clicks through the adapter', async () => {
    const ctx = makeCtx(makeCfg({ autoGenerate: false }));
    const rewritten = '<image><imgthink>\n画风判断: 写实摄影\n</imgthink>\nimage###rewritten manual prompt###\n</image>';
    ctx.chat = [{ mes: rewritten, swipes: [rewritten], swipe_id: 0, extra: {} }];
    const listeners = {};
    const previousDocument = globalThis.document;
    const previousST = globalThis.SillyTavern;
    const previousCSS = globalThis.CSS;
    const previousFetch = globalThis.fetch;
    globalThis.fetch = async () => { throw new Error('network disabled in click-guard test'); };
    globalThis.document = {
        addEventListener(type, handler, capture) { listeners[type] = { handler, capture }; },
        querySelector() { return null; },
        querySelectorAll() { return []; },
        getElementById() { return null; },
        dispatchEvent() {},
    };
    globalThis.CSS = { escape: (value) => String(value) };
    globalThis.SillyTavern = { getContext: () => ctx };
    ctx.eventSource = { on() {} };
    ctx.eventTypes = {};
    try {
        installPromptAdapterEngine(globalThis);
        assert.ok(listeners.click?.handler, 'the capture click guard must be installed');
        assert.equal(listeners.click.capture, true);
        const handler = listeners.click.handler;
        const makeButton = (dataset) => {
            const mes = { dataset: { mesid: '0' }, getAttribute: (name) => (name === 'mesid' ? '0' : null) };
            const button = {
                dataset,
                closest(selector) {
                    if (selector === 'button.image-tag-button') return button;
                    if (selector === '.mes') return mes;
                    return null;
                },
            };
            return button;
        };
        const prepared = makeButton({ link: 'rewritten manual prompt', sirPreparedRoute: '1' });
        let preparedPrevented = false;
        handler({
            target: prepared,
            preventDefault() { preparedPrevented = true; },
            stopImmediatePropagation() {},
            stopPropagation() {},
        });
        assert.equal(preparedPrevented, false, 'the prepared first manual click reaches st-chatu8 with its pending route');
        assert.equal('sirPreparedRoute' in prepared.dataset, false, 'marker is one-shot');

        // With the marker gone and a non-pending link, the guard intercepts the
        // click and starts the adapter's manual re-route flow.
        const later = makeButton({ link: 'rewritten manual prompt' });
        let laterPrevented = false;
        handler({
            target: later,
            preventDefault() { laterPrevented = true; },
            stopImmediatePropagation() {},
            stopPropagation() {},
        });
        assert.equal(laterPrevented, true, 'subsequent clicks are routed through handleRouteRegenClick');
    } finally {
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
        if (previousST === undefined) delete globalThis.SillyTavern;
        else globalThis.SillyTavern = previousST;
        if (previousCSS === undefined) delete globalThis.CSS;
        else globalThis.CSS = previousCSS;
        if (previousFetch === undefined) delete globalThis.fetch;
        else globalThis.fetch = previousFetch;
    }
});
