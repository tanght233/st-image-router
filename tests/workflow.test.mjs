import assert from 'node:assert/strict';
import test from 'node:test';
import {
    buildPayloadValues,
    collectPlaceholderTokens,
    composeRulePrompts,
    extractWorkflowPromptFields,
    findPathsByValue,
    getActiveProfileTemplate,
    getAtPath,
    getFallbackNegativePrompt,
    graphSignature,
    parseTemplateStr,
    renderTargetWorkflow,
    resolveProfileTemplate,
    setAtPath,
    stripRouteMarkersInGraph,
} from '../workflow.js';

const KREA_TPL = JSON.stringify({
    '1': { class_type: 'UNETLoader', inputs: { unet_name: '%MODEL_NAME%', weight_dtype: 'default' } },
    '2': { class_type: 'CLIPLoader', inputs: { clip_name: 'clip.safetensors', type: 'krea2' } },
    '3': { class_type: 'VAELoader', inputs: { vae_name: '%vae%' } },
    '4': { class_type: 'CLIPTextEncode', inputs: { text: '%prompt%', clip: ['2', 0] } },
    '6': { class_type: 'CLIPTextEncode', inputs: { text: '%negative_prompt%', clip: ['2', 0] } },
    '7': { class_type: 'EmptyLatentImage', inputs: { width: '%width%', height: '%height%', batch_size: 1 } },
    '8': {
        class_type: 'KSampler',
        inputs: {
            seed: '%seed%', steps: '%steps%', cfg: '%cfg_scale%', sampler_name: '%sampler_name%', scheduler: '%scheduler%',
            denoise: 1, model: ['1', 0], positive: ['4', 0], negative: ['6', 0], latent_image: ['7', 0],
        },
    },
});

const ANIMA_TPL = JSON.stringify({
    '1': { class_type: 'UNETLoader', inputs: { unet_name: 'anima-base-v1.0.safetensors', weight_dtype: 'default' } },
    '2': { class_type: 'CLIPLoader', inputs: { clip_name: 'qwen_3_06b_base.safetensors', type: 'stable_diffusion' } },
    '3': { class_type: 'VAELoader', inputs: { vae_name: 'qwen_image_vae.safetensors' } },
    '5': { class_type: 'CLIPTextEncode', inputs: { text: '%prompt%', clip: ['2', 0] } },
    '6': { class_type: 'CLIPTextEncode', inputs: { text: '%negative_prompt%', clip: ['2', 0] } },
    '8': { class_type: 'KSampler', inputs: { seed: '%seed%', steps: '%steps%', cfg: '%cfg_scale%', sampler_name: '%sampler_name%', scheduler: '%scheduler%', model: ['1', 0], positive: ['5', 0], negative: ['6', 0], latent_image: ['7', 0] } },
    '7': { class_type: 'EmptyLatentImage', inputs: { width: 1024, height: 1024, batch_size: 1 } },
});

const QWEN_TPL = JSON.stringify({
    '1': { class_type: 'UNETLoader', inputs: { unet_name: 'Qwen\\qwen_image_2.1_int8_convrot.safetensors', weight_dtype: 'default' } },
    '4': { class_type: 'CLIPTextEncode', inputs: { prompt: '%prompt%', clip: ['2', 0] } },
    '5': { class_type: 'EmptyLatentImage', inputs: { width: 1920, height: 1080, batch_size: 1 } },
    '6': { class_type: 'KSampler', inputs: { seed: '%seed%', steps: '%steps%', cfg: '%cfg_scale%', sampler_name: '%sampler_name%', scheduler: '%scheduler%', model: ['1', 0], positive: ['4', 0], latent_image: ['5', 0] } },
});

const ALT_TPL = JSON.stringify({
    '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: '%MODEL_NAME%' } },
    '2': { class_type: 'CLIPTextEncode', inputs: { text: 'prefix %prompt%', clip: ['1', 1] } },
    '3': { class_type: 'KSampler', inputs: { seed: '%seed%', steps: '%steps%', cfg: '%cfg_scale%', sampler_name: '%sampler_name%', scheduler: '%scheduler%', positive: ['2', 0], model: ['1', 0] } },
});

