import assert from 'node:assert/strict';
import test from 'node:test';
import {
    PENDING_PLACEHOLDER,
    createDefaultAdapterSettings,
    normalizeAdapterSettings,
    normalizeRule,
    parseLineList,
    compileRegexSource,
    extractStyleText,
    matchRuleText,
    matchRules,
    resolveRuleForStyle,
    findDefaultRule,
    parseImageBlocks,
    findPendingPlaceholders,
    ensureUniquePendingTokens,
    PENDING_PLACEHOLDER_PATTERN,
    replacePendingPlaceholders,
    replaceBlockPrompt,
    normalizeRuleSet,
    serializeRuleSet,
    parseImportedRuleSet,
    RULE_SET_EXPORT_FORMAT,
    sanitizePromptForTag,
    buildLlmMessages,
    cleanLlmOutput,
    validateGeneratedPrompt,
    ruleRequiresEnglishOnly,
    extractOpenAiContent,
    makeCacheKey,
    appendAdapterLog,
    MAX_LOGS,
} from '../adapter.js';

const RULE_REAL = normalizeRule({
    id: 'r-real',
    name: '写实→Krea',
    priority: 100,
    keywords: ['写实', 'realistic'],
    regex: ['/photoreal(?:istic)?/i'],
    targetProfile: 'krea2',
    promptRule: 'write krea prompt',
});
const RULE_ANIME = normalizeRule({
    id: 'r-anime',
    name: '动漫→Anima',
    priority: 50,
    keywords: ['二次元', '动漫'],
    targetProfile: '20_Anima_基础_turbo8步',
    promptRule: 'write anima tags',
});

test('default settings and normalization keep human-editable rules/options', () => {
    const d = createDefaultAdapterSettings();
    assert.equal(d.version, 3);
    assert.equal(d.enabled, false);
    assert.deepEqual(d.matchFields, ['画风判断', '画风锁']);
    assert.equal(d.concurrency, 2);
    assert.equal(d.cache, true);
    assert.equal(d.unmatched, 'skip');
    assert.equal(d.defaultRuleId, '');
    const n = normalizeAdapterSettings({
        enabled: 'true',
        matchFields: '画风判断\n画风锁',
        concurrency: 99,
        retries: -3,
        cache: false,
        llm: { profile: '默认', maxTokens: 999999, timeoutMs: 1, temperature: 9 },
        rules: [{ name: 'x', keywords: 'a\nb', priority: '7', targetProfile: ' krea2 ', promptRule: 'p' }],
        logs: new Array(MAX_LOGS + 5).fill({ status: 'info' }),
    });
    assert.equal(n.enabled, true);
    assert.deepEqual(n.matchFields, ['画风判断', '画风锁']);
    assert.equal(n.concurrency, 5);
    assert.equal(n.retries, 0);
    assert.equal(n.cache, false);
    assert.equal(n.llm.maxTokens, 32768);
    assert.equal(n.llm.timeoutMs, 5000);
    assert.equal(n.llm.temperature, 2);
    assert.deepEqual(n.rules[0].keywords, ['a', 'b']);
    assert.equal(n.rules[0].priority, 7);
    assert.equal(n.rules[0].targetProfile, 'krea2');
    assert.equal(n.logs.length, MAX_LOGS);
    // empty matchFields means whole imgthink (must not fall back to defaults)
    const whole = normalizeAdapterSettings({ matchFields: [] });
    assert.deepEqual(whole.matchFields, []);
});

test('extractStyleText reads only configured fields from imgthink', () => {
    const think = '类型: 单人\n画风判断: 半写实厚涂奇幻插画\n角色特征: 写实摄影风格的长袍\n画风锁: 写实、电影感\n光线: 暖色';
    const s = extractStyleText(think, ['画风判断', '画风锁']);
    assert.equal(s.text, '半写实厚涂奇幻插画\n写实、电影感');
    assert.deepEqual(s.fieldsFound, ['画风判断', '画风锁']);
    assert.equal(s.isWhole, false);
    // whole-imgthink mode when empty
    const w = extractStyleText(think, []);
    assert.equal(w.text, think);
    assert.equal(w.isWhole, true);
    // field absent -> empty
    assert.equal(extractStyleText('类型: 单人\n没有风格字段', ['画风判断']).text, '');
    // markdown bold and colon variants
    assert.equal(extractStyleText('**画风判断**：日系动漫', ['画风判断']).text, '日系动漫');
});

