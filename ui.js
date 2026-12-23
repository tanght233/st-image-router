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
    escapeRegExp,
    serializeRuleSet,
    parseImportedRuleSet,
} from './adapter.js';
import { testImgthinkWithLlm } from './engine.js';
import { resolveTargetModel } from './workflow.js';

const NAV_TAB_ID = 'image-router';
const PANE_ID = 'st-chatu8-tab-image-router';
let initialized = false;
let paneRef = null;
let observer = null;
let ensureScheduled = false;
let testerBusy = false;
const expandedRuleIds = new Set();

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

function defaultRuleOptions(cfg) {
    const rules = Array.isArray(cfg?.rules) ? cfg.rules : [];
    const selected = String(cfg?.defaultRuleId || '').trim();
    const valid = selected && rules.some((rule) => rule.id === selected);
    const items = rules.map((rule) => {
        const target = String(rule.targetProfile || '').trim();
        const state = rule.enabled === false ? '（已停用）' : '';
        return `<option value="${escapeHtml(rule.id)}"${rule.id === selected ? ' selected' : ''}>${escapeHtml(rule.name || '未命名规则')}${state}${target ? ` → ${escapeHtml(target)}` : ''}</option>`;
    });
    const placeholder = `<option value=""${selected ? '' : ' selected'}>— 未选择 —</option>`;
    const stale = selected && !valid
        ? `<option value="${escapeHtml(selected)}" selected>（当前规则集已无此规则，请重新选择）</option>`
        : '';
    return placeholder + stale + items.join('');
}

function hasValidDefaultRule(cfg) {
    const id = String(cfg?.defaultRuleId || '').trim();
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
    if (clean.unmatched === 'fallback' && !hasValidDefaultRule(clean)) {
        const rules = clean.rules || [];
        const usable = (rule) => rule && String(rule.targetProfile || '').trim() && String(rule.promptRule || '').trim();
        const pick = rules.find((rule) => rule.enabled !== false && usable(rule)) || rules.find(usable);
        clean.defaultRuleId = pick ? pick.id : '';
    }
    ctx.extensionSettings[SETTINGS_KEY] = clean;
    try { ctx.saveSettingsDebounced?.(); } catch { /* ignore */ }
    return clean;
}

function profileOptions(st, selected) {
    const profiles = st?.comfyui_profiles || {};
    const items = Object.keys(profiles).map((id) => {
        // Prefer the model actually baked into the profile's workflow JSON;
        // st-chatu8's profile.MODEL_NAME is often a stale/placeholder field
        // after the user switches/replaces the workflow preset.
        const resolved = String(resolveTargetModel(st, id) || '').trim();
        const model = resolved && resolved !== '连接后选择' ? resolved : '';
        const label = model ? `${id} — ${model}` : id;
        return { value: id, label };
    });
    if (!selected) items.unshift({ value: '', label: '— 请选择 ComfyUI 档案 —' });
    else if (!items.some((item) => item.value === selected)) items.push({ value: selected, label: `${selected}（当前设置中已不存在）` });
    return items.map((item) => `<option value="${escapeHtml(item.value)}"${item.value === selected ? ' selected' : ''}>${escapeHtml(item.label)}</option>`).join('');
}

function llmProfileOptions(st, selected) {
    const names = Object.keys(st?.llm_profiles || {});
    const items = names.length ? names : ['默认'];
    if (selected && !items.includes(selected)) items.push(selected);
    return items.map((name) => `<option value="${escapeHtml(name)}"${name === selected ? ' selected' : ''}>${escapeHtml(name)}${st?.llm_profiles?.[name]?.model ? ` — ${escapeHtml(st.llm_profiles[name].model)}` : ''}</option>`).join('');
}

