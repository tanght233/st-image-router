import assert from 'node:assert/strict';
import test from 'node:test';
import {
    createDefaultAdapterSettings,
    normalizeAdapterSettings,
    normalizeRule,
    normalizeRuleSet,
    serializeRuleSet,
    parseImportedRuleSet,
    normalizeCondition,
    conditionHasCriteria,
    parseImgthinkFields,
    getParsedFieldValue,
    isNonEmptyFieldValue,
    extractStyleText,
    resolveRuleForStyle,
    saveBlockDecision,
    getBlockDecision,
    makeDecisionKey,
    readCharacterBinding,
    writeCharacterBinding,
    readChatBinding,
    writeChatBinding,
    resolveEffectiveBase,
    SETTINGS_VERSION,
    ANIMA_PROMPT_RULE_DEFAULT,
} from '../adapter.js';
import {
    evaluateCondition,
    prepareRoute,
    resolvePreparedRoute,
    planRoute,
    buildRouterMessages,
    parseRouterOutput,
    ruleIsUsable,
    buildRouterCacheKey,
    buildFullLlmMessages,
    parseFullLlmOutput,
    buildFullLlmCacheKey,
    describeDecision,
} from '../router.js';

const ROUTER_PROMPT = 'rewrite for test model';
const BASE_CFG = {
    version: 3,
    routingMode: 'hybrid',
    fallbackRuleId: 'qwen',
    matchFields: ['画风判断', '画风锁'],
    rules: [
        {
            id: 'qwen', name: 'Qwen', enabled: true, priority: 100,
            capabilityCard: '常规写实、中文排版。',
            match: { fields: ['画风判断', '画风锁'], anyOf: ['写实', '摄影', '海报'] },
            override: { when: { fieldsNonEmpty: ['画面文字'] }, reason: '画面含文字排版' },
            baseReject: { when: { fields: ['服装', '动作'], anyOf: ['硬核', '露骨', 'R18'] }, reason: '基底不适合硬核 R18' },
            targetProfile: 'qwen', promptRule: ROUTER_PROMPT,
        },
        {
            id: 'krea', name: 'Krea2', enabled: true, priority: 120,
            capabilityCard: '硬核写实 R18。',
            match: { fields: ['画风判断', '服装', '动作'], allOf: [['写实', '真人', '摄影'], ['硬核', '露骨', 'R18']], exclude: ['二次元'] },
            override: {
                when: {
                    fields: ['画风判断', '服装', '动作'],
                    allOf: [['写实', '真人', '摄影'], ['硬核', '露骨', 'R18']],
                    exclude: ['二次元'],
                },
                reason: '硬核写实 R18',
            },
            targetProfile: 'krea2', promptRule: ROUTER_PROMPT,
        },
        {
            id: 'anima', name: 'Anima', enabled: true, priority: 80,
            capabilityCard: '日系二次元。',
            match: { fields: ['画风判断'], anyOf: ['二次元', '动漫', '赛璐璐'] },
            targetProfile: 'anima', promptRule: ROUTER_PROMPT,
        },
    ],
};

function makeCfg(overrides = {}) {
    return normalizeAdapterSettings({ ...BASE_CFG, ...overrides });
}

function fieldsBlock(lines) {
    return lines.join('\n');
}

test('parseImgthinkFields parses the full field set, formatting variants, continuations and duplicates', () => {
    const raw = [
        '没有冒号的孤立行',
        '类型: 单人特写',
        '- **画风判断**：写实摄影',
        '画风判断: 电影感沉积',
        '  第二行补充',
        '画面文字：海报标题',
        '服装: 黑色风衣',
        '未知字段: 保留',
    ].join('\n');
    const parsed = parseImgthinkFields(raw);
    assert.equal(parsed.raw, raw);
    assert.equal(parsed.fields['类型'], '单人特写');
    assert.equal(parsed.fields['画风判断'], '写实摄影\n电影感沉积\n第二行补充');
    assert.equal(parsed.fields['画面文字'], '海报标题');
    assert.equal(parsed.fields['未知字段'], '保留');
    assert.equal(getParsedFieldValue(parsed, '画风判断'), '写实摄影\n电影感沉积\n第二行补充');
    assert.equal(getParsedFieldValue(parsed, '不存在'), '');
    assert.equal(getParsedFieldValue(parsed, '*'), raw);
    assert.deepEqual(parsed.unparsed, ['没有冒号的孤立行']);

    // Legacy wrapper must still return only configured fields in configured order.
    const style = extractStyleText(raw, ['画风锁', '画风判断']);
    assert.equal(style.text, '写实摄影\n电影感沉积\n第二行补充');
    assert.equal(extractStyleText(raw, []).isWhole, true);
});

test('empty-field predicate recognizes sentinels without misclassifying meaningful "无" content', () => {
    for (const v of ['', '  ', '无', '无文字', '无文字。', 'None', 'N/A', '—', '-', 'null']) {
        assert.equal(isNonEmptyFieldValue(v), false, `expected empty: ${v}`);
    }
    for (const v of ['无服装/裸露', '海报标题', 'Get you', '无文字，但招牌写着 OPEN']) {
        assert.equal(isNonEmptyFieldValue(v), true, `expected non-empty: ${v}`);
    }
    const parsed = parseImgthinkFields(fieldsBlock(['画风判断: 写实', '画面文字: 无', '服装: 无服装/裸露']));
    assert.equal(evaluateCondition({ fieldsNonEmpty: ['画面文字'] }, parsed).matched, false);
    assert.equal(evaluateCondition({ fieldsNonEmpty: ['服装'] }, parsed).matched, true);
});

test('parser and legacy wrapper keep arbitrary configured field names (slash, brackets, long labels)', () => {
    const longLabel = '这是一个非常非常长的字段名称用于兼容旧配置超过三十个字符的上限啦';
    const raw = `画风/判断：写实摄影\n画面（文字）：招牌 A\n- **状态[备注]**：保留方括号\n${longLabel}：长字段值`;
    const parsed = parseImgthinkFields(raw);
    assert.equal(parsed.fields['画风/判断'], '写实摄影');
    assert.equal(parsed.fields['画面（文字）'], '招牌 A');
    assert.equal(parsed.fields['状态[备注]'], '保留方括号');
    assert.equal(parsed.fields[longLabel], '长字段值');
    const style = extractStyleText(raw, ['画风/判断', '画面（文字）', '状态[备注]', longLabel]);
    assert.equal(style.text, '写实摄影\n招牌 A\n保留方括号\n长字段值');
    assert.equal(style.fieldsFound.length, 4);
});

