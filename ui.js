/**
 * st-image-router v2 — settings UI injected into st-chatu8's settings modal.
 * Human-editable link rules + prompt-rule tester + processing logs.
 */
import {
    SETTINGS_KEY,
    ROUTE_EVENT,
    makeId,
    normalizeAdapterSettings,
    createDefaultAdapterSettings,
    parseLineList,
    normalizeRule,
    normalizeCondition,
    conditionHasCriteria,
    ruleRegexErrors,
    escapeRegExp,
    serializeRuleSet,
    parseImportedRuleSet,
    resolveEffectiveBase,
    readCharacterBinding,
    writeCharacterBinding,
    persistCharacterBinding,
    readChatBinding,
    writeChatBinding,
    persistChatBinding,
} from './adapter.js';
import { testImgthinkWithLlm, syncRouteRegenButtons } from './engine.js';
import { ruleIsUsable } from './router.js';
import { resolveTargetModel } from './workflow.js';

const NAV_TAB_ID = 'image-router';
const PANE_ID = 'st-chatu8-tab-image-router';
let initialized = false;
let paneRef = null;
let observer = null;
let ensureScheduled = false;
let testerBusy = false;
const expandedRuleIds = new Set();
// Per rule+section fold state: `${ruleId}:${foldKey}` -> open. Unset fold keys
// fall back to DEFAULT_OPEN_RULE_FOLD so freshly expanded rules stay compact.
const ruleFoldState = new Map();
const DEFAULT_OPEN_RULE_FOLD = 'match';
const PANE_TABS = ['rules', 'model', 'test'];
let activePaneTab = 'rules';
const STAGE_LABEL = {
    override: '硬覆盖',
    base: '基底',
    rule: '规则',
    llm: 'LLM 路由',
    full_llm: '全流程 LLM',
    fallback: '兜底',
    manual: '手动指定',
    error: '无可用规则',
};
const ROUTING_MODE_SUMMARY = {
    rule: '只按规则选模型：不调用 Router 小模型，也不用基底。直接按硬覆盖和规则匹配；都没命中就用最终兜底规则。',
    hybrid: '基底优先（推荐）：先看硬覆盖；否则有角色/会话基底就直接沿用；只有没绑定或基底不适合时才调用 Router LLM，再不行回退规则与兜底。',
    llm: '每张图都让 AI 选模型：不使用基底捷径；每张图都调用 Router LLM 读能力卡片来选，失败、超时或乱答会自动回退规则与兜底。',
    llm_full: '全流程 LLM：不使用基底；把“选模型”和“写提示词”合并成一次 Rewriter 模型调用。模型会同时看到完整画面、能力卡与各规则写法，直接返回规则 id 和最终提示词；格式不符或失败时自动回退到规则引擎 + 普通 Rewriter。',
};

function getCtx() {
    try { return globalThis.SillyTavern?.getContext?.() ?? null; } catch { return null; }
}

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function getStSettings(ctx) {
    return ctx?.extensionSettings?.['st-chatu8'] || null;
}

function getSettings(ctx) {
    if (!ctx) return createDefaultAdapterSettings();
    if (!ctx.extensionSettings) ctx.extensionSettings = {};
    if (!ctx.extensionSettings[SETTINGS_KEY]) {
        ctx.extensionSettings[SETTINGS_KEY] = createDefaultAdapterSettings();
    }
    return normalizeAdapterSettings(ctx.extensionSettings[SETTINGS_KEY]);
}

function toast(type, message) {
    try { globalThis.toastr?.[type]?.(message); } catch { /* ignore */ }
}

function getActiveRuleSet(cfg) {
    const sets = Array.isArray(cfg?.ruleSets) ? cfg.ruleSets : [];
    return sets.find((set) => set.id === cfg.activeRuleSetId) || sets[0] || null;
}

function ruleSetOptions(cfg) {
    const sets = Array.isArray(cfg?.ruleSets) ? cfg.ruleSets : [];
    return sets.map((set) => (
        `<option value="${escapeHtml(set.id)}"${set.id === cfg.activeRuleSetId ? ' selected' : ''}>${escapeHtml(set.name || '未命名规则集')} (${(set.rules || []).length})</option>`
    )).join('');
}

function fallbackRuleOptions(cfg) {
    const rules = Array.isArray(cfg?.rules) ? cfg.rules : [];
    const selected = String(cfg?.fallbackRuleId || '').trim();
    const valid = selected && rules.some((rule) => rule.id === selected && String(rule.targetProfile || '').trim() && String(rule.promptRule || '').trim());
    const items = rules.map((rule) => {
        const target = String(rule.targetProfile || '').trim();
        const state = rule.enabled === false ? '（已停用）' : '';
        return `<option value="${escapeHtml(rule.id)}"${rule.id === selected ? ' selected' : ''}>${escapeHtml(rule.name || '未命名规则')}${state}${target ? ` → ${escapeHtml(target)}` : ''}</option>`;
    });
    const placeholder = `<option value=""${selected ? '' : ' selected'}>— 不设置（仅在仍有可用规则时取第一条） —</option>`;
    const stale = selected && !valid
        ? `<option value="${escapeHtml(selected)}" selected>（当前规则集已无此规则，请重新选择）</option>`
        : '';
    return placeholder + stale + items.join('');
}

function hasValidFallbackRule(cfg) {
    const id = String(cfg?.fallbackRuleId || '').trim();
    if (!id) return false;
    const rule = (cfg?.rules || []).find((entry) => entry && entry.id === id);
    return Boolean(rule && String(rule.targetProfile || '').trim() && String(rule.promptRule || '').trim());
}

function makeUniqueRuleSetName(cfg, baseName) {
    const desired = String(baseName || '新规则集').trim() || '新规则集';
    const names = new Set((cfg.ruleSets || []).map((set) => String(set.name || '').trim()));
    if (!names.has(desired)) return desired;
    let n = 2;
    let candidate = `${desired} ${n}`;
    while (names.has(candidate)) { n += 1; candidate = `${desired} ${n}`; }
    return candidate;
}

function persist(ctx, nextSettings) {
    const clean = normalizeAdapterSettings(nextSettings);
    if ((clean.routingMode !== 'rule' || clean.fallbackRuleId) && !hasValidFallbackRule(clean)) {
        const rules = clean.rules || [];
        const usable = (rule) => rule && String(rule.targetProfile || '').trim() && String(rule.promptRule || '').trim();
        const pick = rules.find((rule) => rule.enabled !== false && usable(rule)) || rules.find(usable);
        clean.fallbackRuleId = pick ? pick.id : '';
        clean.defaultRuleId = clean.fallbackRuleId;
        clean.unmatched = clean.fallbackRuleId ? 'fallback' : 'skip';
    }
    ctx.extensionSettings[SETTINGS_KEY] = clean;
    try { ctx.saveSettingsDebounced?.(); } catch { /* ignore */ }
    return clean;
}

let profileItemsCache = null;

function profileOptionItems(st) {
    const profiles = st?.comfyui_profiles || {};
    const workers = st?.workers || {};
    const ids = Object.keys(profiles);
    const cached = profileItemsCache;
    if (cached && cached.profiles === profiles && cached.ids.length === ids.length && ids.every((id, index) => {
        if (cached.ids[index] !== id) return false;
        const profile = profiles[id];
        const key = cached.keys[index];
        return key.profile === profile
            && key.worker === profile?.worker
            && key.workerid === profile?.workerid
            && key.model === profile?.MODEL_NAME
            && key.fallbackWorker === (profile?.worker ? null : workers[profile?.workerid]);
    })) {
        return cached.items;
    }
    const items = ids.map((id) => {
        const profile = profiles[id];
        // Prefer the model actually baked into the profile's workflow JSON;
        // st-chatu8's profile.MODEL_NAME is often a stale/placeholder field
        // after the user switches/replaces the workflow preset.
        const resolved = String(resolveTargetModel(st, id) || '').trim();
        const model = resolved && resolved !== '连接后选择' ? resolved : '';
        const label = model ? `${id} — ${model}` : id;
        return { value: id, label };
    });
    profileItemsCache = {
        profiles,
        ids,
        keys: ids.map((id) => {
            const profile = profiles[id];
            return {
                profile,
                worker: profile?.worker,
                workerid: profile?.workerid,
                model: profile?.MODEL_NAME,
                fallbackWorker: profile?.worker ? null : workers[profile?.workerid],
            };
        }),
        items,
    };
    return items;
}

function profileOptionsFromItems(items, selected) {
    const list = Array.isArray(items) ? items.slice() : [];
    if (!selected) list.unshift({ value: '', label: '— 请选择 ComfyUI 档案 —' });
    else if (!list.some((item) => item.value === selected)) list.push({ value: selected, label: `${selected}（当前设置中已不存在）` });
    return list.map((item) => `<option value="${escapeHtml(item.value)}"${item.value === selected ? ' selected' : ''}>${escapeHtml(item.label)}</option>`).join('');
}

function profileOptions(st, selected) {
    return profileOptionsFromItems(profileOptionItems(st), selected);
}

function llmProfileOptions(st, selected) {
    const names = Object.keys(st?.llm_profiles || {});
    const items = names.length ? names : ['默认'];
    if (selected && !items.includes(selected)) items.push(selected);
    return items.map((name) => `<option value="${escapeHtml(name)}"${name === selected ? ' selected' : ''}>${escapeHtml(name)}${st?.llm_profiles?.[name]?.model ? ` — ${escapeHtml(st.llm_profiles[name].model)}` : ''}</option>`).join('');
}

function currentCharacter(ctx) {
    if (ctx?.groupId !== null && ctx?.groupId !== undefined && ctx?.groupId !== '') return null;
    const rawId = ctx?.characterId;
    if (!ctx || rawId === null || rawId === undefined || rawId === '') return null;
    const id = Number(rawId);
    return Number.isInteger(id) ? (ctx.characters?.[id] || null) : null;
}

function allOfToText(allOf) {
    return (Array.isArray(allOf) ? allOf : [])
        .map((clause) => (Array.isArray(clause) ? clause.join(' || ') : String(clause ?? '')))
        .join('\n');
}

function parseAllOfText(value) {
    return String(value ?? '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
            const parts = line.split(/\s+\|\|\s+/).map((part) => part.trim()).filter(Boolean);
            return parts.length > 1 ? parts : (parts[0] || '');
        })
        .filter(Boolean);
}

function conditionFieldsHtml(prefix, condition) {
    const c = normalizeCondition(condition || {});
    return `
        <label class="sir2-field">
          <span class="sir2-field-label">字段范围 <span class="sir2-field-hint">每行一个；留空继承全局匹配字段；* 表示整段 imgthink</span></span>
          <textarea class="sir2-mono" data-rule-field="${prefix}.fields" rows="2" placeholder="画风判断&#10;画风锁">${escapeHtml(c.fields.join('\n'))}</textarea>
        </label>
        <label class="sir2-field">
          <span class="sir2-field-label">allOf 全部满足 <span class="sir2-field-hint">每行一个子句；子句内多个 OR 词条用 || 分隔</span></span>
          <textarea class="sir2-mono" data-rule-field="${prefix}.allOf" rows="2" placeholder="写实 || 真人 || 摄影&#10;硬核 || 露骨 || R18">${escapeHtml(allOfToText(c.allOf))}</textarea>
        </label>
        <label class="sir2-field">
          <span class="sir2-field-label">anyOf 任一命中 <span class="sir2-field-hint">每行一个词条；普通字面量，或 /pattern/flags 正则</span></span>
          <textarea class="sir2-mono" data-rule-field="${prefix}.anyOf" rows="2" placeholder="写实&#10;/摄影|海报/i">${escapeHtml(c.anyOf.join('\n'))}</textarea>
        </label>
        <label class="sir2-field">
          <span class="sir2-field-label">exclude 命中即排除 <span class="sir2-field-hint">每行一个词条，不命中才通过</span></span>
          <textarea class="sir2-mono" data-rule-field="${prefix}.exclude" rows="2" placeholder="二次元&#10;赛璐璐">${escapeHtml(c.exclude.join('\n'))}</textarea>
        </label>
        <label class="sir2-field">
          <span class="sir2-field-label">字段非空 <span class="sir2-field-hint">每行一个字段名；识别“无 / 无文字 / none”等空值</span></span>
          <textarea class="sir2-mono" data-rule-field="${prefix}.fieldsNonEmpty" rows="2" placeholder="画面文字">${escapeHtml(c.fieldsNonEmpty.join('\n'))}</textarea>
        </label>`;
}

