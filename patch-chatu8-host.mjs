#!/usr/bin/env node
/**
 * st-image-router host patch for st-chatu8's ComfyUI genParams.model.
 *
 * Why: st-chatu8 builds its genParams object (shown by "查看生成参数" and
 * saved with each image) BEFORE it calls replacepro(payload, workflowToUse).
 * st-image-router rewrites the outgoing workflow in its fetch interceptor, so
 * the recorded model stays the host's top-level MODEL_NAME (often a Krea/Qwen
 * model) even when the request actually ran on the target profile's model
 * (e.g. anima-base-v1.0.safetensors).
 *
 * This patch inserts a small block into buildGenParams() BEFORE its return
 * statement. The block looks up the target-profile model registered by
 * st-image-router (keyed by the final prompt in
 * globalThis.__SIR_MODEL_BY_PROMPT__) and writes it onto genParams.model for
 * ComfyUI records. It is idempotent, keeps a backup of the original file
 * under `.sir-patch-backup/`, and can be restored at any time.
 *
 * History: V1 inserted the block AFTER the return statement, so it was dead
 * code and the panel kept showing the host's top-level MODEL_NAME. V2 inserts
 * it before the return and --apply automatically migrates a V1-patched file
 * (using its backup as the clean base).
 *
 * Usage (run after installing/updating st-image-router or st-chatu8):
 *   node patch-chatu8-host.mjs            # same as --apply
 *   node patch-chatu8-host.mjs --apply
 *   node patch-chatu8-host.mjs --status
 *   node patch-chatu8-host.mjs --restore
 *   node patch-chatu8-host.mjs --host <SillyTavern>/public/scripts/extensions/third-party/st-chatu8
 *
 * SillyTavern's third-party extension manifest has no postinstall hook, so the
 * script has to be run once on the server side after copying the plugin in
 * (or wire it into your own install/update step, or `npm install` if you use
 * this folder as an npm package: package.json's postinstall runs it).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_HOST_DIR = path.resolve(SCRIPT_DIR, '..', 'st-chatu8');
export const MARKER = 'SIR_GENPARAMS_MODEL_FIX_V2';
export const LEGACY_MARKER = 'SIR_GENPARAMS_MODEL_FIX';
const LEGACY_MARKER_LINE = 'SIR_GENPARAMS_MODEL_FIX: report';
export const ANCHOR = 'return Object.keys(result).length > 0 ? result : null;';
export const BACKUP_DIR_NAME = '.sir-patch-backup';

const SNIPPET = `
  /* ${MARKER}: report the model actually routed by st-image-router */
  try {
    if (result.backend === "ComfyUI") {
      const __sirModelMap = globalThis.__SIR_MODEL_BY_PROMPT__;
      const __sirResolvedPrompt = String(fields && fields.resolvedPrompt || "").replace(/\\s+/g, " ").trim();
      if (__sirModelMap && typeof __sirModelMap === "object" && __sirResolvedPrompt) {
        let __sirBestKey = "";
        let __sirBestModel = "";
        for (const [__sirKey, __sirModel] of Object.entries(__sirModelMap)) {
          if (!__sirModel) continue;
          const __sirNormKey = String(__sirKey || "").replace(/\\s+/g, " ").trim();
          if (!__sirNormKey) continue;
          if (__sirResolvedPrompt === __sirNormKey || __sirResolvedPrompt.includes(__sirNormKey)) {
            if (__sirNormKey.length > __sirBestKey.length) {
              __sirBestKey = __sirNormKey;
              __sirBestModel = String(__sirModel);
            }
          }
        }
        if (__sirBestModel) result.model = __sirBestModel;
      }
    }
  } catch (__sirPatchError) {
    console.warn("[st-image-router] 修正 ComfyUI 生成参数模型名失败:", __sirPatchError);
  }`;

/** Files to patch: the manifest's loaded JS plus the conventional index.js copy. */
export function getPatchTargets(hostDir) {
    const manifestPath = path.join(hostDir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
        throw new Error(`st-chatu8 manifest not found: ${manifestPath}`);
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const names = new Set();
    if (typeof manifest?.js === 'string' && manifest.js.trim()) {
        names.add(path.normalize(manifest.js.trim()));
    }
    for (const fallback of ['index.js']) {
        if (fs.existsSync(path.join(hostDir, fallback))) names.add(fallback);
    }
    const targets = [];
    for (const name of names) {
        const filePath = path.resolve(hostDir, name);
        if (!fs.existsSync(filePath)) {
            throw new Error(`manifest js file not found: ${filePath}`);
        }
        targets.push(filePath);
    }
    if (targets.length === 0) throw new Error(`no patchable js file found in ${hostDir}`);
    return targets;
}

function backupPath(hostDir, filePath) {
    const rel = path.relative(hostDir, filePath).replace(/[\\/]/g, '__');
    return path.join(hostDir, BACKUP_DIR_NAME, `${rel}.orig`);
}

function readText(filePath) {
    return fs.readFileSync(filePath, 'utf8');
}

/** Inspect whether each target is patched and whether a backup exists. */
export function getHostPatchStatus(hostDir = DEFAULT_HOST_DIR) {
    const targets = getPatchTargets(hostDir);
    return targets.map((filePath) => {
        const text = readText(filePath);
        const installed = text.includes(MARKER);
        const legacyBroken = isLegacyPatched(text);
        return {
            file: filePath,
            relative: path.relative(hostDir, filePath),
            patched: installed,
            legacyBroken,
            backup: fs.existsSync(backupPath(hostDir, filePath)),
            anchorCount: text.split(ANCHOR).length - 1,
        };
    });
}

/** True when the V1 (dead-code, after-return) snippet is present. */
function isLegacyPatched(text) {
    return text.includes(LEGACY_MARKER_LINE) && !text.includes(MARKER);
}

/** Apply the genParams.model patch idempotently. Returns per-target results. */
export function applyHostPatch(hostDir = DEFAULT_HOST_DIR) {
    const results = [];
    for (const filePath of getPatchTargets(hostDir)) {
        const relative = path.relative(hostDir, filePath);
        const text = readText(filePath);
        if (text.includes(MARKER)) {
            results.push({ file: relative, status: 'skipped', reason: 'already-patched' });
            continue;
        }
        const backup = backupPath(hostDir, filePath);
        let baseText = text;
        let migrated = false;
        if (isLegacyPatched(text)) {
            // V1 was inserted after the return statement (unreachable). Recover
            // the clean original from the backup instead of stacking snippets.
            if (!fs.existsSync(backup)) {
                throw new Error(`legacy broken patch found in ${relative} but backup is missing: ${backup}`);
            }
            const backupText = readText(backup);
            if (backupText.includes(LEGACY_MARKER_LINE) || backupText.includes(MARKER)) {
                throw new Error(`backup for ${relative} is not a clean unpatched file: ${backup}`);
            }
            baseText = backupText;
            migrated = true;
        }
        const count = baseText.split(ANCHOR).length - 1;
        if (count !== 1) {
            throw new Error(`anchor found ${count} times in ${relative} (expected exactly 1); st-chatu8 version may have changed`);
        }
        fs.mkdirSync(path.dirname(backup), { recursive: true });
        // Always refresh the backup from the current unpatched file, so a
        // restored backup reflects the latest installed st-chatu8 version.
        fs.writeFileSync(backup, baseText, 'utf8');
        const patched = baseText.replace(ANCHOR, `${SNIPPET}\n  ${ANCHOR}`);
        if (
            !patched.includes(MARKER)
            || patched.split(ANCHOR).length - 1 !== 1
            || patched.indexOf(MARKER) > patched.indexOf(ANCHOR)
        ) {
            throw new Error(`patch verification failed for ${relative}`);
        }
        fs.writeFileSync(filePath, patched, 'utf8');
        results.push({
            file: relative,
            status: 'patched',
            backup: path.relative(hostDir, backup),
            ...(migrated ? { migratedFromLegacy: true } : {}),
        });
    }
    return results;
}

/** Restore patched files from `.sir-patch-backup/`. Never overwrites unpatched files. */
export function restoreHostPatch(hostDir = DEFAULT_HOST_DIR) {
    const targets = getPatchTargets(hostDir);
    const backupDir = path.join(hostDir, BACKUP_DIR_NAME);
    const backups = fs.existsSync(backupDir)
        ? fs.readdirSync(backupDir).filter((name) => name.endsWith('.orig'))
        : [];
    // When manifest.js changed name we may not know the old backup target
    // through getPatchTargets; restore any matching backup whose original
    // path is listed in manifest or is index.js.
    const results = [];
    const seen = new Set();
    for (const filePath of targets) {
        const relative = path.relative(hostDir, filePath);
        const backup = backupPath(hostDir, filePath);
        if (!fs.existsSync(backup)) {
            results.push({ file: relative, status: 'skipped', reason: 'no-backup' });
            seen.add(path.basename(backup));
            continue;
        }
        seen.add(path.basename(backup));
        const current = readText(filePath);
        if (!current.includes(MARKER) && !isLegacyPatched(current)) {
            results.push({ file: relative, status: 'skipped', reason: 'not-patched' });
            continue;
        }
        fs.copyFileSync(backup, filePath);
        results.push({ file: relative, status: 'restored', backup: path.relative(hostDir, backup) });
    }
    for (const name of backups) {
        if (seen.has(name)) continue;
        results.push({ file: name, status: 'orphan-backup', note: 'target file no longer referenced by manifest' });
    }
    return results;
}

function printUsage() {
    console.log([
        'Usage: node patch-chatu8-host.mjs [--apply|--status|--restore] [--host <st-chatu8 dir>] [--optional]',
        '',
        '  --apply    (default) patch st-chatu8 so ComfyUI genParams.model reflects the',
        '             actual model sent after st-image-router workflow rewrite.',
        '  --status   show whether the host file is patched and whether a backup exists.',
        '  --restore  restore the patched host file from .sir-patch-backup/ (idempotent).',
        '  --host     override the st-chatu8 directory (sibling of st-image-router by default).',
        '  --optional exit 0 with a warning instead of failing when st-chatu8 is absent (used by postinstall).',
    ].join('\n'));
}

function main() {
    const args = process.argv.slice(2);
    let action = 'apply';
    let hostDir = DEFAULT_HOST_DIR;
    let optional = false;
    for (let i = 0; i < args.length; i += 1) {
        const arg = args[i];
        if (arg === '--apply') action = 'apply';
        else if (arg === '--restore') action = 'restore';
        else if (arg === '--status') action = 'status';
        else if (arg === '--optional') optional = true;
        else if (arg === '--host') {
            const value = args[i + 1];
            if (!value) throw new Error('--host requires a directory path');
            hostDir = path.resolve(value);
            i += 1;
        } else if (arg === '--help' || arg === '-h') {
            printUsage();
            return;
        } else {
            printUsage();
            throw new Error(`unknown argument: ${arg}`);
        }
    }
    try {
        if (action === 'status') {
            console.log(JSON.stringify({ hostDir, targets: getHostPatchStatus(hostDir) }, null, 2));
        } else if (action === 'restore') {
            const results = restoreHostPatch(hostDir);
            console.log(JSON.stringify({ hostDir, action: 'restore', results }, null, 2));
        } else {
            const results = applyHostPatch(hostDir);
            console.log(JSON.stringify({ hostDir, action: 'apply', results }, null, 2));
        }
    } catch (error) {
        if (optional) {
            console.warn('[st-image-router patch] skipped (st-chatu8 not found or incompatible):', error?.message || error);
            return;
        }
        throw error;
    }
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
    try {
        main();
    } catch (error) {
        console.error('[st-image-router patch]', error?.message || error);
        process.exitCode = 1;
    }
}