function makeStSettings() {
    const base = {
        mode: 'comfyui',
        scriptEnabled: 'true',
        comfyui_profile_id: 'qwen',
        comfyuiUrl: 'http://127.0.0.1:8188',
        yusheid_comfyui: '默认',
        yushe: { '默认': { negativePrompt: 'preset negative' } },
        comfyui_steps: '8',
        cfg_comfyui: '1',
        comfyuisamplerName: 'er_sde',
        comfyui_scheduler: 'simple',
        comfyui_vae: 'global-vae.safetensors',
        comfyuiCLIPName: 'global-clip.safetensors',
        comfyui_width: '1024',
        comfyui_height: '1024',
        comfyui_seed: '0',
        c_quanzhong: '0.8',
        c_idquanzhong: '1.10',
        c_xijie: '0.8',
        c_fenwei: '0.8',
        ipa: '',
        workers: { w_alt: ALT_TPL },
        comfyui_profiles: {
            '默认': {
                workerid: 'w_default', worker: '', MODEL_NAME: 'default-ckpt.safetensors',
                comfyui_steps: '8', cfg_comfyui: '1', comfyuisamplerName: 'er_sde', comfyui_scheduler: 'simple',
                comfyui_width: '1024', comfyui_height: '1024', comfyui_seed: '1', comfyui_vae: 'global-vae.safetensors',
            },
            krea2: {
                workerid: 'w_krea', worker: KREA_TPL, MODEL_NAME: 'krea-profile.safetensors',
                comfyui_steps: '7', cfg_comfyui: '1', comfyuisamplerName: 'er_sde', comfyui_scheduler: 'simple',
                comfyui_width: '1024', comfyui_height: '1024', comfyui_seed: '777', comfyui_vae: 'krea-vae.safetensors',
            },
            anima: {
                workerid: 'w_anima', worker: ANIMA_TPL, MODEL_NAME: 'stale-profile-model.safetensors',
                comfyui_steps: '30', cfg_comfyui: '4', comfyuisamplerName: 'euler', comfyui_scheduler: 'normal',
                comfyui_width: '1024', comfyui_height: '1024', comfyui_seed: '555',
            },
            qwen: {
                workerid: 'w_qwen', worker: QWEN_TPL, MODEL_NAME: 'qwen-profile.safetensors',
                comfyui_steps: '8', cfg_comfyui: '1', comfyuisamplerName: 'er_sde', comfyui_scheduler: 'simple',
                comfyui_width: '1920', comfyui_height: '1080', comfyui_seed: '123456',
            },
        },
    };
    base.workers.w_default = KREA_TPL;
    return base;
}

test('parseTemplateStr and collectPlaceholderTokens handle invalid and nested values', () => {
    assert.equal(parseTemplateStr('').ok, false);
    assert.equal(parseTemplateStr('[]').ok, false);
    assert.equal(parseTemplateStr('{bad').ok, false);
    assert.equal(parseTemplateStr('{"1":{}}').ok, true);

    const tokens = collectPlaceholderTokens({ a: ['%prompt%', { b: '%seed%' }], c: 5 });
    assert.deepEqual([...tokens].sort(), ['%prompt%', '%seed%']);
});

test('getAtPath / findPathsByValue', () => {
    const obj = { a: { b: [{ c: '%prompt%' }, { c: '%prompt%' }] } };
    assert.equal(getAtPath(obj, '/a/b/0/c'), '%prompt%');
    assert.equal(getAtPath(obj, '/a/missing'), undefined);
    assert.deepEqual(findPathsByValue(obj, '%prompt%').sort(), ['/a/b/0/c', '/a/b/1/c']);
});

