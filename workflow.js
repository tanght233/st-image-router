/**
 * st-image-router — ComfyUI workflow template helpers.
 *
 * Mirrors the placeholder subset used by st-chatu8 3.2.6's replacepro():
 * templates are API-format ComfyUI graphs whose string leaf values contain
 * tokens such as "%prompt%", "%seed%" or "%MODEL_NAME%".
 */

const PRIMARY_MODEL_LOADER_INPUTS = Object.freeze({
    UNETLoader: 'unet_name',
    CheckpointLoaderSimple: 'ckpt_name',
    CheckpointLoader: 'ckpt_name',
    UnetLoaderGGUF: 'unet_name',
    UNETLoaderGGUF: 'unet_name',
});

const NUMERIC_PLACEHOLDERS = new Set([
    '%seed%', '%steps%', '%cfg_scale%', '%width%', '%height%',
    '%c_quanzhong%', '%c_idquanzhong%', '%c_xijie%', '%c_fenwei%', '%inpaint_denoise%',
]);

export function toTrimmedString(value) {
    return value == null ? '' : String(value).trim();
}

export function normalizeBackslashPath(value) {
    return toTrimmedString(value).replace(/\\{2,}/g, '\\');
}

function toFiniteNumber(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
}

export function parseTemplateStr(templateStr) {
    if (typeof templateStr !== 'string' || !templateStr.trim()) {
        return { ok: false, error: '工作流模板为空' };
    }
    try {
        const obj = JSON.parse(templateStr);
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
            return { ok: false, error: '工作流模板不是 JSON 对象' };
        }
        return { ok: true, templateObj: obj };
    } catch (error) {
        return { ok: false, error: `工作流 JSON 解析失败：${error?.message || error}` };
    }
}

/**
 * Parse a template into a flat signature (sorted nodeId:class_type).
 * Used to recognise the main text-to-image graph and skip edit/video requests.
 */
export function graphSignature(graph) {
    if (!graph || typeof graph !== 'object') return '';
    return Object.keys(graph)
        .filter((key) => graph[key] && typeof graph[key] === 'object' && !Array.isArray(graph[key]))
        .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
        .map((key) => `${key}:${graph[key].class_type ?? ''}`)
        .join('|');
}

export function findPathsByValue(node, targetValue, currentPath = '') {
    const found = [];
    if (typeof node === 'string') {
        if (node === targetValue) found.push(currentPath);
        return found;
    }
    if (Array.isArray(node)) {
        node.forEach((item, index) => {
            found.push(...findPathsByValue(item, targetValue, `${currentPath}/${index}`));
        });
        return found;
    }
    if (node && typeof node === 'object') {
        for (const [key, value] of Object.entries(node)) {
            found.push(...findPathsByValue(value, targetValue, `${currentPath}/${key}`));
        }
    }
    return found;
}

export function getAtPath(root, path) {
    if (!root || typeof path !== 'string') return undefined;
    const tokens = path.split('/').filter(Boolean);
    let current = root;
    for (const token of tokens) {
        if (current == null) return undefined;
        current = current[token];
    }
    return current;
}

export function collectPlaceholderTokens(node, output = new Set()) {
    if (typeof node === 'string') {
        const matches = node.match(/%[A-Za-z0-9_]+%/g);
        if (matches) matches.forEach((token) => output.add(token));
        return output;
    }
    if (Array.isArray(node)) {
        node.forEach((item) => collectPlaceholderTokens(item, output));
        return output;
    }
    if (node && typeof node === 'object') {
        Object.values(node).forEach((value) => collectPlaceholderTokens(value, output));
    }
    return output;
}

/**
 * Resolve the workflow template for a ComfyUI profile, optionally overriding it
 * with one of st-chatu8's saved workflow presets (settings.workers).
 */