function conditionSummaryChips(condition) {
    const c = normalizeCondition(condition || {});
    const chips = [];
    if (!conditionHasCriteria(c)) chips.push('<span class="sir2-chip sir2-chip-muted">无条件</span>');
    if (c.fields.length) chips.push(`<span class="sir2-chip">字段：${escapeHtml(c.fields.slice(0, 3).join('、'))}${c.fields.length > 3 ? ` +${c.fields.length - 3}` : ''}</span>`);
    if (c.fieldsNonEmpty.length) chips.push(`<span class="sir2-chip">非空：${escapeHtml(c.fieldsNonEmpty.slice(0, 2).join('、'))}</span>`);
    if (c.allOf.length) chips.push(`<span class="sir2-chip">ALL ${c.allOf.length} 组</span>`);
    if (c.anyOf.length) chips.push(`<span class="sir2-chip">ANY：${escapeHtml(c.anyOf.slice(0, 2).join('、'))}${c.anyOf.length > 2 ? ` +${c.anyOf.length - 2}` : ''}</span>`);
    if (c.exclude.length) chips.push(`<span class="sir2-chip sir2-chip-warn">NOT：${escapeHtml(c.exclude.slice(0, 2).join('、'))}${c.exclude.length > 2 ? ` +${c.exclude.length - 2}` : ''}</span>`);
    return chips;
}

function characterBaseOptions(cfg, selected) {
    const rules = Array.isArray(cfg?.rules) ? cfg.rules : [];
    const items = rules.map((rule) => {
        const state = rule.enabled === false ? '（已停用）' : '';
        return `<option value="${escapeHtml(rule.id)}"${rule.id === selected ? ' selected' : ''}>${escapeHtml(rule.name || rule.id)}${state} → ${escapeHtml(rule.targetProfile || '未选档案')}</option>`;
    });
    const stale = selected && !rules.some((rule) => rule.id === selected)
        ? `<option value="${escapeHtml(selected)}" selected>（当前规则集已无此规则：${escapeHtml(selected)}）</option>`
        : '';
    return `<option value=""${selected ? '' : ' selected'}>— 不绑定 —</option>${stale}${items.join('')}`;
}

function chatBaseOptions(cfg, chatBinding) {
    const current = chatBinding.baseMode === 'rule' ? `rule:${chatBinding.baseRuleId}` : chatBinding.baseMode;
    const rules = Array.isArray(cfg?.rules) ? cfg.rules : [];
    const items = rules.map((rule) => {
        const value = `rule:${rule.id}`;
        const state = rule.enabled === false ? '（已停用）' : '';
        return `<option value="${escapeHtml(value)}"${value === current ? ' selected' : ''}>本会话固定：${escapeHtml(rule.name || rule.id)}${state} → ${escapeHtml(rule.targetProfile || '未选档案')}</option>`;
    });
    let stale = '';
    if (chatBinding.baseMode === 'rule' && (!chatBinding.baseRuleId || !rules.some((rule) => rule.id === chatBinding.baseRuleId))) {
        stale = `<option value="${escapeHtml(current)}" selected>（本会话引用的规则已不存在：${escapeHtml(chatBinding.baseRuleId || '未选择')}）</option>`;
    }
    return `
      <option value="inherit"${current === 'inherit' ? ' selected' : ''}>继承角色卡基底</option>
      <option value="none"${current === 'none' ? ' selected' : ''}>本会话不使用基底</option>
      ${stale}${items.join('')}`;
}

function baseStatus(ctx, cfg) {
    const effective = resolveEffectiveBase(ctx);
    if (cfg.routingMode !== 'hybrid') {
        return {
            effective,
            valid: false,
            text: cfg.routingMode === 'rule'
                ? '当前是「只按规则选模型」：不使用基底，也不调用 Router。'
                : (cfg.routingMode === 'llm_full'
                    ? '当前是「全流程 LLM」：不使用基底捷径，每张图由 Rewriter 模型一次完成选模型和写提示词。'
                    : '当前是「每张图都让 AI 选模型」：不使用基底捷径，每张图都会调用 Router 选模型。'),
        };
    }
    if (effective.baseSource === 'none') {
        return { effective, valid: false, text: '当前会话已设为「不使用基底」：不会直接沿用固定模型，每张图都会重新选择模型。' };
    }
    if (!effective.baseRuleId) {
        return { effective, valid: false, text: '当前未绑定基底：不会直接沿用固定模型，每张图都会按当前模式重新选择模型。' };
    }
    const rule = (cfg.rules || []).find((entry) => entry && entry.id === effective.baseRuleId) || null;
    const sourceLabel = effective.baseSource === 'chat' ? '当前会话' : '角色卡';
    if (!rule) {
        return { effective, valid: false, text: `⚠ 基底失效：${sourceLabel}绑定的规则「${effective.baseRuleId}」不在当前规则集中，会自动改用其他规则。` };
    }
    if (!ruleIsUsable(rule)) {
        return { effective, valid: false, text: `⚠ 基底失效：${sourceLabel}绑定的规则「${rule.name || rule.id}」已停用或缺少目标档案 / 提示词规则，会自动改用其他规则。` };
    }
    return {
        effective,
        valid: true,
        text: `当前生效基底：「${rule.name || rule.id}」→ ${rule.targetProfile}（来源：${sourceLabel}）。未命中硬覆盖且基底短板未触发时会直接沿用，仍会调用 Rewriter 改写提示词。`,
    };
}

function hostNoticeHtml(hostAuto, hostClick) {
    return `<div class="sir2-notice${hostAuto || hostClick ? ' sir2-notice-warn' : ''}" id="sir2-host-notice">
        <div class="sir2-notice-head">
          <span class="sir2-notice-title">宿主状态</span>
          <span class="sir2-pill ${hostAuto ? 'sir2-pill-warn' : 'sir2-pill-ok'}"><span class="sir2-dot" aria-hidden="true"></span>自动 LLM 生图 ${hostAuto ? '开启（建议关闭）' : '已关闭'}</span>
          <span class="sir2-pill ${hostClick ? 'sir2-pill-warn' : 'sir2-pill-ok'}"><span class="sir2-dot" aria-hidden="true"></span>自动点击 ${hostClick ? '开启（建议关闭）' : '已关闭'}</span>
          <button type="button" class="sir2-btn sir2-btn-ghost sir2-btn-sm sir2-host-off-btn" id="sir2-host-off">${hostAuto || hostClick ? '关闭宿主自动 LLM 生图与自动点击' : '开启宿主自动 LLM 生图与自动点击'}</button>
        </div>
        <div class="sir2-hint">适配器会自己读取新消息并调用 LLM 改写；页面右上角「自动生图」关闭时只改写、不发送 ComfyUI，需手动点击图片按钮。宿主自己的自动 LLM 生图 / 自动点击建议保持关闭；请选择只输出 imgthink 的聊天预设（例如 imgthink 适配器预设）。</div>
      </div>`;
}

function hostFlags(st) {
    return {
        auto: st?.autoLLMImageGen === true || st?.autoLLMImageGen === 'true',
        click: st?.zidongdianji === true || st?.zidongdianji === 'true' || st?.zidongdianji2 === true || st?.zidongdianji2 === 'true',
    };
}

function conditionCriteriaCount(condition) {
    const c = normalizeCondition(condition || {});
    return c.allOf.length + c.anyOf.length + c.exclude.length + c.fieldsNonEmpty.length;
}

function ruleFoldTag(text, tone = '') {
    return `<span class="sir2-fold-tag${tone ? ` sir2-fold-tag-${tone}` : ''}">${escapeHtml(text)}</span>`;
}

function ruleFoldOpen(ruleId, key) {
    const stateKey = `${ruleId}:${key}`;
    if (ruleFoldState.has(stateKey)) return ruleFoldState.get(stateKey);
    return key === DEFAULT_OPEN_RULE_FOLD;
}

function forgetRuleUiState(ruleId) {
    const prefix = `${ruleId}:`;
    for (const key of [...ruleFoldState.keys()]) {
        if (key.startsWith(prefix)) ruleFoldState.delete(key);
    }
}

function ruleFoldDetails(rule, key, titleHtml, hint, tagHtml, bodyHtml) {
    const open = ruleFoldOpen(rule.id, key);
    return `
        <details class="sir2-rule-fold" data-rule-fold="${key}"${open ? ' open' : ''}>
          <summary>
            ${titleHtml}
            ${hint ? `<span class="sir2-fold-hint">${escapeHtml(hint)}</span>` : ''}
            <span class="sir2-fold-tags">${tagHtml || ''}</span>
          </summary>
          <div class="sir2-fold-body">${bodyHtml}</div>
        </details>`;
}