test('structured conditions support nested allOf, anyOf, exclude, field scope and regex terms', () => {
    const parsed = parseImgthinkFields(fieldsBlock([
        '画风判断: 写实摄影',
        '服装: 红色长裙',
        '动作: 硬核战斗',
        '画面文字: 无',
    ]));
    assert.equal(evaluateCondition(normalizeCondition({ fields: ['画风判断', '动作'], allOf: [['写实', '动漫'], ['硬核', '露骨']], exclude: ['二次元'] }), parsed).matched, true);
    assert.equal(evaluateCondition({ fields: ['画风判断'], allOf: [['写实'], ['硬核']] }, parsed).matched, false);
    assert.equal(evaluateCondition({ fields: ['服装', '动作'], allOf: [['写实', '硬核']] }, parsed).matched, true, 'term scope spans selected fields');
    assert.equal(evaluateCondition({ fields: ['服装'], allOf: [['动作']] }, parsed).matched, false, 'non-selected fields are ignored');
    assert.equal(evaluateCondition({ fields: ['画风判断'], exclude: ['写实'] }, parsed).matched, false);
    assert.equal(evaluateCondition({ fields: ['画风判断'], anyOf: ['/写实摄影/i'] }, parsed).matched, true);
    assert.equal(evaluateCondition({ fields: ['画风判断'], anyOf: ['写实摄影'] }, parsed).matched, true);
    assert.equal(conditionHasCriteria({}), false);
    assert.equal(evaluateCondition({}, parsed).matched, false, 'empty condition never matches');
    const invalid = evaluateCondition({ anyOf: ['/[invalid/'] }, parsed);
    assert.equal(invalid.matched, false, 'invalid regex does not throw');
    assert.ok(invalid.warnings.some((w) => w.kind === 'invalidRegex'));
    assert.equal(evaluateCondition({ anyOf: ['写实'] }, parseImgthinkFields('类型: 单人'), { defaultFields: [] }).matched, false);
    const real = evaluateCondition({ fields: ['画风判断'], allOf: [['写实', '动漫'], ['摄影']], exclude: ['二次元'] }, parsed);
    assert.equal(real.matched, true);
    assert.ok(Array.isArray(real.evidence) && real.evidence.length >= 2);
    assert.equal(real.evidence[0].field, '画风判断');
});

test('settings migrate v2 fallback semantics and normalize v3 router settings', () => {
    const d = createDefaultAdapterSettings();
    assert.equal(d.version, SETTINGS_VERSION);
    assert.equal(d.routingMode, 'rule');
    assert.equal(d.fallbackRuleId, '');
    assert.equal(d.routerLlm.maxTokens, 96);
    assert.equal(d.routerLlm.temperature, 0);
    assert.equal(d.routerLlm.timeoutMs, 4000);

    const legacySkip = normalizeAdapterSettings({ unmatched: 'skip', defaultRuleId: 'x', rules: [] });
    assert.equal(legacySkip.version, 3);
    assert.equal(legacySkip.routingMode, 'rule');
    assert.equal(legacySkip.fallbackRuleId, '');
    assert.equal(legacySkip.unmatched, 'skip');

    const legacyFallback = normalizeAdapterSettings({ unmatched: 'fallback', defaultRuleId: 'x', rules: [] });
    assert.equal(legacyFallback.fallbackRuleId, 'x');
    assert.equal(legacyFallback.defaultRuleId, 'x');
    assert.equal(legacyFallback.unmatched, 'fallback');

    const v3 = normalizeAdapterSettings({
        version: 3,
        routingMode: 'hybrid',
        fallbackRuleId: 'qwen',
        routerLlm: { profile: 'fast', maxTokens: 9, temperature: 9, timeoutMs: 999999 },
        rules: [],
    });
    assert.equal(v3.fallbackRuleId, 'qwen');
    assert.equal(v3.routerLlm.profile, 'fast');
    assert.equal(v3.routerLlm.maxTokens, 32);
    assert.equal(v3.routerLlm.temperature, 1);
    assert.equal(v3.routerLlm.timeoutMs, 15000);
    assert.equal(normalizeAdapterSettings({ version: 3, routingMode: 'unknown' }).routingMode, 'rule');
    assert.equal(normalizeAdapterSettings({ version: 3, routingMode: 'llm_full' }).routingMode, 'llm_full');
});

test('normalizeRule preserves legacy keywords/regex as a structured match and supports new guards', () => {
    const legacy = normalizeRule({
        id: 'r', keywords: ['写实'], regex: ['photo|film', '/real(?:istic)?/i'],
        targetProfile: 'krea2', promptRule: 'p',
    });
    assert.deepEqual(legacy.keywords, ['写实']);
    assert.deepEqual(legacy.regex, ['photo|film', '/real(?:istic)?/i']);
    assert.deepEqual(legacy.match.anyOf, ['写实', '/photo|film/', '/real(?:istic)?/i']);
    assert.deepEqual(legacy.match.fields, []);

    const structured = normalizeRule({
        id: 's', name: 'S', capabilityCard: ' card ', targetProfile: 'qwen', promptRule: 'p',
        fixedPositive: ' masterpiece, best quality ', fixedPositiveEnd: ' sharp focus ',
        fixedNegative: ' lowres, bad anatomy ', useHostNegative: 'true',
        match: { fields: ['画面文字'], fieldsNonEmpty: ['画面文字'] },
        override: { when: { fieldsNonEmpty: ['画面文字'] }, reason: 'text' },
        baseReject: { reason: 'no condition' },
    });
    assert.equal(structured.capabilityCard, 'card');
    assert.equal(structured.fixedPositive, 'masterpiece, best quality');
    assert.equal(structured.fixedPositiveEnd, 'sharp focus');
    assert.equal(structured.fixedNegative, 'lowres, bad anatomy');
    assert.equal(structured.useHostNegative, true);
    assert.equal(structured.match.fieldsNonEmpty[0], '画面文字');
    assert.equal(structured.override.reason, 'text');
    assert.equal(structured.baseReject, null, 'empty guard conditions normalize to null');
    assert.equal(ruleIsUsable(structured), true);
    assert.equal(ruleIsUsable({ ...structured, enabled: false }), false);

    const merged = normalizeRule({
        id: 'm', keywords: ['foo'], regex: ['/bar/i'],
        match: { fields: ['服装'], anyOf: ['baz'], exclude: ['x'] },
        targetProfile: 'qwen', promptRule: 'p',
    });
    assert.deepEqual(merged.match.fields, ['服装'], 'new match fields survive alongside legacy keywords');
    assert.deepEqual(merged.match.anyOf, ['baz', 'foo', '/bar/i'], 'legacy terms are merged, not overwriting');
    assert.deepEqual(merged.match.exclude, ['x']);
});