test('resolveProfileTemplate: profile.worker, workers[workerid] fallback, worker override, invalid cases', () => {
    const st = makeStSettings();
    let r = resolveProfileTemplate(st, 'krea2');
    assert.equal(r.ok, true);
    assert.equal(r.workerSource, 'profile.worker');
    assert.equal(r.templateStr, KREA_TPL);

    r = resolveProfileTemplate(st, '默认');
    assert.equal(r.ok, true);
    assert.equal(r.workerSource, 'workers');
    assert.equal(r.workerId, 'w_default');
    assert.equal(r.templateStr, KREA_TPL);

    r = resolveProfileTemplate(st, 'anima', 'w_alt');
    assert.equal(r.ok, true);
    assert.equal(r.workerSource, 'workers');
    assert.equal(r.workerId, 'w_alt');
    assert.equal(r.templateStr, ALT_TPL);

    assert.equal(resolveProfileTemplate(st, 'nope').ok, false);
    assert.equal(resolveProfileTemplate(st, 'krea2', 'nope').ok, false);
    st.comfyui_profiles.broken = { worker: '{not json', workerid: '', MODEL_NAME: 'x' };
    const broken = resolveProfileTemplate(st, 'broken');
    assert.equal(broken.ok, false);
    assert.ok(broken.error.includes('解析失败'));
});

test('graphSignature is order-independent over node IDs; rendered target keeps signature', () => {
    const st = makeStSettings();
    const tpl = JSON.parse(KREA_TPL);
    const reversed = Object.fromEntries(Object.entries(tpl).reverse());
    assert.equal(graphSignature(tpl), graphSignature(reversed));

    const rendered = renderTargetWorkflow({ stSettings: st, target: { profileId: 'krea2' }, prompt: 'hello', negativePrompt: 'neg' });
    assert.equal(rendered.ok, true);
    assert.equal(graphSignature(rendered.graph), graphSignature(tpl));
});

test('renderTargetWorkflow: fills all basic placeholders with correct types and values', () => {
    const st = makeStSettings();
    const rendered = renderTargetWorkflow({
        stSettings: st,
        target: { profileId: 'krea2' },
        prompt: 'a red fox in snow',
        negativePrompt: 'blurry, lowres',
    });
    assert.equal(rendered.ok, true);
    const g = rendered.graph;
    assert.equal(g['1'].inputs.unet_name, 'krea-profile.safetensors');
    assert.equal(g['4'].inputs.text, 'a red fox in snow');
    assert.equal(g['6'].inputs.text, 'blurry, lowres');
    assert.equal(g['8'].inputs.seed, 777);
    assert.equal(g['8'].inputs.steps, 7);
    assert.equal(g['8'].inputs.cfg, 1);
    assert.equal(g['8'].inputs.sampler_name, 'er_sde');
    assert.equal(g['8'].inputs.scheduler, 'simple');
    assert.equal(g['7'].inputs.width, 1024);
    assert.equal(g['7'].inputs.height, 1024);
    assert.equal(g['3'].inputs.vae_name, 'krea-vae.safetensors');
    assert.equal(rendered.modelOverride, '');
    assert.equal(rendered.modelPatched, null);
    assert.equal(rendered.effectiveModel, 'krea-profile.safetensors');
    assert.equal(rendered.workflowOverridden, false);
    assert.equal(rendered.workerId, 'w_krea');
    assert.deepEqual(rendered.warnings, []);
    assert.equal(JSON.stringify(g).includes('%prompt%'), false);
    assert.equal(JSON.stringify(g).includes('%seed%'), false);
});

test('profile missing optional fields falls back to top-level st settings', () => {
    const st = makeStSettings();
    st.comfyui_profiles.minimal = {
        workerid: '', MODEL_NAME: 'min.safetensors', worker: JSON.stringify({
            '1': { class_type: 'UNETLoader', inputs: { unet_name: '%MODEL_NAME%' } },
            '2': { class_type: 'CLIPTextEncode', inputs: { text: '%prompt%' } },
            '3': { class_type: 'KSampler', inputs: { steps: '%steps%', cfg: '%cfg_scale%', sampler: '%sampler_name%', scheduler: '%scheduler%', seed: '%seed%', width: '%width%', height: '%height%', vae: '%vae%', clip: '%clip%' } },
        }),
    };
    st.comfyui_seed = '4242';
    const rendered = renderTargetWorkflow({ stSettings: st, target: { profileId: 'minimal' }, prompt: 'p', negativePrompt: '' });
    assert.equal(rendered.ok, true);
    const inputs = rendered.graph['3'].inputs;
    assert.equal(inputs.steps, 8);
    assert.equal(inputs.cfg, 1);
    assert.equal(inputs.sampler, 'er_sde');
    assert.equal(inputs.scheduler, 'simple');
    assert.equal(inputs.seed, 4242);
    assert.equal(inputs.width, 1024);
    assert.equal(inputs.height, 1024);
    assert.equal(inputs.vae, 'global-vae.safetensors');
    assert.equal(inputs.clip, 'global-clip.safetensors');
});