function ruleHtml(rule, index, profileItems = null) {
    const st = getStSettings(getCtx());
    const optionItems = profileItems || profileOptionItems(st);
    const expanded = expandedRuleIds.has(rule.id);
    const summary = conditionSummaryChips(rule.match);
    const regexErrors = ruleRegexErrors(rule);
    if (regexErrors.length) summary.push(`<span class="sir2-chip sir2-chip-warn">无效正则 ${regexErrors.length}</span>`);
    if (rule.override) summary.push('<span class="sir2-chip sir2-chip-accent">硬覆盖</span>');
    if (rule.baseReject) summary.push('<span class="sir2-chip sir2-chip-warn">基底短板</span>');
    if (rule.targetProfile) {
        summary.push(`<span class="sir2-chip sir2-chip-accent">→ ${escapeHtml(rule.targetProfile)}</span>`);
    } else {
        summary.push('<span class="sir2-chip sir2-chip-warn">未选择目标档案</span>');
    }
    if (!String(rule.capabilityCard || '').trim()) summary.push('<span class="sir2-chip sir2-chip-warn">缺少能力卡</span>');
    if (!String(rule.promptRule || '').trim()) summary.push('<span class="sir2-chip sir2-chip-warn">缺少提示词规则</span>');
    const criteriaCount = conditionCriteriaCount(rule.match);
    const overrideActive = Boolean(rule.override && conditionHasCriteria(rule.override.when));
    const baseRejectActive = Boolean(rule.baseReject && conditionHasCriteria(rule.baseReject.when));
    const capabilityFilled = Boolean(String(rule.capabilityCard || '').trim());
    const promptRuleFilled = Boolean(String(rule.promptRule || '').trim());
    const titleLabel = (label, code) => `<span class="sir2-fold-title"><b>${label}</b><code>${code}</code></span>`;
    const matchTag = criteriaCount ? ruleFoldTag(`${criteriaCount} 项条件`, 'accent') : ruleFoldTag('未配置', 'warn');
    const capabilityTag = capabilityFilled ? ruleFoldTag('已填写') : ruleFoldTag('缺失', 'warn');
    const overrideTag = overrideActive
        ? ruleFoldTag('已启用', 'accent')
        : (rule.override?.reason ? ruleFoldTag('仅原因，未生效', 'warn') : ruleFoldTag('未启用'));
    const baseRejectTag = baseRejectActive
        ? ruleFoldTag('已启用', 'accent')
        : (rule.baseReject?.reason ? ruleFoldTag('仅原因，未生效', 'warn') : ruleFoldTag('未启用'));
    const promptTargetTag = rule.targetProfile ? ruleFoldTag(`→ ${rule.targetProfile}`, 'accent') : ruleFoldTag('未选档案', 'warn');
    const promptRuleTag = promptRuleFilled ? '' : ruleFoldTag('缺提示词规则', 'warn');
    return `
    <div class="sir2-rule${rule.enabled ? '' : ' sir2-rule-disabled'}${expanded ? ' sir2-rule-expanded' : ' sir2-rule-collapsed'}" data-rule-id="${escapeHtml(rule.id)}">
      <div class="sir2-rule-head">
        <button type="button" class="sir2-btn sir2-icon-btn sir2-rule-toggle" aria-expanded="${expanded ? 'true' : 'false'}" title="${expanded ? '收起规则' : '展开编辑'}" aria-label="${expanded ? '收起规则' : '展开编辑'}">▾</button>
        <span class="sir2-rule-index" title="规则顺序">${index + 1}</span>
        <label class="sir2-switch sir2-switch-sm" title="启用 / 停用此规则">
          <input type="checkbox" data-rule-field="enabled"${rule.enabled ? ' checked' : ''}>
          <span class="sir2-switch-track" aria-hidden="true"></span>
          <span class="sir2-switch-label">启用</span>
        </label>
        <input type="text" class="sir2-rule-name" data-rule-field="name" value="${escapeHtml(rule.name)}" placeholder="规则名，例如：写实 → Krea2" aria-label="规则名称">
        <label class="sir2-priority" title="数值越大越先匹配；同分按列表顺序（硬覆盖与普通规则都按此排序）">
          <span>优先级</span>
          <input type="number" data-rule-field="priority" value="${escapeHtml(rule.priority)}" step="1" aria-label="规则优先级">
        </label>
        <span class="sir2-rule-actions">
          <button type="button" class="sir2-btn sir2-btn-sm sir2-duplicate" title="复制规则（完整复制条件、能力卡与提示词规则，生成副本）" aria-label="复制规则">复制</button>
          <button type="button" class="sir2-btn sir2-icon-btn sir2-move-up" title="上移" aria-label="上移规则">↑</button>
          <button type="button" class="sir2-btn sir2-icon-btn sir2-move-down" title="下移" aria-label="下移规则">↓</button>
          <button type="button" class="sir2-btn sir2-btn-danger sir2-delete" title="删除规则">删除</button>
        </span>
      </div>
      ${expanded ? `
      <div class="sir2-rule-grid">
        ${regexErrors.length ? `<div class="sir2-hint sir2-field-full">⚠ 无效正则会按不命中处理且不会报错中断出图；请修正：${escapeHtml(regexErrors.map((e) => `${e.scope} ${e.term}（${e.error}）`).join('；'))}</div>` : ''}
        ${ruleFoldDetails(rule, 'match', titleLabel('普通匹配条件', 'match'), '对象内各组按 AND 组合；空条件永不命中；同分保持列表顺序', matchTag, conditionFieldsHtml('match', rule.match))}
        ${ruleFoldDetails(rule, 'capability', titleLabel('能力卡片', 'capabilityCard'), '2–3 句：适用什么、不适用什么', capabilityTag, `
          <label class="sir2-field sir2-field-full">
            <span class="sir2-field-label">能力卡片 <span class="sir2-field-hint">写给 Router LLM；不要写“最强/全能”这类无区分度描述</span></span>
            <textarea data-rule-field="capabilityCard" rows="2" placeholder="擅长……；不擅长……">${escapeHtml(rule.capabilityCard || '')}</textarea>
          </label>`)}
        ${ruleFoldDetails(rule, 'override', titleLabel('硬覆盖', 'override'), '阶段 1：命中则强制锁定本规则，优先于基底与 LLM；条件为空不启用', overrideTag, `
          ${conditionFieldsHtml('override.when', rule.override?.when)}
          <label class="sir2-field sir2-field-full">
            <span class="sir2-field-label">硬覆盖原因 <span class="sir2-field-hint">写入决策解释与日志，例如：画面含文字排版</span></span>
            <input type="text" data-rule-field="override.reason" value="${escapeHtml(rule.override?.reason || '')}" placeholder="画面含文字，需要 Qwen 排版能力">
          </label>`)}
        ${ruleFoldDetails(rule, 'baseReject', titleLabel('基底短板', 'baseReject'), '仅在本规则作为 hybrid 基底时检查；命中则基底失效并进入阶段 3', baseRejectTag, `
          ${conditionFieldsHtml('baseReject.when', rule.baseReject?.when)}
          <label class="sir2-field sir2-field-full">
            <span class="sir2-field-label">基底短板原因 <span class="sir2-field-hint">例如：基底不适合硬核 R18</span></span>
            <input type="text" data-rule-field="baseReject.reason" value="${escapeHtml(rule.baseReject?.reason || '')}" placeholder="基底不适合硬核 R18 交互">
          </label>`)}
        ${ruleFoldDetails(rule, 'prompt', titleLabel('目标档案与提示词', 'target · prompts'), '最终正面 = 固定正面前置 + Rewriter 主提示词 + 固定正面后置', `${promptTargetTag}${promptRuleTag}`, `
          <label class="sir2-field sir2-field-full">
            <span class="sir2-field-label">目标 ComfyUI 档案</span>
            <select data-rule-field="targetProfile">${profileOptionsFromItems(optionItems, rule.targetProfile)}</select>
          </label>
          <div class="sir2-field-full sir2-cond-title"><b>固定提示词（本规则专属）</b> <span class="sir2-field-hint">固定负面只用于本规则；重复标签会自动去重，留空则不加</span></div>
          <label class="sir2-field sir2-field-full">
            <span class="sir2-field-label">固定正面（前置） <span class="sir2-field-hint">逗号分隔标签，拼在 Rewriter 主提示词前面；例如 Anima 的 masterpiece, best quality, score_7, safe</span></span>
            <textarea class="sir2-mono" data-rule-field="fixedPositive" rows="2" spellcheck="false" placeholder="masterpiece, best quality, score_7, safe">${escapeHtml(rule.fixedPositive || '')}</textarea>
          </label>
          <label class="sir2-field sir2-field-full">
            <span class="sir2-field-label">固定正面（后置） <span class="sir2-field-hint">拼在主提示词后面，可放 AQT 等质量标签；留空不加</span></span>
            <textarea class="sir2-mono" data-rule-field="fixedPositiveEnd" rows="2" spellcheck="false" placeholder="best quality, amazing quality, very aesthetic, absurdres">${escapeHtml(rule.fixedPositiveEnd || '')}</textarea>
          </label>
          <label class="sir2-field sir2-field-full">
            <span class="sir2-field-label">固定负面 <span class="sir2-field-hint">该规则的固定负面；留空则不加；写实/Qwen 等没有强制负面的模型可留空</span></span>
            <textarea class="sir2-mono" data-rule-field="fixedNegative" rows="2" spellcheck="false" placeholder="worst quality, low quality, score_1, score_2, score_3, artist name">${escapeHtml(rule.fixedNegative || '')}</textarea>
          </label>
          <label class="sir2-field sir2-field-full">
            <span class="sir2-field-label"><span class="sir2-check-inline"><input type="checkbox" data-rule-field="useHostNegative"${rule.useHostNegative ? ' checked' : ''}><span>叠加宿主全局负面</span></span> <span class="sir2-field-hint">开启后在本规则固定负面之前加上宿主当前预设负面和 UCP_comfyui；Anima 可开启，写实/Qwen 通常关闭</span></span>
          </label>
          <label class="sir2-field sir2-field-full">
            <span class="sir2-field-label">输出语言校验 <span class="sir2-field-hint">按本项校验 Rewriter 成品；自动＝不限制语言。改写规则目标语言时请同步调整；不再从规则正文猜语言</span></span>
            <select data-rule-field="outputLanguage">
              <option value="auto"${(!rule.outputLanguage || rule.outputLanguage === 'auto') ? ' selected' : ''}>自动（不校验语言）</option>
              <option value="zh"${rule.outputLanguage === 'zh' ? ' selected' : ''}>中文为主（拒绝英文为主的成品）</option>
              <option value="en"${rule.outputLanguage === 'en' ? ' selected' : ''}>英文为主（拒绝 CJK 成品）</option>
            </select>
          </label>
          <label class="sir2-field sir2-field-full">
            <span class="sir2-field-label"><span class="sir2-check-inline"><input type="checkbox" data-rule-field="allowOriginalText"${rule.allowOriginalText ? ' checked' : ''}><span>允许画面原文/海报文字保留 CJK</span></span> <span class="sir2-field-hint">仅“英文为主”时生效；例如让海报上的中文原文原样保留，但整段仍须以英文为主</span></span>
          </label>
          <label class="sir2-field sir2-field-full">
            <span class="sir2-field-label">生图提示词规则 <span class="sir2-field-hint">人类可直接编辑；作为 LLM 的 system prompt</span></span>
            <textarea class="sir2-prompt-rule sir2-mono" data-rule-field="promptRule" rows="8" spellcheck="false">${escapeHtml(rule.promptRule || '')}</textarea>
          </label>`)}
      </div>
      ` : `
      <button type="button" class="sir2-rule-summary" title="点击展开编辑">
        ${summary.join('')}
        <span class="sir2-rule-summary-hint">展开编辑</span>
      </button>
      `}
    </div>`;
}

function logsHtml(settings) {
    const logs = Array.isArray(settings.logs) ? settings.logs.slice(-50).reverse() : [];
    if (!logs.length) {
        return '<div class="sir2-empty"><div class="sir2-empty-icon" aria-hidden="true">🗒</div><div>还没有处理日志。生成一条带 imgthink 的回复后，这里会显示匹配、LLM 改写与生图路由记录。</div></div>';
    }
    return logs.map((entry) => {
        const st = entry.status || 'info';
        const when = entry.time ? new Date(entry.time).toLocaleTimeString() : '';
        const chips = [];
        if (entry.ruleName) chips.push(`<span class="sir2-chip sir2-chip-accent">规则「${escapeHtml(entry.ruleName)}」</span>`);
        if (entry.token) chips.push(`<span class="sir2-chip">命中「${escapeHtml(entry.token)}」</span>`);
        if (entry.routeStage) chips.push(`<span class="sir2-chip">阶段：${escapeHtml(entry.routeStage)}</span>`);
        if (entry.reasonCode) chips.push(`<span class="sir2-chip">${escapeHtml(entry.reasonCode)}</span>`);
        if (entry.router?.attempted) chips.push(`<span class="sir2-chip${entry.router.ok === false ? ' sir2-chip-warn' : ''}">Router ${entry.router.ok ? '成功' : `失败（${escapeHtml(entry.router.errorCode || 'unknown')}）`}</span>`);
        if (entry.targetProfile) chips.push(`<span class="sir2-chip">→ ${escapeHtml(entry.targetProfile)}</span>`);
        if (entry.messageId != null) chips.push(`<span class="sir2-chip sir2-chip-muted">消息 #${escapeHtml(entry.messageId)}</span>`);
        if (entry.blockIndex != null) chips.push(`<span class="sir2-chip sir2-chip-muted">图 ${escapeHtml(Number(entry.blockIndex) + 1)}</span>`);
        return `<div class="sir2-log sir2-log-${escapeHtml(st)}">
          <div class="sir2-log-meta">
            <span class="sir2-log-time">${escapeHtml(when)}</span>
            <span class="sir2-log-stage">${escapeHtml(entry.stage || '')}</span>
            <span class="sir2-log-status">${escapeHtml(st)}</span>
            ${chips.join('')}
          </div>
          ${entry.message ? `<div class="sir2-log-msg">${escapeHtml(entry.message)}</div>` : ''}
          ${entry.promptPreview ? `<div class="sir2-log-prompt">${escapeHtml(entry.promptPreview)}</div>` : ''}
        </div>`;
    }).join('');
}