test('v3 rule-set export/import round-trips structured fields and keeps temporarily empty guard reasons', () => {
    const set = normalizeRuleSet({
        name: 'v3 导出',
        rules: [{
            id: 'r1', name: '硬核写实', enabled: false, priority: 120,
            capabilityCard: '硬核写实 R18',
            match: {
                fields: ['画风判断'],
                allOf: [['写实', '摄影'], ['硬核']],
                anyOf: ['/R18|NSFW/i'],
                exclude: ['二次元'],
                fieldsNonEmpty: ['画面文字'],
            },
            override: { when: { fieldsNonEmpty: ['画面文字'] }, reason: '文字排版' },
            baseReject: { when: { fields: ['服装'], anyOf: ['R18'] }, reason: '基底短板' },
            fixedPositive: 'masterpiece, best quality, score_7, safe',
            fixedPositiveEnd: 'best quality, amazing quality, very aesthetic, absurdres',
            fixedNegative: 'worst quality, low quality, score_1, score_2, score_3, artist name',
            useHostNegative: true,
            targetProfile: 'krea2', promptRule: 'p',
        }],
    });
    const exported = serializeRuleSet(set);
    assert.equal(exported.version, 2);
    assert.equal(exported.rules[0].capabilityCard, '硬核写实 R18');
    assert.deepEqual(exported.rules[0].match.allOf, [['写实', '摄影'], ['硬核']]);
    assert.deepEqual(exported.rules[0].override, { when: { fields: [], allOf: [], anyOf: [], exclude: [], fieldsNonEmpty: ['画面文字'] }, reason: '文字排版' });
    assert.equal(exported.rules[0].baseReject.reason, '基底短板');
    assert.equal(exported.rules[0].fixedPositive, 'masterpiece, best quality, score_7, safe');
    assert.equal(exported.rules[0].fixedPositiveEnd, 'best quality, amazing quality, very aesthetic, absurdres');
    assert.equal(exported.rules[0].fixedNegative, 'worst quality, low quality, score_1, score_2, score_3, artist name');
    assert.equal(exported.rules[0].useHostNegative, true);
    const imported = parseImportedRuleSet(exported);
    assert.equal(imported.ok, true);
    assert.notEqual(imported.ruleSet.rules[0].id, 'r1');
    const rule = imported.ruleSet.rules[0];
    assert.equal(rule.name, '硬核写实');
    assert.equal(rule.enabled, false);
    assert.equal(rule.priority, 120);
    assert.equal(rule.capabilityCard, '硬核写实 R18');
    assert.deepEqual(rule.match.anyOf, ['/R18|NSFW/i']);
    assert.deepEqual(rule.match.exclude, ['二次元']);
    assert.deepEqual(rule.match.fieldsNonEmpty, ['画面文字']);
    assert.equal(rule.override.reason, '文字排版');
    assert.deepEqual(rule.baseReject.when.anyOf, ['R18']);
    assert.equal(rule.fixedPositive, 'masterpiece, best quality, score_7, safe');
    assert.equal(rule.fixedPositiveEnd, 'best quality, amazing quality, very aesthetic, absurdres');
    assert.equal(rule.fixedNegative, 'worst quality, low quality, score_1, score_2, score_3, artist name');
    assert.equal(rule.useHostNegative, true);

    // Clearing a guard condition during UI editing must not wipe its reason.
    const editing = normalizeRule({
        id: 'editing', targetProfile: 'qwen', promptRule: 'p',
        match: { anyOf: ['写实'] },
        override: { when: {}, reason: '仍在编辑中' },
    });
    assert.equal(editing.override.reason, '仍在编辑中');
    assert.equal(conditionHasCriteria(editing.override.when), false);
    const emptyReasonOnly = normalizeRule({ id: 'x', override: { reason: '无 when 字段' } });
    assert.equal(emptyReasonOnly.override, null);

    const badImport = parseImportedRuleSet({
        name: 'bad regex',
        rules: [{ name: 'bad', match: { anyOf: ['/[/'] }, targetProfile: 'qwen', promptRule: 'p' }],
    });
    assert.equal(badImport.ok, false);
    assert.match(badImport.error, /无效正则/);
});

test('legacy rule compatibility: planRoute reproduces old deterministic matches', () => {
    const cfg = normalizeAdapterSettings({
        version: 3,
        matchFields: ['画风判断', '画风锁'],
        rules: [
            { id: 'qwen', enabled: true, priority: 100, name: 'Qwen', regex: ['/(写实|摄影|海报)/i'], targetProfile: 'qwen', promptRule: 'p' },
            { id: 'anime', enabled: true, priority: 50, name: 'Anima', keywords: ['二次元', '动漫'], targetProfile: 'anima', promptRule: 'p' },
        ],
    });
    for (const style of ['写实摄影海报', '这是二次元动漫', '无关内容']) {
        const old = resolveRuleForStyle(cfg, style);
        const direct = planRoute({ imgthink: `画风判断: ${style}`, cfg });
        if (old) {
            assert.equal(direct.ruleId, old.rule.id, style);
            assert.equal(direct.stage, 'rule', style);
        } else {
            // v3 never leaves a routable block unmatched when a usable rule exists:
            // the legacy no-match case becomes a deterministic last-resort fallback.
            assert.equal(direct.stage, 'fallback', style);
            assert.equal(direct.reasonCode, 'fallback.lastResort', style);
        }
    }
});