export function resolveProfileTemplate(stSettings, profileId, workerOverrideId = '') {
    const pid = toTrimmedString(profileId);
    const profiles = stSettings?.comfyui_profiles || {};
    const workers = stSettings?.workers || {};
    if (!pid) return { ok: false, error: '未选择 ComfyUI 配置档案' };
    const profile = profiles[pid];
    if (!profile || typeof profile !== 'object') {
        return { ok: false, error: `ComfyUI 配置档案「${pid}」不存在` };
    }

    let templateStr = '';
    let workerId = '';
    let source = '';
    const overrideId = toTrimmedString(workerOverrideId);
    if (overrideId) {
        if (!Object.prototype.hasOwnProperty.call(workers, overrideId)) {
            return { ok: false, error: `工作流覆盖「${overrideId}」不在工作流预设中` };
        }
        templateStr = workers[overrideId];
        workerId = overrideId;
        source = 'workers';
    } else if (typeof profile.worker === 'string' && profile.worker.trim()) {
        templateStr = profile.worker;
        workerId = toTrimmedString(profile.workerid);
        source = 'profile.worker';
    } else {
        const fallbackWorkerId = toTrimmedString(profile.workerid);
        if (fallbackWorkerId && Object.prototype.hasOwnProperty.call(workers, fallbackWorkerId)) {
            templateStr = workers[fallbackWorkerId];
            workerId = fallbackWorkerId;
            source = 'workers';
        }
    }

    const parsed = parseTemplateStr(templateStr);
    if (!parsed.ok) return { ok: false, error: `配置档案「${pid}」${parsed.error}` };
    return {
        ok: true,
        profileId: pid,
        profile,
        workerId,
        workerSource: source,
        templateStr,
        templateObj: parsed.templateObj,
        signature: graphSignature(parsed.templateObj),
    };
}

/**
 * Resolve the currently active ComfyUI text-to-image template.
 *
 * The host builds generation requests from its TOP-LEVEL settings.worker /
 * workerid (and top-level parameter fields), not from the selected profile's
 * stored worker. Those can diverge when the user changes the workflow preset on
 * the ComfyUI page without re-saving the profile. We therefore prefer the
 * top-level active worker and only fall back to the selected profile template
 * when the host has no top-level worker (e.g. in unit tests / fresh settings).
 */
export function getActiveProfileTemplate(stSettings) {
    if (!stSettings || typeof stSettings !== 'object') {
        return { ok: false, error: '缺少 st-chatu8 设置' };
    }

    const topWorkerStr = typeof stSettings.worker === 'string' ? stSettings.worker.trim() : '';
    if (topWorkerStr) {
        const parsedTop = parseTemplateStr(stSettings.worker);
        if (!parsedTop.ok) {
            return { ok: false, error: `当前 ComfyUI 工作流不可用：${parsedTop.error}` };
        }
        return {
            ok: true,
            profileId: toTrimmedString(stSettings.comfyui_profile_id),
            workerId: toTrimmedString(stSettings.workerid),
            workerSource: 'top.worker',
            templateStr: stSettings.worker,
            templateObj: parsedTop.templateObj,
            signature: graphSignature(parsedTop.templateObj),
            promptPaths: findPathsByValue(parsedTop.templateObj, '%prompt%'),
            negativePaths: findPathsByValue(parsedTop.templateObj, '%negative_prompt%'),
            modelPaths: findPathsByValue(parsedTop.templateObj, '%MODEL_NAME%'),
        };
    }

    const resolved = resolveProfileTemplate(stSettings, stSettings.comfyui_profile_id, '');
    if (!resolved.ok) return resolved;
    return {
        ...resolved,
        promptPaths: findPathsByValue(resolved.templateObj, '%prompt%'),
        negativePaths: findPathsByValue(resolved.templateObj, '%negative_prompt%'),
        modelPaths: findPathsByValue(resolved.templateObj, '%MODEL_NAME%'),
    };
}

