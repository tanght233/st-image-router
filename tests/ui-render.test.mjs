import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeAdapterSettings, conditionHasCriteria } from '../adapter.js';
import { __test__ } from '../ui.js';
import { makeFixture } from './fixtures.js';

function makeCtx() {
    const st = makeFixture().st;
    st.llm_profiles = {
        '默认': { api_url: 'http://llm.test/v1', model: 'writer-model', api_key: 'secret' },
        '快速路由': { api_url: 'http://llm.test/v1', model: 'router-model', api_key: 'secret' },
    };
    const cfg = normalizeAdapterSettings({
        version: 3,
        enabled: true,
        routingMode: 'hybrid',
        fallbackRuleId: 'qwen',
        routerLlm: { profile: '快速路由', maxTokens: 96, temperature: 0, timeoutMs: 4000 },
        llm: { profile: '默认', maxTokens: 4096, temperature: 0.4, timeoutMs: 120000 },
        rules: [
            {
                id: 'qwen', name: 'Qwen 主规则', enabled: true, priority: 100, targetProfile: 'qwen', promptRule: 'qwen rewrite rule', capabilityCard: '中文海报排版；不擅长硬核 R18',
                fixedPositive: 'cinematic, masterpiece', fixedPositiveEnd: 'sharp focus', fixedNegative: 'lowres, bad anatomy', useHostNegative: false,
                outputLanguage: 'zh', allowOriginalText: false,
                match: { fields: ['画风判断'], anyOf: ['写实', '海报'] },
                override: { when: { fieldsNonEmpty: ['画面文字'] }, reason: '画面含文字排版' },
                baseReject: { when: { fields: ['服装', '动作'], anyOf: ['硬核', 'R18'] }, reason: '基底不适合硬核 R18' },
            },
            {
                id: 'krea', name: 'Krea NSFW', enabled: true, priority: 120, targetProfile: 'krea2', promptRule: 'krea rewrite rule', capabilityCard: '硬核写实 R18',
                outputLanguage: 'en',
                match: { fields: ['画风判断'], allOf: [['写实', '真人'], ['硬核', 'R18']], exclude: ['二次元'] },
            },
            {
                id: 'anima', name: 'Anima 动漫', enabled: true, priority: 80, targetProfile: 'anima', promptRule: 'anima rewrite rule', capabilityCard: '日系二次元',
                match: { fields: ['画风判断'], anyOf: ['二次元', '赛璐璐'] },
            },
        ],
    });
    const ctx = {
        extensionSettings: {
            'st-image-router': cfg,
            'st-chatu8': st,
        },
        characters: [{ name: 'Aria', data: { extensions: { 'st-image-router': { baseRuleId: 'qwen' } } } }],
        characterId: 0,
        chatId: 'chat-ui',
        chatMetadata: { 'st-image-router': { baseMode: 'rule', baseRuleId: 'krea' } },
        saveSettingsDebounced() {},
        saveMetadata() {},
    };
    ctx.writtenExtensions = [];
    ctx.writeExtensionField = async (characterId, key, value) => {
        ctx.writtenExtensions.push({ characterId, key, value });
    };
    return ctx;
}