test('stage 1 hard override beats base; stage 2 valid base needs no Router call', () => {
    const cfg = makeCfg();
    const base = { baseRuleId: 'qwen', baseSource: 'character' };

    const basePrepared = prepareRoute({
        imgthink: fieldsBlock(['画风判断: 写实摄影', '服装: 白衬衫', '动作: 微笑', '画面文字: 无']),
        cfg, ...base,
    });
    assert.equal(basePrepared.done, true);
    assert.equal(basePrepared.needsLlm, false);
    assert.equal(basePrepared.decision.stage, 'base');
    assert.equal(basePrepared.decision.ruleId, 'qwen');
    assert.equal(basePrepared.decision.router.attempted, false);

    const override = planRoute({
        imgthink: fieldsBlock(['画风判断: 写实摄影', '服装: 白衬衫', '动作: 微笑', '画面文字: 今夜营业']),
        cfg, ...base,
    });
    assert.equal(override.stage, 'override');
    assert.equal(override.ruleId, 'qwen');
    assert.equal(override.matchedBy, 'override');
    assert.ok(override.evidence.some((e) => e.kind === 'nonEmpty' && e.field === '画面文字'));

    // Multiple overrides: Krea's priority 120 wins over Qwen's text override.
    const both = planRoute({
        imgthink: fieldsBlock(['画风判断: 写实摄影', '服装: 硬核露骨', '动作: 硬核 R18', '画面文字: 海报标题']),
        cfg, ...base,
    });
    assert.equal(both.stage, 'override');
    assert.equal(both.ruleId, 'krea');
});

test('stage 2 base invalid/rejected goes to stage 3 and never reselects the rejected base', () => {
    const cfg = makeCfg();
    const rejected = prepareRoute({
        imgthink: fieldsBlock(['画风判断: 写实摄影', '服装: 硬核露骨', '动作: R18', '画面文字: 无']),
        cfg, baseRuleId: 'qwen', baseSource: 'chat',
    });
    // Krea's override catches photoreal hard R18 before baseReject.
    assert.equal(rejected.done, true);
    assert.equal(rejected.decision.stage, 'override');
    assert.equal(rejected.decision.ruleId, 'krea');

    // Disable Krea's override so the rejected Qwen base enters stage 3 and Qwen is excluded.
    const modified = makeCfg({
        rules: BASE_CFG.rules.map((r) => (r.id === 'krea' ? { ...r, override: null, match: {} } : r)),
    });
    const prepared = prepareRoute({
        imgthink: fieldsBlock(['画风判断: 写实摄影', '服装: 硬核露骨', '动作: R18', '画面文字: 无']),
        cfg: modified, baseRuleId: 'qwen', baseSource: 'character',
    });
    assert.equal(prepared.done, false);
    assert.equal(prepared.needsLlm, true);
    assert.equal(prepared.baseInfo.status, 'rejected');
    assert.deepEqual(prepared.excludedRuleIds, ['qwen']);
    assert.equal(prepared.candidates.some((r) => r.id === 'qwen'), false);

    const decided = resolvePreparedRoute(prepared, { ok: true, ruleId: 'qwen', reason: 'bad' });
    assert.equal(decided.router.ok, false, 'an excluded base is not accepted as an LLM decision');
    assert.equal(decided.router.errorCode, 'router.excludedRuleId');
    assert.equal(decided.stage, 'fallback', 'no ordinary rule matches, so the explicit fallback is used');
    assert.equal(decided.reasonCode, 'fallback.forcedAfterReject');
    assert.equal(decided.ruleId, 'qwen', 'explicit final fallback wins even when it was the rejected base, with a forced marker');

    // Missing/unusable base binding also degrades to stage 3.
    const missing = prepareRoute({ imgthink: '画风判断: 写实', cfg, baseRuleId: 'missing', baseSource: 'character' });
    assert.equal(missing.needsLlm, true);
    assert.equal(missing.baseInfo.status, 'invalid');
    assert.equal(missing.baseInfo.reasonCode, 'base.missingRule');
    const disabledCfg = makeCfg({ rules: BASE_CFG.rules.map((r) => (r.id === 'qwen' ? { ...r, enabled: false } : r)) });
    const disabled = prepareRoute({ imgthink: '画风判断: 写实', cfg: disabledCfg, baseRuleId: 'qwen', baseSource: 'chat' });
    assert.equal(disabled.needsLlm, true);
    assert.equal(disabled.baseInfo.status, 'invalid');
    assert.equal(disabled.baseInfo.reasonCode, 'base.unusableRule');
});

test('routingMode: rule ignores base, llm ignores base, hybrid uses it', () => {
    const imgthink = '画风判断: 写实摄影\n服装: 白衬衫';
    const rule = planRoute({ imgthink, cfg: makeCfg({ routingMode: 'rule' }), baseRuleId: 'anima', baseSource: 'character' });
    assert.equal(rule.stage, 'rule');
    assert.equal(rule.ruleId, 'qwen');
    assert.equal(rule.router.attempted, false);

    const llmPrepared = prepareRoute({ imgthink, cfg: makeCfg({ routingMode: 'llm' }), baseRuleId: 'anima', baseSource: 'character' });
    assert.equal(llmPrepared.needsLlm, true);
    assert.equal(llmPrepared.baseInfo.status, 'skippedByMode');
    const llmDecision = resolvePreparedRoute(llmPrepared, { ok: true, ruleId: 'anima', reason: '动漫台词', latencyMs: 12 });
    assert.equal(llmDecision.stage, 'llm');
    assert.equal(llmDecision.ruleId, 'anima');
    assert.equal(llmDecision.router.ok, true);
    assert.equal(llmDecision.router.latencyMs, 12);

    const hybridPrepared = prepareRoute({ imgthink, cfg: makeCfg({ routingMode: 'hybrid' }), baseRuleId: 'anima', baseSource: 'character' });
    assert.equal(hybridPrepared.done, true);
    assert.equal(hybridPrepared.decision.stage, 'base');
    assert.equal(hybridPrepared.decision.ruleId, 'anima');
});