export function setAtPath(root, path, value) {
    if (!root || typeof path !== 'string') return false;
    const tokens = path.split('/').filter(Boolean);
    if (tokens.length === 0) return false;
    let current = root;
    for (let i = 0; i < tokens.length - 1; i++) {
        if (current == null || typeof current !== 'object') return false;
        current = current[tokens[i]];
    }
    if (current == null || typeof current !== 'object') return false;
    current[tokens[tokens.length - 1]] = value;
    return true;
}

/**
 * Strip route markers from an already-built ComfyUI graph while preserving the
 * host's current workflow, model and all parameters exactly. Used for the
 * fallback case where configured markers were present but no rule was valid.
 */
export function stripRouteMarkersInGraph(graph, activeInfo, originalPositive, cleanedPrompt) {
    if (!graph || typeof graph !== 'object') return { ok: false, error: '缺少原始工作流图' };
    if (!activeInfo?.ok || !activeInfo.promptPaths?.length) {
        return { ok: false, error: '无法定位当前正文图片工作流的提示词路径' };
    }
    let patched = false;
    let copy;
    try { copy = JSON.parse(JSON.stringify(graph)); } catch (error) {
        return { ok: false, error: `复制原始工作流失败：${error?.message || error}` };
    }
    for (const path of activeInfo.promptPaths) {
        const currentValue = getAtPath(copy, path);
        if (typeof currentValue === 'string' && currentValue === originalPositive) {
            if (setAtPath(copy, path, cleanedPrompt)) patched = true;
        }
    }
    if (!patched) {
        // Some workflows store the same prompt in multiple nodes with slight wrappers;
        // fall back to replacing every promptPath whose value contains a changed value.
        for (const path of activeInfo.promptPaths) {
            const currentValue = getAtPath(copy, path);
            if (typeof currentValue === 'string' && currentValue !== cleanedPrompt && currentValue.includes(originalPositive)) {
                if (setAtPath(copy, path, currentValue.replace(originalPositive, cleanedPrompt))) patched = true;
            }
        }
    }
    return patched ? { ok: true, graph: copy } : { ok: false, error: '无法在原始工作流中定位提示词节点' };
}

/**
 * Read the positive/negative prompt strings out of a final ComfyUI graph by
 * replaying the placeholder paths found in the active profile's template.
 */
export function extractWorkflowPromptFields(graph, activeInfo) {
    if (!graph || typeof graph !== 'object') {
        return { ok: false, error: '请求中缺少 ComfyUI 工作流 JSON' };
    }
    if (!activeInfo?.ok) {
        return { ok: false, error: activeInfo?.error || '无法定位当前生图模板' };
    }
    if (!activeInfo.promptPaths?.length) {
        return { ok: false, error: `当前工作流「${activeInfo.workerId || activeInfo.profileId}」没有 %prompt% 占位符，无法定位提示词` };
    }
    const positiveValues = activeInfo.promptPaths
        .map((path) => getAtPath(graph, path))
        .filter((value) => typeof value === 'string');
    if (positiveValues.length === 0) {
        return { ok: false, error: '工作流中未找到已替换的正向提示词' };
    }
    const negativeValues = (activeInfo.negativePaths || [])
        .map((path) => getAtPath(graph, path))
        .filter((value) => typeof value === 'string' && value.trim() !== '');
    return {
        ok: true,
        positive: positiveValues[0],
        positiveValues,
        negative: negativeValues[0] || '',
        hasNegativeSlot: Boolean(activeInfo.negativePaths?.length),
    };
}

/**
 * Negative prompt fallback when the active workflow has no %negative_prompt% slot.
 * Mirrors st-chatu8's fumian(presetNegative, UCP_comfyui): an empty preset
 * negative falls back to the global UCP_comfyui negative list, otherwise they are
 * joined (UCP first). This lets e.g. qwen (no negative slot) route cleanly to an
 * Anima/Krea workflow that expects a negative prompt.
 */