function buildPaneHtml(ctx) {
    const st = getStSettings(ctx);
    const cfg = getSettings(ctx);
    const hostAuto = st?.autoLLMImageGen === true || st?.autoLLMImageGen === 'true';
    const hostClick = st?.zidongdianji === true || st?.zidongdianji === 'true' || st?.zidongdianji2 === true || st?.zidongdianji2 === 'true';
    const sortedRules = cfg.rules;
    const activeRuleSet = getActiveRuleSet(cfg);
    const character = currentCharacter(ctx);
    const characterBinding = readCharacterBinding(character);
    const chatBinding = readChatBinding(ctx);
    const baseInfo = baseStatus(ctx, cfg);
    const profileItems = profileOptionItems(st);
    const isTab = (name) => activePaneTab === name;
    return `
    <div class="sir2-wrap">
      <div class="sir2-hero">
        <div class="sir2-hero-main">
          <div class="sir2-hero-icon" aria-hidden="true">✦</div>
          <div class="sir2-hero-text">
            <div class="sir2-title">imgthink 提示词适配器</div>
            <div class="sir2-sub">读取 <code>&lt;imgthink&gt;</code> → 选模型（规则 / 基底 / Router）→ 改写提示词 → 智绘姬生图</div>
            <div class="sir2-auto-note${cfg.autoGenerate ? '' : ' sir2-auto-note-off'}" id="sir2-auto-mode"><span class="sir2-dot" aria-hidden="true"></span>${cfg.autoGenerate ? '改写后自动生图（发送到 ComfyUI）' : '仅自动改写，不自动发送 ComfyUI'}</div>
          </div>
        </div>
        <div class="sir2-hero-controls">
          <label class="sir2-switch sir2-enable-switch" title="启用后自动处理带 imgthink 的回复">
            <input type="checkbox" id="sir2-enabled" data-global="enabled"${cfg.enabled ? ' checked' : ''}>
            <span class="sir2-switch-track" aria-hidden="true"></span>
            <span class="sir2-switch-label">启用适配器</span>
          </label>
          <label class="sir2-switch sir2-auto-generate-switch" title="开启：改写完成后自动点击图片按钮，把提示词发送到 ComfyUI；关闭：只自动改写提示词，必须手动点击图片按钮才会生图">
            <input type="checkbox" id="sir2-auto-generate" data-global="autoGenerate"${cfg.autoGenerate ? ' checked' : ''}>
            <span class="sir2-switch-track" aria-hidden="true"></span>
            <span class="sir2-switch-label">自动生图</span>
          </label>
          <label class="sir2-switch sir2-show-panel-switch" title="开启：在每张已处理图片下方显示命中规则、改用其他规则重画与设为角色基底；关闭：隐藏这些决策面板，自动改写与生图路由不受影响">
            <input type="checkbox" id="sir2-show-decision-panel" data-global="showDecisionPanel"${cfg.showDecisionPanel ? ' checked' : ''}>
            <span class="sir2-switch-track" aria-hidden="true"></span>
            <span class="sir2-switch-label">决策面板</span>
          </label>
        </div>
      </div>

      <div class="sir2-tabs" role="tablist" aria-label="imgthink 适配设置">
        <button type="button" class="sir2-tab${isTab('model') ? ' sir2-tab-active' : ''}" id="sir2-tab-btn-model" role="tab" aria-selected="${isTab('model') ? 'true' : 'false'}" aria-controls="sir2-tab-model" tabindex="${isTab('model') ? '0' : '-1'}" data-sir-tab="model"><span aria-hidden="true">⚙</span><span>模型与 LLM</span></button>
        <button type="button" class="sir2-tab${isTab('rules') ? ' sir2-tab-active' : ''}" id="sir2-tab-btn-rules" role="tab" aria-selected="${isTab('rules') ? 'true' : 'false'}" aria-controls="sir2-tab-rules" tabindex="${isTab('rules') ? '0' : '-1'}" data-sir-tab="rules"><span aria-hidden="true">⇄</span><span>规则</span><span class="sir2-tab-count">${sortedRules.length}</span></button>
        <button type="button" class="sir2-tab${isTab('test') ? ' sir2-tab-active' : ''}" id="sir2-tab-btn-test" role="tab" aria-selected="${isTab('test') ? 'true' : 'false'}" aria-controls="sir2-tab-test" tabindex="${isTab('test') ? '0' : '-1'}" data-sir-tab="test"><span aria-hidden="true">⚗</span><span>测试与日志</span></button>
      </div>

      <div class="sir2-tab-panel" id="sir2-tab-model" role="tabpanel" aria-labelledby="sir2-tab-btn-model" data-sir-panel="model"${isTab('model') ? '' : ' hidden'}>

      ${hostNoticeHtml(hostAuto, hostClick)}

      <section class="sir2-section">
        <div class="sir2-section-head">
          <div class="sir2-section-heading"><span class="sir2-section-icon" aria-hidden="true">⚙</span><h4>全局设置</h4></div>
        </div>
        <div class="sir2-subcard">
          <div class="sir2-subcard-head">
            <h5><span class="sir2-step">1</span>怎么挑模型</h5>
            <span class="sir2-badge">只决定“选哪个模型”，不替 Rewriter 写提示词</span>
          </div>
          <div class="sir2-hint">四种方式都会先检查规则的「硬覆盖」；选中模型后都要生成最终生图提示词。普通方式再用一次 Rewriter，全流程模式则把它合并进同一次调用。</div>
          <div class="sir2-mode-grid" role="radiogroup" aria-label="怎么挑模型">
            <label class="sir2-mode-card">
              <input type="radio" name="sir2-routing-mode" data-global="routingMode" value="rule"${cfg.routingMode === 'rule' ? ' checked' : ''}>
              <span class="sir2-mode-card-body">
                <span class="sir2-mode-head"><span class="sir2-mode-radio" aria-hidden="true"></span><span class="sir2-mode-card-title">只按规则选模型</span><span class="sir2-mode-tag">最省 token</span></span>
                <span class="sir2-mode-card-desc">不调用 Router 小模型，也不用基底。直接按硬覆盖和规则匹配；都没命中就用最终兜底规则。</span>
              </span>
            </label>
            <label class="sir2-mode-card">
              <input type="radio" name="sir2-routing-mode" data-global="routingMode" value="hybrid"${cfg.routingMode === 'hybrid' ? ' checked' : ''}>
              <span class="sir2-mode-card-body">
                <span class="sir2-mode-head"><span class="sir2-mode-radio" aria-hidden="true"></span><span class="sir2-mode-card-title">基底优先，异常再智能选</span><span class="sir2-mode-tag sir2-mode-tag-accent">推荐</span></span>
                <span class="sir2-mode-card-desc">先看硬覆盖；否则有角色 / 会话基底就直接沿用；只有没绑定或基底不适合时才调用 Router LLM。画风最稳，也少花 Router 调用。</span>
              </span>
            </label>
            <label class="sir2-mode-card">
              <input type="radio" name="sir2-routing-mode" data-global="routingMode" value="llm"${cfg.routingMode === 'llm' ? ' checked' : ''}>
              <span class="sir2-mode-card-body">
                <span class="sir2-mode-head"><span class="sir2-mode-radio" aria-hidden="true"></span><span class="sir2-mode-card-title">每张图都让 AI 选模型</span><span class="sir2-mode-tag">最灵活</span></span>
                <span class="sir2-mode-card-desc">不用基底捷径。每张图都调用一次 Router LLM 读能力卡片来选；失败、超时或乱答会自动回退规则与兜底。</span>
              </span>
            </label>
            <label class="sir2-mode-card">
              <input type="radio" name="sir2-routing-mode" data-global="routingMode" value="llm_full"${cfg.routingMode === 'llm_full' ? ' checked' : ''}>
              <span class="sir2-mode-card-body">
                <span class="sir2-mode-head"><span class="sir2-mode-radio" aria-hidden="true"></span><span class="sir2-mode-card-title">全流程 LLM：一步选模 + 写词</span><span class="sir2-mode-tag">一步完成</span></span>
                <span class="sir2-mode-card-desc">不用基底和 Router。让 Rewriter 模型一次读完整画面、能力卡和各规则写法，直接给出所选规则与最终提示词；格式不符或失败会自动回退规则引擎 + 普通 Rewriter。</span>
              </span>
            </label>
          </div>
          <div class="sir2-mode-note" id="sir2-mode-note"><span class="sir2-mode-note-label">当前生效</span>${escapeHtml(ROUTING_MODE_SUMMARY[cfg.routingMode] || ROUTING_MODE_SUMMARY.rule)}</div>
          <div class="sir2-subgrid">
            <label class="sir2-field">
              <span class="sir2-field-label">最终兜底规则 <span class="sir2-field-hint">以上方式都没选出可用规则时，最后用它；按它的目标档案和提示词规则执行（停用的规则也能作为显式兜底）。</span></span>
              <select data-global="fallbackRuleId">${fallbackRuleOptions(cfg)}</select>
            </label>
            <div class="sir2-hint" id="sir2-fallback-warning"${(cfg.routingMode !== 'rule' || cfg.fallbackRuleId) && !hasValidFallbackRule(cfg) ? '' : ' hidden'}>⚠ 当前规则集里没有有效的最终兜底规则；保存时会自动选一条可用规则。若整个规则集都没有可用规则，出图会明确报错。</div>
          </div>
        </div>

        <div class="sir2-llm-cards">
        <div class="sir2-subcard${cfg.routingMode === 'rule' || cfg.routingMode === 'llm_full' ? ' sir2-subcard-muted' : ''}" id="sir2-router-card">
          <div class="sir2-subcard-head">
            <h5><span class="sir2-step">2</span>Router LLM <span class="sir2-subcard-title-hint">只负责“选哪个模型”</span></h5>
            <span class="sir2-badge">需要时才调用</span>
          </div>
          <div class="sir2-hint">「每张图都让 AI 选模型」时每张图调用一次；「基底优先」时只有没绑定或基底不可用才调用。它只返回规则 id，不写提示词，建议用快速、非推理模型（96 tokens 足够）。「全流程 LLM」不会用这个 Router，而是直接让 Rewriter 模型一次完成。</div>
          <div class="sir2-grid sir2-router-grid">
            <label class="sir2-field">
              <span class="sir2-field-label">API 配置 <span class="sir2-field-hint">来自智绘姬 LLM 设置</span></span>
              <select data-global="routerLlm.profile">${llmProfileOptions(st, cfg.routerLlm.profile)}</select>
            </label>
            <label class="sir2-field">
              <span class="sir2-field-label">最大输出 tokens <span class="sir2-field-hint">32–512，默认 96</span></span>
              <input type="number" data-global="routerLlm.maxTokens" min="32" max="512" step="8" value="${escapeHtml(cfg.routerLlm.maxTokens)}">
            </label>
            <label class="sir2-field">
              <span class="sir2-field-label">超时（秒） <span class="sir2-field-hint">1–15；超时自动降级</span></span>
              <input type="number" data-global="routerLlm.timeoutMsSec" min="1" max="15" step="1" value="${escapeHtml(Math.max(1, Math.round(cfg.routerLlm.timeoutMs / 1000)))}">
            </label>
            <label class="sir2-field">
              <span class="sir2-field-label">Temperature <span class="sir2-field-hint">0–1，建议 0</span></span>
              <input type="number" data-global="routerLlm.temperature" min="0" max="1" step="0.1" value="${escapeHtml(cfg.routerLlm.temperature)}">
            </label>
          </div>
          <div class="sir2-hint sir2-subcard-note" id="sir2-router-note"${cfg.routingMode === 'rule' || cfg.routingMode === 'llm_full' ? '' : ' hidden'}>${escapeHtml(cfg.routingMode === 'rule'
              ? '当前选择「只按规则选模型」，Router 不会运行；之后切到上面另外两种方式即可自动生效。'
              : (cfg.routingMode === 'llm_full'
                  ? '当前选择「全流程 LLM」，选模和写词合并到 Rewriter 的一次调用中，这里不会运行；切回其他模式后此卡片配置生效。'
                  : ''))}</div>
        </div>

        <div class="sir2-subcard">
          <div class="sir2-subcard-head">
            <h5><span class="sir2-step">3</span>Rewriter LLM <span class="sir2-subcard-title-hint">负责把 imgthink 写成生图提示词</span></h5>
            <span class="sir2-badge">每张图都会用</span>
          </div>
          <div class="sir2-hint">普通模式下，选定模型后用它按该规则的提示词规则生成本次最终提示词；命中缓存或手动复用合格提示词时才跳过。它和上面的 Router 是两套独立配置。选择「全流程 LLM」时，本次调用会同时读能力卡和各规则写法，一次产出所选规则与最终提示词。</div>
          <div class="sir2-grid sir2-rewriter-grid">
            <label class="sir2-field">
              <span class="sir2-field-label">API 配置 <span class="sir2-field-hint">来自智绘姬 LLM 设置</span></span>
              <select data-global="llm.profile">${llmProfileOptions(st, cfg.llm.profile)}</select>
            </label>
            <label class="sir2-field">
              <span class="sir2-field-label">最大输出 tokens <span class="sir2-field-hint">128–32768，默认 4096</span></span>
              <input type="number" data-global="llm.maxTokens" min="128" max="32768" step="128" value="${escapeHtml(cfg.llm.maxTokens)}">
            </label>
            <label class="sir2-field">
              <span class="sir2-field-label">超时（秒） <span class="sir2-field-hint">5–600，默认 120</span></span>
              <input type="number" data-global="llm.timeoutMsSec" min="5" max="600" value="${escapeHtml(Math.round(cfg.llm.timeoutMs / 1000))}">
            </label>
            <label class="sir2-field">
              <span class="sir2-field-label">每消息并发数 <span class="sir2-field-hint">1–5</span></span>
              <input type="number" data-global="concurrency" min="1" max="5" value="${escapeHtml(cfg.concurrency)}">
            </label>
            <label class="sir2-field">
              <span class="sir2-field-label">失败重试次数 <span class="sir2-field-hint">0–3</span></span>
              <input type="number" data-global="retries" min="0" max="3" value="${escapeHtml(cfg.retries)}">
            </label>
          </div>
          <label class="sir2-check">
            <input type="checkbox" data-global="cache"${cfg.cache ? ' checked' : ''}>
            <span>缓存已生成的提示词 <span class="sir2-hint-inline">同消息、同规则、同 imgthink 不重复调用 LLM</span></span>
          </label>
        </div>
        </div>

        <details class="sir2-advanced">
          <summary>高级：旧规则默认匹配字段</summary>
          <div class="sir2-advanced-body">
            <div class="sir2-hint">通常不用改。只影响没有单独填写「字段范围」的旧规则和条件；每行一个字段名，留空表示读取整段 imgthink。</div>
            <label class="sir2-field">
              <span class="sir2-field-label">默认匹配字段</span>
              <textarea data-global="matchFields" rows="2" placeholder="画风判断&#10;画风锁">${escapeHtml(cfg.matchFields.join('\n'))}</textarea>
            </label>
          </div>
        </details>
      </section>

      <section class="sir2-section">
        <div class="sir2-section-head">
          <div class="sir2-section-heading"><span class="sir2-section-icon" aria-hidden="true">◉</span><h4>角色 / 会话基底</h4></div>
          <span class="sir2-badge">仅「基底优先」模式使用</span>
        </div>
        <div class="sir2-hint">让同一个角色或当前聊天的大多数图片直接沿用同一个模型：画风更稳，也省掉一次 Router 调用。只有上面选了「基底优先，异常再智能选」时才生效；直接沿用后仍会用 Rewriter 改写提示词。</div>
        <div class="sir2-grid">
          <label class="sir2-field">
            <span class="sir2-field-label">角色卡默认基底 <span class="sir2-field-hint">${character ? escapeHtml(character.name || '当前角色') : '当前没有可绑定的角色卡'}</span></span>
            <select data-binding="character-base"${character ? '' : ' disabled'}>${character ? characterBaseOptions(cfg, characterBinding.baseRuleId) : '<option value="">当前没有可绑定的角色卡</option>'}</select>
          </label>
          <label class="sir2-field">
            <span class="sir2-field-label">当前会话基底 <span class="sir2-field-hint">优先于角色卡；只影响当前聊天</span></span>
            <select data-binding="chat-base">${chatBaseOptions(cfg, chatBinding)}</select>
          </label>
          <div class="sir2-hint sir2-field-full" id="sir2-base-status">${escapeHtml(baseInfo.text)}</div>
        </div>
      </section>
      </div>

      <div class="sir2-tab-panel" id="sir2-tab-rules" role="tabpanel" aria-labelledby="sir2-tab-btn-rules" data-sir-panel="rules"${isTab('rules') ? '' : ' hidden'}>
      <section class="sir2-section">
        <div class="sir2-section-head">
          <div class="sir2-section-heading"><span class="sir2-section-icon" aria-hidden="true">⇄</span><h4>链接规则<span class="sir2-count">${sortedRules.length}</span></h4></div>
          <div class="sir2-section-tools">
            <button type="button" class="sir2-btn sir2-btn-ghost sir2-btn-sm" id="sir2-collapse-all" title="收起所有已展开的规则卡片">全部收起</button>
            <button type="button" class="sir2-btn sir2-btn-primary" id="sir2-add-rule">＋ 新增规则</button>
          </div>
        </div>
        <div class="sir2-hint">每条规则 = 匹配条件 + 能力卡 + 提示词规则；命中和硬覆盖按优先级从高到低、同分按列表顺序取第一条。点规则标题展开，点「复制」基于现有规则创建副本。</div>
        <div class="sir2-ruleset-bar">
          <label class="sir2-ruleset-pick">
            <span class="sir2-ruleset-label">规则集</span>
            <select id="sir2-ruleset-select" title="切换当前规则集">${ruleSetOptions(cfg)}</select>
          </label>
          <input type="text" id="sir2-ruleset-name" class="sir2-ruleset-name" value="${escapeHtml(activeRuleSet?.name || '')}" placeholder="当前规则集名称" aria-label="当前规则集名称" title="修改当前规则集名称">
          <div class="sir2-ruleset-actions">
            <button type="button" class="sir2-btn sir2-btn-sm" id="sir2-ruleset-add" title="新建一个规则集">＋ 新建</button>
            <button type="button" class="sir2-btn sir2-btn-sm sir2-btn-danger" id="sir2-ruleset-delete" title="删除当前规则集">删除</button>
            <button type="button" class="sir2-btn sir2-btn-sm" id="sir2-ruleset-import" title="从 JSON 文件导入规则集">导入</button>
            <button type="button" class="sir2-btn sir2-btn-sm" id="sir2-ruleset-export" title="导出当前规则集为 JSON 文件">导出</button>
            <input type="file" id="sir2-ruleset-file" accept=".json,application/json" hidden>
          </div>
        </div>
        <div id="sir2-rules">${sortedRules.map((rule, index) => ruleHtml(rule, index, profileItems)).join('') || '<div class="sir2-empty">还没有规则，点击“新增规则”开始配置。</div>'}</div>
      </section>
      </div>

      <div class="sir2-tab-panel" id="sir2-tab-test" role="tabpanel" aria-labelledby="sir2-tab-btn-test" data-sir-panel="test"${isTab('test') ? '' : ' hidden'}>
      <section class="sir2-section">
        <div class="sir2-section-head">
          <div class="sir2-section-heading"><span class="sir2-section-icon" aria-hidden="true">⚗</span><h4>规则测试器<span class="sir2-badge">只调用 LLM，不生图</span></h4></div>
        </div>
        <div class="sir2-hint">粘贴一段 imgthink 文本：按当前选模型方式与基底真实走一遍路由（需要时调用 Router），再试生成提示词；会显示解析字段、选中规则、原因、耗时与降级信息。不生成图片。</div>
        <textarea id="sir2-tester-input" class="sir2-mono" rows="6" placeholder="粘贴 imgthink 文本…"></textarea>
        <div class="sir2-test-actions">
          <button type="button" class="sir2-btn sir2-btn-primary" id="sir2-test-btn">匹配并试生成提示词</button>
          <span class="sir2-hint">不上传图片，不写入聊天，不发送到 ComfyUI。</span>
        </div>
        <div id="sir2-test-result"></div>
      </section>

      <section class="sir2-section">
        <div class="sir2-section-head">
          <div class="sir2-section-heading"><span class="sir2-section-icon" aria-hidden="true">≡</span><h4>最近处理日志</h4></div>
          <button type="button" class="sir2-btn sir2-btn-ghost sir2-btn-sm" id="sir2-clear-logs">清空日志</button>
        </div>
        <div id="sir2-logs">${logsHtml(cfg)}</div>
      </section>
      </div>
    </div>`;
}