test('llm_full mode skips base, requires a valid prompt in the outcome, and degrades on missing prompt', () => {
    const imgthink = '画风判断: 写实摄影\n服装: 白衬衫';
    const cfg = makeCfg({ routingMode: 'llm_full' });
    const prepared = prepareRoute({ imgthink, cfg, baseRuleId: 'anima', baseSource: 'character' });
    assert.equal(prepared.needsLlm, true);
    assert.equal(prepared.mode, 'llm_full');
    assert.equal(prepared.baseInfo.status, 'skippedByMode');
    assert.match(prepared.baseInfo.reason, /全流程 LLM/);

    const ok = resolvePreparedRoute(prepared, {
        ok: true, ruleId: 'krea', reason: '写实质感', prompt: 'Krea style realistic prompt for the test scene.',
    });
    assert.equal(ok.stage, 'full_llm');
    assert.equal(ok.matchedBy, 'full_llm');
    assert.equal(ok.reasonCode, 'full_llm.selected');
    assert.equal(ok.ruleId, 'krea');
    assert.equal(ok.router.ok, true);
    assert.match(describeDecision(ok), /全流程 LLM/);

    const missingPrompt = resolvePreparedRoute(prepared, { ok: true, ruleId: 'krea', reason: '缺少提示词' });
    assert.equal(missingPrompt.stage, 'rule');
    assert.equal(missingPrompt.ruleId, 'qwen');
    assert.equal(missingPrompt.router.ok, false);
    assert.equal(missingPrompt.router.errorCode, 'full.invalidPrompt');
    assert.match(missingPrompt.reason, /全流程 LLM 失败/);
});

test('full LLM messages include promptRules and parser validates schema, whitelist and selected rule format', () => {
    const cfg = makeCfg({ routingMode: 'llm_full' });
    const prepared = prepareRoute({ imgthink: '画风判断: 写实摄影', cfg });
    const messages = buildFullLlmMessages({ parsed: prepared.parsed, candidates: prepared.candidates });
    assert.equal(messages.length, 2);
    assert.match(messages[0].content, /全流程|一步式/);
    assert.match(messages[0].content, /"ruleId"/);
    assert.match(messages[0].content, /"prompt"/);
    assert.match(messages[0].content, /即使某条 promptRule 写着“只输出提示词”/);
    const payload = JSON.parse(messages[1].content);
    assert.deepEqual(payload.candidates.map((c) => c.id).sort(), ['anima', 'krea', 'qwen']);
    assert.equal(payload.candidates.find((c) => c.id === 'qwen').promptRule, ROUTER_PROMPT);
    assert.equal(payload.block.fields['画风判断'], '写实摄影');

    const candidates = prepared.candidates;
    const allRules = cfg.rules;
    const valid = parseFullLlmOutput(JSON.stringify({
        ruleId: 'anima', reason: '赛璐璐', prompt: 'Anime style portrait, cel shaded, test character, detailed line art.',
    }), candidates, allRules);
    assert.equal(valid.ok, true);
    assert.equal(valid.ruleId, 'anima');
    assert.equal(valid.reason, '赛璐璐');
    assert.match(valid.prompt, /Anime style portrait/);

    const fenced = parseFullLlmOutput('```json\n{"ruleId":"qwen","prompt":"A realistic cinematic photo of a woman in a white shirt."}\n```', candidates, allRules);
    assert.equal(fenced.ok, true);
    assert.equal(fenced.ruleId, 'qwen');
    assert.equal(fenced.reason, '');
    // Language policy comes from the explicit field, never from promptRule text.
    const englishKrea = candidates.map((rule) => (rule.id === 'krea' ? { ...rule, outputLanguage: 'en' } : rule));
    assert.equal(parseFullLlmOutput('{"ruleId":"krea","prompt":"写实画面，中文提示词"}', englishKrea, allRules).errorCode, 'full.invalidPrompt');
    const chineseQwen = candidates.map((rule) => (rule.id === 'qwen' ? { ...rule, outputLanguage: 'zh' } : rule));
    const englishForChinese = parseFullLlmOutput('{"ruleId":"qwen","prompt":"A realistic cinematic photo of a woman in a white shirt."}', chineseQwen, allRules);
    assert.equal(englishForChinese.errorCode, 'full.invalidPrompt');
    assert.match(englishForChinese.error, /中文提示词/);
    assert.equal(
        parseFullLlmOutput('{"ruleId":"qwen","prompt":"写实摄影风格，中景，冷灰蓝色雨夜光线，一位年轻女子穿着浅紫色衣物站在泥泞山路上，黑发被雨打湿贴在脸颊。"}', chineseQwen, allRules).ok,
        true,
    );
    assert.equal(parseFullLlmOutput('{"ruleId":"qwen"}', candidates, allRules).errorCode, 'router.invalidSchema');
    assert.equal(parseFullLlmOutput('{"ruleId":"qwen","prompt":"A realistic cinematic photo of a woman."', candidates, allRules).errorCode, 'router.nonJson');
    assert.equal(parseFullLlmOutput('[]', candidates, allRules).errorCode, 'router.invalidSchema');
    assert.equal(parseFullLlmOutput('{"ruleId":"nope","prompt":"A realistic cinematic photo of a woman."}', candidates, allRules).errorCode, 'router.unknownRuleId');
    assert.equal(parseFullLlmOutput('{"ruleId":"qwen","prompt":"A realistic cinematic photo of a woman.","reason":"' + '长'.repeat(300) + '"}', candidates, allRules).reason.length, 200);

    const baseKey = buildFullLlmCacheKey({ parsed: prepared.parsed, candidates, profile: 'writer:model', routingMode: 'llm_full' });
    const changedPrompt = candidates.map((rule) => (rule.id === 'qwen' ? { ...rule, promptRule: rule.promptRule + ' changed' } : rule));
    const changedKey = buildFullLlmCacheKey({ parsed: prepared.parsed, candidates: changedPrompt, profile: 'writer:model', routingMode: 'llm_full' });
    assert.notEqual(baseKey, changedKey);
    const changedLanguage = candidates.map((rule) => (rule.id === 'qwen' ? { ...rule, outputLanguage: 'zh' } : rule));
    assert.notEqual(
        baseKey,
        buildFullLlmCacheKey({ parsed: prepared.parsed, candidates: changedLanguage, profile: 'writer:model', routingMode: 'llm_full' }),
        'changing outputLanguage must invalidate cached full-LLM prompts',
    );
    const changedOriginalText = candidates.map((rule) => (rule.id === 'qwen' ? { ...rule, allowOriginalText: true } : rule));
    assert.notEqual(
        baseKey,
        buildFullLlmCacheKey({ parsed: prepared.parsed, candidates: changedOriginalText, profile: 'writer:model', routingMode: 'llm_full' }),
        'changing allowOriginalText must invalidate cached full-LLM prompts',
    );
    assert.notEqual(baseKey, buildFullLlmCacheKey({ parsed: prepared.parsed, candidates, profile: 'writer:model', routingMode: 'rule' }));
});