test('model override uses %MODEL_NAME% when template supports it', () => {
    const st = makeStSettings();
    const rendered = renderTargetWorkflow({
        stSettings: st,
        target: { profileId: 'krea2', modelOverride: 'custom\\my-model.safetensors' },
        prompt: 'p',
        negativePrompt: '',
    });
    assert.equal(rendered.ok, true);
    assert.equal(rendered.graph['1'].inputs.unet_name, 'custom\\my-model.safetensors');
    assert.equal(rendered.modelOverride, 'custom\\my-model.safetensors');
    assert.equal(rendered.modelPatched, null);
    assert.equal(rendered.effectiveModel, 'custom\\my-model.safetensors');
});

test('template without %MODEL_NAME%: hardcoded model is preserved without override; override patches primary loader', () => {
    const st = makeStSettings();
    let rendered = renderTargetWorkflow({ stSettings: st, target: { profileId: 'anima' }, prompt: 'p', negativePrompt: 'n' });
    assert.equal(rendered.ok, true);
    assert.equal(rendered.graph['1'].inputs.unet_name, 'anima-base-v1.0.safetensors');
    assert.equal(rendered.effectiveModel, 'anima-base-v1.0.safetensors');
    assert.equal(rendered.modelPatched, null);
    assert.equal(rendered.templateHasModelPlaceholder, false);

    rendered = renderTargetWorkflow({
        stSettings: st,
        target: { profileId: 'anima', modelOverride: 'my\\anima-v2.safetensors' },
        prompt: 'p',
        negativePrompt: 'n',
    });
    assert.equal(rendered.ok, true);
    assert.equal(rendered.graph['1'].inputs.unet_name, 'my\\anima-v2.safetensors');
    assert.deepEqual(rendered.modelPatched, { nodeId: '1', classType: 'UNETLoader', inputKey: 'unet_name' });
    assert.equal(rendered.modelOverride, 'my\\anima-v2.safetensors');
    assert.equal(rendered.effectiveModel, 'my\\anima-v2.safetensors');
    // untouched params still come from anima profile
    assert.equal(rendered.graph['8'].inputs.steps, 30);
    assert.equal(rendered.graph['8'].inputs.cfg, 4);
    assert.equal(rendered.graph['8'].inputs.sampler_name, 'euler');
});

test('workflow override uses the selected worker preset; model override/effective model follow the template', () => {
    const st = makeStSettings();
    // ALT_TPL expects %MODEL_NAME% and also embeds %prompt% inside a longer string (not substituted by st).
    const rendered = renderTargetWorkflow({
        stSettings: st,
        target: { profileId: 'anima', workerOverrideId: 'w_alt' },
        prompt: 'hello',
        negativePrompt: 'neg',
    });
    assert.equal(rendered.ok, true);
    assert.equal(rendered.workflowOverridden, true);
    assert.equal(rendered.workerId, 'w_alt');
    assert.equal(rendered.workerSource, 'workers');
    assert.equal(rendered.graph['1'].inputs.ckpt_name, 'stale-profile-model.safetensors');
    assert.equal(rendered.effectiveModel, 'stale-profile-model.safetensors');
    assert.equal(rendered.graph['3'].inputs.steps, 30);

    const withModel = renderTargetWorkflow({
        stSettings: st,
        target: { profileId: 'anima', workerOverrideId: 'w_alt', modelOverride: 'other.safetensors' },
        prompt: 'hello',
        negativePrompt: 'neg',
    });
    assert.equal(withModel.ok, true);
    assert.equal(withModel.graph['1'].inputs.ckpt_name, 'other.safetensors');
    assert.equal(withModel.effectiveModel, 'other.safetensors');
});