function findRule(cfg, id) {
    return (cfg.rules || []).find((rule) => rule.id === id) || null;
}

function getRuleCard(ruleId) {
    if (!paneRef) return null;
    return Array.from(paneRef.querySelectorAll('.sir2-rule')).find((card) => card.dataset.ruleId === ruleId) || null;
}

function refreshRuleCounts(cfg) {
    if (!paneRef) return;
    const count = String((cfg?.rules || []).length);
    paneRef.querySelectorAll('.sir2-count, .sir2-tab-count').forEach((el) => { el.textContent = count; });
}

function refreshRuleIndices() {
    if (!paneRef) return;
    const host = paneRef.querySelector('#sir2-rules');
    if (!host) return;
    const cards = Array.from(host.querySelectorAll(':scope > .sir2-rule'));
    cards.forEach((card, index) => {
        const el = card.querySelector('.sir2-rule-index');
        if (el) el.textContent = String(index + 1);
    });
}

function replaceRuleCard(ruleId) {
    if (!paneRef) return false;
    const ctx = getCtx();
    if (!ctx) return false;
    const cfg = getSettings(ctx);
    const index = cfg.rules.findIndex((rule) => rule.id === ruleId);
    if (index < 0) return false;
    const card = getRuleCard(ruleId);
    if (!card) return false;
    card.outerHTML = ruleHtml(cfg.rules[index], index);
    return true;
}

function refreshHostStatusUi(ctx) {
    if (!paneRef) return;
    const { auto, click } = hostFlags(getStSettings(ctx));
    const notice = paneRef.querySelector('#sir2-host-notice');
    if (notice) notice.outerHTML = hostNoticeHtml(auto, click);
}

function refreshAutoModeUi(cfg, ctx = null) {
    if (!paneRef) return;
    const note = paneRef.querySelector('#sir2-auto-mode');
    if (note) {
        const on = cfg.autoGenerate !== false;
        note.classList.toggle('sir2-auto-note-off', !on);
        note.innerHTML = `<span class="sir2-dot" aria-hidden="true"></span>${on ? '改写后自动生图（发送到 ComfyUI）' : '仅自动改写，不自动发送 ComfyUI'}`;
        const hero = note.closest('.sir2-hero');
        if (hero) hero.classList.toggle('sir2-hero-manual', !on);
    }
    if (ctx) refreshHostStatusUi(ctx);
}

function refreshFallbackWarningUi(cfg) {
    if (!paneRef) return;
    const warning = paneRef.querySelector('#sir2-fallback-warning');
    if (!warning) return;
    warning.hidden = !((cfg.routingMode !== 'rule' || cfg.fallbackRuleId) && !hasValidFallbackRule(cfg));
}

function refreshRoutingModeUi(ctx, cfg) {
    if (!paneRef) return;
    const note = paneRef.querySelector('#sir2-mode-note');
    if (note) {
        note.innerHTML = `<span class="sir2-mode-note-label">当前生效</span>${escapeHtml(ROUTING_MODE_SUMMARY[cfg.routingMode] || ROUTING_MODE_SUMMARY.rule)}`;
    }
    const routerCard = paneRef.querySelector('#sir2-router-card');
    if (routerCard) routerCard.classList.toggle('sir2-subcard-muted', cfg.routingMode === 'rule' || cfg.routingMode === 'llm_full');
    const routerNote = paneRef.querySelector('#sir2-router-note');
    if (routerNote) {
        const text = cfg.routingMode === 'rule'
            ? '当前选择「只按规则选模型」，Router 不会运行；之后切到上面另外两种方式即可自动生效。'
            : (cfg.routingMode === 'llm_full'
                ? '当前选择「全流程 LLM」，选模和写词合并到 Rewriter 的一次调用中，这里不会运行；切回其他模式后此卡片配置生效。'
                : '');
        routerNote.textContent = text;
        routerNote.hidden = !text;
    }
    refreshFallbackWarningUi(cfg);
    const base = paneRef.querySelector('#sir2-base-status');
    if (base) base.textContent = baseStatus(ctx, cfg).text;
}