test('Router LLM outcomes validate strictly and degrade through rules then fallback', () => {
    const cfg = makeCfg();
    const imgthink = fieldsBlock(['画风判断: 写实摄影', '服装: 白衬衫']);
    const prepared = prepareRoute({ imgthink, cfg });
    assert.equal(prepared.needsLlm, true);

    const ok = resolvePreparedRoute(prepared, { ok: true, ruleId: 'krea', reason: '质感', latencyMs: 8 });
    assert.equal(ok.stage, 'llm');
    assert.equal(ok.ruleId, 'krea');
    assert.equal(ok.reasonCode, 'llm.selected');

    // Rule fallback after an LLM failure: Qwen's ordinary match catches 写实.
    const degraded = resolvePreparedRoute(prepared, { ok: false, errorCode: 'router.timeout', error: 'timeout', latencyMs: 4000 });
    assert.equal(degraded.stage, 'rule');
    assert.equal(degraded.ruleId, 'qwen');
    assert.equal(degraded.reasonCode, 'rule.degraded');
    assert.equal(degraded.router.ok, false);
    assert.equal(degraded.router.errorCode, 'router.timeout');
    assert.equal(degraded.router.latencyMs, 4000);

    // LLM returning an unknown ID degrades too.
    const unknown = resolvePreparedRoute(prepared, { ok: true, ruleId: 'nope', reason: 'x' });
    assert.equal(unknown.stage, 'rule');
    assert.equal(unknown.ruleId, 'qwen');
    assert.equal(unknown.router.errorCode, 'router.unknownRuleId');

    // No router outcome at all is also safe.
    const notAttempted = resolvePreparedRoute(prepared);
    assert.equal(notAttempted.stage, 'rule');
    assert.equal(notAttempted.ruleId, 'qwen');
    assert.equal(notAttempted.router.errorCode, 'router.notAttempted');

    // Unknown block: LLM fails -> no rule match -> explicit fallback.
    const noMatchPrepared = prepareRoute({ imgthink: '画风判断: 水彩植物\n服装: 白衬衫', cfg });
    const fallback = resolvePreparedRoute(noMatchPrepared, { ok: false, errorCode: 'router.nonJson', error: 'bad' });
    assert.equal(fallback.stage, 'fallback');
    assert.equal(fallback.ruleId, 'qwen');
    assert.equal(fallback.reasonCode, 'fallback.explicit');
    assert.equal(fallback.router.errorCode, 'router.nonJson');
});

test('fallback selection: explicit ignoring enabled, last-resort first usable, and error when none', () => {
    const noMatch = '画风判断: 水彩植物\n服装: 白衬衫';
    const explicitDisabled = makeCfg({
        fallbackRuleId: 'disabledFallback',
        routingMode: 'rule',
        rules: [
            ...BASE_CFG.rules,
            { id: 'disabledFallback', name: 'Disabled FB', enabled: false, priority: 1, targetProfile: 'qwen', promptRule: 'p', match: {} },
        ],
    });
    const explicit = planRoute({ imgthink: noMatch, cfg: explicitDisabled });
    assert.equal(explicit.stage, 'fallback');
    assert.equal(explicit.ruleId, 'disabledFallback');
    assert.equal(explicit.reasonCode, 'fallback.explicit');
    assert.equal(explicit.isFallback, true);

    const noFallback = makeCfg({ fallbackRuleId: '', routingMode: 'rule' });
    const lastResort = planRoute({ imgthink: noMatch, cfg: noFallback });
    assert.equal(lastResort.stage, 'fallback');
    assert.equal(lastResort.reasonCode, 'fallback.lastResort');
    assert.equal(lastResort.ruleId, 'krea', 'highest-priority usable candidate');

    const empty = planRoute({ imgthink: noMatch, cfg: makeCfg({ fallbackRuleId: '', routingMode: 'rule', rules: [] }) });
    assert.equal(empty.stage, 'error');
    assert.equal(empty.reasonCode, 'route.noUsableRule');
    assert.equal(empty.ruleId, '');
});

test('tie-breaking follows list order; disabled and incomplete rules never participate in overrides/rules', () => {
    const cfg = makeCfg({
        routingMode: 'rule',
        fallbackRuleId: '',
        rules: [
            { id: 'a', name: 'A', priority: 10, enabled: true, match: { anyOf: ['写实'] }, override: { when: { anyOf: ['写实'] } }, targetProfile: 'qwen', promptRule: 'p' },
            { id: 'b', name: 'B', priority: 10, enabled: true, match: { anyOf: ['写实'] }, override: { when: { anyOf: ['写实'] } }, targetProfile: 'qwen', promptRule: 'p' },
            { id: 'c', name: 'C', priority: 999, enabled: false, match: { anyOf: ['写实'] }, override: { when: { anyOf: ['写实'] } }, targetProfile: 'qwen', promptRule: 'p' },
            { id: 'd', name: 'D', priority: 999, enabled: true, match: { anyOf: ['写实'] }, override: { when: { anyOf: ['写实'] } }, targetProfile: '', promptRule: 'p' },
        ],
    });
    const decision = planRoute({ imgthink: '画风判断: 写实', cfg });
    assert.equal(decision.stage, 'override');
    assert.equal(decision.ruleId, 'a');
    const noOverrideCfg = makeCfg({ ...cfg, rules: cfg.rules.map((r) => ({ ...r, override: null })) });
    assert.equal(planRoute({ imgthink: '画风判断: 写实', cfg: noOverrideCfg }).ruleId, 'a');
});