test('buildPaneHtml renders v3 global routing settings, base binding and expanded structured rule editor', () => {
    const ctx = makeCtx();
    const previousST = globalThis.SillyTavern;
    globalThis.SillyTavern = { getContext: () => ctx };
    __test__.expandedRuleIds.add('qwen');
    try {
        const html = __test__.buildPaneHtml(ctx);
        assert.match(html, /data-global="routingMode"/);
        assert.match(html, /<input type="radio" name="sir2-routing-mode" data-global="routingMode" value="hybrid" checked>/);
        assert.match(html, /只按规则选模型/);
        assert.match(html, /基底优先，异常再智能选/);
        assert.match(html, /每张图都让 AI 选模型/);
        assert.match(html, /全流程 LLM：一步选模 \+ 写词/);
        assert.match(html, /不调用 Router 小模型，也不用基底/);
        assert.match(html, /只负责“选哪个模型”/);
        assert.match(html, /负责把 imgthink 写成生图提示词/);
        assert.match(html, /当前生效<\/span>基底优先（推荐）/);
        assert.match(html, /高级：旧规则默认匹配字段/);
        assert.match(html, /data-global="fallbackRuleId"/);
        assert.match(html, /<option value="qwen" selected>Qwen 主规则/);
        assert.match(html, /data-global="routerLlm\.profile"/);
        assert.match(html, /<option value="快速路由" selected>/);
        assert.match(html, /data-global="routerLlm\.maxTokens"/);
        assert.match(html, /data-global="routerLlm\.timeoutMsSec"/);
        assert.match(html, /data-global="routerLlm\.temperature"/);
        assert.equal(html.includes('data-global="unmatched"'), false);
        assert.equal(html.includes('data-global="defaultRuleId"'), false);

        assert.match(html, /data-binding="character-base"/);
        assert.match(html, /data-binding="chat-base"/);
        assert.match(html, /<option value="rule:krea" selected>本会话固定：Krea NSFW/);
        assert.match(html, /当前生效基底：「Krea NSFW」/);
        assert.match(html, /来源：当前会话/);

        // Expanded rule editor exposes capability card, structured match and both guards.
        assert.match(html, /data-rule-field="capabilityCard"/);
        assert.match(html, /data-rule-field="match\.fields"/);
        assert.match(html, /data-rule-field="match\.allOf"/);
        assert.match(html, /data-rule-field="match\.anyOf"/);
        assert.match(html, /data-rule-field="match\.exclude"/);
        assert.match(html, /data-rule-field="match\.fieldsNonEmpty"/);
        assert.match(html, /data-rule-field="override\.when\.fieldsNonEmpty"/);
        assert.match(html, /data-rule-field="override\.when\.fields"/);
        assert.match(html, /data-rule-field="override\.reason"/);
        assert.match(html, /data-rule-field="baseReject\.when\.fields"/);
        assert.match(html, /data-rule-field="baseReject\.reason"/);
        assert.match(html, /data-rule-field="fixedPositive"[^>]*>cinematic, masterpiece<\/textarea>/);
        assert.match(html, /data-rule-field="fixedPositiveEnd"[^>]*>sharp focus<\/textarea>/);
        assert.match(html, /data-rule-field="fixedNegative"[^>]*>lowres, bad anatomy<\/textarea>/);
        assert.match(html, /data-rule-field="useHostNegative"/);
        assert.match(html, /data-rule-field="outputLanguage"/);
        assert.match(html, /<option value="zh" selected>中文为主（拒绝英文为主的成品）<\/option>/);
        assert.match(html, /data-rule-field="allowOriginalText"/);
        assert.match(html, /允许画面原文\/海报文字保留 CJK/);
        assert.match(html, /输出语言校验/);
        assert.match(html, /固定提示词（本规则专属）/);
        assert.match(html, /固定正面（前置）/);
        assert.match(html, /固定正面（后置）/);
        assert.match(html, /叠加宿主全局负面/);
        assert.match(html, /画面含文字排版/);
        assert.match(html, /基底不适合硬核 R18/);
        assert.match(html, /硬核 R18/);
        assert.match(html, /class="sir2-btn sir2-btn-sm sir2-duplicate"[^>]*>复制<\/button>/);
        assert.match(html, /class="sir2-tabs"/);
        assert.match(html, /data-sir-tab="rules"/);
        assert.match(html, /data-sir-tab="model"/);
        assert.match(html, /data-sir-tab="test"/);
        assert.match(html, /id="sir2-auto-generate" data-global="autoGenerate" checked>/);
        assert.match(html, /改写后自动生图（发送到 ComfyUI）/);
        assert.match(html, /id="sir2-show-decision-panel" data-global="showDecisionPanel" checked>/);
        assert.match(html, /决策面板/);
        assert.equal(html.includes('secret'), false, 'API keys must never be rendered in the settings pane');
    } finally {
        __test__.expandedRuleIds.clear();
        if (previousST === undefined) delete globalThis.SillyTavern;
        else globalThis.SillyTavern = previousST;
    }
});