export function getFallbackNegativePrompt(stSettings) {
    const yushe = stSettings?.yushe || {};
    const id = toTrimmedString(stSettings?.yusheid_comfyui);
    const preset = (id && yushe[id]) || yushe['默认'] || yushe[Object.keys(yushe)[0]];
    const presetNegative = toTrimmedString(preset?.negativePrompt);
    const ucp = toTrimmedString(stSettings?.UCP_comfyui);
    if (!presetNegative) return ucp;
    if (!ucp) return presetNegative;
    return `${ucp}, ${presetNegative}`;
}

function normalizePromptPiece(value) {
    return String(value ?? '').replace(/\r\n?/g, '\n').trim();
}

function joinPromptItems(parts) {
    const cleaned = parts.map(normalizePromptPiece).filter(Boolean);
    if (cleaned.length === 0) return '';
    const seen = new Set();
    const items = [];
    for (const part of cleaned) {
        for (const raw of part.split(',')) {
            const item = raw.trim();
            if (!item) continue;
            const key = item.replace(/\s+/g, ' ').toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            items.push(item);
        }
    }
    return items.join(', ');
}

/**
 * Compose the final positive/negative prompt for one routing rule, mirroring
 * st-chatu8's zhengmian/fumian order but scoped to the rule:
 *   positive = fixedPositive + main LLM prompt + fixedPositiveEnd
 *   negative = [host global negative when opted in] + fixedNegative
 * Exact duplicate comma-separated tags are removed (case-insensitive) so a
 * fixed quality tag is not repeated when the Rewriter already emitted it.
 * When no fixed positive parts are configured the main prompt is returned
 * untouched. Empty fixed fields add nothing (no implicit cross-model presets).
 */
export function composeRulePrompts({
    prompt,
    fixedPositive = '',
    fixedPositiveEnd = '',
    fixedNegative = '',
    hostNegative = '',
}) {
    const main = normalizePromptPiece(prompt);
    const prefix = normalizePromptPiece(fixedPositive);
    const suffix = normalizePromptPiece(fixedPositiveEnd);
    const positive = prefix || suffix ? joinPromptItems([prefix, main, suffix]) : main;
    const negative = joinPromptItems([hostNegative, fixedNegative]);
    return { positive, negative };
}

/**
 * Resolve the model name that renderTargetWorkflow() would actually bake into
 * the outgoing graph for a target profile (mirrors its effectiveModel logic).
 * Used only to label genParams.model correctly; the real request graph is
 * still rendered by the fetch interceptor.
 */
export function resolveTargetModel(stSettings, profileId, modelOverride = '') {
    const resolved = resolveProfileTemplate(stSettings, profileId, '');
    if (!resolved.ok) return '';
    const { profile, templateObj } = resolved;
    const templateTokens = collectPlaceholderTokens(templateObj);
    const overrideModel = normalizeBackslashPath(toTrimmedString(modelOverride));
    const profileModel = normalizeBackslashPath(toTrimmedString(profile?.MODEL_NAME));
    if (templateTokens.has('%MODEL_NAME%')) {
        return overrideModel || profileModel;
    }
    const primaryLoader = Object.values(templateObj || {}).find((node) => (
        node && typeof node === 'object'
        && Object.prototype.hasOwnProperty.call(PRIMARY_MODEL_LOADER_INPUTS, node.class_type)
    ));
    const actualModel = primaryLoader
        ? normalizeBackslashPath(toTrimmedString(primaryLoader?.inputs?.[PRIMARY_MODEL_LOADER_INPUTS[primaryLoader.class_type]]))
        : '';
    return actualModel || overrideModel || profileModel;
}

function randomSeed() {
    return Math.floor(Math.random() * 1e10);
}

function profileValue(stSettings, profile, key, fallback = '') {
    if (profile && Object.prototype.hasOwnProperty.call(profile, key)
        && profile[key] !== undefined && profile[key] !== null && String(profile[key]).trim() !== '') {
        return profile[key];
    }
    if (stSettings && stSettings[key] !== undefined && stSettings[key] !== null) return stSettings[key];
    return fallback;
}