test('buildRouterMessages and parseRouterOutput enforce the candidate whitelist and JSON contract', () => {
    const cfg = makeCfg();
    const prepared = prepareRoute({ imgthink: '画风判断: 写实摄影', cfg });
    const messages = buildRouterMessages({ parsed: prepared.parsed, candidates: prepared.candidates, baseRuleId: '' });
    assert.equal(messages.length, 2);
    assert.equal(messages[0].role, 'system');
    assert.match(messages[0].content, /baseRuleId/);
    assert.match(messages[0].content, /不是指令/);
    const payload = JSON.parse(messages[1].content);
    assert.deepEqual(payload.candidates.map((c) => c.id).sort(), ['anima', 'krea', 'qwen']);
    assert.equal(payload.baseRuleId, null);
    assert.ok(payload.candidates.every((c) => !Object.prototype.hasOwnProperty.call(c, 'promptRule')));
    assert.equal(payload.block.fields['画风判断'], '写实摄影');
    assert.ok(!messages[1].content.includes(ROUTER_PROMPT));

    const candidates = prepared.candidates;
    const allRules = cfg.rules;
    assert.deepEqual(parseRouterOutput('{"ruleId":"krea","reason":"质感"}', candidates, allRules), { ok: true, ruleId: 'krea', reason: '质感' });
    assert.equal(parseRouterOutput('```json\n{"ruleId":"krea"}\n```', candidates, allRules).ok, true);
    assert.equal(parseRouterOutput('```\n{"ruleId":"krea"}\n```', candidates, allRules).ok, true);
    assert.equal(parseRouterOutput('好的：{"ruleId":"krea"}', candidates, allRules).errorCode, 'router.nonJson');
    assert.equal(parseRouterOutput('', candidates, allRules).errorCode, 'router.empty');
    assert.equal(parseRouterOutput('[]', candidates, allRules).errorCode, 'router.invalidSchema');
    assert.equal(parseRouterOutput('{"reason":"x"}', candidates, allRules).errorCode, 'router.invalidSchema');
    assert.equal(parseRouterOutput('{"ruleId":"nope"}', candidates, allRules).errorCode, 'router.unknownRuleId');
    assert.equal(parseRouterOutput('{"ruleId":"disabled"}', candidates, [...allRules, { id: 'disabled', enabled: false }]).errorCode, 'router.disabledRuleId');
    const withExcluded = parseRouterOutput('{"ruleId":"qwen"}', candidates.filter((r) => r.id !== 'qwen'), allRules, { excludedRuleIds: ['qwen'] });
    assert.equal(withExcluded.errorCode, 'router.excludedRuleId');
    assert.equal(parseRouterOutput('{"ruleId":"krea"}', candidates, allRules).reason, '');
    assert.equal(parseRouterOutput('{"ruleId":"krea","reason":"' + '长'.repeat(300) + '"}', candidates, allRules).reason.length, 200);
    assert.ok(buildRouterCacheKey({ parsed: prepared.parsed, candidates, baseRuleId: '', profile: 'fast' }).length > 0);
    assert.equal(buildRouterCacheKey({ parsed: prepared.parsed, candidates, baseRuleId: '', profile: 'fast' }), buildRouterCacheKey({ parsed: prepared.parsed, candidates, baseRuleId: '', profile: 'fast' }));
    assert.notEqual(buildRouterCacheKey({ parsed: prepared.parsed, candidates, baseRuleId: 'qwen', profile: 'fast' }), buildRouterCacheKey({ parsed: prepared.parsed, candidates, baseRuleId: '', profile: 'fast' }));
    assert.notEqual(
        buildRouterCacheKey({ parsed: prepared.parsed, candidates, baseRuleId: '', profile: 'fast', routingMode: 'hybrid' }),
        buildRouterCacheKey({ parsed: prepared.parsed, candidates, baseRuleId: '', profile: 'fast', routingMode: 'rule' }),
    );
    const renamed = candidates.map((rule) => (rule.id === 'krea' ? { ...rule, name: 'Renamed Krea' } : rule));
    assert.notEqual(
        buildRouterCacheKey({ parsed: prepared.parsed, candidates: renamed, baseRuleId: '', profile: 'fast' }),
        buildRouterCacheKey({ parsed: prepared.parsed, candidates, baseRuleId: '', profile: 'fast' }),
    );
});

test('decision records persist per swipe/block in message.extra and detect stale imgthink/prompt', () => {
    const message = { mes: 'raw message text', extra: {} };
    const decision = planRoute({ imgthink: '画风判断: 写实摄影', cfg: makeCfg({ routingMode: 'rule' }) });
    assert.equal(decision.stage, 'rule');
    const record = saveBlockDecision(message, {
        swipeId: 1, blockIndex: 0, imgthink: '画风判断: 写实摄影', prompt: 'final prompt', decision, model: 'm1',
    });
    assert.equal(record.stage, 'rule');
    assert.equal(record.ruleId, 'qwen');
    assert.equal(record.ruleSetId, 'set-default');
    assert.equal(record.model, 'm1');
    assert.equal(message.mes, 'raw message text', 'decision persistence never touches message.mes');
    assert.equal(makeDecisionKey(1, 0), '1:0');

    const hit = getBlockDecision(message, { swipeId: 1, blockIndex: 0, imgthink: '画风判断: 写实摄影', prompt: 'final prompt' });
    assert.equal(hit.stale, false);
    assert.equal(hit.record.promptHash.length > 0, true);
    assert.equal(getBlockDecision(message, { swipeId: 0, blockIndex: 0 }), null);
    assert.equal(getBlockDecision(message, { swipeId: 1, blockIndex: 0, imgthink: '画风判断: 动漫', prompt: 'final prompt' }).stale, true);
    assert.deepEqual(getBlockDecision(message, { swipeId: 1, blockIndex: 0, imgthink: '画风判断: 动漫', prompt: 'changed' }).staleReasons, ['imgthink', 'prompt']);
    saveBlockDecision(message, { swipeId: 0, blockIndex: 1, imgthink: 'a', prompt: 'b', decision });
    assert.equal(Object.keys(message.extra.stImageRouter.blocks).length, 2);
});

