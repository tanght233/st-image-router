/**
 * st-image-router v2 — imgthink prompt adapter pure logic.
 *
 * The plugin reads only the <imgthink> planning block from a message, matches
 * human-edited link rules (keywords / regex against selected style fields),
 * asks the configured LLM to rewrite it using that rule's editable prompt rule,
 * and hands the rewritten prompt to st-chatu8's native image generation flow.
 *
 * This module is side-effect free so it can be unit-tested in Node.
 */

export const SETTINGS_KEY = 'st-image-router';
export const PENDING_PLACEHOLDER = '__SIR_IMGTHINK_PENDING__';
/**
 * st-chatu8 creates one native image button per distinct dataset.link value.
 * Multiple blocks carrying the identical placeholder therefore collapse into
 * a single button. Pending tokens may carry a unique numeric suffix to keep
 * every block's button distinct while remaining backwards compatible with
 * the original unnumbered token.
 */
export const PENDING_TOKEN_SOURCE = '__SIR_IMGTHINK_PENDING(?:_\\d+)?__';
export const PENDING_PLACEHOLDER_PATTERN = new RegExp(`image###\\s*${PENDING_TOKEN_SOURCE}\\s*###`);
const PENDING_TOKEN_EXTRACT = new RegExp(PENDING_TOKEN_SOURCE);
const IMAGE_BLOCK_SOURCE = '<image\\b[^>]*>([\\s\\S]*?)<\\/image>';
export const ROUTE_EVENT = 'st-image-router:updated';
export const MAX_LOGS = 160;
export const MAX_PROCESSED_LOGS = 80;
export const RULE_SET_EXPORT_FORMAT = 'st-image-router-ruleset';
export const SETTINGS_VERSION = 3;
const FIXED_PROMPT_DEFAULTS_VERSION = 1;
const ANIMA_TAG_PROMPT_MIGRATION_VERSION = 1;
const RULE_LANGUAGE_POLICY_VERSION = 1;
export const RULE_OUTPUT_LANGUAGES = Object.freeze(['auto', 'zh', 'en']);
// Precise marker of the legacy "hybrid" Anima promptRule (dynamic tag prefix
// + 2–3 natural-language sentences). Only a rule whose promptRule still
// contains it is migrated once to the built-in tag-only default; any other
// custom text, and later user re-edits, are left untouched.
const LEGACY_ANIMA_HYBRID_PROMPT_MARKER = 'Anima Base 的混合式生图提示词转写器';
// One-time migration defaults for the bundled default rule set. Once the
// marker is persisted, clearing a field in the UI stays cleared.
const FIXED_PROMPT_RULE_DEFAULTS = Object.freeze({
    'sir-rule-qwen-nl': Object.freeze({
        fixedPositive: '',
        fixedPositiveEnd: '',
        fixedNegative: '',
        useHostNegative: false,
    }),
    'sir-rule-realistic-krea2': Object.freeze({
        fixedPositive: '',
        fixedPositiveEnd: '',
        fixedNegative: '',
        useHostNegative: false,
    }),
    'sir-rule-anime-anima': Object.freeze({
        fixedPositive: 'masterpiece, best quality, score_7, safe',
        fixedPositiveEnd: 'best quality, amazing quality, very aesthetic, absurdres',
        fixedNegative: 'worst quality, low quality, score_1, score_2, score_3, artist name',
        useHostNegative: true,
    }),
});
export const DECISION_STORAGE_KEY = 'stImageRouter';
export const EMPTY_FIELD_SENTINELS = Object.freeze([
    '无', '无文字', '没有', '暂无', '不适用', 'none', 'n/a', 'na', 'null', 'nil', '-', '—',
]);

// Labels may legitimately contain slashes, brackets, punctuation, or be
// longer than 30 characters in old user configs. Take the text before the
// first colon instead of whitelisting characters (keep bullets/bold support).
const FIELD_LABEL_LINE = /^\s*(?:[-*•]\s+)?(?:\*\*)?([^:：\r\n]{1,80}?)(?:\*\*)?\s*[:：]\s*(.*)$/;
const REGEX_TERM_LITERAL = /^\/([\s\S]+)\/([dgimsuvy]*)$/;

export const DEFAULT_LLM_TEMPLATE = `你是生图提示词转写器。用户会给你一个 <imgthink> 画面规划块。请根据系统规则把它改写成适合目标模型的最终提示词。

通用要求：
- 只输出最终生图提示词本身：不要输出中文说明、思考过程、标题、Markdown、代码块、引号、XML 标签或 [route:...] 标签。
- 严格保留 imgthink 中的主体、人数、动作、表情、姿态、外貌特征、服装、构图/视角、光线、环境与画风；不要新增、删减或改变重要视觉事实。
- 如果 imgthink 中有已展开的角色/服装文字，请自然融入；忽略仅用于内部识别的角色名，除非规则明确要求保留。若出现未展开的 \${...}\$ 槽位调用串，不要照抄到输出里。
- 最终提示词只写一行，不要包含负面句。`;

export const NL_PROMPT_RULE_DEFAULT = `你是 Krea 2 / Qwen-Image-2.1 可共用的英文自然语言生图提示词转写器。根据用户提供的 <imgthink> 画面规划，写出适合目标模型的英文自然语言提示词。

规则：
1. 只输出一段完整、连贯的英文自然语言画面描述（约 80–130 个英文单词），整段写在一行；不要输出中文、解释、Markdown、代码块、标题、引号或 [route:...] 标签。
2. 保留 imgthink 的主体、人数、动作、表情、姿态、外貌、服装、镜头/构图、光线、环境、色彩和画风判断；不要新增或删减重要视觉事实。
3. 把角色槽/服装槽等已展开的外貌与服装描述自然融入描述；不要用逗号堆叠 tag 串，不要写权重括号，不要写负面句。
4. 不要照抄任何未展开的 \${...}\$ 槽位调用串或仅用于内部识别的角色姓名。`;

export const ANIMA_PROMPT_RULE_DEFAULT = `你是 Anima 动漫插画模型的生图提示词编译器。根据用户提供的 <imgthink> 画面规划，生成适合 Anima 的标签型提示词。

规则：
1. 只输出一行英文逗号分隔的标签/短语（Danbooru 风格 tag prompt）；不要输出英文长句、中文说明、解释、Markdown、代码块或 [route:...] 标签。
2. 标签顺序：质量/画风标签 → 人数/主体 → 角色外貌、表情 → 动作 → 服装 → 构图/视角 → 场景/背景 → 光线/氛围 → 其他可见细节。
3. 保留 imgthink 中的发色、瞳色、外貌、服装、动作、表情、构图、光线、环境和画风判断；不要添加画面中不存在的内容。
4. 将已展开的角色/服装描述压缩成简洁标签；不要把未展开的 \${...}\$ 调用串、角色姓名、权重括号或负面句写进输出。`;

export const QWEN_PROMPT_RULE_DEFAULT = NL_PROMPT_RULE_DEFAULT.replace(
    '你是 Krea 2 / Qwen-Image-2.1 可共用的英文自然语言生图提示词转写器。根据用户提供的 <imgthink> 画面规划，写出适合目标模型的英文自然语言提示词。',
    '你是 Qwen-Image-2.1 的英文自然语言生图提示词转写器。根据用户提供的 <imgthink> 画面规划，写出适合 Qwen-Image-2.1 的英文自然语言提示词。',
);