/** Build the substitution map from target profile fields (plus optional model override). */
export function buildPayloadValues(stSettings, profile, modelOverride = '') {
    const seedRaw = profileValue(stSettings, profile, 'comfyui_seed', 0);
    const seedIsRandom = seedRaw === 0 || seedRaw === '0' || seedRaw === '' || seedRaw === -1 || seedRaw === '-1';
    const seed = seedIsRandom ? randomSeed() : toFiniteNumber(seedRaw, randomSeed());
    const modelName = normalizeBackslashPath(
        toTrimmedString(modelOverride) || toTrimmedString(profile?.MODEL_NAME),
    );

    return {
        '%prompt%': '',
        '%negative_prompt%': '',
        '%steps%': toFiniteNumber(profileValue(stSettings, profile, 'comfyui_steps', 28), 28),
        '%cfg_scale%': toFiniteNumber(profileValue(stSettings, profile, 'cfg_comfyui', 6), 6),
        '%sampler_name%': toTrimmedString(profileValue(stSettings, profile, 'comfyuisamplerName', '')),
        '%scheduler%': toTrimmedString(profileValue(stSettings, profile, 'comfyui_scheduler', '')),
        '%vae%': toTrimmedString(profileValue(stSettings, profile, 'comfyui_vae', '')),
        '%clip%': toTrimmedString(profileValue(stSettings, profile, 'comfyuiCLIPName', '')),
        '%width%': toFiniteNumber(profileValue(stSettings, profile, 'comfyui_width', 1024), 1024),
        '%height%': toFiniteNumber(profileValue(stSettings, profile, 'comfyui_height', 1024), 1024),
        '%seed%': seed,
        '%MODEL_NAME%': modelName,
        '%c_quanzhong%': toFiniteNumber(profileValue(stSettings, profile, 'c_quanzhong', 0), 0),
        '%c_idquanzhong%': toFiniteNumber(profileValue(stSettings, profile, 'c_idquanzhong', 0), 0),
        '%c_xijie%': toFiniteNumber(profileValue(stSettings, profile, 'c_xijie', 0), 0),
        '%c_fenwei%': toFiniteNumber(profileValue(stSettings, profile, 'c_fenwei', 0), 0),
        '%comfyuicankaotupian%': toTrimmedString(profileValue(stSettings, profile, 'comfyuicankaotupian', '')),
        '%ipa%': toTrimmedString(profileValue(stSettings, profile, 'ipa', '')),
        '%inpaint_image%': '',
        '%inpaint_mask%': '',
        '%inpaint_denoise%': 0.75,
        '%inpaint_positive%': '',
        '%inpaint_negative%': '',
    };
}

function substitutePlaceholders(node, values) {
    if (typeof node === 'string') {
        return Object.prototype.hasOwnProperty.call(values, node) ? values[node] : node;
    }
    if (Array.isArray(node)) return node.map((item) => substitutePlaceholders(item, values));
    if (node && typeof node === 'object') {
        const out = {};
        for (const [key, value] of Object.entries(node)) {
            out[key] = substitutePlaceholders(value, values);
        }
        return out;
    }
    return node;
}

/**
 * Render a target workflow graph for one generation request.
 *
 * @param {object} args
 * @param {object} args.stSettings
 * @param {{profileId:string, modelOverride?:string, workerOverrideId?:string}} args.target
 * @param {string} args.prompt            Positive prompt (already stripped of route markers and fully processed by st-chatu8).
 * @param {string} [args.negativePrompt]  Negative prompt extracted from the original request / fallback preset.
 */
