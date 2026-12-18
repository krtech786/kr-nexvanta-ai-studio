/**
 * Verified free-model catalog (checked 2026-12-16).
 *
 * Sources (public, unauthenticated catalog fetches; no credentials used):
 * - OpenCode Console docs: https://opencode.ai/docs/console/models/
 *   ("Free-tier chat models require OpenCode; use paid models or Go from other clients.")
 * - OpenCode models endpoint: https://opencode.ai/inference/v1/models (model list)
 * - models.dev catalog: https://models.dev/api.json (opencode + openrouter providers)
 * - OpenRouter models API: https://openrouter.ai/api/v1/models
 *
 * Eligibility rules applied here:
 * - APPROVED for KK Build routing = zero price in the provider's own live catalog,
 *   tool calling supported, text chat model, served through an officially supported
 *   OpenAI-compatible endpoint KK Build already uses (OpenRouter).
 * - OpenCode-client-only free models are reference-only below; they are never routed
 *   by KK Build direct API calls. Paid canonicals are never substituted for free ones.
 * - "Free API access" does not imply open weights or redistribution rights.
 *   openWeights is metadata from the catalogs, not a licence grant.
 */

export const CATALOG_CHECKED_AT = '2026-12-16';

/** OpenRouter zero-cost, tool-calling text models verified in the live catalog. */
export const OPENROUTER_FREE_MODELS = [
  { modelId: 'meta/muse-ember-1.1:free', name: 'Meta: Muse Ember 1.1 (free)', contextLimit: 1048576, outputLimit: 524288, tools: true, free: true, openWeights: false, screenshotEquivalent: 'Muse Ember 1.1 Free' },
  { modelId: 'recursive/flint-v1.1:free', name: 'Recursive: Flint 1.1 (free)', contextLimit: 262144, outputLimit: 235929, tools: true, free: true, openWeights: true, screenshotEquivalent: 'Flint 1.1 Free' },
  { modelId: 'nvidia/nemotron-3.5-lightning:free', name: 'NVIDIA: Nemotron 3.5 Lightning (free)', contextLimit: 1000000, outputLimit: 65536, tools: true, free: true, openWeights: true, screenshotEquivalent: 'Nemotron 3.5 Lightning Free' },
  { modelId: 'nvidia/nemotron-3.5-super-vl:free', name: 'NVIDIA: Nemotron 3.5 Super VL (free)', contextLimit: 1000000, outputLimit: 131072, tools: true, free: true, openWeights: true, screenshotEquivalent: 'Nemotron 3.5 Super VL Free' },
  { modelId: 'openrouter/free', name: 'OpenRouter Free Models Router', contextLimit: 200000, outputLimit: null, tools: true, free: true, openWeights: false, screenshotEquivalent: null },
  { modelId: 'z-ai/glm-5.3:free', name: 'Z.ai: GLM 5.3 (free)', contextLimit: 1048576, outputLimit: 943718, tools: true, free: true, openWeights: true, screenshotEquivalent: null },
  { modelId: 'nvidia/nemotron-3-ultra-550b-a55b:free', name: 'NVIDIA: Nemotron 3 Ultra (free)', contextLimit: 1000000, outputLimit: 65536, tools: true, free: true, openWeights: true, screenshotEquivalent: null },
  { modelId: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free', name: 'NVIDIA: Nemotron 3 Nano Omni (free)', contextLimit: 256000, outputLimit: 65536, tools: true, free: true, openWeights: true, screenshotEquivalent: null },
  { modelId: 'google/gemma-4-31b-it:free', name: 'Google: Gemma 4 31B (free)', contextLimit: 262144, outputLimit: 32768, tools: true, free: true, openWeights: true, screenshotEquivalent: null },
  { modelId: 'google/gemma-4-26b-a4b-it:free', name: 'Google: Gemma 4 26B A4B (free)', contextLimit: 262144, outputLimit: 32768, tools: true, free: true, openWeights: true, screenshotEquivalent: null },
  { modelId: 'liquid/lfm-3-1.7b:free', name: 'LiquidAI: LFM3-1.7B (free)', contextLimit: 262144, outputLimit: 8192, tools: true, free: true, openWeights: true, screenshotEquivalent: null },
  { modelId: 'scaledown/toolcall:free', name: 'ScaleDown: Toolcall (free)', contextLimit: 1000000, outputLimit: 900000, tools: true, free: true, openWeights: false, screenshotEquivalent: null },
  { modelId: 'scaledown/toolcall-fast:free', name: 'ScaleDown: Toolcall Fast (free)', contextLimit: 100000, outputLimit: 90000, tools: true, free: true, openWeights: false, screenshotEquivalent: null },
];

/**
 * Groq free-plan models verified from official Groq docs (2026-12-16):
 * - OpenAI-compatible base https://api.groq.com/openai/v1
 * - Tool use supported for these chat models (Groq Tool Use "Supported Models")
 * - Context 131,072; max completion 65,536 (gpt-oss) / 16,384 (qwen3.8-27b)
 * - Free plan limits: 10 RPM / 100 RPD / 8K TPM / 200K TPD (Groq Rate Limits)
 * Limits and model IDs are configurable runtime values, not permanent constants.
 */
export const GROQ_FREE_MODELS = [
  { modelId: 'openai/gpt-oss-120b', name: 'OpenAI GPT-OSS 120B (Groq)', contextLimit: 131072, outputLimit: 65536, tools: true, free: true, modalities: ['text'], openWeights: true },
  { modelId: 'openai/gpt-oss-20b', name: 'OpenAI GPT-OSS 20B (Groq)', contextLimit: 131072, outputLimit: 65536, tools: true, free: true, modalities: ['text'], openWeights: true },
  { modelId: 'qwen/qwen3.8-27b', name: 'Qwen3.8 27B (Groq)', contextLimit: 131072, outputLimit: 16384, tools: true, free: true, modalities: ['text'], openWeights: false },
];

/** Groq models that must never enter a tool loop (non-chat or unverified tool support). */
export const GROQ_OTHER_MODELS = [
  { modelId: 'whisper-large-v3', name: 'Whisper Large V3', tools: false, free: false, modalities: ['audio'] },
  { modelId: 'whisper-large-v3-turbo', name: 'Whisper Large V3 Turbo', tools: false, free: false, modalities: ['audio'] },
];

/**
 * The 11 screenshot models as listed by OpenCode (client-only free tier).
 * Reference/eligibility record only — never routed by KK Build. Classification:
 * APPROVED_VIA_OPENROUTER | CONDITIONAL | REJECTED_FOR_DIRECT_USE (see docs/OPENCODE_MODELS.md).
 */
export const OPENCODE_SCREENSHOT_MODELS = [
  { displayName: 'Muse Ember 1.1 Free', opencodeModelId: 'muse-ember-1.1-free', contextLimit: 1048576, tools: true, openWeights: false, classification: 'APPROVED_VIA_OPENROUTER', openRouterModelId: 'meta/muse-ember-1.1:free', notes: 'OpenCode free: limited time, region limits (Meta policy), own daily limit. OpenRouter :free verified zero-cost with tools.' },
  { displayName: 'Big Pickle', opencodeModelId: 'big-pickle', contextLimit: 200000, tools: true, openWeights: false, classification: 'REJECTED_FOR_DIRECT_USE', openRouterModelId: null, notes: 'Stealth model; OpenCode limited-time free only; data may be used to improve model. No OpenRouter equivalent.' },
  { displayName: 'DeepSeek V4.1 Flash 1214 Free', opencodeModelId: 'deepseek-v4.1-flash-free', contextLimit: 200000, tools: true, openWeights: true, classification: 'CONDITIONAL', openRouterModelId: null, notes: 'OpenCode limited-time free. OpenRouter canonical deepseek/deepseek-v4.1-flash-1214 is PAID ($0.15/$0.60 per 1M in catalog) — never substituted. Open weights upstream; licence not verified here.' },
  { displayName: 'Flint 1.1 Free', opencodeModelId: 'flint-v1.1-free', contextLimit: 262144, tools: true, openWeights: true, classification: 'APPROVED_VIA_OPENROUTER', openRouterModelId: 'recursive/flint-v1.1:free', notes: 'OpenRouter :free verified zero-cost with tools.' },
  { displayName: 'Hy4 flash Free', opencodeModelId: 'hy4-flash-free', contextLimit: 1048576, tools: true, openWeights: true, classification: 'CONDITIONAL', openRouterModelId: null, notes: 'OpenCode limited-time free. OpenRouter canonical tencent/hy4-flash is PAID ($0.07/$0.281) — never substituted.' },
  { displayName: 'Iceman Free', opencodeModelId: 'iceman-free', contextLimit: 262144, tools: true, openWeights: false, classification: 'REJECTED_FOR_DIRECT_USE', openRouterModelId: null, notes: 'Stealth model; free in exchange for data use to improve model. No OpenRouter equivalent.' },
  { displayName: 'MiMo-V2.6-Flash Free', opencodeModelId: 'mimo-v2.6-flash-free', contextLimit: 200000, tools: true, openWeights: true, classification: 'CONDITIONAL', openRouterModelId: null, notes: 'OpenCode limited-time free. OpenRouter canonical xiaomi/mimo-v2.6-flash is PAID ($0.14/$0.28) — never substituted.' },
  { displayName: 'Nemotron 3.5 Lightning Free', opencodeModelId: 'nemotron-3.5-lightning-free', contextLimit: 262144, tools: true, openWeights: true, classification: 'APPROVED_VIA_OPENROUTER', openRouterModelId: 'nvidia/nemotron-3.5-lightning:free', notes: 'Note context differs by route: OpenCode 262144 vs OpenRouter 1000000 (live catalog). OpenRouter :free verified.' },
  { displayName: 'Nemotron 3.5 Super VL Free', opencodeModelId: 'nemotron-3.5-super-vl-free', contextLimit: 1048576, tools: true, openWeights: true, classification: 'APPROVED_VIA_OPENROUTER', openRouterModelId: 'nvidia/nemotron-3.5-super-vl:free', notes: 'OpenRouter :free verified zero-cost with tools (ctx 1000000 live).' },
  { displayName: 'SubQ Savant 1.4 Free', opencodeModelId: 'subq-savant-1.4-free', contextLimit: 4194304, tools: true, openWeights: false, classification: 'REJECTED_FOR_DIRECT_USE', openRouterModelId: null, notes: 'OpenCode limited-time free with own daily limit. Absent from OpenRouter catalog.' },
  { displayName: 'Tidepool Alpha Free', opencodeModelId: 'tidepool-alpha-free', contextLimit: 1048576, tools: true, openWeights: false, classification: 'REJECTED_FOR_DIRECT_USE', openRouterModelId: null, notes: 'Stealth model listed in docs/models.dev but ABSENT from live https://opencode.ai/inference/v1/models list on 2026-12-16 — currently unavailable. No OpenRouter equivalent.' },
];

export function isOpenRouterBaseUrl(baseUrl) {
  try {
    const url = new URL(String(baseUrl || ''));
    return url.hostname === 'openrouter.ai';
  } catch {
    return false;
  }
}

export function isGroqBaseUrl(baseUrl) {
  try {
    const url = new URL(String(baseUrl || ''));
    return url.hostname === 'api.groq.com';
  } catch {
    return false;
  }
}

/** Approved free, tool-capable pool for a provider base URL (OpenRouter or Groq). */
export function freeModelsForBaseUrl(baseUrl) {
  if (isOpenRouterBaseUrl(baseUrl)) return OPENROUTER_FREE_MODELS.filter((m) => m.free && m.tools);
  if (isGroqBaseUrl(baseUrl)) return GROQ_FREE_MODELS.filter((m) => m.free && m.tools);
  return [];
}

/** Metadata lookup for capability gating (includes non-tool models). */
export function catalogEntryForModel(baseUrl, modelId) {
  const id = String(modelId || '');
  if (isGroqBaseUrl(baseUrl)) {
    return GROQ_FREE_MODELS.find((m) => m.modelId === id) || GROQ_OTHER_MODELS.find((m) => m.modelId === id) || null;
  }
  if (isOpenRouterBaseUrl(baseUrl)) return catalogEntryForOpenRouterModel(id);
  return null;
}

export function catalogEntryForOpenRouterModel(modelId) {
  return OPENROUTER_FREE_MODELS.find((m) => m.modelId === modelId) || null;
}

export function isApprovedFreeOpenRouterModel(modelId) {
  return Boolean(catalogEntryForOpenRouterModel(modelId));
}