function ruleHtml(rule, index) {
    const st = getStSettings(getCtx());
    const expanded = expandedRuleIds.has(rule.id);
    const keywords = Array.isArray(rule.keywords) ? rule.keywords : [];
    const regexes = Array.isArray(rule.regex) ? rule.regex : [];
    const summary = [];
    if (keywords.length) {
        const head = keywords.slice(0, 3).join('、');
        summary.push(`<span class="sir2-chip">关键词：${escapeHtml(head)}${keywords.length > 3 ? ` +${keywords.length - 3}` : ''}</span>`);
    } else {
        summary.push('<span class="sir2-chip sir2-chip-muted">无关键词</span>');
    }
    if (regexes.length) summary.push(`<span class="sir2-chip">正则 ${regexes.length} 条</span>`);
    if (rule.targetProfile) {
        summary.push(`<span class="sir2-chip sir2-chip-accent">→ ${escapeHtml(rule.targetProfile)}</span>`);
    } else {
        summary.push('<span class="sir2-chip sir2-chip-warn">未选择目标档案</span>');
    }
    if (!String(rule.promptRule || '').trim()) summary.push('<span class="sir2-chip sir2-chip-warn">缺少提示词规则</span>');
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
        <label class="sir2-priority" title="数值越大越先匹配">
          <span>优先级</span>
          <input type="number" data-rule-field="priority" value="${escapeHtml(rule.priority)}" step="1" aria-label="规则优先级">
        </label>
        <span class="sir2-rule-actions">
          <button type="button" class="sir2-btn sir2-icon-btn sir2-move-up" title="上移" aria-label="上移规则">↑</button>
          <button type="button" class="sir2-btn sir2-icon-btn sir2-move-down" title="下移" aria-label="下移规则">↓</button>
          <button type="button" class="sir2-btn sir2-btn-danger sir2-delete" title="删除规则">删除</button>
        </span>
      </div>
      ${expanded ? `
      <div class="sir2-rule-grid">
        <label class="sir2-field">
          <span class="sir2-field-label">关键词 <span class="sir2-field-hint">每行一个，包含匹配，不区分大小写</span></span>
          <textarea data-rule-field="keywords" rows="3" placeholder="写实&#10;photorealistic">${escapeHtml((rule.keywords || []).join('\n'))}</textarea>
        </label>
        <label class="sir2-field">
          <span class="sir2-field-label">正则 <span class="sir2-field-hint">每行一条，可写 /pattern/flags</span></span>
          <textarea class="sir2-mono" data-rule-field="regex" rows="3" placeholder="/写实摄影|写实人像/i">${escapeHtml((rule.regex || []).join('\n'))}</textarea>
        </label>
        <label class="sir2-field">
          <span class="sir2-field-label">目标 ComfyUI 档案</span>
          <select data-rule-field="targetProfile">${profileOptions(st, rule.targetProfile)}</select>
        </label>
        <label class="sir2-field sir2-field-full">
          <span class="sir2-field-label">生图提示词规则 <span class="sir2-field-hint">人类可直接编辑；作为 LLM 的 system prompt</span></span>
          <textarea class="sir2-prompt-rule sir2-mono" data-rule-field="promptRule" rows="9" spellcheck="false">${escapeHtml(rule.promptRule || '')}</textarea>
        </label>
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
    return `
    <div class="sir2-wrap">
      <div class="sir2-hero">
        <div class="sir2-hero-main">
          <div class="sir2-hero-icon" aria-hidden="true">✦</div>
          <div class="sir2-hero-text">
            <div class="sir2-title">imgthink 提示词适配器</div>
            <div class="sir2-sub">读取 <code>&lt;imgthink&gt;</code> 画面规划 → 人类链接规则 → LLM 按规则改写 → 智绘姬本体生图并插图</div>
          </div>
        </div>
        <label class="sir2-switch sir2-enable-switch" title="启用后自动处理带 imgthink 的回复">
          <input type="checkbox" id="sir2-enabled" data-global="enabled"${cfg.enabled ? ' checked' : ''}>
          <span class="sir2-switch-track" aria-hidden="true"></span>
          <span class="sir2-switch-label">启用适配器</span>
        </label>
      </div>

      <div class="sir2-notice${hostAuto || hostClick ? ' sir2-notice-warn' : ''}">
        <div class="sir2-notice-head">
          <span class="sir2-notice-title">宿主状态</span>
          <span class="sir2-pill ${hostAuto ? 'sir2-pill-warn' : 'sir2-pill-ok'}"><span class="sir2-dot" aria-hidden="true"></span>自动 LLM 生图 ${hostAuto ? '开启（建议关闭）' : '已关闭'}</span>
          <span class="sir2-pill ${hostClick ? 'sir2-pill-warn' : 'sir2-pill-ok'}"><span class="sir2-dot" aria-hidden="true"></span>自动点击 ${hostClick ? '开启（建议关闭）' : '已关闭'}</span>
          <button type="button" class="sir2-btn sir2-btn-ghost sir2-btn-sm sir2-host-off-btn" id="sir2-host-off">关闭宿主自动 LLM 生图与自动点击</button>
        </div>
        <div class="sir2-hint">适配器由插件自己读取新消息、调用 LLM 改写并在改写完成后触发生图按钮；不需要宿主自动 LLM 生图。请选择只输出 imgthink 的聊天预设（例如 imgthink 适配器预设）。</div>
      </div>

      <section class="sir2-section">
        <div class="sir2-section-head">
          <div class="sir2-section-heading"><span class="sir2-section-icon" aria-hidden="true">⚙</span><h4>全局设置</h4></div>
        </div>
        <div class="sir2-grid">
          <label class="sir2-field">
            <span class="sir2-field-label">匹配字段 <span class="sir2-field-hint">每行一个；留空表示匹配整段 imgthink</span></span>
            <textarea data-global="matchFields" rows="2" placeholder="画风判断&#10;画风锁">${escapeHtml(cfg.matchFields.join('\n'))}</textarea>
          </label>
          <label class="sir2-field">
            <span class="sir2-field-label">LLM API 配置 <span class="sir2-field-hint">来自智绘姬 LLM 设置</span></span>
            <select data-global="llm.profile">${llmProfileOptions(st, cfg.llm.profile)}</select>
          </label>
          <label class="sir2-field">
            <span class="sir2-field-label">每消息 LLM 并发数 <span class="sir2-field-hint">1–5</span></span>
            <input type="number" data-global="concurrency" min="1" max="5" value="${escapeHtml(cfg.concurrency)}">
          </label>
          <label class="sir2-field">
            <span class="sir2-field-label">失败重试次数 <span class="sir2-field-hint">0–3</span></span>
            <input type="number" data-global="retries" min="0" max="3" value="${escapeHtml(cfg.retries)}">
          </label>
          <label class="sir2-field">
            <span class="sir2-field-label">LLM 最大输出 tokens</span>
            <input type="number" data-global="llm.maxTokens" min="128" max="32768" step="128" value="${escapeHtml(cfg.llm.maxTokens)}">
          </label>
          <label class="sir2-field">
            <span class="sir2-field-label">LLM 超时（秒）</span>
            <input type="number" data-global="llm.timeoutMsSec" min="5" max="600" value="${escapeHtml(Math.round(cfg.llm.timeoutMs / 1000))}">
          </label>
          <label class="sir2-check sir2-field-full">
            <input type="checkbox" data-global="cache"${cfg.cache ? ' checked' : ''}>
            <span>缓存已生成的提示词 <span class="sir2-hint-inline">同消息、同规则、同 imgthink 不重复调用 LLM</span></span>
          </label>
          <label class="sir2-field">
            <span class="sir2-field-label">未命中规则时 <span class="sir2-field-hint">默认处理</span></span>
            <select data-global="unmatched">
              <option value="skip"${cfg.unmatched === 'fallback' ? '' : ' selected'}>跳过（禁用该图按钮）</option>
              <option value="fallback"${cfg.unmatched === 'fallback' ? ' selected' : ''}>使用默认规则改写并按路由生图</option>
            </select>
          </label>
          <label class="sir2-field">
            <span class="sir2-field-label">默认规则 <span class="sir2-field-hint">未命中时忽略关键词与启停状态，按它的目标档案和改写规则执行</span></span>
            <select data-global="defaultRuleId">${defaultRuleOptions(cfg)}</select>
          </label>
          ${cfg.unmatched === 'fallback' && !hasValidDefaultRule(cfg)
              ? '<div class="sir2-hint sir2-field-full">⚠ 已选择「使用默认规则」，但当前规则集中没有有效的默认规则（需填写目标档案和生图提示词规则）；请在上方选择，否则未命中的图仍会被跳过。</div>'
              : ''}
        </div>
      </section>

      <section class="sir2-section">
        <div class="sir2-section-head">
          <div class="sir2-section-heading"><span class="sir2-section-icon" aria-hidden="true">⇄</span><h4>链接规则<span class="sir2-count">${sortedRules.length}</span></h4></div>
          <button type="button" class="sir2-btn sir2-btn-primary" id="sir2-add-rule">＋ 新增规则</button>
        </div>
        <div class="sir2-hint">规则集可新建、切换、导入 / 导出（JSON）；每个规则集内保存一组链接规则。关键词/正则只匹配上方“匹配字段”，按优先级从高到低取第一条命中的启用规则；提示词规则会原样作为 LLM 的 system prompt。</div>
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
        <div id="sir2-rules">${sortedRules.map((rule, index) => ruleHtml(rule, index)).join('') || '<div class="sir2-empty">还没有规则，点击“新增规则”开始配置。</div>'}</div>
      </section>

      <section class="sir2-section">
        <div class="sir2-section-head">
          <div class="sir2-section-heading"><span class="sir2-section-icon" aria-hidden="true">⚗</span><h4>规则测试器<span class="sir2-badge">只调用 LLM，不生图</span></h4></div>
        </div>
        <div class="sir2-hint">粘贴一段 &lt;imgthink&gt;…&lt;/imgthink&gt;：先显示命中规则，再按该规则让 LLM 试生成提示词。不会触发 ComfyUI。</div>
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
    </div>`;
}

function findRule(cfg, id) {
    return (cfg.rules || []).find((rule) => rule.id === id) || null;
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
    else if (key === 'llm.profile') cfg.llm.profile = String(val || '默认');
    else if (key === 'llm.maxTokens') cfg.llm.maxTokens = Math.max(128, Math.min(32768, parseInt(val, 10) || 4096));
    else if (key === 'llm.timeoutMsSec') cfg.llm.timeoutMs = Math.max(5000, Math.min(600000, (parseInt(val, 10) || 120) * 1000));
    else if (key === 'unmatched') {
        cfg.unmatched = val === 'fallback' ? 'fallback' : 'skip';
        persist(ctx, cfg);
        renderPane();
        return;
    }
    else if (key === 'defaultRuleId') {
        cfg.defaultRuleId = String(val || '').trim();
        persist(ctx, cfg);
        renderPane();
        return;
    }
    persist(ctx, cfg);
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
    else if (key === 'promptRule') rule.promptRule = String(target.value);
    persist(ctx, cfg);
}

function renderPane() {
    if (!paneRef) return;
    const ctx = getCtx();
    paneRef.innerHTML = buildPaneHtml(ctx);
    updateTestResultPlaceholder();
}

function refreshLogs() {
    if (!paneRef) return;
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
        targetProfile: '',
        promptRule: '',
    }, cfg.rules.length);
    cfg.rules.push(newRule);
    expandedRuleIds.add(newRule.id);
    persist(ctx, cfg);
    renderPane();
}

function deleteRule(id) {
    const ctx = getCtx();
    const cfg = getSettings(ctx);
    const idx = cfg.rules.findIndex((rule) => rule.id === id);
    if (idx >= 0) cfg.rules.splice(idx, 1);
    expandedRuleIds.delete(id);
    persist(ctx, cfg);
    renderPane();
}

function moveRule(id, direction) {
    const ctx = getCtx();
    const cfg = getSettings(ctx);
    const idx = cfg.rules.findIndex((rule) => rule.id === id);
    if (idx < 0) return;
    const next = idx + direction;
    if (next < 0 || next >= cfg.rules.length) return;
    [cfg.rules[idx], cfg.rules[next]] = [cfg.rules[next], cfg.rules[idx]];
    persist(ctx, cfg);
    renderPane();
}

function toggleRule(id) {
    if (!id) return;
    if (expandedRuleIds.has(id)) expandedRuleIds.delete(id);
    else expandedRuleIds.add(id);
    renderPane();
}

function switchRuleSet(id) {
    const ctx = getCtx();
    if (!ctx) return;
    const cfg = getSettings(ctx);
    if (!Array.isArray(cfg.ruleSets) || !cfg.ruleSets.some((set) => set.id === id) || cfg.activeRuleSetId === id) return;
    cfg.activeRuleSetId = id;
    expandedRuleIds.clear();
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

function hostAutoClickOff() {
    const ctx = getCtx();
    const st = getStSettings(ctx);
    if (!st) return;
    st.autoLLMImageGen = 'false';
    st.zidongdianji = 'false';
    st.zidongdianji2 = 'false';
    try { ctx.saveSettingsDebounced?.(); } catch { /* ignore */ }
    renderPane();
    try { globalThis.toastr?.success?.('已关闭宿主自动 LLM 生图与自动点击'); } catch { /* ignore */ }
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
    resultEl.innerHTML = '<div class="sir2-test-info">正在匹配规则并调用 LLM 试生成提示词，请稍候…</div>';
    try {
        const result = await testImgthinkWithLlm({ imgthink, ctxOverride: ctx });
        if (!result.ok) {
            resultEl.innerHTML = `<div class="sir2-test-error">${escapeHtml(result.error || '测试失败')}</div>`
                + (result.style ? `<div class="sir2-hint">提取到的风格字段：${escapeHtml(result.style.text || '（空）')}</div>` : '');
            return;
        }
        const rule = result.rule;
        resultEl.innerHTML = `
          <div class="sir2-test-card">
            <div class="sir2-test-meta">
              <span class="sir2-chip sir2-chip-accent">命中规则：<b>${escapeHtml(rule.name || rule.id)}</b></span>
              <span class="sir2-chip">${escapeHtml(result.matchedBy)}「${escapeHtml(result.token)}」</span>
              <span class="sir2-chip">目标档案：<b>${escapeHtml(rule.targetProfile)}</b></span>
              <span class="sir2-chip">耗时：${escapeHtml(result.elapsedMs)} ms</span>
              ${result.finishReason ? `<span class="sir2-chip">finish_reason：${escapeHtml(result.finishReason)}</span>` : ''}
            </div>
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
    renderPane();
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
        else if (target.dataset?.global) setGlobalField(target);
        else if (target.dataset?.ruleField) setRuleField(target);
    });
    pane.addEventListener('click', (event) => {
        const target = event.target;
        if (!(target instanceof Element)) return;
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
        if (target.closest('#sir2-host-off')) { event.preventDefault(); hostAutoClickOff(); return; }
        if (target.closest('#sir2-test-btn')) { event.preventDefault(); runTester(); return; }
        const card = target.closest('.sir2-rule');
        if (!card) return;
        const id = card.dataset.ruleId;
        if (target.closest('.sir2-rule-toggle') || target.closest('.sir2-rule-summary')) { event.preventDefault(); toggleRule(id); return; }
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
    getSettings(getCtx());
    observer = new MutationObserver(() => scheduleEnsure());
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
    NAV_TAB_ID,
    PANE_ID,
};
