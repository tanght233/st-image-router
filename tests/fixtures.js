/**
 * Synthetic fixtures for the browser test harness. No user data.
 */
export const QWEN_TPL = JSON.stringify({
    '1': { class_type: 'UNETLoader', inputs: { unet_name: 'Qwen\\\\fixture_qwen.safetensors' } },
    '4': { class_type: 'CLIPTextEncode', inputs: { prompt: '%prompt%', clip: ['2', 0] } },
    '5': { class_type: 'EmptyLatentImage', inputs: { width: 1024, height: 1024, batch_size: 1 } },
    '6': { class_type: 'KSampler', inputs: { seed: '%seed%', steps: '%steps%', cfg: '%cfg_scale%', sampler_name: '%sampler_name%', scheduler: '%scheduler%', model: ['1', 0], positive: ['4', 0], latent_image: ['5', 0] } },
});

export const KREA_TPL = JSON.stringify({
    '1': { class_type: 'UNETLoader', inputs: { unet_name: '%MODEL_NAME%' } },
    '4': { class_type: 'CLIPTextEncode', inputs: { text: '%prompt%' } },
    '6': { class_type: 'CLIPTextEncode', inputs: { text: '%negative_prompt%' } },
    '7': { class_type: 'EmptyLatentImage', inputs: { width: '%width%', height: '%height%', batch_size: 1 } },
    '8': { class_type: 'KSampler', inputs: { seed: '%seed%', steps: '%steps%', cfg: '%cfg_scale%', sampler_name: '%sampler_name%', scheduler: '%scheduler%', model: ['1', 0], positive: ['4', 0], negative: ['6', 0], latent_image: ['7', 0] } },
});

export const ANIMA_TPL = JSON.stringify({
    '1': { class_type: 'UNETLoader', inputs: { unet_name: 'anima-fixture-base.safetensors' } },
    '5': { class_type: 'CLIPTextEncode', inputs: { text: '%prompt%' } },
    '6': { class_type: 'CLIPTextEncode', inputs: { text: '%negative_prompt%' } },
    '8': { class_type: 'KSampler', inputs: { seed: '%seed%', steps: '%steps%', cfg: '%cfg_scale%', sampler_name: '%sampler_name%', scheduler: '%scheduler%', model: ['1', 0], positive: ['5', 0], negative: ['6', 0], latent_image: ['7', 0] } },
    '7': { class_type: 'EmptyLatentImage', inputs: { width: 1024, height: 1024, batch_size: 1 } },
});

export function makeFixture() {
    const st = {
        mode: 'comfyui',
        scriptEnabled: 'true',
        comfyui_profile_id: 'qwen',
        comfyuiUrl: 'http://127.0.0.1:8188',
        lastTab: 'main',
        yusheid_comfyui: '默认',
        yushe: { '默认': { negativePrompt: 'fixture negative' } },
        comfyui_steps: '8',
        cfg_comfyui: '1',
        comfyuisamplerName: 'er_sde',
        comfyui_scheduler: 'simple',
        comfyui_vae: 'fixture-vae.safetensors',
        comfyuiCLIPName: 'fixture-clip.safetensors',
        comfyui_width: '1024',
        comfyui_height: '1024',
        comfyui_seed: '0',
        workers: { w_krea: KREA_TPL, w_anima: ANIMA_TPL, w_qwen: QWEN_TPL },
        comfyui_profiles: {
            qwen: {
                workerid: 'w_qwen', worker: QWEN_TPL, MODEL_NAME: 'qwen-profile-fixture.safetensors',
                comfyui_steps: '8', cfg_comfyui: '1', comfyuisamplerName: 'er_sde', comfyui_scheduler: 'simple',
                comfyui_seed: '123456',
            },
            krea2: {
                workerid: 'w_krea', worker: KREA_TPL, MODEL_NAME: 'krea-profile-fixture.safetensors',
                comfyui_steps: '7', cfg_comfyui: '1', comfyuisamplerName: 'er_sde', comfyui_scheduler: 'simple',
                comfyui_width: '1024', comfyui_height: '1024', comfyui_seed: '777', comfyui_vae: 'fixture-vae.safetensors',
            },
            anima: {
                workerid: 'w_anima', worker: ANIMA_TPL, MODEL_NAME: 'stale-profile-fixture.safetensors',
                comfyui_steps: '30', cfg_comfyui: '4', comfyuisamplerName: 'euler', comfyui_scheduler: 'normal',
                comfyui_seed: '555',
            },
        },
    };
    return {
        st,
        characters: [
            { avatar: 'Aria.png', name: 'Aria' },
            { avatar: 'Bramble.png', name: 'Bramble' },
        ],
        characterId: 0,
        groupId: null,
    };
}