export function renderTargetWorkflow({ stSettings, target, prompt, negativePrompt = '' }) {
    const resolved = resolveProfileTemplate(stSettings, target?.profileId, target?.workerOverrideId);
    if (!resolved.ok) return { ok: false, error: resolved.error };

    const { profile, templateObj } = resolved;
    const modelOverride = toTrimmedString(target?.modelOverride);
    const values = buildPayloadValues(stSettings, profile, modelOverride);
    values['%prompt%'] = typeof prompt === 'string' ? prompt : '';
    values['%negative_prompt%'] = typeof negativePrompt === 'string' ? negativePrompt : '';

    const templateTokens = collectPlaceholderTokens(templateObj);
    const warnings = [];
    const missingTokens = [...templateTokens].filter((token) => !Object.prototype.hasOwnProperty.call(values, token));
    if (missingTokens.length) {
        warnings.push(`工作流含未识别的占位符（保持原样）：${missingTokens.join(', ')}`);
    }

    if (templateTokens.has('%MODEL_NAME%') && !values['%MODEL_NAME%']) {
        return { ok: false, error: '目标模型名为空（请检查基础档案 MODEL_NAME 或模型覆盖）' };
    }

    const graph = substitutePlaceholders(templateObj, values);

    let modelPatched = null;
    let workflowOverridden = Boolean(toTrimmedString(target?.workerOverrideId));

    if (modelOverride && !templateTokens.has('%MODEL_NAME%')) {
        const loaderNodes = Object.entries(graph).filter(([, node]) => (
            node && typeof node === 'object'
            && Object.prototype.hasOwnProperty.call(PRIMARY_MODEL_LOADER_INPUTS, node.class_type)
        ));
        if (loaderNodes.length === 0) {
            warnings.push('模型覆盖未生效：目标工作流没有 %MODEL_NAME% 占位符，也没找到可识别的模型加载器节点');
        } else {
            const [nodeId, node] = loaderNodes[0];
            const inputKey = PRIMARY_MODEL_LOADER_INPUTS[node.class_type];
            node.inputs = node.inputs && typeof node.inputs === 'object' ? node.inputs : {};
            node.inputs[inputKey] = normalizeBackslashPath(modelOverride);
            modelPatched = { nodeId, classType: node.class_type, inputKey };
            if (loaderNodes.length > 1) {
                warnings.push(`工作流含 ${loaderNodes.length} 个主模型加载器，模型覆盖只应用到了节点 ${nodeId}（${node.class_type}）`);
            }
        }
    }

    // Report the model actually baked into the rendered graph. Some imported
    // workflows (Anima / Qwen) hardcode their loader model and do not use the
    // profile's MODEL_NAME field, so reading it back from the graph is more honest.
    const primaryLoader = Object.entries(graph).find(([, node]) => (
        node && typeof node === 'object'
        && Object.prototype.hasOwnProperty.call(PRIMARY_MODEL_LOADER_INPUTS, node.class_type)
    ));
    const actualModel = primaryLoader
        ? toTrimmedString(primaryLoader[1]?.inputs?.[PRIMARY_MODEL_LOADER_INPUTS[primaryLoader[1].class_type]])
        : '';
    const effectiveModel = templateTokens.has('%MODEL_NAME%')
        ? toTrimmedString(values['%MODEL_NAME%'])
        : (actualModel || modelOverride || toTrimmedString(profile.MODEL_NAME));

    return {
        ok: true,
        graph,
        profileId: resolved.profileId,
        baseProfileId: resolved.profileId,
        workerId: resolved.workerId,
        workerSource: resolved.workerSource,
        workflowOverridden,
        modelOverride,
        modelPatched,
        effectiveModel,
        templateHasModelPlaceholder: templateTokens.has('%MODEL_NAME%'),
        warnings,
        resolvedParams: {
            seed: values['%seed%'],
            steps: values['%steps%'],
            width: values['%width%'],
            height: values['%height%'],
            cfg: values['%cfg_scale%'],
            sampler: values['%sampler_name%'],
            scheduler: values['%scheduler%'],
        },
    };
}

export { NUMERIC_PLACEHOLDERS };