export function makeId(prefix = 'sir') {
    try {
        if (globalThis.crypto?.randomUUID) return `${prefix}-${globalThis.crypto.randomUUID()}`;
    } catch { /* ignore */ }
    return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function parseLineList(value) {
    const list = Array.isArray(value) ? value : String(value ?? '').split(/\r?\n/);
    const out = [];
    const seen = new Set();
    for (const item of list) {
        const s = String(item ?? '').trim();
        if (!s || seen.has(s)) continue;
        seen.add(s);
        out.push(s);
    }
    return out;
}

export function escapeRegExp(text) {
    return String(text ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Supports /pattern/flags or a raw pattern string. */
export function compileRegexSource(source) {
    const text = String(source ?? '').trim();
    if (!text) return { ok: false, error: '空正则' };
    let pattern = text;
    let flags = '';
    const literal = text.match(/^\/([\s\S]+)\/([dgimsuvy]*)$/);
    if (literal) {
        pattern = literal[1];
        flags = literal[2];
    }
    try {
        const regex = new RegExp(pattern, flags);
        return { ok: true, regex };
    } catch (error) {
        return { ok: false, error: error?.message || String(error) };
    }
}

function normalizeFieldKey(key) {
    return String(key ?? '').trim();
}

function sameFieldName(a, b) {
    return normalizeFieldKey(a).toLowerCase() === normalizeFieldKey(b).toLowerCase();
}

/** Normalize a structured routing condition while preserving legacy-friendly shapes. */
export function normalizeCondition(raw) {
    const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const allOfSource = Array.isArray(input.allOf) ? input.allOf : parseLineList(input.allOf || []);
    const allOf = [];
    for (const clause of allOfSource) {
        if (Array.isArray(clause)) {
            const group = parseLineList(clause);
            if (group.length) allOf.push(group);
        } else {
            const term = String(clause ?? '').trim();
            if (term) allOf.push(term);
        }
    }
    return {
        fields: parseLineList(input.fields || []),
        allOf,
        anyOf: parseLineList(input.anyOf || []),
        exclude: parseLineList(input.exclude || []),
        fieldsNonEmpty: parseLineList(input.fieldsNonEmpty || []),
    };
}

export function cloneCondition(condition) {
    return normalizeCondition(condition);
}

/** Whether a condition actually has any predicate (empty conditions never match). */
export function conditionHasCriteria(condition) {
    const c = normalizeCondition(condition);
    return Boolean(c.allOf.length || c.anyOf.length || c.exclude.length || c.fieldsNonEmpty.length);
}

/** Keep bare legacy regex sources as case-sensitive regex terms in the new grammar. */
function legacyRegexTerm(source) {
    const text = String(source ?? '').trim();
    if (!text) return '';
    return REGEX_TERM_LITERAL.test(text) ? text : `/${text}/`;
}

function normalizeRuleGuard(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const whenInput = raw.when && typeof raw.when === 'object' && !Array.isArray(raw.when) ? raw.when : raw;
    const when = normalizeCondition(whenInput);
    const reason = String(raw.reason ?? '').trim();
    if (!conditionHasCriteria(when)) {
        // Keep a UI-authored guard (empty when + reason) so clearing the
        // condition while editing does not wipe the reason field. Evaluation
        // and serialization still treat an empty condition as inactive.
        if (raw.when && typeof raw.when === 'object' && !Array.isArray(raw.when) && reason) return { when, reason };
        return null;
    }
    return {
        when,
        reason,
    };
}

function serializeRuleGuard(guard) {
    if (!guard || typeof guard !== 'object') return null;
    const when = normalizeCondition(guard.when || guard);
    const reason = String(guard.reason ?? '').trim();
    if (!conditionHasCriteria(when) && !reason) return null;
    return { when, reason };
}

/** Collect /pattern/flags terms that fail to compile inside a condition. */
export function conditionRegexErrors(condition) {
    const c = normalizeCondition(condition || {});
    const terms = [...c.anyOf, ...c.exclude, ...c.allOf.flatMap((clause) => (Array.isArray(clause) ? clause : [clause]))];
    const errors = [];
    for (const term of terms) {
        const raw = String(term ?? '').trim();
        if (!REGEX_TERM_LITERAL.test(raw)) continue;
        const compiled = compileRegexSource(raw);
        if (!compiled.ok) {
            if (!errors.some((entry) => entry.term === raw && entry.error === compiled.error)) {
                errors.push({ term: raw, error: compiled.error || '无效正则' });
            }
        }
    }
    return errors;
}

/** Validate regex terms in a rule's match / override / baseReject conditions. */
export function ruleRegexErrors(rule) {
    const errors = [];
    const scopes = [
        ['match', rule?.match],
        ['override', rule?.override?.when],
        ['baseReject', rule?.baseReject?.when],
    ];
    for (const [scope, condition] of scopes) {
        for (const error of conditionRegexErrors(condition)) errors.push({ scope, ...error });
    }
    return errors;
}

function clampInt(value, min, max, fallback) {
    const n = Number.parseInt(value, 10);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
}

function clampNumber(value, min, max, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
}

export function normalizeOutputLanguage(value, fallback = 'auto') {
    const raw = String(value ?? '').trim().toLowerCase();
    if (RULE_OUTPUT_LANGUAGES.includes(raw)) return raw;
    return RULE_OUTPUT_LANGUAGES.includes(fallback) ? fallback : 'auto';
}

/**
 * Legacy-only heuristic used once by settings migration and old rule-set
 * import. Runtime validation never reads promptRule to decide the language.
 * It scores positive output directives after masking naming/domain mentions
 * and negated phrase lists ("严禁英文画风词", "保留英文名" etc.).
 */
export function inferOutputLanguageFromPromptRule(promptRule) {
    const raw = String(promptRule || '');
    if (!raw.trim()) return { outputLanguage: 'auto', allowOriginalText: false };
    const allowOriginalText = /画面文字|原文文字|原文/.test(raw);
    let zhScore = 0;
    let enScore = 0;
    const clauses = raw.replace(/[`*_#]/g, ' ').split(/[。；;\n]+/);
    for (const clauseRaw of clauses) {
        let clause = clauseRaw.trim();
        if (!clause) continue;
        // Proper nouns, naming rules and on-image text are not language
        // directives for the whole prompt.
        clause = clause
            .replace(/(?:中文|英文|外文|标准|通用)名(?:字)?/g, ' ')
            .replace(/(?:英文|中文)(?:画风|摄影)(?:[/、]?(?:摄影|画风))?词?/g, ' ')
            .replace(/(?:英文|中文)(?:单词|字符)/g, ' ')
            .replace(/中文字符|汉字/g, ' ')
            .replace(/画面文字|原文文字|原文/g, ' ');
        // Drop negative phrase lists that mention a language, e.g.
        // "严禁换行、中文、解释..." or "不要输出中文".
        clause = clause.replace(
            /(?:严禁|禁止|不得|不要|不可|不能|避免|禁用|切勿|勿|不含|不包含|不出现)[^，,。；;\n]{0,20}?(?:英文|中文)[^，,。；;\n]{0,14}/g,
            ' ',
        );
        const zhMatches = clause.match(
            /纯中文|全中文|只用中文|仅用中文|一律使用中文|全部使用中文|使用中文|用中文|中文(?:自然语言|自然陈述句|陈述句|短句|句子|提示词|标签)|(?:输出|写出|生成|转写为|编译为)[^，,。；;\n]{0,14}中文/g,
        ) || [];
        const enMatches = clause.match(
            /纯英文|全英文|只用英文|仅用英文|一律使用英文|全部使用英文|使用英文|用英文|英文(?:自然语言|自然陈述句|陈述句|短句|句子|提示词|标签|逗号分隔|小写)|(?:输出|写出|生成|转写为|编译为)[^，,。；;\n]{0,14}英文/g,
        ) || [];
        zhScore += zhMatches.length;
        enScore += enMatches.length;
    }
    const outputLanguage = zhScore > enScore ? 'zh' : (enScore > zhScore ? 'en' : 'auto');
    return {
        outputLanguage,
        allowOriginalText: outputLanguage === 'en' && allowOriginalText,
    };
}

export function getRuleOutputLanguage(rule) {
    return normalizeOutputLanguage(rule?.outputLanguage);
}

export function ruleAllowsOriginalText(rule) {
    return rule?.allowOriginalText === true || rule?.allowOriginalText === 'true';
}

export function normalizeRule(raw, index = 0, options = null) {
    const input = raw && typeof raw === 'object' ? raw : {};
    const keywords = parseLineList(input.keywords || []);
    const regex = parseLineList(input.regex || []);
    const explicitLanguage = RULE_OUTPUT_LANGUAGES.includes(String(input.outputLanguage || '').trim().toLowerCase());
    let outputLanguage = explicitLanguage ? String(input.outputLanguage).trim().toLowerCase() : 'auto';
    let allowOriginalText = input.allowOriginalText === true || input.allowOriginalText === 'true';
    if (!explicitLanguage && options && options.inferLanguage) {
        // One-time migration / legacy rule-set import only. Runtime language
        // policy is always read from the explicit fields, never guessed from
        // the human-edited promptRule text.
        const inferred = inferOutputLanguageFromPromptRule(String(input.promptRule || ''));
        outputLanguage = inferred.outputLanguage;
        if (!Object.prototype.hasOwnProperty.call(input, 'allowOriginalText')) {
            allowOriginalText = inferred.allowOriginalText;
        }
    }
    let match;
    const providedMatch = input.match && typeof input.match === 'object' && !Array.isArray(input.match)
        ? normalizeCondition(input.match)
        : null;
    if (providedMatch && conditionHasCriteria(providedMatch)) {
        match = providedMatch;
        // New match is authoritative; merge legacy keywords/regex terms into
        // its anyOf instead of letting the legacy fields overwrite structured
        // fields/allOf/exclude.
        const legacyTerms = [...keywords, ...regex.map(legacyRegexTerm).filter(Boolean)];
        if (legacyTerms.length) {
            const existing = new Set(match.anyOf);
            for (const term of legacyTerms) {
                if (!existing.has(term)) {
                    existing.add(term);
                    match.anyOf.push(term);
                }
            }
        }
    } else if (providedMatch && !keywords.length && !regex.length) {
        match = providedMatch;
    } else {
        // Legacy rules are OR across keywords and regexes, scoped by the global
        // matchFields; express that as a structured anyOf clause.
        const terms = [...keywords, ...regex.map(legacyRegexTerm).filter(Boolean)];
        match = normalizeCondition({ fields: [], anyOf: terms });
    }
    return {
        id: String(input.id || makeId(`rule-${index + 1}`)),
        name: String(input.name || '').trim(),
        enabled: input.enabled !== false,
        priority: Number.isFinite(Number(input.priority)) ? Number(input.priority) : 100,
        keywords,
        regex,
        capabilityCard: String(input.capabilityCard || '').trim(),
        match,
        override: normalizeRuleGuard(input.override),
        baseReject: normalizeRuleGuard(input.baseReject),
        targetProfile: String(input.targetProfile || '').trim(),
        fixedPositive: String(input.fixedPositive || '').trim(),
        fixedPositiveEnd: String(input.fixedPositiveEnd || '').trim(),
        fixedNegative: String(input.fixedNegative || '').trim(),
        useHostNegative: input.useHostNegative === true || input.useHostNegative === 'true',
        promptRule: String(input.promptRule || ''),
        outputLanguage,
        allowOriginalText,
    };
}

export function normalizeRuleSet(raw, index = 0, options = null) {
    const input = raw && typeof raw === 'object' ? raw : {};
    const fallbackName = `规则集 ${index + 1}`;
    return {
        id: String(input.id || makeId('set')),
        name: String(input.name || fallbackName).trim() || fallbackName,
        rules: (Array.isArray(input.rules) ? input.rules : []).map((rule, i) => normalizeRule(rule, i, options)),
    };
}

/** Export a rule set (rules only; identity is recreated on import). */
export function serializeRuleSet(ruleSet) {
    const set = normalizeRuleSet(ruleSet || {});
    return {
        format: RULE_SET_EXPORT_FORMAT,
        version: 2,
        name: set.name,
        rules: set.rules.map((rule) => ({
            name: rule.name,
            enabled: rule.enabled,
            priority: rule.priority,
            keywords: [...rule.keywords],
            regex: [...rule.regex],
            capabilityCard: rule.capabilityCard,
            match: cloneCondition(rule.match),
            override: serializeRuleGuard(rule.override),
            baseReject: serializeRuleGuard(rule.baseReject),
            targetProfile: rule.targetProfile,
            fixedPositive: rule.fixedPositive,
            fixedPositiveEnd: rule.fixedPositiveEnd,
            fixedNegative: rule.fixedNegative,
            useHostNegative: rule.useHostNegative,
            promptRule: rule.promptRule,
            outputLanguage: rule.outputLanguage,
            allowOriginalText: rule.allowOriginalText,
        })),
    };
}

/**
 * Parse an exported rule-set JSON (or a bare rules array / {rules:[...]}).
 * Returns a fresh rule set with new set / rule ids.
 */
export function parseImportedRuleSet(raw) {
    let data = raw;
    if (typeof raw === 'string') {
        try {
            data = JSON.parse(raw);
        } catch (error) {
            return { ok: false, error: `JSON 解析失败：${error?.message || error}` };
        }
    }
    if (!data || typeof data !== 'object') {
        return { ok: false, error: '规则集文件内容不是 JSON 对象或数组' };
    }
    let setSource = data.ruleSet && typeof data.ruleSet === 'object' ? data.ruleSet : data;
    let rulesSource;
    if (Array.isArray(setSource)) {
        rulesSource = setSource;
    } else if (Array.isArray(setSource.rules)) {
        rulesSource = setSource.rules;
    } else if (Array.isArray(data.rules)) {
        rulesSource = data.rules;
        setSource = data;
    } else {
        return { ok: false, error: '未找到 rules 数组（需要规则集 JSON 或规则数组）' };
    }
    if (!rulesSource.every((rule) => rule && typeof rule === 'object' && !Array.isArray(rule))) {
        return { ok: false, error: 'rules 内存在非法规则项' };
    }
    const name = String(setSource.name || data.name || '导入规则集').trim() || '导入规则集';
    // Old exports did not carry outputLanguage / allowOriginalText; infer
    // them once on import. New exports keep their explicit values.
    const rules = rulesSource.map((rule, index) => normalizeRule({ ...rule, id: makeId('rule') }, index, { inferLanguage: true }));
    for (let i = 0; i < rules.length; i += 1) {
        const errors = ruleRegexErrors(rules[i]);
        if (errors.length) {
            const first = errors[0];
            return {
                ok: false,
                error: `第 ${i + 1} 条规则「${rules[i].name || rules[i].id}」包含无效正则（${first.scope}）：${first.term}（${first.error}）`,
            };
        }
    }
    return { ok: true, ruleSet: normalizeRuleSet({ id: makeId('set'), name, rules }, 0) };
}

export function createDefaultAdapterSettings() {
    const defaultRuleSet = { id: 'set-default', name: '默认规则集', rules: [] };
    return {
        version: SETTINGS_VERSION,
        fixedPromptDefaultsVersion: FIXED_PROMPT_DEFAULTS_VERSION,
        animaTagPromptMigrationVersion: ANIMA_TAG_PROMPT_MIGRATION_VERSION,
        ruleLanguagePolicyVersion: RULE_LANGUAGE_POLICY_VERSION,
        enabled: false,
        autoGenerate: true,
        showDecisionPanel: true,
        matchFields: ['画风判断', '画风锁'],
        ruleSets: [defaultRuleSet],
        activeRuleSetId: defaultRuleSet.id,
        rules: defaultRuleSet.rules,
        routingMode: 'rule',
        fallbackRuleId: '',
        routerLlm: {
            profile: '默认',
            maxTokens: 96,
            temperature: 0,
            timeoutMs: 4000,
        },
        llm: {
            profile: '默认',
            maxTokens: 4096,
            timeoutMs: 120000,
            temperature: 0.4,
        },
        concurrency: 2,
        cache: true,
        retries: 1,
        unmatched: 'skip',
        defaultRuleId: '',
        logs: [],
        cachedModels: [],
    };
}

export function normalizeAdapterSettings(raw) {
    const defaults = createDefaultAdapterSettings();
    const input = raw && typeof raw === 'object' ? raw : {};
    const llmInput = input.llm && typeof input.llm === 'object' ? input.llm : {};
    const routerLlmInput = input.routerLlm && typeof input.routerLlm === 'object' ? input.routerLlm : {};
    const isV3 = Number(input.version) === SETTINGS_VERSION;
    const inputFixedDefaultsVersion = Number(input.fixedPromptDefaultsVersion) || 0;
    const applyFixedPromptDefaults = inputFixedDefaultsVersion < FIXED_PROMPT_DEFAULTS_VERSION;
    // v3 makes fallbackRuleId the source of truth. v2 keeps its original
    // semantics: unmatched='fallback' uses defaultRuleId, unmatched='skip'
    // leaves the block unmatched (so it must not suddenly start falling back).
    const fallbackRuleId = isV3
        ? String(input.fallbackRuleId ?? '').trim()
        : (input.unmatched === 'fallback' ? String(input.defaultRuleId || '').trim() : '');
    const routingMode = ['rule', 'llm', 'hybrid', 'llm_full'].includes(input.routingMode) ? input.routingMode : 'rule';
    const rawMatchFields = Object.prototype.hasOwnProperty.call(input, 'matchFields')
        ? parseLineList(input.matchFields || [])
        : defaults.matchFields;
    const applyLanguagePolicyMigration = (Number(input.ruleLanguagePolicyVersion) || 0) < RULE_LANGUAGE_POLICY_VERSION;
    const ruleNormalizeOptions = applyLanguagePolicyMigration ? { inferLanguage: true } : null;
    let ruleSets = Array.isArray(input.ruleSets)
        ? input.ruleSets.map((set, index) => normalizeRuleSet(set, index, ruleNormalizeOptions))
        : [];
    let activeRuleSetId = String(input.activeRuleSetId || '').trim();
    if (ruleSets.length === 0) {
        // Migrate legacy flat `rules` into the default rule set.
        const legacyRules = Array.isArray(input.rules)
            ? input.rules.map((rule, index) => normalizeRule(rule, index, ruleNormalizeOptions))
            : [];
        ruleSets = [normalizeRuleSet({ id: 'set-default', name: '默认规则集', rules: legacyRules }, 0, ruleNormalizeOptions)];
        activeRuleSetId = ruleSets[0].id;
    }
    let activeSet = ruleSets.find((set) => set.id === activeRuleSetId);
    if (!activeSet) {
        activeSet = ruleSets[0];
        activeRuleSetId = activeSet.id;
    }
    if (applyFixedPromptDefaults) {
        for (const set of ruleSets) {
            for (const rule of set.rules || []) {
                const preset = FIXED_PROMPT_RULE_DEFAULTS[rule.id];
                if (!preset) continue;
                const hasAnyFixedField = Boolean(rule.fixedPositive || rule.fixedPositiveEnd || rule.fixedNegative || rule.useHostNegative);
                if (!hasAnyFixedField) Object.assign(rule, preset);
            }
        }
    }
    const applyAnimaTagPromptMigration = (Number(input.animaTagPromptMigrationVersion) || 0) < ANIMA_TAG_PROMPT_MIGRATION_VERSION;
    if (applyAnimaTagPromptMigration) {
        for (const set of ruleSets) {
            for (const rule of set.rules || []) {
                if (String(rule.promptRule || '').includes(LEGACY_ANIMA_HYBRID_PROMPT_MARKER)) {
                    rule.promptRule = ANIMA_PROMPT_RULE_DEFAULT;
                }
            }
        }
    }
    return {
        version: SETTINGS_VERSION,
        fixedPromptDefaultsVersion: FIXED_PROMPT_DEFAULTS_VERSION,
        animaTagPromptMigrationVersion: ANIMA_TAG_PROMPT_MIGRATION_VERSION,
        ruleLanguagePolicyVersion: RULE_LANGUAGE_POLICY_VERSION,
        enabled: input.enabled === true || input.enabled === 'true',
        autoGenerate: input.autoGenerate !== false && input.autoGenerate !== 'false',
        showDecisionPanel: input.showDecisionPanel !== false && input.showDecisionPanel !== 'false',
        matchFields: rawMatchFields,
        ruleSets,
        activeRuleSetId,
        // `rules` is a live alias of the active rule set (engine/UI use it).
        rules: activeSet.rules,
        routingMode,
        fallbackRuleId,
        routerLlm: {
            profile: String(routerLlmInput.profile || defaults.routerLlm.profile).trim() || defaults.routerLlm.profile,
            maxTokens: clampInt(routerLlmInput.maxTokens, 32, 512, defaults.routerLlm.maxTokens),
            temperature: clampNumber(routerLlmInput.temperature, 0, 1, defaults.routerLlm.temperature),
            timeoutMs: clampInt(routerLlmInput.timeoutMs, 1000, 15000, defaults.routerLlm.timeoutMs),
        },
        llm: {
            profile: String(llmInput.profile || defaults.llm.profile).trim() || '默认',
            maxTokens: clampInt(llmInput.maxTokens, 128, 32768, defaults.llm.maxTokens),
            timeoutMs: clampInt(llmInput.timeoutMs, 5000, 600000, defaults.llm.timeoutMs),
            temperature: clampNumber(llmInput.temperature, 0, 2, defaults.llm.temperature),
        },
        concurrency: clampInt(input.concurrency, 1, 5, defaults.concurrency),
        cache: input.cache !== false && input.cache !== 'false',
        retries: clampInt(input.retries, 0, 3, defaults.retries),
        // Back-compat aliases consumed by the legacy resolver and existing UI.
        unmatched: fallbackRuleId ? 'fallback' : 'skip',
        defaultRuleId: fallbackRuleId,
        logs: Array.isArray(input.logs) ? input.logs.slice(-MAX_LOGS) : [],
        cachedModels: Array.isArray(input.cachedModels) ? input.cachedModels : [],
    };
}

export function sortRulesByPriority(rules) {
    return (Array.isArray(rules) ? rules : [])
        .map((rule, index) => ({ rule, index }))
        .sort((a, b) => {
            const pa = Number.isFinite(Number(a.rule?.priority)) ? Number(a.rule.priority) : 0;
            const pb = Number.isFinite(Number(b.rule?.priority)) ? Number(b.rule.priority) : 0;
            if (pb !== pa) return pb - pa;
            return a.index - b.index;
        })
        .map((entry) => entry.rule);
}

/**
 * Parse a full <imgthink> block into labelled fields.
 * This is a read-only view: the original imgthink text is never rewritten.
 */
export function parseImgthinkFields(raw) {
    const text = String(raw ?? '');
    const entries = [];
    const unparsed = [];
    const lines = text.split(/\r?\n/);
    let current = null;
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
        const line = lines[lineIndex];
        if (!line.trim()) continue;
        const match = line.match(FIELD_LABEL_LINE);
        if (match) {
            const key = normalizeFieldKey(match[1]);
            const value = String(match[2] ?? '').trim();
            if (key) {
                current = { key, value, line: lineIndex + 1 };
                entries.push(current);
                continue;
            }
        }
        if (current) {
            const addition = line.trim();
            if (addition) current.value = current.value ? `${current.value}\n${addition}` : addition;
        } else {
            unparsed.push(line);
        }
    }
    const fields = {};
    for (const entry of entries) {
        const existingKey = Object.keys(fields).find((key) => sameFieldName(key, entry.key));
        if (!existingKey) fields[entry.key] = entry.value;
        else fields[existingKey] = fields[existingKey] ? `${fields[existingKey]}\n${entry.value}` : entry.value;
    }
    return { raw: text, fields, entries, unparsed };
}

/** Look up a parsed field (case-insensitive for ASCII labels). */
export function getParsedFieldValue(parsed, field) {
    const name = normalizeFieldKey(field);
    if (!name) return '';
    if (name === '*' || name === '<whole imgthink>') return String(parsed?.raw ?? '');
    const fields = parsed?.fields || {};
    if (Object.prototype.hasOwnProperty.call(fields, name)) return String(fields[name] ?? '');
    const key = Object.keys(fields).find((entry) => sameFieldName(entry, name));
    return key ? String(fields[key] ?? '') : '';
}

/**
 * Non-empty predicate for hard overrides such as "画面文字".
 * Only exact empty sentinels count as empty; "无服装" is meaningful content.
 */
export function isNonEmptyFieldValue(value) {
    const cleaned = String(value ?? '')
        .trim()
        .replace(/^[\s"'“”‘’「」『』《》【】[\]()（）.,，。;；:：!！?？、~`]+/, '')
        .replace(/[\s"'“”‘’「」『』《》【】[\]()（）.,，。;；:：!！?？、~`]+$/, '')
        .trim();
    if (!cleaned) return false;
    return !EMPTY_FIELD_SENTINELS.includes(cleaned.toLowerCase());
}

/**
 * Extract only the configured fields from an imgthink block (legacy wrapper).
 * matchFields empty => match against the whole imgthink block.
 */
export function extractStyleText(imgthink, matchFields) {
    const text = String(imgthink ?? '');
    const fields = Array.isArray(matchFields)
        ? matchFields.map((f) => String(f ?? '').trim()).filter(Boolean)
        : parseLineList(matchFields || '');
    if (fields.length === 0) {
        return { text, fieldsFound: ['<whole imgthink>'], isWhole: true };
    }
    const parsed = parseImgthinkFields(text);
    const values = [];
    const found = [];
    for (const field of fields) {
        const parts = parsed.entries
            .filter((entry) => sameFieldName(entry.key, field))
            .map((entry) => String(entry.value ?? '').trim())
            .filter(Boolean);
        if (parts.length) {
            values.push(parts.join('\n'));
            found.push(field);
        }
    }
    return { text: values.join('\n'), fieldsFound: [...new Set(found)], isWhole: false };
}

export function matchRuleText(rule, text) {
    const haystack = String(text ?? '');
    if (!haystack) return { matched: false, matchedBy: '', token: '' };
    const keywords = Array.isArray(rule?.keywords) ? rule.keywords : parseLineList(rule?.keywords || '');
    const lower = haystack.toLowerCase();
    for (const keyword of keywords) {
        const kw = String(keyword ?? '').trim();
        if (!kw) continue;
        if (lower.includes(kw.toLowerCase())) {
            return { matched: true, matchedBy: 'keyword', token: kw };
        }
    }
    const regexes = Array.isArray(rule?.regex) ? rule.regex : parseLineList(rule?.regex || '');
    for (const source of regexes) {
        const compiled = compileRegexSource(source);
        if (!compiled.ok) continue;
        compiled.regex.lastIndex = 0;
        if (compiled.regex.test(haystack)) {
            return { matched: true, matchedBy: 'regex', token: String(source).trim() };
        }
    }
    return { matched: false, matchedBy: '', token: '' };
}

export function matchRules(rules, styleText) {
    for (const rule of sortRulesByPriority(rules)) {
        if (!rule || rule.enabled === false) continue;
        if (!rule.targetProfile) continue;
        if (!String(rule.promptRule || '').trim()) continue;
        const match = matchRuleText(rule, styleText);
        if (match.matched) return { rule, ...match };
    }
    return null;
}

/** The chosen fallback rule in the active rule set, even if disabled/unmatched. */
export function findDefaultRule(cfg) {
    const id = String(cfg?.defaultRuleId || '').trim();
    if (!id) return null;
    const rule = (cfg?.rules || []).find((entry) => entry && entry.id === id) || null;
    if (!rule) return null;
    if (!String(rule.targetProfile || '').trim() || !String(rule.promptRule || '').trim()) return null;
    return rule;
}

/**
 * Match a rule normally; when nothing matches and cfg.unmatched === 'fallback',
 * reuse the human-selected default rule (ignoring its keywords/enabled flag)
 * so a block is never dead just because no link rule matched.
 */
export function resolveRuleForStyle(cfg, styleText) {
    const matched = matchRules(cfg?.rules || [], styleText);
    if (matched) return { ...matched, isFallback: false };
    if (String(cfg?.unmatched || 'skip') === 'fallback') {
        const rule = findDefaultRule(cfg);
        if (rule) return { rule, matchedBy: 'fallback', token: '', isFallback: true };
    }
    return null;
}

/**
 * Find the pending placeholder that belongs to one <image> block. Only the
 * occurrence after </imgthink> counts: reasoning/thinking text may mention
 * the literal placeholder as an instruction and must never be renumbered or
 * replaced as if it were an actual image block.
 */
function getBlockPendingPlaceholder(inner) {
    const thinkClose = String(inner ?? '').match(/<\/imgthink\s*>/i);
    if (!thinkClose) return null;
    const tailStart = thinkClose.index + thinkClose[0].length;
    const tail = String(inner).slice(tailStart);
    const placeholder = tail.match(PENDING_PLACEHOLDER_PATTERN);
    if (!placeholder) return null;
    const tokenMatch = placeholder[0].match(PENDING_TOKEN_EXTRACT);
    return {
        index: tailStart + placeholder.index,
        length: placeholder[0].length,
        token: tokenMatch ? tokenMatch[0] : PENDING_PLACEHOLDER,
    };
}

/** List actual pending placeholders inside <image><imgthink>…</image> blocks. */
export function findPendingPlaceholders(text) {
    const out = [];
    const re = new RegExp(IMAGE_BLOCK_SOURCE, 'gi');
    let match;
    const source = String(text ?? '');
    while ((match = re.exec(source)) !== null) {
        const inner = match[1];
        if (!/<imgthink\b/i.test(inner)) continue;
        const placeholder = getBlockPendingPlaceholder(inner);
        if (!placeholder) continue;
        const full = inner.slice(placeholder.index, placeholder.index + placeholder.length);
        const openTag = match[0].match(/^<image\b[^>]*>/i);
        const innerStart = match.index + (openTag ? openTag[0].length : 0);
        out.push({
            token: placeholder.token,
            full,
            index: innerStart + placeholder.index,
        });
    }
    return out;
}

/**
 * Give every pending placeholder in a single message a unique numbered token
 * (1-based, in order of appearance) whenever the message currently contains
 * duplicate tokens. Called before st-chatu8 scans the message so its
 * data-link dedupe no longer collapses N image blocks into one button.
 * Idempotent: a message whose pending tokens are already unique is untouched.
 */
export function ensureUniquePendingTokens(messageText) {
    const text = String(messageText ?? '');
    const found = findPendingPlaceholders(text);
    if (found.length === 0) return { text, changed: false, count: 0 };
    const distinct = new Set(found.map((entry) => entry.token)).size;
    if (distinct === found.length) return { text, changed: false, count: found.length };
    // Replace each real block's own placeholder in reverse order so offsets
    // of the earlier blocks stay valid and stray mentions outside blocks
    // (e.g. in reasoning text) remain untouched.
    let output = text;
    for (let i = found.length - 1; i >= 0; i -= 1) {
        const entry = found[i];
        const start = entry.index;
        const end = start + entry.full.length;
        output = output.slice(0, start)
            + `image###__SIR_IMGTHINK_PENDING_${i + 1}__###`
            + output.slice(end);
    }
    return { text: output, changed: true, count: found.length };
}

/**
 * Parse all <image><imgthink>…</imgthink> …</image> blocks from a raw message.
 * Block index counts only blocks that contain an imgthink (public contract).
 */
export function parseImageBlocks(messageText) {
    const text = String(messageText ?? '');
    const blocks = [];
    const imageRe = /<image\b[^>]*>([\s\S]*?)<\/image>/gi;
    let match;
    let index = 0;
    let pendingCount = 0;
    while ((match = imageRe.exec(text)) !== null) {
        const inner = match[1];
        const thinkMatch = inner.match(/<imgthink\b[^>]*>([\s\S]*?)<\/imgthink>/i);
        if (!thinkMatch) continue;
        const thinkClose = inner.match(/<\/imgthink\s*>/i);
        const tail = thinkClose ? inner.slice(thinkClose.index + thinkClose[0].length) : inner;
        const regexTag = inner.match(/<regex\b[^>]*>([\s\S]*?)<\/regex>/i);
        const regexLine = inner.match(/(?:^|\n)\s*regex\s*[:：]\s*([^\n]+)/i);
        const placeholder = getBlockPendingPlaceholder(inner);
        const promptMatch = tail.match(/image###([\s\S]*?)###/i);
        const hasPlaceholder = Boolean(placeholder);
        blocks.push({
            index: index++,
            imgthink: String(thinkMatch[1] ?? '').trim(),
            inner,
            start: match.index,
            end: match.index + match[0].length,
            regexAnchor: String(regexTag?.[1] ?? regexLine?.[1] ?? '').trim(),
            hasPlaceholder,
            pendingIndex: hasPlaceholder ? pendingCount++ : -1,
            pendingToken: placeholder ? placeholder.token : '',
            originalPrompt: String(promptMatch?.[1] ?? '').trim(),
        });
    }
    return blocks;
}

export function sanitizePromptForTag(prompt) {
    return String(prompt ?? '')
        .replace(/###/g, '# # #')
        .replace(/[\r\n]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

export function replacePendingPlaceholders(messageText, promptByBlockIndex) {
    const text = String(messageText ?? '');
    const map = promptByBlockIndex instanceof Map
        ? promptByBlockIndex
        : new Map(Object.entries(promptByBlockIndex || {}).map(([k, v]) => [Number(k), v]));
    let cursor = 0;
    let replaced = 0;
    let kept = 0;
    const re = new RegExp(IMAGE_BLOCK_SOURCE, 'gi');
    const output = text.replace(re, (full, inner) => {
        if (!/<imgthink\b/i.test(inner)) return full;
        const placeholder = getBlockPendingPlaceholder(inner);
        if (!placeholder) return full;
        const blockIndex = cursor++;
        const prompt = map.get(blockIndex);
        if (typeof prompt === 'string' && prompt.trim()) {
            replaced += 1;
            const newInner = inner.slice(0, placeholder.index)
                + `image###${sanitizePromptForTag(prompt)}###`
                + inner.slice(placeholder.index + placeholder.length);
            const openTag = full.match(/^<image\b[^>]*>/i);
            const openLen = openTag ? openTag[0].length : 0;
            return full.slice(0, openLen) + newInner + full.slice(openLen + inner.length);
        }
        kept += 1;
        return full;
    });
    return { text: output, replaced, kept };
}

/**
 * Replace the final prompt inside one already-processed imgthink block
 * (`image###...###` after `</imgthink>`) without touching other blocks or the
 * imgthink fields. Used when a manual routed generation has to re-run the LLM
 * because the stored prompt no longer satisfies the matched rule.
 */
export function replaceBlockPrompt(messageText, blockIndex, newPrompt) {
    const text = String(messageText ?? '');
    const block = parseImageBlocks(text).find((entry) => entry.index === Number(blockIndex));
    if (!block) return { text, changed: false };
    const prompt = sanitizePromptForTag(newPrompt);
    if (!prompt) return { text, changed: false };
    const full = text.slice(block.start, block.end);
    const innerPos = full.indexOf(block.inner);
    if (innerPos < 0) return { text, changed: false };
    const inner = block.inner;
    const thinkClose = inner.match(/<\/imgthink\s*>/i);
    if (!thinkClose) return { text, changed: false };
    const tailStart = thinkClose.index + thinkClose[0].length;
    const tail = inner.slice(tailStart);
    const promptMatch = tail.match(/image###([\s\S]*?)###/i);
    if (!promptMatch || promptMatch.index === undefined) return { text, changed: false };
    const newTail = tail.slice(0, promptMatch.index)
        + `image###${prompt}###`
        + tail.slice(promptMatch.index + promptMatch[0].length);
    const newInner = inner.slice(0, tailStart) + newTail;
    const newFull = full.slice(0, innerPos) + newInner + full.slice(innerPos + inner.length);
    return {
        text: text.slice(0, block.start) + newFull + text.slice(block.end),
        changed: newFull !== full,
    };
}

export function buildLlmMessages({ rule, imgthink }) {
    const system = String(rule?.promptRule || '').trim();
    const user = [
        '下面是一个画面的 <imgthink> 规划块。请按系统规则把它转写成最终生图提示词。',
        '只输出最终提示词本身，不要输出解释、思考过程、Markdown 或代码块。',
        '<imgthink>',
        String(imgthink ?? '').trim(),
        '</imgthink>',
    ].join('\n');
    return [
        { role: 'system', content: system },
        { role: 'user', content: user },
    ];
}

/**
 * Normalize LLM output: strip code fences, reasoning blocks, common prefixes,
 * quotes and route markers; produce a single-line prompt.
 */
export function cleanLlmOutput(raw) {
    let text = String(raw ?? '').trim();
    if (!text) return '';
    // If a reasoning model leaked reasoning into content, drop a leading <think> block.
    text = text.replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '').trim();
    // Drop fenced code block markers.
    text = text.replace(/^```[a-zA-Z0-9_-]*\s*/g, '').replace(/```\s*$/g, '').trim();
    // Unwrap image###...### if the LLM echoed host syntax.
    const hostWrap = text.match(/^image###([\s\S]*?)###$/i);
    if (hostWrap) text = hostWrap[1].trim();
    // Drop common labels at line starts.
    text = text.replace(/^(?:(?:最终|生图)?提示词|prompt|最终输出|输出)\s*[:：]\s*/i, '').trim();
    // Drop route labels if they somehow appear at the beginning.
    text = text.replace(/^(?:\[route:[^\]]+\]\s*)+/i, '').trim();
    // Strip surrounding quotes/backticks only if they wrap the entire output.
    if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith('“') && text.endsWith('”')) || (text.startsWith('`') && text.endsWith('`'))) {
        text = text.slice(1, -1).trim();
    }
    // Most models add newlines for Anima tag lists; keep one line.
    text = text.replace(/\s*\r?\n+\s*/g, ' ').replace(/[ \t]+/g, ' ').trim();
    return text;
}

/**
 * Output language is an explicit rule setting (`outputLanguage`: auto / zh /
 * en), never inferred from promptRule at runtime. Legacy migration and old
 * rule-set import may fill it once via inferOutputLanguageFromPromptRule().
 */
export function ruleRequiresEnglishOnly(rule) {
    return getRuleOutputLanguage(rule) === 'en' && !ruleAllowsOriginalText(rule);
}

const CJK_SCRIPT_SOURCE = '\\u3040-\\u30ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff\\uac00-\\ud7af';
const CJK_SCRIPT_GLOBAL = new RegExp(`[${CJK_SCRIPT_SOURCE}]`, 'g');
const HAN_SCRIPT_GLOBAL = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;
const LATIN_WORD_GLOBAL = /[A-Za-z]+/g;
const LATIN_LETTER_GLOBAL = /[A-Za-z]/g;

function countMatches(text, pattern) {
    const matches = String(text ?? '').match(pattern);
    return matches ? matches.length : 0;
}

export function validateGeneratedPrompt(prompt, rule = null) {
    const text = String(prompt ?? '').trim();
    if (!text) return { ok: false, error: 'LLM 返回了空提示词' };
    if (text.length < 8) return { ok: false, error: `LLM 提示词过短（${text.length} 字符）` };
    if (text.length > 6000) return { ok: false, error: `LLM 提示词过长（${text.length} 字符）` };
    if (/<\/?(?:imgthink|think|image|images|prompts?)\b/i.test(text)) {
        return { ok: false, error: 'LLM 输出包含思考/图片标签，已拒绝' };
    }
    if (text.includes('```') || text.includes('${')) {
        return { ok: false, error: 'LLM 输出包含代码块或未展开的槽位调用串，已拒绝' };
    }
    if (rule) {
        const outputLanguage = getRuleOutputLanguage(rule);
        const ruleLabel = String(rule.name || rule.id || '').trim();
        const prefix = ruleLabel ? `规则「${ruleLabel}」` : '规则';
        if (outputLanguage === 'zh') {
            const hanCount = countMatches(text, HAN_SCRIPT_GLOBAL);
            const latinWordCount = countMatches(text, LATIN_WORD_GLOBAL);
            if (hanCount < 8 || hanCount < latinWordCount * 2) {
                return {
                    ok: false,
                    error: `${prefix}要求输出中文提示词，但结果中文不足或英文占比过高（汉字 ${hanCount}，英文词 ${latinWordCount}），已拒绝`,
                };
            }
        } else if (outputLanguage === 'en') {
            const cjkCount = countMatches(text, CJK_SCRIPT_GLOBAL);
            const latinLetterCount = countMatches(text, LATIN_LETTER_GLOBAL);
            if (cjkCount > 0) {
                if (!ruleAllowsOriginalText(rule)) {
                    return { ok: false, error: `${prefix}要求输出英文提示词/标签，但结果包含中文、日文等 CJK 字符，已拒绝` };
                }
                if (latinLetterCount < 8) {
                    return { ok: false, error: `${prefix}要求输出英文提示词/标签，但结果不含足够的英文字母，已拒绝` };
                }
                if (latinLetterCount < cjkCount) {
                    return {
                        ok: false,
                        error: `${prefix}要求以英文提示词为主（仅允许保留画面原文），但结果 CJK 字符过多（拉丁字母 ${latinLetterCount}，CJK ${cjkCount}），已拒绝`,
                    };
                }
            } else if (latinLetterCount < 8) {
                return { ok: false, error: `${prefix}要求输出英文提示词/标签，但结果不含足够的英文字母，已拒绝` };
            }
        }
    }
    return { ok: true, prompt: text };
}

export function extractOpenAiContent(payload) {
    const message = payload?.choices?.[0]?.message;
    const content = typeof message?.content === 'string' ? message.content : '';
    const finishReason = payload?.choices?.[0]?.finish_reason || '';
    const reasoning = typeof message?.reasoning_content === 'string' ? message.reasoning_content : '';
    return { content, finishReason, hasReasoning: Boolean(reasoning), reasoningLength: reasoning.length };
}

export function hashText(text) {
    let hash = 2166136261;
    const str = String(text ?? '');
    for (let i = 0; i < str.length; i += 1) {
        hash ^= str.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16);
}

export function makeCacheKey({ chatId, messageId, blockIndex, rule, imgthink }) {
    return hashText(JSON.stringify({
        chatId: String(chatId ?? ''),
        messageId,
        blockIndex,
        ruleId: rule?.id || '',
        targetProfile: rule?.targetProfile || '',
        promptRule: rule?.promptRule || '',
        outputLanguage: getRuleOutputLanguage(rule),
        allowOriginalText: ruleAllowsOriginalText(rule),
        imgthink: String(imgthink ?? ''),
    }));
}

/* ------------------------------------------------------------------ */
/* Per-block routing decisions (stored in message.extra, never in mes) */
/* ------------------------------------------------------------------ */

export function makeDecisionKey(swipeId, blockIndex) {
    const sw = Number.isFinite(Number(swipeId)) ? Math.max(0, Math.trunc(Number(swipeId))) : 0;
    const bi = Number.isFinite(Number(blockIndex)) ? Math.max(0, Math.trunc(Number(blockIndex))) : 0;
    return `${sw}:${bi}`;
}

export function buildDecisionRecord(decision, { imgthink = '', prompt = '', model = '' } = {}) {
    const router = decision?.router && typeof decision.router === 'object' ? decision.router : {};
    return {
        stage: String(decision?.stage ?? ''),
        ruleId: String(decision?.ruleId ?? ''),
        ruleName: String(decision?.ruleName ?? ''),
        ruleSetId: String(decision?.ruleSetId ?? ''),
        targetProfile: String(decision?.targetProfile ?? ''),
        matchedBy: String(decision?.matchedBy ?? ''),
        token: String(decision?.token ?? ''),
        reasonCode: String(decision?.reasonCode ?? ''),
        reason: String(decision?.reason ?? ''),
        evidence: Array.isArray(decision?.evidence) ? decision.evidence.slice(0, 12).map((item) => ({ ...item })) : [],
        imgthinkHash: hashText(imgthink),
        promptHash: hashText(prompt),
        // Fingerprint of the promptRule text that produced `prompt`. Without
        // it an old prompt would still look reusable after the rule text was
        // edited (e.g. Anima switched from natural-language to tag prompts).
        rulePromptHash: hashText(String(decision?.rule?.promptRule ?? '')),
        model: String(model ?? ''),
        router: {
            attempted: Boolean(router.attempted),
            ok: router.ok === null || router.ok === undefined ? null : Boolean(router.ok),
            latencyMs: Number(router.latencyMs) || 0,
            errorCode: String(router.errorCode ?? ''),
        },
        decidedAt: Date.now(),
    };
}

export function saveBlockDecision(message, { swipeId = 0, blockIndex = 0, imgthink = '', prompt = '', decision, model = '' } = {}) {
    if (!message || typeof message !== 'object' || !decision) return null;
    if (!message.extra || typeof message.extra !== 'object') message.extra = {};
    if (!message.extra[DECISION_STORAGE_KEY] || typeof message.extra[DECISION_STORAGE_KEY] !== 'object') {
        message.extra[DECISION_STORAGE_KEY] = { version: 1, blocks: {} };
    }
    const store = message.extra[DECISION_STORAGE_KEY];
    if (!store.blocks || typeof store.blocks !== 'object') store.blocks = {};
    const record = buildDecisionRecord(decision, { imgthink, prompt, model });
    store.blocks[makeDecisionKey(swipeId, blockIndex)] = record;
    return record;
}

export function getBlockDecision(message, { swipeId = 0, blockIndex = 0, imgthink = null, prompt = null } = {}) {
    const store = message?.extra?.[DECISION_STORAGE_KEY];
    const record = store?.blocks?.[makeDecisionKey(swipeId, blockIndex)] || null;
    if (!record) return null;
    const staleReasons = [];
    if (imgthink !== null && record.imgthinkHash !== hashText(imgthink)) staleReasons.push('imgthink');
    if (prompt !== null && record.promptHash !== hashText(prompt)) staleReasons.push('prompt');
    return { record, stale: staleReasons.length > 0, staleReasons };
}

/**
 * Whether the prompt already stored in a processed block may be reused for
 * `rule` without calling the Rewriter again.
 *
 * Generic text validation is not enough: an English natural-language Qwen
 * prompt is valid text but is NOT a valid Anima tag prompt. Reuse therefore
 * also requires a fresh decision record produced by the same rule and the
 * same promptRule text. Records written before rulePromptHash existed are
 * treated as stale so the prompt is rewritten once with the current rule.
 */
export function checkReusablePrompt(message, { swipeId = 0, blockIndex = 0, imgthink = '', prompt = '', rule = null } = {}) {
    const info = getBlockDecision(message, { swipeId, blockIndex, imgthink, prompt });
    if (!info) return { ok: false, error: '该图没有决策记录，无法确认旧提示词适用的规则' };
    if (info.stale) {
        const reason = info.staleReasons.length ? `（${info.staleReasons.join('、')}）` : '';
        return { ok: false, error: `该图决策已过期${reason}，旧提示词不再适用` };
    }
    if (rule) {
        const record = info.record;
        if (String(record.ruleId || '') !== String(rule.id || '')) {
            const from = record.ruleName || record.ruleId || '未知规则';
            return { ok: false, error: `已存提示词来自规则「${from}」，不适用于「${rule.name || rule.id}」` };
        }
        const expected = hashText(String(rule.promptRule || ''));
        if (!record.rulePromptHash || record.rulePromptHash !== expected) {
            return { ok: false, error: '该规则的提示词文本已修改，旧提示词不再适用' };
        }
    }
    return validateGeneratedPrompt(prompt, rule);
}

/* ------------------------------------------------------------------ */
/* Character / chat base bindings                                     */
/* ------------------------------------------------------------------ */

export function readCharacterBinding(character) {
    if (!character || typeof character !== 'object') return { baseRuleId: '' };
    const record = character?.data?.extensions?.[SETTINGS_KEY]
        ?? character?.extensions?.[SETTINGS_KEY]
        ?? null;
    return { baseRuleId: String(record?.baseRuleId || '').trim() };
}

export function writeCharacterBinding(character, baseRuleId) {
    if (!character || typeof character !== 'object') return null;
    let container = null;
    if (character.data && typeof character.data === 'object') {
        if (!character.data.extensions || typeof character.data.extensions !== 'object') character.data.extensions = {};
        container = character.data.extensions;
    } else {
        if (!character.extensions || typeof character.extensions !== 'object') character.extensions = {};
        container = character.extensions;
    }
    const current = container[SETTINGS_KEY] && typeof container[SETTINGS_KEY] === 'object' ? container[SETTINGS_KEY] : {};
    container[SETTINGS_KEY] = { ...current, baseRuleId: String(baseRuleId || '').trim() };
    return container[SETTINGS_KEY];
}

export function readChatBinding(ctx) {
    const record = ctx?.chatMetadata?.[SETTINGS_KEY];
    const baseMode = ['inherit', 'none', 'rule'].includes(record?.baseMode) ? record.baseMode : 'inherit';
    return {
        baseMode,
        baseRuleId: String(record?.baseRuleId || '').trim(),
    };
}

export function writeChatBinding(ctx, { baseMode = 'inherit', baseRuleId = '' } = {}) {
    if (!ctx || typeof ctx !== 'object') return null;
    if (!ctx.chatMetadata || typeof ctx.chatMetadata !== 'object') ctx.chatMetadata = {};
    const mode = ['inherit', 'none', 'rule'].includes(baseMode) ? baseMode : 'inherit';
    ctx.chatMetadata[SETTINGS_KEY] = {
        baseMode: mode,
        baseRuleId: mode === 'rule' ? String(baseRuleId || '').trim() : '',
    };
    return ctx.chatMetadata[SETTINGS_KEY];
}

function tryCall(ctx, names, args = []) {
    if (!ctx || typeof ctx !== 'object') return false;
    for (const name of names) {
        try {
            if (typeof ctx[name] === 'function') {
                const result = ctx[name](...args);
                if (result && typeof result.catch === 'function') result.catch(() => {});
                return true;
            }
        } catch { /* try next saver */ }
    }
    return false;
}

export async function persistCharacterBinding(ctx, characterId) {
    const rawId = characterId ?? ctx?.characterId;
    const numericId = Number(rawId);
    const character = Number.isInteger(numericId) ? ctx?.characters?.[numericId] : null;
    // Real SillyTavern getContext() exposes writeExtensionField (not
    // saveCharacterDebounced). It updates the card and persists it server-side.
    if (character && typeof ctx?.writeExtensionField === 'function') {
        try {
            const existing = character?.data?.extensions?.[SETTINGS_KEY]
                ?? character?.extensions?.[SETTINGS_KEY]
                ?? {};
            const value = {
                ...(existing && typeof existing === 'object' ? existing : {}),
                baseRuleId: String(readCharacterBinding(character).baseRuleId || '').trim(),
            };
            await ctx.writeExtensionField(numericId, SETTINGS_KEY, value);
            return true;
        } catch (error) {
            console.warn('[st-image-router] 保存角色卡基底失败：', error);
            return false;
        }
    }
    if (tryCall(ctx, ['saveCharacterDebounced', 'saveCharacter'], [characterId])) return true;
    return tryCall(ctx, ['saveSettingsDebounced', 'saveSettings']);
}

export function persistChatBinding(ctx) {
    if (tryCall(ctx, ['saveMetadataDebounced', 'saveMetadata', 'saveChatMetadata'])) return true;
    return false;
}

/** Resolve the effective base binding: chat override > character card > none. */
export function resolveEffectiveBase(ctx) {
    const chat = readChatBinding(ctx);
    if (chat.baseMode === 'rule') {
        return { baseRuleId: chat.baseRuleId, baseSource: 'chat', chatMode: chat.baseMode };
    }
    if (chat.baseMode === 'none') {
        return { baseRuleId: '', baseSource: 'none', chatMode: chat.baseMode };
    }
    const rawCharacterId = ctx?.characterId;
    const hasCharacterId = rawCharacterId !== null && rawCharacterId !== undefined && rawCharacterId !== ''
        && Number.isInteger(Number(rawCharacterId));
    const isGroupChat = ctx?.groupId !== null && ctx?.groupId !== undefined && ctx?.groupId !== '';
    const character = !isGroupChat && hasCharacterId ? ctx?.characters?.[Number(rawCharacterId)] : null;
    const card = readCharacterBinding(character);
    return {
        baseRuleId: card.baseRuleId,
        baseSource: card.baseRuleId ? 'character' : '',
        chatMode: chat.baseMode,
    };
}

export function appendAdapterLog(settings, record) {
    if (!settings || typeof settings !== 'object') return null;
    if (!Array.isArray(settings.logs)) settings.logs = [];
    const entry = {
        time: Date.now(),
        stage: 'rewrite',
        status: 'info',
        ruleName: '',
        matchedBy: '',
        token: '',
        targetProfile: '',
        promptPreview: '',
        message: '',
        ...record,
    };
    settings.logs.push(entry);
    if (settings.logs.length > MAX_LOGS) settings.logs.splice(0, settings.logs.length - MAX_LOGS);
    return entry;
}

export function formatLogLine(entry) {
    if (!entry) return '';
    const parts = [`[${new Date(entry.time || Date.now()).toLocaleTimeString()}]`];
    if (entry.ruleName) parts.push(`规则「${entry.ruleName}」`);
    if (entry.token) parts.push(`命中 ${entry.matchedBy === 'regex' ? '正则' : '关键词'}「${entry.token}」`);
    if (entry.targetProfile) parts.push(`→ 档案 ${entry.targetProfile}`);
    if (entry.status === 'error') parts.push(`错误：${entry.message || '未知错误'}`);
    else if (entry.message) parts.push(entry.message);
    if (entry.promptPreview) parts.push(`提示词：${entry.promptPreview}`);
    return parts.join(' | ');
}
