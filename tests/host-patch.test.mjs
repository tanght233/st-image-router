import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import {
    ANCHOR,
    LEGACY_MARKER,
    MARKER,
    PREVIOUS_V2_MARKER,
    applyHostPatch,
    restoreHostPatch,
    getHostPatchStatus,
    getPatchTargets,
} from '../patch-chatu8-host.mjs';
import { resolveTargetModel } from '../workflow.js';

function makeFakeHost() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sir-host-patch-'));
    const jsName = 'index.tanght-cors-test.js';
    const body = [
        'async function generateComfyUIImage() {',
        `  ${ANCHOR}`,
        '  payload = JSON.stringify({ client_id: clientId, prompt: JSON.parse(payload) });',
        '}',
    ].join('\n') + '\n';
    fs.writeFileSync(path.join(dir, jsName), body, 'utf8');
    fs.writeFileSync(path.join(dir, 'index.js'), body, 'utf8');
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ js: jsName }), 'utf8');
    return { dir, jsName, body };
}

test('applyHostPatch patches manifest js and index.js once, keeps backups and is idempotent', () => {
    const { dir, body } = makeFakeHost();
    try {
        const targets = getPatchTargets(dir);
        assert.equal(targets.length, 2);

        const first = applyHostPatch(dir);
        assert.equal(first.length, 2);
        assert.ok(first.every((r) => r.status === 'patched'));
        for (const file of targets) {
            const text = fs.readFileSync(file, 'utf8');
            assert.ok(text.includes(MARKER));
            assert.ok(text.includes(ANCHOR));
            assert.ok(text.includes('__SIR_MODEL_BY_PROMPT__'));
            assert.ok(text.includes('result.model = __sirBestModel'));
            // V2 must inject the lookup BEFORE the return statement. V1 put it
            // after the return, which made it unreachable dead code.
            assert.ok(text.indexOf(MARKER) < text.indexOf(ANCHOR), 'snippet must precede the return');
            assert.ok(!text.includes(LEGACY_MARKER + ': report'));
        }
        const status = getHostPatchStatus(dir);
        assert.ok(status.every((s) => s.patched && s.backup && s.anchorCount === 1));

        const before = targets.map((f) => fs.readFileSync(f, 'utf8'));
        const second = applyHostPatch(dir);
        assert.ok(second.every((r) => r.status === 'skipped' && r.reason === 'already-patched'));
        assert.deepEqual(targets.map((f) => fs.readFileSync(f, 'utf8')), before);

        // Backup holds the original unpatched text.
        const backupDir = path.join(dir, '.sir-patch-backup');
        const backups = fs.readdirSync(backupDir).filter((n) => n.endsWith('.orig'));
        assert.equal(backups.length, 2);
        for (const backup of backups) assert.equal(fs.readFileSync(path.join(backupDir, backup), 'utf8'), body);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('resolveTargetModel mirrors renderTargetWorkflow effectiveModel for target profiles', () => {
    const kreaWorker = JSON.stringify({ '1': { class_type: 'UNETLoader', inputs: { unet_name: '%MODEL_NAME%' } } });
    const animaWorker = JSON.stringify({ '1': { class_type: 'UNETLoader', inputs: { unet_name: 'anima-base-v1.0.safetensors' } } });
    const st = {
        workers: {},
        comfyui_profiles: {
            krea2: { worker: kreaWorker, MODEL_NAME: 'krea2_turbo_int8_convrot.safetensors' },
            anima: { worker: animaWorker, MODEL_NAME: 'stale-profile-model.safetensors' },
        },
    };
    assert.equal(resolveTargetModel(st, 'krea2'), 'krea2_turbo_int8_convrot.safetensors');
    assert.equal(resolveTargetModel(st, 'anima'), 'anima-base-v1.0.safetensors');
    assert.equal(resolveTargetModel(st, 'missing'), '');
});

test('restoreHostPatch restores patched files and never clobbers unpatched host updates', () => {
    const { dir, body } = makeFakeHost();
    try {
        applyHostPatch(dir);
        const restored = restoreHostPatch(dir);
        assert.ok(restored.every((r) => r.status === 'restored'));
        for (const file of getPatchTargets(dir)) {
            assert.equal(fs.readFileSync(file, 'utf8'), body);
        }
        const status = getHostPatchStatus(dir);
        assert.ok(status.every((s) => s.patched === false && s.backup === true));

        // Simulate a host update after patching: restore must leave it alone.
        const hostDir = path.join(dir, 'host');
        fs.mkdirSync(hostDir, { recursive: true });
        fs.writeFileSync(path.join(hostDir, 'manifest.json'), JSON.stringify({ js: 'index.js' }), 'utf8');
        fs.writeFileSync(path.join(hostDir, 'index.js'), body, 'utf8');
        applyHostPatch(hostDir);
        const updated = `${body}// host update after patch\n`;
        fs.writeFileSync(path.join(hostDir, 'index.js'), updated, 'utf8');
        const restore2 = restoreHostPatch(hostDir);
        assert.equal(restore2[0].status, 'skipped');
        assert.equal(restore2[0].reason, 'not-patched');
        assert.equal(fs.readFileSync(path.join(hostDir, 'index.js'), 'utf8'), updated);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('applyHostPatch fails loudly when anchor is missing or duplicated', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sir-host-bad-'));
    try {
        fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ js: 'index.js' }), 'utf8');
        fs.writeFileSync(path.join(dir, 'index.js'), 'function nothing() {}\n', 'utf8');
        assert.throws(() => applyHostPatch(dir), /anchor found 0 times/);
        fs.writeFileSync(path.join(dir, 'index.js'), `${ANCHOR}\n${ANCHOR}\n`, 'utf8');
        assert.throws(() => applyHostPatch(dir), /anchor found 2 times/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

function makeRuntimeHost() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sir-host-runtime-'));
    const body = [
        'function buildGenParams(backend, fields = {}) {',
        '  const result = {};',
        '  if (backend) {',
        '    result.backend = backend;',
        '  }',
        '  for (const [key, value] of Object.entries(fields)) {',
        '    if (value === null || value === void 0) continue;',
        '    if (typeof value === "string" && value.trim() === "") continue;',
        '    if (value === false) continue;',
        '    result[key] = value;',
        '  }',
        `  ${ANCHOR}`,
        '}',
    ].join('\n') + '\n';
    fs.writeFileSync(path.join(dir, 'index.js'), body, 'utf8');
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ js: 'index.js' }), 'utf8');
    return { dir, body };
}

function loadBuildGenParams(fileText, modelMap, infoMap = undefined) {
    const sandbox = { console };
    sandbox.globalThis = sandbox;
    sandbox.__SIR_MODEL_BY_PROMPT__ = modelMap;
    sandbox.__SIR_ROUTE_INFO_BY_PROMPT__ = infoMap;
    vm.runInNewContext(`${fileText}\n;globalThis.__buildGenParams = buildGenParams;`, sandbox);
    return sandbox.__buildGenParams;
}

test('patched buildGenParams actually reports the routed model at runtime (not dead code)', () => {
    const { dir } = makeRuntimeHost();
    try {
        applyHostPatch(dir);
        const patchedText = fs.readFileSync(path.join(dir, 'index.js'), 'utf8');
        const qwenModel = 'Qwen\\qwen_image_2.1_int8_convrot.safetensors';
        const finalPrompt = 'A 1940s film still in cold high-contrast tones, eye-level 50mm close-up.';
        const buildGenParams = loadBuildGenParams(patchedText, { [finalPrompt]: qwenModel });

        const result = buildGenParams('ComfyUI', {
            model: 'darkBeastINT8Convrot2_krea211INT8Convrot.safetensors',
            resolvedPrompt: `  A 1940s film still in cold high-contrast tones,\n eye-level 50mm close-up.  `,
            negativePrompt: 'bad anatomy',
            width: 1024,
        });
        assert.equal(result.model, qwenModel);
        assert.equal(result.resolvedPrompt, '  A 1940s film still in cold high-contrast tones,\n eye-level 50mm close-up.  ');
        assert.equal(result.backend, 'ComfyUI');

        // Unregistered prompt / other backend keep the host's value.
        const untouched = buildGenParams('ComfyUI', { model: 'host.safetensors', resolvedPrompt: 'some other prompt' });
        assert.equal(untouched.model, 'host.safetensors');
        const otherBackend = buildGenParams('NovelAI', { model: 'host.safetensors', resolvedPrompt: finalPrompt });
        assert.equal(otherBackend.model, 'host.safetensors');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('applyHostPatch migrates a legacy V1 (after-return) patch using its backup', () => {
    const { dir, body } = makeRuntimeHost();
    try {
        // Simulate the old broken state: snippet placed after the return, backup kept.
        const legacy = body.replace(
            ANCHOR,
            `${ANCHOR}\n  /* ${LEGACY_MARKER}: report the model actually routed by st-image-router */\n  try { result.model = "legacy"; } catch (e) {}`,
        );
        fs.writeFileSync(path.join(dir, 'index.js'), legacy, 'utf8');
        const backupDir = path.join(dir, '.sir-patch-backup');
        fs.mkdirSync(backupDir, { recursive: true });
        fs.writeFileSync(path.join(backupDir, 'index.js.orig'), body, 'utf8');

        const before = getHostPatchStatus(dir);
        assert.equal(before[0].patched, false);
        assert.equal(before[0].legacyBroken, true);

        const results = applyHostPatch(dir);
        assert.equal(results[0].status, 'patched');
        assert.equal(results[0].migratedFromLegacy, true);

        const text = fs.readFileSync(path.join(dir, 'index.js'), 'utf8');
        assert.ok(text.includes(MARKER));
        assert.ok(!text.includes(LEGACY_MARKER + ': report'));
        assert.ok(text.indexOf(MARKER) < text.indexOf(ANCHOR));
        assert.equal(fs.readFileSync(path.join(backupDir, 'index.js.orig'), 'utf8'), body);

        const buildGenParams = loadBuildGenParams(text, { 'the final prompt': 'routed.safetensors' });
        const out = buildGenParams('ComfyUI', { model: 'top-level.safetensors', resolvedPrompt: 'the final prompt' });
        assert.equal(out.model, 'routed.safetensors');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('patched buildGenParams V3 reports final adapter prompts, negative and rule label', () => {
    const { dir } = makeRuntimeHost();
    try {
        applyHostPatch(dir);
        const patchedText = fs.readFileSync(path.join(dir, 'index.js'), 'utf8');
        const qwenModel = 'Qwen\\qwen_image_2.1_int8_convrot.safetensors';
        const rawPrompt = 'In a warm vintage Beijing siheyuan study on a winter afternoon, a young man and woman sit on a sofa.';
        const actualPositive = 'cinematic, ' + rawPrompt + ', film grain';
        const infoMap = {
            [rawPrompt]: {
                model: qwenModel,
                prompt: actualPositive,
                negative: 'deformed, lowres',
                ruleId: 'sir-rule-qwen-nl',
                ruleName: '常规写实 / 海报排版 → Qwen-Image-2.1（英文自然语言）',
                targetProfile: 'qwen',
            },
        };
        const buildGenParams = loadBuildGenParams(patchedText, {}, infoMap);
        const result = buildGenParams('ComfyUI', {
            model: 'host-krea.safetensors',
            yushe: 'anima',
            yusheRandom: true,
            promptTriggers: 'host trigger summary',
            promptReplaceId: '默认',
            resolvedPrompt: 'masterpiece, best quality, score_7, safe, ' + rawPrompt + ', worst quality, artist name, best quality, amazing quality',
            negativePrompt: 'host negative',
            width: 1024,
            steps: 8,
        });
        assert.equal(result.model, qwenModel);
        assert.equal(result.resolvedPrompt, actualPositive);
        assert.equal(result.negativePrompt, 'deformed, lowres');
        assert.equal(result.yushe, 'st-image-router · 常规写实 / 海报排版 → Qwen-Image-2.1（英文自然语言）');
        assert.equal('promptTriggers' in result, false);
        assert.equal('promptReplaceId' in result, false);
        assert.equal('yusheRandom' in result, false);
        assert.equal(result.width, 1024);
        assert.equal(result.steps, 8);

        // Empty adapter negative removes the host's misleading negative prompt field.
        const emptyNegMap = { [rawPrompt]: { model: qwenModel, prompt: rawPrompt, negative: '', ruleName: 'Qwen rule', targetProfile: 'qwen' } };
        const build2 = loadBuildGenParams(patchedText, {}, emptyNegMap);
        const r2 = build2('ComfyUI', { model: 'host.safetensors', resolvedPrompt: 'anima prefix, ' + rawPrompt + ', suffix', negativePrompt: 'host negative' });
        assert.equal(r2.resolvedPrompt, rawPrompt);
        assert.equal('negativePrompt' in r2, false);
        assert.equal(r2.yushe, 'st-image-router · Qwen rule');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('applyHostPatch migrates a previous V2 model-only patch using its backup', () => {
    const { dir, body } = makeRuntimeHost();
    try {
        const oldV2 = body.replace(
            ANCHOR,
            `/* ${PREVIOUS_V2_MARKER}: report the model actually routed by st-image-router */\n  try { if (result.backend === "ComfyUI") result.model = "old-v2"; } catch (e) {}\n  ${ANCHOR}`,
        );
        fs.writeFileSync(path.join(dir, 'index.js'), oldV2, 'utf8');
        const backupDir = path.join(dir, '.sir-patch-backup');
        fs.mkdirSync(backupDir, { recursive: true });
        fs.writeFileSync(path.join(backupDir, 'index.js.orig'), body, 'utf8');

        const before = getHostPatchStatus(dir);
        assert.equal(before[0].patched, false);
        assert.equal(before[0].previousV2, true);

        const results = applyHostPatch(dir);
        assert.equal(results[0].status, 'patched');
        assert.equal(results[0].migratedFromV2, true);
        const text = fs.readFileSync(path.join(dir, 'index.js'), 'utf8');
        assert.ok(text.includes(MARKER));
        assert.equal(text.includes(PREVIOUS_V2_MARKER), false);
        assert.equal(text.split(ANCHOR).length - 1, 1);
        assert.equal(fs.readFileSync(path.join(backupDir, 'index.js.orig'), 'utf8'), body);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