/**
 * Rule enable/disable, rename, target profile and promptRule edits change the
 * labels/validity shown by the "最终兜底规则" and base selects. Those selects
 * are rendered once by renderPane(); without this targeted refresh they keep
 * stale text such as "Anima（已停用）" after the rule was already enabled.
 * Rebuild only the affected option lists so other inputs keep focus/state.
 */
function refreshRuleDependentUi(cfg, pane = paneRef) {
    if (!pane) return;
    const ctx = getCtx();
    const fallbackSelect = pane.querySelector('select[data-global="fallbackRuleId"]');
    if (fallbackSelect) fallbackSelect.innerHTML = fallbackRuleOptions(cfg);
    const character = currentCharacter(ctx);
    const characterSelect = pane.querySelector('select[data-binding="character-base"]');
    if (characterSelect && character) {
        characterSelect.innerHTML = characterBaseOptions(cfg, readCharacterBinding(character).baseRuleId);
    }
    const chatSelect = pane.querySelector('select[data-binding="chat-base"]');
    if (chatSelect) chatSelect.innerHTML = chatBaseOptions(cfg, readChatBinding(ctx));
    const base = pane.querySelector('#sir2-base-status');
    if (base) base.textContent = baseStatus(ctx, cfg).text;
    if (pane === paneRef) refreshFallbackWarningUi(cfg);
}

function setGlobalField(target) {
    const ctx = getCtx();
    if (!ctx) return;
    const cfg = getSettings(ctx);
    const key = target.dataset.global;
    const val = target.type === 'checkbox' ? Boolean(target.checked) : target.value;
    if (key === 'enabled') cfg.enabled = Boolean(val);
    else if (key === 'matchFields') cfg.matchFields = parseLineList(val);
    else if (key === 'concurrency') cfg.concurrency = Math.max(1, Math.min(5, parseInt(val, 10) || 1));
    else if (key === 'retries') cfg.retries = Math.max(0, Math.min(3, parseInt(val, 10) || 0));
    else if (key === 'cache') cfg.cache = Boolean(val);
    else if (key === 'autoGenerate') {
        cfg.autoGenerate = Boolean(val);
        if (!cfg.autoGenerate) {
            // Host auto generation/auto click would still fire independently;
            // turning adapter auto-generate off disables them as well.
            const st = getStSettings(ctx);
            if (st) {
                st.autoLLMImageGen = 'false';
                st.zidongdianji = 'false';
                st.zidongdianji2 = 'false';
            }
        }
        persist(ctx, cfg);
        refreshAutoModeUi(cfg, ctx);
        return;
    }
    else if (key === 'showDecisionPanel') {
        cfg.showDecisionPanel = Boolean(val);
        persist(ctx, cfg);
        try { syncRouteRegenButtons(ctx); } catch (error) { console.warn('[st-image-router] 同步决策面板失败：', error); }
        return;
    }
    else if (key === 'llm.profile') cfg.llm.profile = String(val || '默认');
    else if (key === 'llm.maxTokens') cfg.llm.maxTokens = Math.max(128, Math.min(32768, parseInt(val, 10) || 4096));
    else if (key === 'llm.timeoutMsSec') cfg.llm.timeoutMs = Math.max(5000, Math.min(600000, (parseInt(val, 10) || 120) * 1000));
    else if (key === 'routerLlm.profile') cfg.routerLlm.profile = String(val || '默认');
    else if (key === 'routerLlm.maxTokens') cfg.routerLlm.maxTokens = Math.max(32, Math.min(512, parseInt(val, 10) || 96));
    else if (key === 'routerLlm.timeoutMsSec') cfg.routerLlm.timeoutMs = Math.max(1000, Math.min(15000, (parseFloat(val) || 4) * 1000));
    else if (key === 'routerLlm.temperature') cfg.routerLlm.temperature = Math.max(0, Math.min(1, Number.isFinite(Number(val)) ? Number(val) : 0));
    else if (key === 'routingMode') {
        cfg.routingMode = ['rule', 'llm', 'hybrid', 'llm_full'].includes(val) ? val : 'rule';
        persist(ctx, cfg);
        refreshRoutingModeUi(ctx, cfg);
        return;
    }
    else if (key === 'fallbackRuleId') {
        cfg.fallbackRuleId = String(val || '').trim();
        cfg.defaultRuleId = cfg.fallbackRuleId;
        cfg.unmatched = cfg.fallbackRuleId ? 'fallback' : 'skip';
        persist(ctx, cfg);
        refreshFallbackWarningUi(cfg);
        return;
    }
    persist(ctx, cfg);
}

function updateConditionField(condition, field, rawValue) {
    const next = normalizeCondition(condition || {});
    if (field === 'allOf') next.allOf = parseAllOfText(rawValue);
    else if (field === 'fields' || field === 'anyOf' || field === 'exclude' || field === 'fieldsNonEmpty') {
        next[field] = parseLineList(rawValue);
    }
    return next;
}

function setGuardField(rule, guardKey, whenField, rawValue) {
    const guard = rule[guardKey] || null;
    const when = updateConditionField(guard?.when, whenField, rawValue);
    if (conditionHasCriteria(when)) rule[guardKey] = { when, reason: guard?.reason || '' };
    else rule[guardKey] = guard?.reason ? { when, reason: guard.reason } : null;
}

function setRuleField(target) {
    const ctx = getCtx();
    if (!ctx) return;
    const card = target.closest('.sir2-rule');
    if (!card) return;
    const cfg = getSettings(ctx);
    const rule = findRule(cfg, card.dataset.ruleId);
    if (!rule) return;
    const key = target.dataset.ruleField;
    if (key === 'enabled') rule.enabled = Boolean(target.checked);
    else if (key === 'priority') rule.priority = Number.isFinite(Number(target.value)) ? Number(target.value) : 100;
    else if (key === 'keywords') rule.keywords = parseLineList(target.value);
    else if (key === 'regex') rule.regex = parseLineList(target.value);
    else if (key === 'name') rule.name = String(target.value);
    else if (key === 'targetProfile') rule.targetProfile = String(target.value || '').trim();
    else if (key === 'fixedPositive') rule.fixedPositive = String(target.value || '');
    else if (key === 'fixedPositiveEnd') rule.fixedPositiveEnd = String(target.value || '');
    else if (key === 'fixedNegative') rule.fixedNegative = String(target.value || '');
    else if (key === 'useHostNegative') rule.useHostNegative = Boolean(target.checked);
    else if (key === 'promptRule') rule.promptRule = String(target.value);
    else if (key === 'outputLanguage') rule.outputLanguage = ['auto', 'zh', 'en'].includes(target.value) ? target.value : 'auto';
    else if (key === 'allowOriginalText') rule.allowOriginalText = Boolean(target.checked);
    else if (key === 'capabilityCard') rule.capabilityCard = String(target.value || '').trim();
    else if (key === 'override.reason') {
        const reason = String(target.value || '');
        if (rule.override) rule.override.reason = reason;
        else if (reason.trim()) rule.override = { when: normalizeCondition({}), reason };
    } else if (key === 'baseReject.reason') {
        const reason = String(target.value || '');
        if (rule.baseReject) rule.baseReject.reason = reason;
        else if (reason.trim()) rule.baseReject = { when: normalizeCondition({}), reason };
    } else if (key.startsWith('match.')) {
        rule.keywords = [];
        rule.regex = [];
        rule.match = updateConditionField(rule.match, key.slice('match.'.length), target.value);
    } else if (key.startsWith('override.when.')) {
        setGuardField(rule, 'override', key.slice('override.when.'.length), target.value);
    } else if (key.startsWith('baseReject.when.')) {
        setGuardField(rule, 'baseReject', key.slice('baseReject.when.'.length), target.value);
    }
    const saved = persist(ctx, cfg);
    if (['enabled', 'name', 'targetProfile', 'promptRule', 'capabilityCard'].includes(key)) {
        refreshRuleDependentUi(saved);
    }
}

async function setBindingField(target) {
    const ctx = getCtx();
    if (!ctx) return;
    const kind = target.dataset.binding;
    if (kind === 'character-base') {
        const character = currentCharacter(ctx);
        if (!character) {
            toast('warning', '当前没有可绑定的角色卡');
            return;
        }
        writeCharacterBinding(character, String(target.value || '').trim());
        const saved = await persistCharacterBinding(ctx, ctx.characterId);
        if (saved) toast('success', target.value ? '已保存角色卡默认基底' : '已清除角色卡默认基底');
        else toast('error', '保存角色卡默认基底失败，请查看控制台日志');
        const status = paneRef?.querySelector('#sir2-base-status');
        if (status) status.textContent = baseStatus(ctx, getSettings(ctx)).text;
        return;
    }
    if (kind === 'chat-base') {
        const raw = String(target.value || 'inherit');
        if (raw === 'inherit') writeChatBinding(ctx, { baseMode: 'inherit' });
        else if (raw === 'none') writeChatBinding(ctx, { baseMode: 'none' });
        else if (raw.startsWith('rule:')) writeChatBinding(ctx, { baseMode: 'rule', baseRuleId: raw.slice('rule:'.length) });
        const saved = persistChatBinding(ctx);
        if (saved) toast('success', '已保存当前会话的基底设置');
        else toast('error', '保存当前会话基底失败：未找到可用的聊天 metadata 保存接口');
        const status = paneRef?.querySelector('#sir2-base-status');
        if (status) status.textContent = baseStatus(ctx, getSettings(ctx)).text;
    }
}

function renderPane() {
    if (!paneRef) return;
    const ctx = getCtx();
    paneRef.innerHTML = buildPaneHtml(ctx);
    updateTestResultPlaceholder();
}

function refreshLogs() {
    if (!paneRef) return;
    // 日志页隐藏时不做无用重建；切到「测试与日志」时再取最新内容。
    if (activePaneTab !== 'test') return;
    const ctx = getCtx();
    const cfg = getSettings(ctx);
    const el = paneRef.querySelector('#sir2-logs');
    if (el) el.innerHTML = logsHtml(cfg);
}

function updateTestResultPlaceholder() {
    if (!paneRef) return;
    const el = paneRef.querySelector('#sir2-test-result');
    if (el && !el.dataset.hasResult) el.innerHTML = '';
}

function addRule() {
    const ctx = getCtx();
    const cfg = getSettings(ctx);
    const newRule = normalizeRule({
        id: makeId('rule'),
        name: '',
        enabled: true,
        priority: 100,
        keywords: [],
        regex: [],
        capabilityCard: '',
        match: {},
        targetProfile: '',
        promptRule: '',
    }, cfg.rules.length);
    cfg.rules.push(newRule);
    expandedRuleIds.add(newRule.id);
    const saved = persist(ctx, cfg);
    const host = paneRef?.querySelector('#sir2-rules');
    if (host) {
        host.querySelector('.sir2-empty')?.remove();
        host.insertAdjacentHTML('beforeend', ruleHtml(newRule, cfg.rules.length - 1));
        refreshRuleCounts(cfg);
    } else {
        renderPane();
    }
    refreshRuleDependentUi(saved);
}

function makeUniqueRuleCopyName(rules, rawName) {
    const original = String(rawName || '').trim();
    const base = original.replace(/\s*副本(?:\s*\d+)?\s*$/, '').trim() || original || '未命名规则';
    const names = new Set((rules || []).map((rule) => String(rule?.name || '').trim()));
    let n = 1;
    let candidate = `${base} 副本`;
    while (names.has(candidate)) {
        n += 1;
        candidate = `${base} 副本 ${n}`;
    }
    return candidate;
}

