import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
    ANCHOR,
    MARKER,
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