test('buildPaneHtml surfaces invalid base binding and hybrid fallback warnings without throwing', () => {
    const ctx = makeCtx();
    const cfg = normalizeAdapterSettings({ ...ctx.extensionSettings['st-image-router'], fallbackRuleId: 'deleted-rule', routingMode: 'hybrid' });
    ctx.extensionSettings['st-image-router'] = cfg;
    ctx.chatMetadata['st-image-router'] = { baseMode: 'rule', baseRuleId: 'deleted-rule' };
    const previousST = globalThis.SillyTavern;
    globalThis.SillyTavern = { getContext: () => ctx };
    try {
        const html = __test__.buildPaneHtml(ctx);
        assert.match(html, /本会话引用的规则已不存在：deleted-rule/);
        assert.match(html, /基底失效/);
        assert.match(html, /规则「deleted-rule」不在当前规则集中/);
        assert.match(html, /没有有效的最终兜底规则/);
        assert.match(html, /当前规则集已无此规则/);
    } finally {
        if (previousST === undefined) delete globalThis.SillyTavern;
        else globalThis.SillyTavern = previousST;
    }
});

test('UI field handlers persist structured match/guards, router settings and bindings', async () => {
    const ctx = makeCtx();
    const previousST = globalThis.SillyTavern;
    globalThis.SillyTavern = { getContext: () => ctx };
    const ruleTarget = (ruleId, field, value, type = 'textarea') => ({
        dataset: { ruleField: field },
        value,
        type,
        closest(selector) {
            return selector === '.sir2-rule' ? { dataset: { ruleId } } : null;
        },
    });
    const globalTarget = (field, value, type = 'select-one') => ({
        dataset: { global: field },
        value,
        type,
        checked: false,
    });
    const bindingTarget = (binding, value) => ({ dataset: { binding }, value });
    const getRule = (id) => ctx.extensionSettings['st-image-router'].rules.find((rule) => rule.id === id);
    try {
        __test__.setRuleField(ruleTarget('qwen', 'match.allOf', '写实 || 真人\n硬核 || R18'));
        let qwen = getRule('qwen');
        assert.deepEqual(qwen.match.allOf, [['写实', '真人'], ['硬核', 'R18']]);
        assert.deepEqual(qwen.keywords, []);
        assert.deepEqual(qwen.regex, [], 'editing structured match clears stale legacy keyword/regex arrays');
        assert.deepEqual(qwen.match.anyOf, ['写实', '海报'], 'untouched condition groups are preserved');

        __test__.setRuleField(ruleTarget('qwen', 'match.exclude', '二次元\n赛璐璐'));
        __test__.setRuleField(ruleTarget('qwen', 'match.fieldsNonEmpty', '画面文字'));
        __test__.setRuleField(ruleTarget('qwen', 'match.fields', '画风判断\n服装'));
        qwen = getRule('qwen');
        assert.deepEqual(qwen.match.exclude, ['二次元', '赛璐璐']);
        assert.deepEqual(qwen.match.fieldsNonEmpty, ['画面文字']);
        assert.deepEqual(qwen.match.fields, ['画风判断', '服装']);

        __test__.setRuleField(ruleTarget('qwen', 'override.when.fieldsNonEmpty', '画面文字\n招牌'));
        __test__.setRuleField(ruleTarget('qwen', 'override.reason', '文字排版需要 Qwen'));
        qwen = getRule('qwen');
        assert.deepEqual(qwen.override.when.fieldsNonEmpty, ['画面文字', '招牌']);
        assert.equal(qwen.override.reason, '文字排版需要 Qwen');
        // Clearing the condition mid-edit keeps the reason so it can be retyped.
        __test__.setRuleField(ruleTarget('qwen', 'override.when.fieldsNonEmpty', ''));
        __test__.setRuleField(ruleTarget('qwen', 'override.reason', '文字排版需要 Qwen'));
        qwen = getRule('qwen');
        assert.equal(qwen.override.reason, '文字排版需要 Qwen');
        assert.deepEqual(qwen.override.when.fieldsNonEmpty, []);

        __test__.setRuleField(ruleTarget('qwen', 'baseReject.when.fields', '服装\n动作'));
        __test__.setRuleField(ruleTarget('qwen', 'baseReject.when.anyOf', '硬核\nR18\n露骨'));
        __test__.setRuleField(ruleTarget('qwen', 'baseReject.reason', '基底不适合硬核 R18'));
        qwen = getRule('qwen');
        assert.deepEqual(qwen.baseReject.when.fields, ['服装', '动作']);
        assert.deepEqual(qwen.baseReject.when.anyOf, ['硬核', 'R18', '露骨']);
        assert.equal(qwen.baseReject.reason, '基底不适合硬核 R18');

        __test__.setRuleField(ruleTarget('qwen', 'capabilityCard', '新能力卡片'));
        assert.equal(getRule('qwen').capabilityCard, '新能力卡片');
        __test__.setRuleField(ruleTarget('qwen', 'fixedPositive', 'masterpiece, best quality'));
        __test__.setRuleField(ruleTarget('qwen', 'fixedPositiveEnd', 'amazing quality'));
        __test__.setRuleField(ruleTarget('qwen', 'fixedNegative', 'worst quality, lowres'));
        __test__.setRuleField({ ...ruleTarget('qwen', 'useHostNegative', '', 'checkbox'), checked: true });
        qwen = getRule('qwen');
        assert.equal(qwen.fixedPositive, 'masterpiece, best quality');
        assert.equal(qwen.fixedPositiveEnd, 'amazing quality');
        assert.equal(qwen.fixedNegative, 'worst quality, lowres');
        assert.equal(qwen.useHostNegative, true);
        // Reason-first editing on a rule without a guard must not silently drop it.
        __test__.setRuleField(ruleTarget('anima', 'override.reason', '先填原因'));
        assert.equal(getRule('anima').override.reason, '先填原因');
        assert.equal(conditionHasCriteria(getRule('anima').override.when), false);
        __test__.setRuleField(ruleTarget('qwen', 'outputLanguage', 'en', 'select-one'));
        assert.equal(getRule('qwen').outputLanguage, 'en', 'output language select persists');
        __test__.setRuleField({ ...ruleTarget('qwen', 'allowOriginalText', '', 'checkbox'), checked: true });
        assert.equal(getRule('qwen').allowOriginalText, true, 'original-text exception checkbox persists');
        __test__.setRuleField(ruleTarget('qwen', 'outputLanguage', 'invalid', 'select-one'));
        assert.equal(getRule('qwen').outputLanguage, 'auto', 'invalid output language falls back to auto');
        __test__.setRuleField({ ...ruleTarget('qwen', 'allowOriginalText', '', 'checkbox'), checked: false });
        assert.equal(getRule('qwen').allowOriginalText, false);

        __test__.setGlobalField(globalTarget('routingMode', 'hybrid'));
        assert.equal(ctx.extensionSettings['st-image-router'].routingMode, 'hybrid');
        __test__.setGlobalField({ dataset: { global: 'routingMode' }, value: 'rule', type: 'radio', checked: true });
        assert.equal(ctx.extensionSettings['st-image-router'].routingMode, 'rule', 'mode radio cards persist through the same handler');
        __test__.setGlobalField({ dataset: { global: 'routingMode' }, value: 'hybrid', type: 'radio', checked: true });
        assert.equal(ctx.extensionSettings['st-image-router'].routingMode, 'hybrid');
        __test__.setGlobalField({ dataset: { global: 'routingMode' }, value: 'llm_full', type: 'radio', checked: true });
        assert.equal(ctx.extensionSettings['st-image-router'].routingMode, 'llm_full');
        __test__.setGlobalField(globalTarget('fallbackRuleId', 'anima'));
        let cfg = ctx.extensionSettings['st-image-router'];
        assert.equal(cfg.fallbackRuleId, 'anima');
        assert.equal(cfg.defaultRuleId, 'anima');
        assert.equal(cfg.unmatched, 'fallback');
        __test__.setGlobalField(globalTarget('routerLlm.maxTokens', '128'));
        __test__.setGlobalField(globalTarget('routerLlm.timeoutMsSec', '6'));
        __test__.setGlobalField(globalTarget('routerLlm.temperature', '0.3'));
        __test__.setGlobalField(globalTarget('routerLlm.profile', '默认'));
        cfg = ctx.extensionSettings['st-image-router'];
        assert.equal(cfg.routerLlm.maxTokens, 128);
        assert.equal(cfg.routerLlm.timeoutMs, 6000);
        assert.equal(cfg.routerLlm.temperature, 0.3);
        assert.equal(cfg.routerLlm.profile, '默认');

        __test__.setBindingField(bindingTarget('chat-base', 'none'));
        assert.equal(ctx.chatMetadata['st-image-router'].baseMode, 'none');
        __test__.setBindingField(bindingTarget('chat-base', 'rule:anima'));
        assert.deepEqual(ctx.chatMetadata['st-image-router'], { baseMode: 'rule', baseRuleId: 'anima' });
        await __test__.setBindingField(bindingTarget('character-base', 'krea'));
        assert.equal(ctx.characters[0].data.extensions['st-image-router'].baseRuleId, 'krea');
        assert.equal(ctx.writtenExtensions.length, 1);
        assert.deepEqual(ctx.writtenExtensions[0], {
            characterId: 0,
            key: 'st-image-router',
            value: { baseRuleId: 'krea' },
        });
    } finally {
        if (previousST === undefined) delete globalThis.SillyTavern;
        else globalThis.SillyTavern = previousST;
    }
});