function duplicateRule(id) {
    const ctx = getCtx();
    if (!ctx) return null;
    const cfg = getSettings(ctx);
    const idx = cfg.rules.findIndex((rule) => rule.id === id);
    if (idx < 0) return null;
    const source = cfg.rules[idx];
    let copy;
    try {
        const snapshot = JSON.parse(JSON.stringify(source));
        copy = normalizeRule({
            ...snapshot,
            id: makeId('rule'),
            name: makeUniqueRuleCopyName(cfg.rules, source.name),
        }, idx + 1);
    } catch (error) {
        toast('error', `复制规则失败：${error?.message || error}`);
        return null;
    }
    cfg.rules.splice(idx + 1, 0, copy);
    expandedRuleIds.add(copy.id);
    const saved = persist(ctx, cfg);
    refreshRuleDependentUi(saved);
    if (paneRef) {
        const sourceCard = getRuleCard(id);
        if (sourceCard) {
            sourceCard.insertAdjacentHTML('afterend', ruleHtml(copy, idx + 1));
            refreshRuleIndices();
            refreshRuleCounts(cfg);
        } else {
            renderPane();
        }
    }
    toast('success', `已复制规则「${source.name || '未命名规则'}」为「${copy.name}」`);
    return copy;
}

function deleteRule(id) {
    const ctx = getCtx();
    const cfg = getSettings(ctx);
    const idx = cfg.rules.findIndex((rule) => rule.id === id);
    if (idx >= 0) cfg.rules.splice(idx, 1);
    expandedRuleIds.delete(id);
    forgetRuleUiState(id);
    const saved = persist(ctx, cfg);
    refreshRuleDependentUi(saved);
    if (paneRef) {
        const card = getRuleCard(id);
        if (card) card.remove();
        const host = paneRef.querySelector('#sir2-rules');
        if (host) {
            if (!host.querySelector('.sir2-rule')) {
                host.innerHTML = '<div class="sir2-empty">还没有规则，点击“新增规则”开始配置。</div>';
            }
            refreshRuleIndices();
            refreshRuleCounts(cfg);
        } else {
            renderPane();
        }
    }
}

function moveRule(id, direction) {
    const ctx = getCtx();
    const cfg = getSettings(ctx);
    const idx = cfg.rules.findIndex((rule) => rule.id === id);
    if (idx < 0) return;
    const next = idx + direction;
    if (next < 0 || next >= cfg.rules.length) return;
    [cfg.rules[idx], cfg.rules[next]] = [cfg.rules[next], cfg.rules[idx]];
    const saved = persist(ctx, cfg);
    refreshRuleDependentUi(saved);
    if (paneRef) {
        const host = paneRef.querySelector('#sir2-rules');
        const cards = new Map(Array.from(host?.querySelectorAll(':scope > .sir2-rule') || []).map((card) => [card.dataset.ruleId, card]));
        if (host && cfg.rules.every((rule) => cards.has(rule.id))) {
            cfg.rules.forEach((rule) => host.appendChild(cards.get(rule.id)));
            refreshRuleIndices();
        } else {
            renderPane();
        }
    }
}

function toggleRule(id) {
    if (!id) return;
    if (expandedRuleIds.has(id)) expandedRuleIds.delete(id);
    else expandedRuleIds.add(id);
    if (!replaceRuleCard(id)) renderPane();
}

function collapseAllRules() {
    if (!expandedRuleIds.size) return;
    const ids = [...expandedRuleIds];
    expandedRuleIds.clear();
    if (!paneRef) return;
    let replacedAll = true;
    for (const id of ids) {
        if (!replaceRuleCard(id)) replacedAll = false;
    }
    if (!replacedAll) renderPane();
}

function switchPaneTab(tab) {
    if (!PANE_TABS.includes(tab)) return;
    activePaneTab = tab;
    if (!paneRef) return;
    paneRef.querySelectorAll('[data-sir-tab]').forEach((el) => {
        const on = el.dataset.sirTab === activePaneTab;
        el.classList.toggle('sir2-tab-active', on);
        el.setAttribute('aria-selected', on ? 'true' : 'false');
        el.setAttribute('tabindex', on ? '0' : '-1');
    });
    paneRef.querySelectorAll('[data-sir-panel]').forEach((el) => {
        el.hidden = el.dataset.sirPanel !== activePaneTab;
    });
    if (activePaneTab === 'test') refreshLogs();
}

function switchRuleSet(id) {
    const ctx = getCtx();
    if (!ctx) return;
    const cfg = getSettings(ctx);
    if (!Array.isArray(cfg.ruleSets) || !cfg.ruleSets.some((set) => set.id === id) || cfg.activeRuleSetId === id) return;
    cfg.activeRuleSetId = id;
    expandedRuleIds.clear();
    ruleFoldState.clear();
    persist(ctx, cfg);
    renderPane();
}

function renameRuleSet(name) {
    const ctx = getCtx();
    if (!ctx) return;
    const cfg = getSettings(ctx);
    const activeSet = getActiveRuleSet(cfg);
    if (!activeSet) return;
    activeSet.name = String(name || '').trim() || '未命名规则集';
    persist(ctx, cfg);
    const option = Array.from(paneRef?.querySelectorAll('#sir2-ruleset-select option') || [])
        .find((item) => item.value === activeSet.id);
    if (option) option.textContent = `${activeSet.name} (${activeSet.rules.length})`;
}

function addRuleSet() {
    const ctx = getCtx();
    if (!ctx) return;
    const cfg = getSettings(ctx);
    const blankRule = normalizeRule({
        id: makeId('rule'),
        name: '',
        enabled: true,
        priority: 100,
        keywords: [],
        regex: [],
        capabilityCard: '',
        match: {},
        targetProfile: '',
        promptRule: '',
    }, 0);
    const newSet = {
        id: makeId('set'),
        name: makeUniqueRuleSetName(cfg, '新规则集'),
        rules: [blankRule],
    };
    cfg.ruleSets.push(newSet);
    cfg.activeRuleSetId = newSet.id;
    expandedRuleIds.clear();
    ruleFoldState.clear();
    expandedRuleIds.add(blankRule.id);
    persist(ctx, cfg);
    renderPane();
    toast('success', `已新建规则集「${newSet.name}」`);
}

function deleteRuleSet() {
    const ctx = getCtx();
    if (!ctx) return;
    const cfg = getSettings(ctx);
    if (cfg.ruleSets.length <= 1) {
        toast('info', '至少保留一个规则集');
        return;
    }
    const activeSet = getActiveRuleSet(cfg);
    if (!activeSet) return;
    if (typeof globalThis.confirm === 'function' && !globalThis.confirm(`删除规则集「${activeSet.name}」及其中的 ${activeSet.rules.length} 条规则？`)) return;
    cfg.ruleSets = cfg.ruleSets.filter((set) => set.id !== activeSet.id);
    cfg.activeRuleSetId = cfg.ruleSets[0].id;
    expandedRuleIds.clear();
    ruleFoldState.clear();
    persist(ctx, cfg);
    renderPane();
    toast('success', `已删除规则集「${activeSet.name}」`);
}