test('render errors: missing profile/target template, empty model with %MODEL_NAME%, invalid JSON', () => {
    const st = makeStSettings();
    assert.equal(renderTargetWorkflow({ stSettings: st, target: { profileId: 'nope' }, prompt: 'p' }).ok, false);
    assert.equal(renderTargetWorkflow({ stSettings: st, target: { profileId: 'krea2', workerOverrideId: 'nope' }, prompt: 'p' }).ok, false);

    st.comfyui_profiles.nomodel = { MODEL_NAME: '', workerid: '', worker: KREA_TPL };
    const r = renderTargetWorkflow({ stSettings: st, target: { profileId: 'nomodel' }, prompt: 'p' });
    assert.equal(r.ok, false);
    assert.ok(r.error.includes('模型名为空'));

    st.comfyui_profiles.broken = { MODEL_NAME: 'x', workerid: '', worker: '{broken' };
    const r2 = renderTargetWorkflow({ stSettings: st, target: { profileId: 'broken' }, prompt: 'p' });
    assert.equal(r2.ok, false);
});

test('seed randomization: 0 / "0" / "" / -1 / "-1" produce a random 0..1e10 seed; fixed value kept', () => {
    const st = makeStSettings();
    for (const seedValue of [0, '0', '', -1, '-1']) {
        const values = buildPayloadValues(st, { MODEL_NAME: 'm', comfyui_seed: seedValue });
        assert.equal(typeof values['%seed%'], 'number');
        assert.ok(values['%seed%'] >= 0 && values['%seed%'] < 1e10);
    }
    const fixed = buildPayloadValues(st, { MODEL_NAME: 'm', comfyui_seed: '12345' });
    assert.equal(fixed['%seed%'], 12345);
});

test('getActiveProfileTemplate / extractWorkflowPromptFields: qwen-style prompt path and missing negative slot', () => {
    const st = makeStSettings();
    const active = getActiveProfileTemplate(st);
    assert.equal(active.ok, true);
    assert.equal(active.profileId, 'qwen');
    assert.deepEqual(active.promptPaths, ['/4/inputs/prompt']);
    assert.deepEqual(active.negativePaths, []);

    const rendered = renderTargetWorkflow({ stSettings: st, target: { profileId: 'qwen' }, prompt: 'qwen prompt', negativePrompt: '' });
    const fields = extractWorkflowPromptFields(rendered.graph, active);
    assert.equal(fields.ok, true);
    assert.equal(fields.positive, 'qwen prompt');
    assert.equal(fields.negative, '');
    assert.equal(fields.hasNegativeSlot, false);
});

test('extractWorkflowPromptFields: krea-style prompt/negative paths and missing path failures', () => {
    const st = makeStSettings();
    st.comfyui_profile_id = 'krea2';
    const active = getActiveProfileTemplate(st);
    assert.equal(active.ok, true);
    assert.deepEqual(active.promptPaths, ['/4/inputs/text']);
    assert.deepEqual(active.negativePaths, ['/6/inputs/text']);
    const rendered = renderTargetWorkflow({ stSettings: st, target: { profileId: 'krea2' }, prompt: 'p', negativePrompt: 'n' });
    const fields = extractWorkflowPromptFields(rendered.graph, active);
    assert.equal(fields.ok, true);
    assert.equal(fields.positive, 'p');
    assert.equal(fields.negative, 'n');

    const emptyGraph = { '4': { inputs: { text: 123 } } };
    assert.equal(extractWorkflowPromptFields(emptyGraph, active).ok, false);
    assert.equal(extractWorkflowPromptFields(null, active).ok, false);
    assert.equal(extractWorkflowPromptFields(rendered.graph, { ok: false, error: 'x' }).ok, false);
    assert.equal(extractWorkflowPromptFields(rendered.graph, { ok: true, promptPaths: [], negativePaths: [] }).ok, false);
});