test('llm_full settings card explains one-step mode, mutes Router, and host button toggles both host flags', () => {
    const ctx = makeCtx();
    const cfg = normalizeAdapterSettings({ ...ctx.extensionSettings['st-image-router'], routingMode: 'llm_full', fallbackRuleId: 'qwen' });
    ctx.extensionSettings['st-image-router'] = cfg;
    const previousST = globalThis.SillyTavern;
    globalThis.SillyTavern = { getContext: () => ctx };
    const st = ctx.extensionSettings['st-chatu8'];
    try {
        let html = __test__.buildPaneHtml(ctx);
        assert.match(html, /<input type="radio" name="sir2-routing-mode" data-global="routingMode" value="llm_full" checked>/);
        assert.match(html, /全流程 LLM：一步选模 \+ 写词/);
        assert.match(html, /格式不符或失败会自动回退规则引擎 \+ 普通 Rewriter/);
        assert.match(html, /当前选择「全流程 LLM」.*选模和写词合并到 Rewriter 的一次调用中/);
        assert.match(html, /开启宿主自动 LLM 生图与自动点击/);

        __test__.toggleHostAutoClick();
        assert.equal(st.autoLLMImageGen, 'true');
        assert.equal(st.zidongdianji, 'true');
        assert.equal(st.zidongdianji2, 'true');
        html = __test__.buildPaneHtml(ctx);
        assert.match(html, /关闭宿主自动 LLM 生图与自动点击/);

        __test__.toggleHostAutoClick();
        assert.equal(st.autoLLMImageGen, 'false');
        assert.equal(st.zidongdianji, 'false');
        assert.equal(st.zidongdianji2, 'false');
        html = __test__.buildPaneHtml(ctx);
        assert.match(html, /开启宿主自动 LLM 生图与自动点击/);
    } finally {
        if (previousST === undefined) delete globalThis.SillyTavern;
        else globalThis.SillyTavern = previousST;
    }
});