function exportRuleSet() {
    const ctx = getCtx();
    if (!ctx) return;
    const cfg = getSettings(ctx);
    const activeSet = getActiveRuleSet(cfg);
    if (!activeSet) return;
    const payload = serializeRuleSet(activeSet);
    const safeName = String(activeSet.name || 'ruleset').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 60) || 'ruleset';
    try {
        const blob = new Blob([`${JSON.stringify(payload, null, 2)}\n`], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${safeName}.json`;
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => { try { URL.revokeObjectURL(url); } catch { /* ignore */ } }, 1000);
        toast('success', `已导出规则集「${activeSet.name}」（${payload.rules.length} 条规则）`);
    } catch (error) {
        toast('error', `导出失败：${error?.message || error}`);
    }
}

async function importRuleSetFile(file) {
    const ctx = getCtx();
    if (!ctx || !file) return;
    try {
        if (Number(file.size || 0) > 2 * 1024 * 1024) {
            toast('error', '导入失败：规则集文件超过 2MB');
            return;
        }
        const text = await file.text();
        const parsed = parseImportedRuleSet(text);
        if (!parsed.ok) {
            toast('error', `导入失败：${parsed.error}`);
            return;
        }
        const cfg = getSettings(ctx);
        const imported = parsed.ruleSet;
        imported.name = makeUniqueRuleSetName(cfg, imported.name || '导入规则集');
        cfg.ruleSets.push(imported);
        cfg.activeRuleSetId = imported.id;
        expandedRuleIds.clear();
        ruleFoldState.clear();
        persist(ctx, cfg);
        renderPane();
        toast('success', `已导入规则集「${imported.name}」（${imported.rules.length} 条规则）`);
    } catch (error) {
        toast('error', `导入失败：${error?.message || error}`);
    }
}

function clearLogs() {
    const ctx = getCtx();
    const cfg = getSettings(ctx);
    cfg.logs = [];
    persist(ctx, cfg);
    refreshLogs();
}

function toggleHostAutoClick() {
    const ctx = getCtx();
    const st = getStSettings(ctx);
    if (!st) return;
    const autoOn = st.autoLLMImageGen === true || st.autoLLMImageGen === 'true';
    const clickOn = st.zidongdianji === true || st.zidongdianji === 'true'
        || st.zidongdianji2 === true || st.zidongdianji2 === 'true';
    const next = autoOn || clickOn ? 'false' : 'true';
    st.autoLLMImageGen = next;
    st.zidongdianji = next;
    st.zidongdianji2 = next;
    try { ctx.saveSettingsDebounced?.(); } catch { /* ignore */ }
    refreshHostStatusUi(ctx);
    try {
        globalThis.toastr?.success?.(next === 'true' ? '已开启宿主自动 LLM 生图与自动点击' : '已关闭宿主自动 LLM 生图与自动点击');
    } catch { /* ignore */ }
}

async function runTester() {
    if (testerBusy || !paneRef) return;
    const ctx = getCtx();
    const input = paneRef.querySelector('#sir2-tester-input');
    const resultEl = paneRef.querySelector('#sir2-test-result');
    if (!input || !resultEl) return;
    const imgthink = String(input.value || '').trim();
    if (!imgthink) {
        resultEl.innerHTML = '<div class="sir2-test-error">请先粘贴 imgthink 文本。</div>';
        resultEl.dataset.hasResult = '1';
        return;
    }
    testerBusy = true;
    const btn = paneRef.querySelector('#sir2-test-btn');
    if (btn) { btn.disabled = true; btn.textContent = '调用 LLM 中…'; }
    resultEl.dataset.hasResult = '1';
    resultEl.innerHTML = '<div class="sir2-test-info">正在执行路由判定并调用 LLM 试生成提示词，请稍候…</div>';
    try {
        const result = await testImgthinkWithLlm({ imgthink, ctxOverride: ctx });
        const decision = result.decision || null;
        const stageText = decision ? (STAGE_LABEL[decision.stage] || decision.stage || '') : '';
        const parsedHtml = result.parsed?.fields
            ? `<details class="sir2-test-fields"><summary>解析后的全字段（${Object.keys(result.parsed.fields).length}）</summary><pre class="sir2-mono">${escapeHtml(JSON.stringify(result.parsed.fields, null, 2))}</pre></details>`
            : '';
        const decisionHtml = decision
            ? `<div class="sir2-hint sir2-test-field-hint">路由判定：<b>${escapeHtml(stageText)}</b>${decision.reasonCode ? `（${escapeHtml(decision.reasonCode)}）` : ''} ${escapeHtml(decision.reason || '')}${decision.router?.attempted ? `；Router ${decision.router.ok ? `成功，${escapeHtml(decision.router.latencyMs)} ms${decision.router.cached ? '，命中缓存' : ''}` : `失败：${escapeHtml(decision.router.errorCode || 'unknown')}`}` : '；Router 未调用'}</div>`
            : '';
        if (!result.ok) {
            resultEl.innerHTML = `<div class="sir2-test-error">${escapeHtml(result.error || '测试失败')}</div>`
                + decisionHtml + parsedHtml
                + (result.style ? `<div class="sir2-hint">提取到的风格字段：${escapeHtml(result.style.text || '（空）')}</div>` : '');
            return;
        }
        const rule = result.rule;
        const evidenceText = Array.isArray(decision?.evidence) && decision.evidence.length
            ? decision.evidence.map((e) => `${e.field || '?'}=${e.term || ''}${e.kind ? ` (${e.kind})` : ''}${e.negated ? ' [排除命中]' : ''}`).join('；')
            : '无';
        resultEl.innerHTML = `
          <div class="sir2-test-card">
            <div class="sir2-test-meta">
              <span class="sir2-chip sir2-chip-accent">命中规则：<b>${escapeHtml(rule.name || rule.id)}</b></span>
              <span class="sir2-chip">阶段：${escapeHtml(stageText)}</span>
              <span class="sir2-chip">${escapeHtml(result.matchedBy)}${result.token ? `「${escapeHtml(result.token)}」` : ''}</span>
              <span class="sir2-chip">目标档案：<b>${escapeHtml(rule.targetProfile)}</b></span>
              <span class="sir2-chip">耗时：${escapeHtml(result.elapsedMs)} ms</span>
              ${result.finishReason ? `<span class="sir2-chip">finish_reason：${escapeHtml(result.finishReason)}</span>` : ''}
            </div>
            ${decisionHtml}
            <div class="sir2-hint sir2-test-field-hint">判定证据：${escapeHtml(evidenceText)}</div>
            ${parsedHtml}
            <div class="sir2-hint sir2-test-field-hint">风格字段：${escapeHtml(result.style.text || '')}</div>
            <div class="sir2-field-label">生成的提示词（只读预览）</div>
            <textarea readonly class="sir2-test-output sir2-mono" rows="6">${escapeHtml(result.prompt || '')}</textarea>
          </div>`;
    } catch (error) {
        resultEl.innerHTML = `<div class="sir2-test-error">${escapeHtml(error?.message || String(error))}</div>`;
    } finally {
        testerBusy = false;
        if (btn) { btn.disabled = false; btn.textContent = '匹配并试生成提示词'; }
    }
}

function switchToPane(link) {
    const modal = document.getElementById('ch-settings-modal');
    if (!modal) return;
    modal.querySelectorAll('.st-chatu8-nav-link').forEach((a) => a.classList.toggle('active', a === link));
    modal.querySelectorAll('.st-chatu8-content > .st-chatu8-tab-content').forEach((p) => p.classList.toggle('active', p.id === PANE_ID));
    const ctx = getCtx();
    const st = getStSettings(ctx);
    if (st) {
        st.lastTab = NAV_TAB_ID;
        try { ctx?.saveSettingsDebounced?.(); } catch { /* ignore */ }
    }
    if (paneRef && !paneRef.firstElementChild) renderPane();
    else if (paneRef) refreshLogs();
}

function findParts() {
    const modal = document.getElementById('ch-settings-modal');
    if (!modal) return null;
    return { modal, nav: modal.querySelector('.st-chatu8-nav'), content: modal.querySelector('.st-chatu8-content') };
}

function ensureInjected() {
    const parts = findParts();
    if (!parts || !parts.nav || !parts.content) return;
    if (!parts.content.querySelector('.st-chatu8-tab-content')) return;
    const { nav, content } = parts;
    let link = nav.querySelector(`.st-chatu8-nav-link[data-tab="${NAV_TAB_ID}"]`);
    if (!link) {
        link = document.createElement('a');
        link.href = '#';
        link.className = 'st-chatu8-nav-link';
        link.dataset.tab = NAV_TAB_ID;
        link.textContent = 'imgthink 适配';
        link.id = 'sir-nav-link';
        const anchor = nav.querySelector('.st-chatu8-nav-link[data-tab="llm"]') || nav.querySelector('.st-chatu8-nav-link[data-tab="comfyui"]');
        if (anchor && anchor.parentNode) anchor.insertAdjacentElement('afterend', link);
        else nav.appendChild(link);
    }
    if (!link.dataset.sirBound) {
        link.dataset.sirBound = '1';
        link.addEventListener('click', (event) => {
            event.preventDefault();
            switchToPane(link);
        });
    }
    let pane = content.querySelector(`#${PANE_ID}`);
    if (!pane) {
        pane = document.createElement('div');
        pane.id = PANE_ID;
        pane.className = 'st-chatu8-tab-content';
        pane.dataset.tabId = NAV_TAB_ID;
        content.appendChild(pane);
        paneRef = pane;
        bindPaneEvents(pane);
        renderPane();
        const st = getStSettings(getCtx());
        if (st?.lastTab === NAV_TAB_ID) link.click();
    } else if (paneRef !== pane) {
        paneRef = pane;
        bindPaneEvents(pane);
        renderPane();
    }
}

function bindPaneEvents(pane) {
    if (pane.dataset.sirBound) return;
    pane.dataset.sirBound = '1';
    pane.addEventListener('input', (event) => {
        const target = event.target;
        if (!(target instanceof Element)) return;
        if (target.id === 'sir2-ruleset-name') renameRuleSet(target.value);
        else if (target.dataset?.binding) return;
        else if (target.tagName === 'SELECT' || target.type === 'radio') return;
        else if (target.dataset?.global) setGlobalField(target);
        else if (target.dataset?.ruleField) setRuleField(target);
    });
    pane.addEventListener('change', (event) => {
        const target = event.target;
        if (!(target instanceof Element)) return;
        if (target.id === 'sir2-ruleset-select') switchRuleSet(target.value);
        else if (target.id === 'sir2-ruleset-file') {
            const file = target.files && target.files[0];
            importRuleSetFile(file).finally(() => { target.value = ''; });
        }
        else if (target.dataset?.binding) {
            Promise.resolve(setBindingField(target)).catch((error) => console.warn('[st-image-router] 保存基底设置异常：', error));
        }
        else if (target.dataset?.global) {
            // Checkbox/range controls are already persisted on `input`; only
            // select and radio need the `change` pass.
            if (target.tagName === 'SELECT' || target.type === 'radio') setGlobalField(target);
        }
        else if (target.dataset?.ruleField) {
            if (target.tagName !== 'SELECT') return;
            setRuleField(target);
            const ctx = getCtx();
            const card = target.closest?.('.sir2-rule');
            if (ctx && card) {
                const cfg = getSettings(ctx);
                const rule = findRule(cfg, card.dataset.ruleId);
                const errors = rule ? ruleRegexErrors(rule) : [];
                if (errors.length) toast('warning', `无效正则（${errors[0].scope}）：${errors[0].term} — ${errors[0].error}`);
            }
        }
    });
    // `toggle` does not bubble; capture it so fold state survives re-renders.
    pane.addEventListener('toggle', (event) => {
        const target = event.target;
        if (!(target instanceof Element)) return;
        if (!target.matches('details.sir2-rule-fold[data-rule-fold]')) return;
        const card = target.closest('.sir2-rule');
        if (!card?.dataset.ruleId) return;
        ruleFoldState.set(`${card.dataset.ruleId}:${target.dataset.ruleFold}`, target.open);
    }, true);
    pane.addEventListener('keydown', (event) => {
        const target = event.target;
        if (!(target instanceof Element)) return;
        const tab = target.closest('[data-sir-tab]');
        if (!tab) return;
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        const tabs = Array.from(pane.querySelectorAll('[data-sir-tab]'));
        const current = tabs.indexOf(tab);
        if (current < 0 || !tabs.length) return;
        event.preventDefault();
        let next = current;
        if (event.key === 'ArrowRight') next = (current + 1) % tabs.length;
        else if (event.key === 'ArrowLeft') next = (current - 1 + tabs.length) % tabs.length;
        else if (event.key === 'Home') next = 0;
        else if (event.key === 'End') next = tabs.length - 1;
        const nextTab = tabs[next];
        if (!nextTab) return;
        switchPaneTab(nextTab.dataset.sirTab);
        nextTab.focus();
    });
    pane.addEventListener('click', (event) => {
        const target = event.target;
        if (!(target instanceof Element)) return;
        const tab = target.closest('[data-sir-tab]');
        if (tab) { event.preventDefault(); switchPaneTab(tab.dataset.sirTab); return; }
        if (target.closest('#sir2-collapse-all')) { event.preventDefault(); collapseAllRules(); return; }
        if (target.closest('#sir2-add-rule')) { event.preventDefault(); addRule(); return; }
        if (target.closest('#sir2-ruleset-add')) { event.preventDefault(); addRuleSet(); return; }
        if (target.closest('#sir2-ruleset-delete')) { event.preventDefault(); deleteRuleSet(); return; }
        if (target.closest('#sir2-ruleset-import')) {
            event.preventDefault();
            paneRef?.querySelector('#sir2-ruleset-file')?.click();
            return;
        }
        if (target.closest('#sir2-ruleset-export')) { event.preventDefault(); exportRuleSet(); return; }
        if (target.closest('#sir2-clear-logs')) { event.preventDefault(); clearLogs(); return; }
        if (target.closest('#sir2-host-off')) { event.preventDefault(); toggleHostAutoClick(); return; }
        if (target.closest('#sir2-test-btn')) { event.preventDefault(); runTester(); return; }
        const card = target.closest('.sir2-rule');
        if (!card) return;
        const id = card.dataset.ruleId;
        if (target.closest('.sir2-rule-toggle') || target.closest('.sir2-rule-summary')) { event.preventDefault(); toggleRule(id); return; }
        if (target.closest('.sir2-duplicate')) { event.preventDefault(); duplicateRule(id); return; }
        if (target.closest('.sir2-delete')) { event.preventDefault(); deleteRule(id); return; }
        if (target.closest('.sir2-move-up')) { event.preventDefault(); moveRule(id, -1); return; }
        if (target.closest('.sir2-move-down')) { event.preventDefault(); moveRule(id, 1); return; }
    });
}

function scheduleEnsure() {
    if (ensureScheduled) return;
    ensureScheduled = true;
    const run = () => {
        ensureScheduled = false;
        try { ensureInjected(); } catch (error) { console.warn('[st-image-router] 注入界面失败：', error); }
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
    else setTimeout(run, 16);
}

export function initRouterUI() {
    if (initialized || typeof document === 'undefined') return;
    initialized = true;
    const ctx = getCtx();
    const rawCfg = ctx?.extensionSettings?.[SETTINGS_KEY];
    const needsFixedPromptDefaultsSave = Boolean(rawCfg && typeof rawCfg === 'object'
        && Number(rawCfg.fixedPromptDefaultsVersion || 0) < 1);
    const needsRuleLanguagePolicySave = Boolean(rawCfg && typeof rawCfg === 'object'
        && Number(rawCfg.ruleLanguagePolicyVersion || 0) < 1);
    const normalizedCfg = getSettings(ctx);
    if ((needsFixedPromptDefaultsSave || needsRuleLanguagePolicySave) && ctx?.extensionSettings) {
        ctx.extensionSettings[SETTINGS_KEY] = normalizedCfg;
        try { ctx.saveSettingsDebounced?.(); } catch { /* ignore */ }
    }
    observer = new MutationObserver(() => {
        // 绝大多数聊天流式更新发生在设置弹窗关闭时；没有弹窗就不必每帧尝试注入。
        if (!document.getElementById('ch-settings-modal')) return;
        if (paneRef?.isConnected && document.getElementById('sir-nav-link')) return;
        scheduleEnsure();
    });
    observer.observe(document.body || document.documentElement, { childList: true, subtree: true });
    scheduleEnsure();
    document.addEventListener(ROUTE_EVENT, () => {
        try { refreshLogs(); } catch (error) { console.warn('[st-image-router] 刷新日志失败：', error); }
    });
}

export const __test__ = {
    ensureInjected,
    switchToPane,
    renderPane,
    profileOptions,
    ruleSetOptions,
    buildPaneHtml,
    ruleHtml,
    expandedRuleIds,
    ruleFoldState,
    duplicateRule,
    collapseAllRules,
    switchPaneTab,
    getActivePaneTab: () => activePaneTab,
    setGlobalField,
    setRuleField,
    setBindingField,
    toggleHostAutoClick,
    refreshRuleDependentUi,
    setPaneRefForTest(pane) { paneRef = pane; },
    NAV_TAB_ID,
    PANE_ID,
};
