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

export function normalizeRule(raw, index = 0) {
    const input = raw && typeof raw === 'object' ? raw : {};
    return {
        id: String(input.id || makeId(`rule-${index + 1}`)),
        name: String(input.name || '').trim(),
        enabled: input.enabled !== false,
        priority: Number.isFinite(Number(input.priority)) ? Number(input.priority) : 100,
        keywords: parseLineList(input.keywords || []),
        regex: parseLineList(input.regex || []),
        targetProfile: String(input.targetProfile || '').trim(),
        promptRule: String(input.promptRule || ''),
    };
}

export function normalizeRuleSet(raw, index = 0) {
    const input = raw && typeof raw === 'object' ? raw : {};
    const fallbackName = `规则集 ${index + 1}`;
    return {
        id: String(input.id || makeId('set')),
        name: String(input.name || fallbackName).trim() || fallbackName,
        rules: (Array.isArray(input.rules) ? input.rules : []).map((rule, i) => normalizeRule(rule, i)),
    };
}

/** Export a rule set (rules only; identity is recreated on import). */
export function serializeRuleSet(ruleSet) {
    const set = normalizeRuleSet(ruleSet || {});
    return {
        format: RULE_SET_EXPORT_FORMAT,
        version: 1,
        name: set.name,
        rules: set.rules.map((rule) => ({
            name: rule.name,
            enabled: rule.enabled,
            priority: rule.priority,
            keywords: [...rule.keywords],
            regex: [...rule.regex],
            targetProfile: rule.targetProfile,
            promptRule: rule.promptRule,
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
    const rules = rulesSource.map((rule, index) => normalizeRule({ ...rule, id: makeId('rule') }, index));
    return { ok: true, ruleSet: normalizeRuleSet({ id: makeId('set'), name, rules }, 0) };
}

export function createDefaultAdapterSettings() {
    const defaultRuleSet = { id: 'set-default', name: '默认规则集', rules: [] };
    return {
        version: 2,
        enabled: false,
        matchFields: ['画风判断', '画风锁'],
        ruleSets: [defaultRuleSet],
        activeRuleSetId: defaultRuleSet.id,
        rules: defaultRuleSet.rules,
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
    const rawMatchFields = Object.prototype.hasOwnProperty.call(input, 'matchFields')
        ? parseLineList(input.matchFields || [])
        : defaults.matchFields;
    let ruleSets = Array.isArray(input.ruleSets)
        ? input.ruleSets.map((set, index) => normalizeRuleSet(set, index))
        : [];
    let activeRuleSetId = String(input.activeRuleSetId || '').trim();
    if (ruleSets.length === 0) {
        // Migrate legacy flat `rules` into the default rule set.
        const legacyRules = Array.isArray(input.rules)
            ? input.rules.map((rule, index) => normalizeRule(rule, index))
            : [];
        ruleSets = [normalizeRuleSet({ id: 'set-default', name: '默认规则集', rules: legacyRules }, 0)];
        activeRuleSetId = ruleSets[0].id;
    }
    let activeSet = ruleSets.find((set) => set.id === activeRuleSetId);
    if (!activeSet) {
        activeSet = ruleSets[0];
        activeRuleSetId = activeSet.id;
    }
    return {
        version: 2,
        enabled: input.enabled === true || input.enabled === 'true',
        matchFields: rawMatchFields,
        ruleSets,
        activeRuleSetId,
        // `rules` is a live alias of the active rule set (engine/UI use it).
        rules: activeSet.rules,
        llm: {
            profile: String(llmInput.profile || defaults.llm.profile).trim() || '默认',
            maxTokens: clampInt(llmInput.maxTokens, 128, 32768, defaults.llm.maxTokens),
            timeoutMs: clampInt(llmInput.timeoutMs, 5000, 600000, defaults.llm.timeoutMs),
            temperature: clampNumber(llmInput.temperature, 0, 2, defaults.llm.temperature),
        },
        concurrency: clampInt(input.concurrency, 1, 5, defaults.concurrency),
        cache: input.cache !== false && input.cache !== 'false',
        retries: clampInt(input.retries, 0, 3, defaults.retries),
        unmatched: input.unmatched === 'fallback' ? 'fallback' : 'skip',
        defaultRuleId: String(input.defaultRuleId || '').trim(),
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
 * Extract only the configured style fields from an imgthink block.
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
    const lines = text.split(/\r?\n/);
    const values = [];
    const found = [];
    for (const field of fields) {
        const re = new RegExp(
            `^\\s*(?:[-*•]\\s*)?(?:\\*\\*)?${escapeRegExp(field)}(?:\\*\\*)?\\s*[:：]\\s*(.*)$`,
            'i',
        );
        for (const line of lines) {
            const match = line.match(re);
            if (match) {
                const value = String(match[1] ?? '').trim();
                if (value) {
                    values.push(value);
                    found.push(field);
                }
            }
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
 * Whether a rule's promptRule explicitly demands English output without an
 * in-image original-language text exception. Rules that ask for English but
 * mention 画面文字 / 原文文字 (e.g. Qwen poster typography) are exempt so the
 * text that must be rendered on the image may stay in its original script.
 */
export function ruleRequiresEnglishOnly(rule) {
    const promptRule = String(rule?.promptRule || '');
    if (!promptRule.includes('英文')) return false;
    if (/画面文字|原文文字|原文/.test(promptRule)) return false;
    return true;
}

const CJK_SCRIPT_PATTERN = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;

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
    if (rule && ruleRequiresEnglishOnly(rule) && CJK_SCRIPT_PATTERN.test(text)) {
        return { ok: false, error: '规则要求输出英文提示词/标签，但结果包含中文、日文等 CJK 字符，已拒绝' };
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
        imgthink: String(imgthink ?? ''),
    }));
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