test('character/chat binding storage and effective precedence are deterministic', () => {
    const character = { data: { extensions: {} } };
    assert.deepEqual(readCharacterBinding(character), { baseRuleId: '' });
    writeCharacterBinding(character, 'qwen');
    assert.deepEqual(readCharacterBinding(character), { baseRuleId: 'qwen' });
    assert.equal(character.data.extensions['st-image-router'].baseRuleId, 'qwen');

    const ctx = { characters: [character], characterId: 0, chatMetadata: {} };
    assert.deepEqual(readChatBinding(ctx), { baseMode: 'inherit', baseRuleId: '' });
    assert.deepEqual(resolveEffectiveBase(ctx), { baseRuleId: 'qwen', baseSource: 'character', chatMode: 'inherit' });
    writeChatBinding(ctx, { baseMode: 'rule', baseRuleId: 'krea' });
    assert.deepEqual(resolveEffectiveBase(ctx), { baseRuleId: 'krea', baseSource: 'chat', chatMode: 'rule' });
    writeChatBinding(ctx, { baseMode: 'none', baseRuleId: 'ignored' });
    assert.deepEqual(resolveEffectiveBase(ctx), { baseRuleId: '', baseSource: 'none', chatMode: 'none' });
    assert.deepEqual(readChatBinding(ctx), { baseMode: 'none', baseRuleId: '' });
    writeChatBinding(ctx, { baseMode: 'inherit' });
    assert.deepEqual(resolveEffectiveBase(ctx), { baseRuleId: 'qwen', baseSource: 'character', chatMode: 'inherit' });
    assert.deepEqual(
        resolveEffectiveBase({ ...ctx, characterId: null, chatMetadata: {} }),
        { baseRuleId: '', baseSource: '', chatMode: 'inherit' },
        'null characterId must not be coerced to character 0',
    );
    assert.deepEqual(
        resolveEffectiveBase({ ...ctx, groupId: 'group-1', chatMetadata: {} }),
        { baseRuleId: '', baseSource: '', chatMode: 'inherit' },
        'group chats do not inherit one group member character card binding',
    );
    assert.equal(describeDecision(planRoute({ imgthink: '画风判断: 写实', cfg: makeCfg({ routingMode: 'rule' }) })).includes('规则'), true);
});

test('default rule fixed prompts migrate once, survive old empty fields, and stay cleared after marker persists', () => {
    const rawRules = [
        { id: 'sir-rule-qwen-nl', targetProfile: 'qwen', promptRule: 'p' },
        { id: 'sir-rule-realistic-krea2', targetProfile: 'krea2', promptRule: 'p' },
        {
            id: 'sir-rule-anime-anima', targetProfile: '20_Anima_基础_turbo8步', promptRule: 'p',
            fixedPositive: '', fixedPositiveEnd: '', fixedNegative: '', useHostNegative: false,
        },
    ];
    const raw = {
        version: 3, routingMode: 'hybrid',
        ruleSets: [{ id: 'set-default', name: '默认规则集', rules: rawRules }],
    };
    const migrated = normalizeAdapterSettings(raw);
    assert.equal(migrated.fixedPromptDefaultsVersion, 1);
    const anima = migrated.rules.find((rule) => rule.id === 'sir-rule-anime-anima');
    assert.equal(anima.fixedPositive, 'masterpiece, best quality, score_7, safe');
    assert.equal(anima.fixedPositiveEnd, 'best quality, amazing quality, very aesthetic, absurdres');
    assert.equal(anima.fixedNegative, 'worst quality, low quality, score_1, score_2, score_3, artist name');
    assert.equal(anima.useHostNegative, true);
    const qwen = migrated.rules.find((rule) => rule.id === 'sir-rule-qwen-nl');
    assert.equal(qwen.fixedPositive, '');
    assert.equal(qwen.useHostNegative, false);

    // Existing custom fixed fields are never overwritten by the migration.
    const customRaw = JSON.parse(JSON.stringify(raw));
    customRaw.ruleSets[0].rules[2].fixedPositive = 'my custom fixed prefix';
    const custom = normalizeAdapterSettings(customRaw);
    const customAnima = custom.rules.find((rule) => rule.id === 'sir-rule-anime-anima');
    assert.equal(customAnima.fixedPositive, 'my custom fixed prefix');
    assert.equal(customAnima.fixedPositiveEnd, '');
    assert.equal(customAnima.fixedNegative, '');

    // Once the marker is persisted, intentionally cleared fields stay cleared.
    const clearedInput = JSON.parse(JSON.stringify(migrated));
    Object.assign(clearedInput.ruleSets[0].rules.find((rule) => rule.id === 'sir-rule-anime-anima'), {
        fixedPositive: '', fixedPositiveEnd: '', fixedNegative: '', useHostNegative: false,
    });
    const cleared = normalizeAdapterSettings(clearedInput);
    const clearedAnima = cleared.rules.find((rule) => rule.id === 'sir-rule-anime-anima');
    assert.equal(cleared.fixedPromptDefaultsVersion, 1);
    assert.equal(clearedAnima.fixedPositive, '');
    assert.equal(clearedAnima.fixedPositiveEnd, '');
    assert.equal(clearedAnima.fixedNegative, '');
    assert.equal(clearedAnima.useHostNegative, false);
});

test('legacy hybrid Anima promptRule migrates once to the tag-only default and respects later edits', () => {
    const legacyHybrid = '你是 Anima Base 的混合式生图提示词转写器。将 `<imgthink>` 转换为「动态前置标签 + 后置自然语言短句」的单行英文提示词。\n\n规则：1. 固定采用两段式混合结构。';
    const raw = {
        version: 3,
        routingMode: 'rule',
        ruleSets: [{ id: 'set-default', name: 'New', rules: [
            { id: 'sir-rule-anime-anima', name: 'Anima', enabled: true, targetProfile: '20_Anima_基础_turbo8步', promptRule: legacyHybrid },
        ] }],
    };
    const migrated = normalizeAdapterSettings(raw);
    assert.equal(migrated.animaTagPromptMigrationVersion, 1);
    const anima = migrated.rules.find((rule) => rule.id === 'sir-rule-anime-anima');
    assert.equal(anima.promptRule, ANIMA_PROMPT_RULE_DEFAULT);
    assert.match(anima.promptRule, /标签型提示词/);
    assert.equal(anima.enabled, true, 'migration must not touch the enable state');
    assert.equal(raw.ruleSets[0].rules[0].promptRule, legacyHybrid, 'normalization works on a copy');

    // Once the migration marker is persisted, a later user edit (even re-pasting
    // the old hybrid text) is never overwritten again.
    const pastedAgain = JSON.parse(JSON.stringify(migrated));
    pastedAgain.ruleSets[0].rules[0].promptRule = legacyHybrid;
    const afterMarker = normalizeAdapterSettings(pastedAgain);
    assert.equal(afterMarker.rules.find((rule) => rule.id === 'sir-rule-anime-anima').promptRule, legacyHybrid);
});