test('duplicateRule deep-copies every rule field, inserts a uniquely named copy after the source, and persists', () => {
    const ctx = makeCtx();
    const previousST = globalThis.SillyTavern;
    globalThis.SillyTavern = { getContext: () => ctx };
    let saves = 0;
    ctx.saveSettingsDebounced = () => { saves += 1; };
    try {
        __test__.expandedRuleIds.clear();
        const sourceBefore = ctx.extensionSettings['st-image-router'].rules.find((rule) => rule.id === 'qwen');
        const first = __test__.duplicateRule('qwen');
        assert.ok(first, 'duplicateRule returns the created rule');
        assert.notEqual(first.id, sourceBefore.id);
        assert.equal(first.name, 'Qwen 主规则 副本');
        assert.equal(__test__.expandedRuleIds.has(first.id), true, 'the new copy is expanded for editing');
        assert.ok(saves >= 1, 'duplicating persists through saveSettingsDebounced');

        let cfg = ctx.extensionSettings['st-image-router'];
        let ids = cfg.rules.map((rule) => rule.id);
        assert.equal(ids.indexOf(first.id), ids.indexOf('qwen') + 1, 'copy is inserted right after its source');
        assert.equal(cfg.rules.length, 4);
        assert.equal(cfg.fallbackRuleId, 'qwen', 'fallback binding stays on the original rule');
        assert.deepEqual(ctx.chatMetadata['st-image-router'], { baseMode: 'rule', baseRuleId: 'krea' });

        const original = cfg.rules.find((rule) => rule.id === 'qwen');
        const copy = cfg.rules.find((rule) => rule.id === first.id);
        for (const field of ['enabled', 'priority', 'targetProfile', 'capabilityCard', 'promptRule', 'fixedPositive', 'fixedPositiveEnd', 'fixedNegative', 'useHostNegative', 'outputLanguage', 'allowOriginalText']) {
            assert.deepEqual(copy[field], original[field], `copied field ${field}`);
        }
        assert.deepEqual(copy.match, original.match);
        assert.deepEqual(copy.override, original.override);
        assert.deepEqual(copy.baseReject, original.baseReject);

        const second = __test__.duplicateRule('qwen');
        assert.equal(second.name, 'Qwen 主规则 副本 2', 'repeated copies get a numbered suffix');
        cfg = ctx.extensionSettings['st-image-router'];
        assert.equal(cfg.rules.length, 5);
        ids = cfg.rules.map((rule) => rule.id);
        assert.equal(ids.indexOf(second.id), ids.indexOf('qwen') + 1);
        assert.equal(cfg.rules.filter((rule) => rule.name.startsWith('Qwen 主规则 副本')).length, 2);

        // Mutating the copy must never leak into the original rule.
        const savedCopy = cfg.rules.find((rule) => rule.id === first.id);
        const savedOriginal = cfg.rules.find((rule) => rule.id === 'qwen');
        savedCopy.name = '改名';
        savedCopy.match.anyOf.push('突变');
        savedCopy.match.allOf.push(['突变']);
        savedCopy.override.when.fieldsNonEmpty.push('突变');
        savedCopy.override.reason = '突变';
        savedCopy.baseReject.when.anyOf.push('突变');
        savedCopy.fixedPositive = '突变';
        savedCopy.outputLanguage = 'en';
        savedCopy.allowOriginalText = true;
        savedCopy.keywords.push('突变');
        assert.equal(savedOriginal.name, 'Qwen 主规则');
        assert.deepEqual(savedOriginal.match.anyOf, ['写实', '海报']);
        assert.deepEqual(savedOriginal.match.allOf, []);
        assert.deepEqual(savedOriginal.override.when.fieldsNonEmpty, ['画面文字']);
        assert.equal(savedOriginal.override.reason, '画面含文字排版');
        assert.deepEqual(savedOriginal.baseReject.when.anyOf, ['硬核', 'R18']);
        assert.equal(savedOriginal.fixedPositive, 'cinematic, masterpiece');
        assert.equal(savedOriginal.outputLanguage, 'zh');
        assert.equal(savedOriginal.allowOriginalText, false);
        assert.deepEqual(savedOriginal.keywords, []);
    } finally {
        __test__.expandedRuleIds.clear();
        if (previousST === undefined) delete globalThis.SillyTavern;
        else globalThis.SillyTavern = previousST;
    }
});