test('keyword and regex matching are deterministic and case-insensitive', () => {
    assert.deepEqual(matchRuleText(RULE_REAL, '风格：写实摄影'), { matched: true, matchedBy: 'keyword', token: '写实' });
    assert.deepEqual(matchRuleText(RULE_REAL, 'Photorealistic cinematic portrait'), { matched: true, matchedBy: 'keyword', token: 'realistic' });
    const regexOnly = normalizeRule({ ...RULE_REAL, keywords: [], regex: ['/photoreal(?:istic)?/i'] });
    assert.equal(matchRuleText(regexOnly, 'PHOTOREALISTIC').matchedBy, 'regex');
    assert.equal(matchRuleText(RULE_ANIME, '写实摄影').matched, false);
    assert.equal(compileRegexSource('/abc/gi').ok, true);
    assert.equal(compileRegexSource('/[/').ok, false);
});

test('priority selects first matching enabled rule and skips incomplete rules', () => {
    const low = normalizeRule({ ...RULE_ANIME, priority: 10 });
    const high = normalizeRule({ ...RULE_REAL, priority: 200 });
    const disabled = normalizeRule({ ...RULE_REAL, id: 'disabled', priority: 999, enabled: false });
    const noTarget = normalizeRule({ ...RULE_REAL, id: 'no-target', priority: 999, targetProfile: '' });
    const noPrompt = normalizeRule({ ...RULE_REAL, id: 'no-prompt', priority: 999, promptRule: '' });
    const list = [low, high, disabled, noTarget, noPrompt];
    let m = matchRules(list, '这是二次元动漫，也是写实摄影');
    assert.equal(m.rule.id, 'r-real');
    assert.equal(m.token, '写实');
    m = matchRules(list, '只有二次元动漫');
    assert.equal(m.rule.id, 'r-anime');
    assert.equal(matchRules([disabled, noTarget, noPrompt, RULE_ANIME], '写实'), null);
    assert.equal(matchRules([], '写实'), null);
});

test('unmatched style falls back to the configured default rule (ignoring keywords and enabled flag)', () => {
    const fallbackRule = normalizeRule({
        id: 'fallback-anima',
        name: '默认 → Anima',
        enabled: false,
        priority: 1,
        keywords: ['永远不匹配的关键词'],
        regex: [],
        targetProfile: '20_Anima_基础_turbo8步',
        promptRule: '只输出英文标签',
    });
    const skipCfg = normalizeAdapterSettings({ unmatched: 'skip', defaultRuleId: 'fallback-anima', rules: [RULE_ANIME, fallbackRule] });
    assert.equal(skipCfg.unmatched, 'skip');
    assert.equal(resolveRuleForStyle(skipCfg, '完全没有命中任何规则'), null);

    const fallbackCfg = normalizeAdapterSettings({ unmatched: 'fallback', defaultRuleId: 'fallback-anima', rules: [RULE_ANIME, fallbackRule] });
    assert.equal(fallbackCfg.unmatched, 'fallback');
    assert.equal(fallbackCfg.defaultRuleId, 'fallback-anima');
    const fallback = resolveRuleForStyle(fallbackCfg, '完全没有命中任何规则');
    assert.equal(fallback.isFallback, true);
    assert.equal(fallback.matchedBy, 'fallback');
    assert.equal(fallback.token, '');
    assert.equal(fallback.rule.id, 'fallback-anima');
    assert.equal(fallback.rule.targetProfile, '20_Anima_基础_turbo8步');

    // A real hit still wins over the fallback.
    const direct = resolveRuleForStyle(fallbackCfg, '这一轮是二次元动漫');
    assert.equal(direct.isFallback, false);
    assert.equal(direct.rule.id, 'r-anime');

    // Unknown unmatched values normalize to skip; invalid/missing default rules never throw.
    const legacy = normalizeAdapterSettings({ unmatched: 'something-else', defaultRuleId: 'fallback-anima', rules: [fallbackRule] });
    assert.equal(legacy.unmatched, 'skip');
    const missing = normalizeAdapterSettings({ unmatched: 'fallback', defaultRuleId: 'missing', rules: [RULE_ANIME] });
    assert.equal(findDefaultRule(missing), null);
    assert.equal(resolveRuleForStyle(missing, '完全没有命中任何规则'), null);
    const incomplete = normalizeAdapterSettings({
        unmatched: 'fallback',
        defaultRuleId: 'bad',
        rules: [{ id: 'bad', name: '缺目标', keywords: ['x'], targetProfile: '', promptRule: '' }],
    });
    assert.equal(findDefaultRule(incomplete), null);
    assert.equal(resolveRuleForStyle(incomplete, '完全没命中'), null);
});

