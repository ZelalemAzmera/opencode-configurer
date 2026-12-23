/**
 * Curated provider presets to minimize manual typing for common OpenAI-compatible,
 * Anthropic-compatible, and local inference endpoints.
 */
export function inferApiFormat(packageName = '', explicitFormat = '') {
  const fmt = String(explicitFormat ?? '').trim().toLowerCase();
  if (fmt === 'anthropic' || fmt === 'openai') return fmt;
  return /anthropic/i.test(String(packageName ?? '')) ? 'anthropic' : 'openai';
}

export const PROVIDER_PRESETS = [
  {
    key: 'custom',
    label: 'Custom OpenAI-Compatible API',
    apiFormat: 'openai',
    defaultId: '',
    defaultName: '',
    baseURL: '',
    packageName: '@opencode/ai/providers/openai-compatible',
    requiresKey: true,
    defaultContext: 128000,
    defaultOutput: 16384,
  },
  {
    key: 'custom-anthropic',
    label: 'Custom Anthropic-Compatible API',
    apiFormat: 'anthropic',
    defaultId: '',
    defaultName: '',
    baseURL: '',
    packageName: '@opencode/ai/providers/anthropic-compatible',
    requiresKey: true,
    defaultContext: 200000,
    defaultOutput: 8192,
  },
  {
    key: 'anthropic',
    label: 'Anthropic (Claude API)',
    apiFormat: 'anthropic',
    defaultId: 'anthropic',
    defaultName: 'Anthropic',
    baseURL: 'https://api.anthropic.com/v1',
    packageName: '@opencode/ai/providers/anthropic',
    requiresKey: true,
    defaultContext: 200000,
    defaultOutput: 8192,
  },
  {
    key: 'nvidia',
    label: 'NVIDIA NIM (build.nvidia.com)',
    apiFormat: 'openai',
    defaultId: 'nvidia',
    defaultName: 'NVIDIA NIM',
    baseURL: 'https://integrate.api.nvidia.com/v1',
    packageName: '@opencode/ai/providers/openai-compatible',
    requiresKey: true,
    defaultContext: 131072,
    defaultOutput: 16384,
  },
  {
    key: 'openrouter',
    label: 'OpenRouter',
    apiFormat: 'openai',
    defaultId: 'openrouter',
    defaultName: 'OpenRouter',
    baseURL: 'https://openrouter.ai/api/v1',
    packageName: '@opencode/ai/providers/openai-compatible',
    requiresKey: true,
    defaultContext: 128000,
    defaultOutput: 16384,
  },
  {
    key: 'groq',
    label: 'Groq',
    apiFormat: 'openai',
    defaultId: 'groq',
    defaultName: 'Groq',
    baseURL: 'https://api.groq.com/openai/v1',
    packageName: '@opencode/ai/providers/openai-compatible',
    requiresKey: true,
    defaultContext: 131072,
    defaultOutput: 8192,
  },
  {
    key: 'together',
    label: 'Together AI',
    apiFormat: 'openai',
    defaultId: 'together',
    defaultName: 'Together AI',
    baseURL: 'https://api.together.xyz/v1',
    packageName: '@opencode/ai/providers/openai-compatible',
    requiresKey: true,
    defaultContext: 128000,
    defaultOutput: 16384,
  },
  {
    key: 'deepseek',
    label: 'DeepSeek API',
    apiFormat: 'openai',
    defaultId: 'deepseek',
    defaultName: 'DeepSeek',
    baseURL: 'https://api.deepseek.com/v1',
    packageName: '@opencode/ai/providers/openai-compatible',
    requiresKey: true,
    defaultContext: 128000,
    defaultOutput: 8192,
  },
  {
    key: 'ollama',
    label: 'Ollama (Local)',
    apiFormat: 'openai',
    defaultId: 'ollama',
    defaultName: 'Ollama Local',
    baseURL: 'http://localhost:11434/v1',
    packageName: '@opencode/ai/providers/openai-compatible',
    requiresKey: false,
    defaultContext: 65536,
    defaultOutput: 8192,
  },
  {
    key: 'lmstudio',
    label: 'LM Studio (Local)',
    apiFormat: 'openai',
    defaultId: 'lmstudio',
    defaultName: 'LM Studio',
    baseURL: 'http://localhost:1234/v1',
    packageName: '@opencode/ai/providers/openai-compatible',
    requiresKey: false,
    defaultContext: 65536,
    defaultOutput: 8192,
  },
];

export function slugifyProviderId(name) {
  return String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function slugifyModelAlias(modelId) {
  const raw = String(modelId ?? '').trim();
  const tail = raw.includes('/') ? raw.split('/').pop() : raw;
  return tail
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'model';
}

function slugifyFullModelId(modelId) {
  return String(modelId ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'model';
}

/**
 * Convert raw `/models` entries into deduplicated OpenCode model descriptors.
 */
export function buildModelsFromFetched(
  fetchedModels,
  {
    defaultContext = 128000,
    defaultOutput = 16384,
    tools = null,
    reasoning = null,
    reasoningField = 'reasoning_content',
    enableThinkingParam = false,
    existingAliases = [],
  } = {}
) {
  const used = new Set(existingAliases);
  const results = [];

  for (const item of fetchedModels ?? []) {
    const modelID = typeof item === 'string' ? item.trim() : String(item?.id ?? '').trim();
    if (!modelID) continue;

    let candidate = slugifyModelAlias(modelID);
    if (used.has(candidate)) {
      candidate = slugifyFullModelId(modelID);
    }
    if (used.has(candidate)) {
      let suffix = 2;
      while (used.has(`${candidate}-${suffix}`)) suffix++;
      candidate = `${candidate}-${suffix}`;
    }
    used.add(candidate);

    const detectedThinking = Array.isArray(item?.natures) && item.natures.includes('thinking');
    const resolvedTools = tools !== null && tools !== undefined ? Boolean(tools) : item?.supportsTools ?? true;
    const resolvedReasoning =
      reasoning !== null && reasoning !== undefined ? Boolean(reasoning) : detectedThinking;

    results.push({
      alias: candidate,
      name: modelID,
      modelID,
      contextLimit: item?.contextWindow ?? defaultContext,
      outputLimit: item?.maxOutputTokens ?? defaultOutput,
      tools: resolvedTools,
      reasoning: resolvedReasoning,
      reasoningField,
      enableThinkingParam,
      meta:
        item && typeof item === 'object'
          ? {
              pricingTier: item.pricingTier ?? 'unknown',
              priceSummary: item.priceSummary ?? '',
              costInput: item.costInput ?? null,
              costOutput: item.costOutput ?? null,
              natures: Array.isArray(item.natures) ? item.natures : [],
            }
          : null,
    });
  }

  return results;
}