test('settings pane uses compact sub-tabs, foldable rule sections and remembers fold/tab state', () => {
    const ctx = makeCtx();
    const previousST = globalThis.SillyTavern;
    globalThis.SillyTavern = { getContext: () => ctx };
    const panelTag = (markup, name) => (markup.match(new RegExp(`<div[^>]*data-sir-panel="${name}"[^>]*>`)) || [''])[0];
    const qwenBlock = (markup) => {
        const start = markup.indexOf('data-rule-id="qwen"');
        const end = markup.indexOf('data-rule-id="krea"');
        return start >= 0 && end > start ? markup.slice(start, end) : '';
    };
    try {
        __test__.expandedRuleIds.clear();
        __test__.ruleFoldState.clear();
        __test__.expandedRuleIds.add('qwen');
        __test__.switchPaneTab('rules');

        let html = __test__.buildPaneHtml(ctx);
        assert.equal(/\bhidden\b/.test(panelTag(html, 'rules')), false, 'rules tab is visible by default');
        assert.equal(/\bhidden\b/.test(panelTag(html, 'model')), true, 'model tab is hidden by default');
        assert.equal(/\bhidden\b/.test(panelTag(html, 'test')), true, 'test/log tab is hidden by default');
        assert.match(html, /class="sir2-tab sir2-tab-active" id="sir2-tab-btn-rules"/);
        assert.match(html, /id="sir2-collapse-all"/);

        let qwen = qwenBlock(html);
        assert.match(qwen, /<details class="sir2-rule-fold" data-rule-fold="match" open>/, 'match is open by default');
        assert.match(qwen, /<details class="sir2-rule-fold" data-rule-fold="capability">/, 'capability starts collapsed');
        assert.match(qwen, /<details class="sir2-rule-fold" data-rule-fold="override">/, 'override starts collapsed');
        assert.match(qwen, /<details class="sir2-rule-fold" data-rule-fold="baseReject">/, 'baseReject starts collapsed');
        assert.match(qwen, /<details class="sir2-rule-fold" data-rule-fold="prompt">/, 'prompt starts collapsed');
        assert.match(qwen, /sir2-fold-tag-accent">已启用<\/span>/);
        assert.match(qwen, /→ qwen<\/span>/);
        assert.match(qwen, /sir2-duplicate/);

        __test__.ruleFoldState.set('qwen:override', true);
        html = __test__.buildPaneHtml(ctx);
        qwen = qwenBlock(html);
        assert.match(qwen, /<details class="sir2-rule-fold" data-rule-fold="override" open>/, 'fold open state is remembered per rule');

        __test__.switchPaneTab('model');
        assert.equal(__test__.getActivePaneTab(), 'model');
        html = __test__.buildPaneHtml(ctx);
        assert.equal(/\bhidden\b/.test(panelTag(html, 'rules')), true);
        assert.equal(/\bhidden\b/.test(panelTag(html, 'model')), false);
        assert.equal(/\bhidden\b/.test(panelTag(html, 'test')), true);
        assert.match(html, /class="sir2-tab sir2-tab-active" id="sir2-tab-btn-model"/);

        __test__.switchPaneTab('test');
        html = __test__.buildPaneHtml(ctx);
        assert.equal(/\bhidden\b/.test(panelTag(html, 'test')), false);
        assert.equal(/\bhidden\b/.test(panelTag(html, 'rules')), true);
        assert.match(html, /id="sir2-tester-input"/);
        assert.match(html, /id="sir2-logs"/);

        __test__.collapseAllRules();
        assert.equal(__test__.expandedRuleIds.size, 0);
        html = __test__.buildPaneHtml(ctx);
        assert.equal(html.includes('sir2-rule-expanded'), false, 'collapse-all closes every rule card');
    } finally {
        __test__.expandedRuleIds.clear();
        __test__.ruleFoldState.clear();
        __test__.switchPaneTab('rules');
        if (previousST === undefined) delete globalThis.SillyTavern;
        else globalThis.SillyTavern = previousST;
    }
});

test('autoGenerate defaults to on, persists off through the global switch and updates the hero status', () => {
    const ctx = makeCtx();
    const previousST = globalThis.SillyTavern;
    globalThis.SillyTavern = { getContext: () => ctx };
    try {
        let cfg = ctx.extensionSettings['st-image-router'];
        assert.equal(cfg.autoGenerate, true, 'existing configs keep automatic generation by default');
        let html = __test__.buildPaneHtml(ctx);
        assert.match(html, /<div class="sir2-auto-note" id="sir2-auto-mode">/);
        assert.match(html, /改写后自动生图（发送到 ComfyUI）/);

        const st = ctx.extensionSettings['st-chatu8'];
        st.autoLLMImageGen = 'true';
        st.zidongdianji = 'true';
        st.zidongdianji2 = 'true';
        __test__.setGlobalField({ dataset: { global: 'autoGenerate' }, type: 'checkbox', checked: false });
        cfg = ctx.extensionSettings['st-image-router'];
        assert.equal(cfg.autoGenerate, false);
        assert.equal(st.autoLLMImageGen, 'false', 'host auto LLM generation is switched off together');
        assert.equal(st.zidongdianji, 'false', 'host auto click is switched off together');
        assert.equal(st.zidongdianji2, 'false', 'host permanent auto click is switched off together');
        html = __test__.buildPaneHtml(ctx);
        assert.match(html, /<input type="checkbox" id="sir2-auto-generate" data-global="autoGenerate">/);
        assert.match(html, /<div class="sir2-auto-note sir2-auto-note-off" id="sir2-auto-mode">/);
        assert.match(html, /仅自动改写，不自动发送 ComfyUI/);
        assert.match(html, /自动生图已关闭|只改写、不发送 ComfyUI/);

        __test__.setGlobalField({ dataset: { global: 'autoGenerate' }, type: 'checkbox', checked: true });
        assert.equal(ctx.extensionSettings['st-image-router'].autoGenerate, true);
        html = __test__.buildPaneHtml(ctx);
        assert.match(html, /<input type="checkbox" id="sir2-auto-generate" data-global="autoGenerate" checked>/);
    } finally {
        if (previousST === undefined) delete globalThis.SillyTavern;
        else globalThis.SillyTavern = previousST;
    }
});

test('showDecisionPanel defaults on and persists off / on through the global switch', () => {
    const ctx = makeCtx();
    const previousST = globalThis.SillyTavern;
    globalThis.SillyTavern = { getContext: () => ctx };
    try {
        let cfg = ctx.extensionSettings['st-image-router'];
        assert.equal(cfg.showDecisionPanel, true, 'per-image decision panels stay enabled for existing configs');
        let html = __test__.buildPaneHtml(ctx);
        assert.match(html, /id="sir2-show-decision-panel" data-global="showDecisionPanel" checked>/);

        __test__.setGlobalField({ dataset: { global: 'showDecisionPanel' }, type: 'checkbox', checked: false });
        cfg = ctx.extensionSettings['st-image-router'];
        assert.equal(cfg.showDecisionPanel, false);
        html = __test__.buildPaneHtml(ctx);
        assert.match(html, /<input type="checkbox" id="sir2-show-decision-panel" data-global="showDecisionPanel">/);
        assert.match(html, /隐藏这些决策面板，自动改写与生图路由不受影响/);

        __test__.setGlobalField({ dataset: { global: 'showDecisionPanel' }, type: 'checkbox', checked: true });
        cfg = ctx.extensionSettings['st-image-router'];
        assert.equal(cfg.showDecisionPanel, true);
        html = __test__.buildPaneHtml(ctx);
        assert.match(html, /<input type="checkbox" id="sir2-show-decision-panel" data-global="showDecisionPanel" checked>/);
    } finally {
        if (previousST === undefined) delete globalThis.SillyTavern;
        else globalThis.SillyTavern = previousST;
    }
});

test('enabling a rule refreshes stale 已停用 labels in fallback/base selects and base status in place', () => {
    const ctx = makeCtx();
    const previousST = globalThis.SillyTavern;
    globalThis.SillyTavern = { getContext: () => ctx };
    try {
        const raw = ctx.extensionSettings['st-image-router'];
        raw.rules.find((rule) => rule.id === 'anima').enabled = false;
        raw.fallbackRuleId = 'anima';
        raw.defaultRuleId = 'anima';
        ctx.extensionSettings['st-image-router'] = normalizeAdapterSettings(raw);
        ctx.chatMetadata['st-image-router'] = { baseMode: 'rule', baseRuleId: 'anima' };

        const stale = __test__.buildPaneHtml(ctx);
        assert.match(stale, /Anima 动漫（已停用） → anima/);
        assert.match(stale, /基底失效：当前会话绑定的规则「Anima 动漫」已停用/);

        const els = {
            'select[data-global="fallbackRuleId"]': { innerHTML: '' },
            'select[data-binding="character-base"]': { innerHTML: '' },
            'select[data-binding="chat-base"]': { innerHTML: '' },
            '#sir2-base-status': { textContent: '' },
        };
        const pane = { querySelector(selector) { return els[selector] || null; } };
        __test__.setPaneRefForTest(pane);
        __test__.setRuleField({
            dataset: { ruleField: 'enabled' },
            type: 'checkbox',
            checked: true,
            value: '',
            closest(selector) {
                return selector === '.sir2-rule' ? { dataset: { ruleId: 'anima' } } : null;
            },
        });

        const saved = ctx.extensionSettings['st-image-router'];
        assert.equal(saved.rules.find((rule) => rule.id === 'anima').enabled, true);
        const fallbackHtml = els['select[data-global="fallbackRuleId"]'].innerHTML;
        assert.match(fallbackHtml, /<option value="anima" selected>Anima 动漫 → anima<\/option>/);
        assert.equal(fallbackHtml.includes('Anima 动漫（已停用）'), false);
        assert.equal(els['select[data-binding="character-base"]'].innerHTML.includes('（已停用）'), false);
        assert.match(els['select[data-binding="chat-base"]'].innerHTML, /<option value="rule:anima" selected>本会话固定：Anima 动漫 → anima<\/option>/);
        assert.match(els['#sir2-base-status'].textContent, /当前生效基底：「Anima 动漫」→ anima/);
    } finally {
        __test__.setPaneRefForTest(null);
        if (previousST === undefined) delete globalThis.SillyTavern;
        else globalThis.SillyTavern = previousST;
    }
});