test('parseImageBlocks finds only imgthink blocks and extracts anchors/placeholder', () => {
    const msg = [
        '<image><imgthink>画风判断: 写实摄影\n角色特征: red hair</imgthink>image###__SIR_IMGTHINK_PENDING__###</image>',
        '<image><imgthink>画风判断: 日系动漫</imgthink><regex>她转身回望。</regex>image###老提示词###</image>',
    ].join('\n');
    const blocks = parseImageBlocks(msg);
    assert.equal(blocks.length, 2);
    assert.equal(blocks[0].index, 0);
    assert.equal(blocks[0].hasPlaceholder, true);
    assert.equal(blocks[0].originalPrompt, PENDING_PLACEHOLDER);
    assert.equal(blocks[1].index, 1);
    assert.equal(blocks[1].hasPlaceholder, false);
    assert.equal(blocks[1].originalPrompt, '老提示词');
    assert.equal(blocks[1].regexAnchor, '她转身回望。');
    assert.equal(parseImageBlocks('no images here').length, 0);
});

test('ensureUniquePendingTokens renumbers duplicate tokens per message and stays idempotent', () => {
    const block = (n) => `<image><imgthink>画风判断: 写实 ${n}</imgthink>image###${PENDING_PLACEHOLDER}###</image>`;
    const msg = [block(1), block(2), block(3), block(4)].join('\n');
    assert.equal(findPendingPlaceholders(msg).length, 4);
    assert.equal(PENDING_PLACEHOLDER_PATTERN.test(`image###${PENDING_PLACEHOLDER}###`), true);
    assert.equal(PENDING_PLACEHOLDER_PATTERN.test('image###__SIR_IMGTHINK_PENDING_4__###'), true);

    const first = ensureUniquePendingTokens(msg);
    assert.equal(first.changed, true);
    assert.equal(first.count, 4);
    assert.deepEqual(
        findPendingPlaceholders(first.text).map((entry) => entry.token),
        ['__SIR_IMGTHINK_PENDING_1__', '__SIR_IMGTHINK_PENDING_2__', '__SIR_IMGTHINK_PENDING_3__', '__SIR_IMGTHINK_PENDING_4__'],
    );
    assert.equal(first.text.includes('image###__SIR_IMGTHINK_PENDING__###'), false);

    const again = ensureUniquePendingTokens(first.text);
    assert.equal(again.changed, false);
    assert.equal(again.text, first.text);

    // Explicitly numbered tokens that collide are also repaired.
    const collision = '<image><imgthink>x</imgthink>image###__SIR_IMGTHINK_PENDING_2__###</image><image><imgthink>y</imgthink>image###__SIR_IMGTHINK_PENDING_2__###</image>';
    const repaired = ensureUniquePendingTokens(collision);
    assert.equal(repaired.changed, true);
    assert.deepEqual(
        findPendingPlaceholders(repaired.text).map((entry) => entry.token),
        ['__SIR_IMGTHINK_PENDING_1__', '__SIR_IMGTHINK_PENDING_2__'],
    );
    assert.deepEqual(ensureUniquePendingTokens('no placeholders'), { text: 'no placeholders', changed: false, count: 0 });
});

test('parseImageBlocks supports numbered placeholders and pendingIndex skips non-pending blocks', () => {
    const msg = [
        '<image><imgthink>画风判断: 写实 A</imgthink>image###plain prompt###</image>',
        '<image><imgthink>画风判断: 写实 B</imgthink>image###__SIR_IMGTHINK_PENDING_1__###</image>',
        '<image><imgthink>画风判断: 写实 C</imgthink>image###__SIR_IMGTHINK_PENDING__###</image>',
    ].join('\n');
    const blocks = parseImageBlocks(msg);
    assert.equal(blocks.length, 3);
    assert.equal(blocks[0].hasPlaceholder, false);
    assert.equal(blocks[0].pendingIndex, -1);
    assert.equal(blocks[1].hasPlaceholder, true);
    assert.equal(blocks[1].pendingIndex, 0);
    assert.equal(blocks[1].pendingToken, '__SIR_IMGTHINK_PENDING_1__');
    assert.equal(blocks[2].hasPlaceholder, true);
    assert.equal(blocks[2].pendingIndex, 1);
    assert.equal(blocks[2].pendingToken, '__SIR_IMGTHINK_PENDING__');
});