test('getFallbackNegativePrompt from selected preset / default / first preset / UCP combo', () => {
    const st = makeStSettings();
    st.yushe['自定义'] = { negativePrompt: 'custom negative' };
    st.yusheid_comfyui = '自定义';
    assert.equal(getFallbackNegativePrompt(st), 'custom negative');
    st.yusheid_comfyui = 'missing';
    assert.equal(getFallbackNegativePrompt(st), 'preset negative');
    delete st.yushe['默认'];
    assert.equal(getFallbackNegativePrompt(st), 'custom negative');
    assert.equal(getFallbackNegativePrompt({}), '');

    // Matches host fumian(): empty preset negative -> UCP; both -> "UCP, preset".
    st.UCP_comfyui = 'bad anatomy, text';
    st.yusheid_comfyui = '自定义';
    assert.equal(getFallbackNegativePrompt(st), 'bad anatomy, text, custom negative');
    st.yushe['空负面'] = { negativePrompt: '' };
    st.yusheid_comfyui = '空负面';
    assert.equal(getFallbackNegativePrompt(st), 'bad anatomy, text');
    st.UCP_comfyui = '';
    assert.equal(getFallbackNegativePrompt(st), '');
});

test('getActiveProfileTemplate prefers host top-level worker over profile.worker (they can diverge)', () => {
    const st = makeStSettings();
    // Host top-level active workflow = KREA_TPL, while profile qwen still stores QWEN_TPL.
    st.worker = KREA_TPL;
    st.workerid = 'top-krea-active';
    const active = getActiveProfileTemplate(st);
    assert.equal(active.ok, true);
    assert.equal(active.workerSource, 'top.worker');
    assert.equal(active.workerId, 'top-krea-active');
    assert.equal(active.signature, graphSignature(JSON.parse(KREA_TPL)));
    assert.deepEqual(active.promptPaths, ['/4/inputs/text']);
    assert.deepEqual(active.negativePaths, ['/6/inputs/text']);
    // The selected profile template itself remains untouched.
    assert.equal(resolveProfileTemplate(st, 'qwen').templateStr, QWEN_TPL);

    st.worker = '{broken';
    const broken = getActiveProfileTemplate(st);
    assert.equal(broken.ok, false);
    assert.ok(broken.error.includes('当前 ComfyUI 工作流不可用'));
});

test('setAtPath and stripRouteMarkersInGraph patch only the prompt on a copy without changing active worker signature/seed', () => {
    const st = makeStSettings();
    st.worker = KREA_TPL;
    st.workerid = 'top-krea-active';
    const active = getActiveProfileTemplate(st);
    const rendered = renderTargetWorkflow({
        stSettings: { ...st, comfyui_profiles: { ...st.comfyui_profiles, krea2: st.comfyui_profiles.krea2 } },
        target: { profileId: 'krea2' }, prompt: '[route:Broken] a quiet forest', negativePrompt: 'neg',
    });
    const original = rendered.graph;
    const patched = stripRouteMarkersInGraph(original, active, '[route:Broken] a quiet forest', 'a quiet forest');
    assert.equal(patched.ok, true);
    assert.equal(patched.graph['4'].inputs.text, 'a quiet forest');
    assert.equal(patched.graph['8'].inputs.seed, original['8'].inputs.seed);
    assert.equal(patched.graph['8'].inputs.steps, original['8'].inputs.steps);
    assert.equal(patched.graph['1'].inputs.unet_name, original['1'].inputs.unet_name);
    assert.equal(graphSignature(patched.graph), active.signature);
    // original graph must not be mutated
    assert.equal(original['4'].inputs.text, '[route:Broken] a quiet forest');

    const noMatch = stripRouteMarkersInGraph(original, active, 'different original prompt', 'cleaned');
    assert.equal(noMatch.ok, false);

    setAtPath(original, '/4/inputs/text', 'changed');
    assert.equal(original['4'].inputs.text, 'changed');
});