test('placeholders in reasoning or outside <image> blocks are not numbered or replaced', () => {
    const think = '<think_nya>只能写 image###__SIR_IMGTHINK_PENDING__### ，不要写模型名</think_nya>';
    const block = (n) => `<image><imgthink>画面 ${n}</imgthink>image###__SIR_IMGTHINK_PENDING__###</image>`;
    const msg = `${think}\n\n${block(1)}\n${block(2)}\n${block(3)}`;
    assert.equal(findPendingPlaceholders(msg).length, 3);
    const norm = ensureUniquePendingTokens(msg);
    assert.equal(norm.changed, true);
    assert.equal(norm.count, 3);
    assert.ok(norm.text.includes(think), 'reasoning placeholder mention stays untouched');
    assert.deepEqual(
        findPendingPlaceholders(norm.text).map((entry) => entry.token),
        ['__SIR_IMGTHINK_PENDING_1__', '__SIR_IMGTHINK_PENDING_2__', '__SIR_IMGTHINK_PENDING_3__'],
    );
    const out = replacePendingPlaceholders(norm.text, new Map([[0, 'alpha prompt'], [1, 'beta prompt'], [2, 'gamma prompt']]));
    assert.equal(out.replaced, 3);
    assert.equal(out.kept, 0);
    assert.ok(out.text.includes(think));
    assert.ok(out.text.includes('image###alpha prompt###'));
    assert.ok(out.text.includes('image###beta prompt###'));
    assert.ok(out.text.includes('image###gamma prompt###'));
    assert.equal(findPendingPlaceholders(out.text).length, 0);
    // 3 real blocks + the untouched reasoning mention.
    assert.equal((out.text.match(/image###/g) || []).length, 4);

    const inThink = '<image><imgthink>说明: image###__SIR_IMGTHINK_PENDING__###</imgthink>image###old prompt###</image>';
    const parsed = parseImageBlocks(inThink);
    assert.equal(parsed[0].hasPlaceholder, false, 'placeholder inside imgthink body is not a block placeholder');
});

test('replacePendingPlaceholders accepts numbered tokens and maps by pending order', () => {
    const msg = 'A\n<image><imgthink>x</imgthink>image###__SIR_IMGTHINK_PENDING_1__###</image>\n'
        + 'B\n<image><imgthink>y</imgthink>image###__SIR_IMGTHINK_PENDING_2__###</image>';
    const r = replacePendingPlaceholders(msg, new Map([[0, 'first prompt'], [1, 'second prompt']]));
    assert.equal(r.replaced, 2);
    assert.equal(r.kept, 0);
    assert.ok(r.text.includes('image###first prompt###'));
    assert.ok(r.text.includes('image###second prompt###'));
    assert.equal(r.text.includes('SIR_IMGTHINK_PENDING'), false);
});

test('replacePendingPlaceholders maps by placeholder order and sanitizes prompt', () => {
    const msg = `A\n<image><imgthink>x</imgthink>image###${PENDING_PLACEHOLDER}###</image>\nB\n<image><imgthink>y</imgthink>image###${PENDING_PLACEHOLDER}###</image>`;
    const map = new Map([[0, 'English prompt with\nnewline and ### marker']]);
    const r = replacePendingPlaceholders(msg, map);
    assert.equal(r.replaced, 1);
    assert.equal(r.kept, 1);
    assert.ok(r.text.includes('image###English prompt with newline and # # # marker###'));
    assert.ok(r.text.includes(`image###${PENDING_PLACEHOLDER}###`));
    const all = replacePendingPlaceholders(msg, new Map([[0, 'a'], [1, 'b']]));
    assert.equal(all.replaced, 2);
    assert.ok(all.text.includes('image###a###') && all.text.includes('image###b###'));
    assert.equal(sanitizePromptForTag(' a  b\n c###d '), 'a b c# # #d');
});

test('buildLlmMessages uses human prompt rule as system and imgthink as user', () => {
    const msgs = buildLlmMessages({ rule: RULE_REAL, imgthink: '画风判断: 写实摄影' });
    assert.equal(msgs.length, 2);
    assert.equal(msgs[0].role, 'system');
    assert.equal(msgs[0].content, 'write krea prompt');
    assert.equal(msgs[1].role, 'user');
    assert.ok(msgs[1].content.includes('<imgthink>') && msgs[1].content.includes('画风判断: 写实摄影'));
});

test('cleanLlmOutput and validateGeneratedPrompt enforce a plain single prompt', () => {
    assert.equal(cleanLlmOutput('```\n提示词：Sunlit forest.\n```'), 'Sunlit forest.');
    assert.equal(cleanLlmOutput('<think>secret</think>\n[route:Krea] A quiet room.'), 'A quiet room.');
    assert.equal(cleanLlmOutput('image###A girl by the window.###'), 'A girl by the window.');
    assert.equal(cleanLlmOutput('"A girl by the window."'), 'A girl by the window.');
    assert.equal(cleanLlmOutput('1girl, solo\noutdoors'), '1girl, solo outdoors');
    assert.equal(validateGeneratedPrompt('').ok, false);
    assert.equal(validateGeneratedPrompt('short').ok, false);
    assert.equal(validateGeneratedPrompt('A girl by the window.').ok, true);
    assert.equal(validateGeneratedPrompt('<imgthink>bad</imgthink>').ok, false);
    assert.equal(validateGeneratedPrompt('```bad```').ok, false);
    assert.equal(validateGeneratedPrompt('keep ${"name":"x"}$').ok, false);
    assert.equal(validateGeneratedPrompt('x'.repeat(6001)).ok, false);
});

test('English rules reject Chinese tag output; Qwen poster text exception still passes', () => {
    const animaRule = {
        promptRule: '你是 Anima 动漫插画模型的生图提示词编译器。只输出一行英文逗号分隔的简洁标签/短语（Danbooru 风格 tag prompt）。',
    };
    const kreaRule = {
        promptRule: '写实模型的英文自然语言生图提示词转写器。只输出一段英文自然语言画面描述。',
    };
    const qwenRule = {
        promptRule: 'Qwen-Image-2.1 的英文自然语言生图提示词转写器。除需要渲染在画面上的原文文字外，其余描述一律使用英文；若包含海报设计或「画面文字」字段，按原文准确保留画面文字。',
    };
    assert.equal(ruleRequiresEnglishOnly(animaRule), true);
    assert.equal(ruleRequiresEnglishOnly(kreaRule), true);
    assert.equal(ruleRequiresEnglishOnly(qwenRule), false);
    assert.equal(ruleRequiresEnglishOnly({ promptRule: '输出中文标签' }), false);

    const chineseTags = '杰作，最佳质量，动漫风格，赛璐璐上色，干净线稿，1girl，单人，黑色头发，蓝色眼睛';
    const rejected = validateGeneratedPrompt(chineseTags, animaRule);
    assert.equal(rejected.ok, false);
    assert.match(rejected.error, /英文|CJK/);
    assert.equal(validateGeneratedPrompt(chineseTags, kreaRule).ok, false);
    assert.equal(validateGeneratedPrompt('masterpiece, best quality, anime style, cel shading, 1girl, solo, blue eyes', animaRule).ok, true);
    // Qwen may carry the text that must be rendered on a poster; English rules do not get this exemption.
    const posterPrompt = 'A minimal exhibition poster displaying the text 新品发布会 in bold red typography.';
    assert.equal(validateGeneratedPrompt(posterPrompt, qwenRule).ok, true);
    assert.equal(validateGeneratedPrompt(posterPrompt, kreaRule).ok, false);
});

test('replaceBlockPrompt updates only the chosen block final prompt after </imgthink>', () => {
    const make = (id, prompt) => [
        '<image>',
        '<imgthink>',
        `主体: 画面${id}`,
        '画风判断: 二次元动漫 / 日系赛璐璐',
        '示例占位 image###说明文字### 仅在思考块内',
        '</imgthink>',
        `image###${prompt}###`,
        '</image>',
    ].join('\n');
    const message = `前文\n${make(1, 'first old prompt, 1girl')}\n${make(2, '杰作，中文旧标签')}\n后文`;
    const replaced = replaceBlockPrompt(message, 1, 'masterpiece, best quality, anime style, 1girl, solo');
    assert.equal(replaced.changed, true);
    assert.ok(replaced.text.includes('image###masterpiece, best quality, anime style, 1girl, solo###'));
    assert.ok(!replaced.text.includes('杰作，中文旧标签'));
    assert.ok(replaced.text.includes('first old prompt, 1girl'), 'other block untouched');
    assert.ok(replaced.text.includes('示例占位 image###说明文字### 仅在思考块内'), 'imgthink body untouched');
    assert.ok(replaced.text.includes('前文') && replaced.text.includes('后文'));
    const blocks = parseImageBlocks(replaced.text);
    assert.equal(blocks.length, 2);
    assert.equal(blocks[1].originalPrompt, 'masterpiece, best quality, anime style, 1girl, solo');
    assert.equal(replaceBlockPrompt(message, 9, 'x').changed, false);
    assert.equal(replaceBlockPrompt(message, 0, '   ').changed, false);
});

test('OpenAI content extraction and cache keys behave correctly', () => {
    const ex = extractOpenAiContent({ choices: [{ finish_reason: 'stop', message: { content: ' prompt ', reasoning_content: 'why' } }] });
    assert.equal(ex.content, ' prompt ');
    assert.equal(ex.finishReason, 'stop');
    assert.equal(ex.hasReasoning, true);
    assert.equal(ex.reasoningLength, 3);
    assert.equal(extractOpenAiContent({}).content, '');
    const k1 = makeCacheKey({ chatId: 'c', messageId: 1, blockIndex: 0, rule: RULE_REAL, imgthink: 'x' });
    const k2 = makeCacheKey({ chatId: 'c', messageId: 1, blockIndex: 0, rule: RULE_REAL, imgthink: 'x' });
    const k3 = makeCacheKey({ chatId: 'c', messageId: 1, blockIndex: 0, rule: { ...RULE_REAL, promptRule: 'different' }, imgthink: 'x' });
    assert.equal(k1, k2);
    assert.notEqual(k1, k3);
});

test('appendAdapterLog appends and caps logs', () => {
    const s = { logs: [] };
    for (let i = 0; i < MAX_LOGS + 10; i += 1) appendAdapterLog(s, { status: 'info', message: `m${i}` });
    assert.equal(s.logs.length, MAX_LOGS);
    assert.equal(s.logs.at(-1).message, `m${MAX_LOGS + 9}`);
    assert.ok(s.logs[0].time > 0);
    assert.equal(parseLineList('a\r\nb\na\n\n').length, 2);
});

test('legacy flat rules migrate into a default rule set; rule sets stay selectable', () => {
    const legacy = normalizeAdapterSettings({
        rules: [
            { name: '写实', keywords: ['写实'], targetProfile: 'krea2', promptRule: 'p1' },
            { name: '动漫', keywords: ['动漫'], targetProfile: 'anima', promptRule: 'p2' },
        ],
    });
    assert.equal(legacy.ruleSets.length, 1);
    assert.equal(legacy.ruleSets[0].name, '默认规则集');
    assert.equal(legacy.activeRuleSetId, legacy.ruleSets[0].id);
    assert.equal(legacy.rules.length, 2);
    assert.equal(legacy.rules, legacy.ruleSets[0].rules, 'cfg.rules aliases the active set rules array');
    assert.equal(legacy.rules[1].targetProfile, 'anima');

    const defaults = createDefaultAdapterSettings();
    assert.equal(defaults.ruleSets.length, 1);
    assert.equal(defaults.activeRuleSetId, defaults.ruleSets[0].id);
    assert.equal(defaults.rules, defaults.ruleSets[0].rules);

    const sets = normalizeAdapterSettings({
        ruleSets: [
            { id: 'set-a', name: 'A 集', rules: [{ name: 'real', keywords: ['写实'], promptRule: 'p' }] },
            { id: 'set-b', name: 'B 集', rules: [{ name: 'anime', keywords: ['动漫'], promptRule: 'q' }] },
        ],
        activeRuleSetId: 'set-b',
        rules: [{ name: 'ignored legacy', keywords: ['不该生效'] }],
    });
    assert.equal(sets.ruleSets.length, 2);
    assert.equal(sets.activeRuleSetId, 'set-b');
    assert.equal(sets.rules.length, 1);
    assert.equal(sets.rules[0].name, 'anime', 'top-level legacy rules are ignored when ruleSets exist');
    assert.equal(sets.rules, sets.ruleSets[1].rules);

    const fallback = normalizeAdapterSettings({
        ruleSets: [{ id: 'set-only', name: 'Only', rules: [] }],
        activeRuleSetId: 'missing-id',
    });
    assert.equal(fallback.activeRuleSetId, 'set-only');
    assert.equal(fallback.rules.length, 0);
});

test('serializeRuleSet / parseImportedRuleSet round-trip with fresh ids and validation', () => {
    const sourceSet = normalizeRuleSet({
        id: 'set-src',
        name: '我的规则集',
        rules: [
            { id: 'rule-a', name: '写实', enabled: true, priority: 120, keywords: ['写实', '真实'], regex: ['/photoreal/i'], targetProfile: 'krea2', fixedPositive: 'cinematic', fixedPositiveEnd: 'film grain', fixedNegative: 'deformed', useHostNegative: true, promptRule: 'prompt A' },
            { id: 'rule-b', name: '停用规则', enabled: false, priority: 50, keywords: ['停用'], targetProfile: 'anima', promptRule: 'prompt B' },
        ],
    });
    const exported = serializeRuleSet(sourceSet);
    assert.equal(exported.format, RULE_SET_EXPORT_FORMAT);
    assert.equal(exported.version, 2);
    assert.equal(exported.name, '我的规则集');
    assert.equal(exported.rules.length, 2);
    assert.equal(exported.rules[0].id, undefined, 'ids are not exported');
    assert.deepEqual(exported.rules[0].keywords, ['写实', '真实']);
    assert.equal(exported.rules[0].fixedPositive, 'cinematic');
    assert.equal(exported.rules[0].fixedPositiveEnd, 'film grain');
    assert.equal(exported.rules[0].fixedNegative, 'deformed');
    assert.equal(exported.rules[0].useHostNegative, true);

    const parsed = parseImportedRuleSet(JSON.stringify(exported));
    assert.equal(parsed.ok, true);
    assert.notEqual(parsed.ruleSet.id, 'set-src');
    assert.notEqual(parsed.ruleSet.id, 'rule-a');
    assert.equal(parsed.ruleSet.name, '我的规则集');
    assert.equal(parsed.ruleSet.rules.length, 2);
    assert.equal(parsed.ruleSet.rules[0].name, '写实');
    assert.equal(parsed.ruleSet.rules[0].priority, 120);
    assert.equal(parsed.ruleSet.rules[0].enabled, true);
    assert.equal(parsed.ruleSet.rules[1].enabled, false);
    assert.deepEqual(parsed.ruleSet.rules[0].regex, ['/photoreal/i']);
    assert.equal(parsed.ruleSet.rules[0].fixedPositive, 'cinematic');
    assert.equal(parsed.ruleSet.rules[0].fixedPositiveEnd, 'film grain');
    assert.equal(parsed.ruleSet.rules[0].fixedNegative, 'deformed');
    assert.equal(parsed.ruleSet.rules[0].useHostNegative, true);
    assert.equal(parsed.ruleSet.rules[1].fixedPositive, '');
    assert.equal(parsed.ruleSet.rules[1].useHostNegative, false);
    assert.notEqual(parsed.ruleSet.rules[0].id, parsed.ruleSet.rules[1].id);

    // Bare rules array and wrapped { rules } are also accepted.
    const bareArray = parseImportedRuleSet(JSON.stringify([{ name: 'A', keywords: ['a'], promptRule: 'p' }]));
    assert.equal(bareArray.ok, true);
    assert.equal(bareArray.ruleSet.rules.length, 1);
    assert.equal(bareArray.ruleSet.name, '导入规则集');
    const wrappedRules = parseImportedRuleSet({ name: '包装', rules: [{ name: 'B', keywords: ['b'], promptRule: 'q' }] });
    assert.equal(wrappedRules.ok, true);
    assert.equal(wrappedRules.ruleSet.name, '包装');

    assert.equal(parseImportedRuleSet('{not json').ok, false);
    assert.equal(parseImportedRuleSet(JSON.stringify({ name: 'x' })).ok, false);
    assert.equal(parseImportedRuleSet(JSON.stringify({ rules: [123] })).ok, false);
    assert.equal(parseImportedRuleSet(null).ok, false);
});