test('unrecognized placeholder produces warning and stays untouched; all known placeholders are replaced', () => {
    const st = makeStSettings();
    st.comfyui_profiles.extra = {
        MODEL_NAME: 'm', workerid: '', comfyui_seed: 1,
        worker: JSON.stringify({
            '1': { class_type: 'CLIPTextEncode', inputs: { text: '%prompt%', weird: '%not_a_real_placeholder%' } },
            '2': { class_type: 'KSampler', inputs: { seed: '%seed%', steps: '%steps%', cfg: '%cfg_scale%', w: '%width%', h: '%height%', cq: '%c_quanzhong%', ciq: '%c_idquanzhong%', cx: '%c_xijie%', cf: '%c_fenwei%', sampler: '%sampler_name%', sched: '%scheduler%', vae: '%vae%', clip: '%clip%', ipa: '%ipa%', ref: '%comfyuicankaotupian%', ii: '%inpaint_image%', im: '%inpaint_mask%', id: '%inpaint_denoise%', ip: '%inpaint_positive%', in: '%inpaint_negative%' } },
        }),
    };
    const rendered = renderTargetWorkflow({ stSettings: st, target: { profileId: 'extra' }, prompt: 'hello', negativePrompt: '' });
    assert.equal(rendered.ok, true);
    assert.ok(rendered.warnings.some((w) => w.includes('%not_a_real_placeholder%')));
    const text = JSON.stringify(rendered.graph);
    assert.equal(text.includes('%not_a_real_placeholder%'), true);
    for (const known of ['%prompt%', '%seed%', '%steps%', '%cfg_scale%', '%width%', '%height%', '%c_quanzhong%', '%c_idquanzhong%', '%c_xijie%', '%c_fenwei%', '%sampler_name%', '%scheduler%', '%vae%', '%clip%', '%ipa%', '%comfyuicankaotupian%', '%inpaint_image%', '%inpaint_mask%', '%inpaint_denoise%', '%inpaint_positive%', '%inpaint_negative%']) {
        assert.equal(text.includes(known), false, `known placeholder not replaced: ${known}`);
    }
});

test('composeRulePrompts composes per-rule fixed positive/negative prompts and removes duplicate tags', () => {
    const anima = composeRulePrompts({
        prompt: 'masterpiece, best quality, 1girl, solo, blue eyes',
        fixedPositive: 'masterpiece, best quality, score_7, safe',
        fixedPositiveEnd: 'best quality, amazing quality, very aesthetic, absurdres',
        fixedNegative: 'worst quality, low quality, score_1, score_2, score_3, artist name',
        hostNegative: 'bad anatomy, lowres',
    });
    assert.equal(anima.positive, 'masterpiece, best quality, score_7, safe, 1girl, solo, blue eyes, amazing quality, very aesthetic, absurdres');
    assert.equal(anima.negative, 'bad anatomy, lowres, worst quality, low quality, score_1, score_2, score_3, artist name');

    // No fixed positive parts -> main prompt is left byte-for-byte (after trim).
    const plain = composeRulePrompts({ prompt: '  A photorealistic portrait, soft window light.  ' });
    assert.deepEqual(plain, { positive: 'A photorealistic portrait, soft window light.', negative: '' });

    // Per-rule fixed negative only; host UCP is not inherited unless opted in.
    const qwen = composeRulePrompts({
        prompt: 'A cinematic poster with Chinese title text.',
        fixedPositive: '',
        fixedPositiveEnd: '',
        fixedNegative: '',
        hostNegative: '',
    });
    assert.equal(qwen.positive, 'A cinematic poster with Chinese title text.');
    assert.equal(qwen.negative, '');

    const withHost = composeRulePrompts({
        prompt: 'A quiet forest.',
        fixedPositive: 'cinematic, masterpiece',
        fixedPositiveEnd: 'sharp focus',
        fixedNegative: 'ugly, blurry',
        hostNegative: 'bad anatomy, lowres',
    });
    assert.equal(withHost.positive, 'cinematic, masterpiece, A quiet forest., sharp focus');
    assert.equal(withHost.negative, 'bad anatomy, lowres, ugly, blurry');

    // Case-insensitive dedup and empty pieces.
    const dedup = composeRulePrompts({
        prompt: 'Best Quality, 1boy, Best Quality, solo',
        fixedPositive: 'best quality, score_7',
        fixedPositiveEnd: '',
        fixedNegative: 'LOWRES, lowres',
    });
    assert.equal(dedup.positive, 'best quality, score_7, 1boy, solo');
    assert.equal(dedup.negative, 'LOWRES');
});
