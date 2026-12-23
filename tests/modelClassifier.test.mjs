import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyBillingProbeResult,
  classifyRemoteModel,
  detectHostDefaultTier,
  detectModelNatures,
  detectPricingTier,
  extractCostValues,
  extractModalitiesFromNatures,
  formatDesktopModelName,
  stripDesktopLabels,
} from '../src/core/modelClassifier.mjs';

test('detectPricingTier identifies free, paid, and unknown models across provider schemas', () => {
  assert.equal(detectPricingTier({ id: 'meta/muse:free', pricing: { prompt: '0', completion: '0' } }), 'free');
  assert.equal(detectPricingTier({ id: 'kira-free', is_free: true, price_input_vnd: 0 }), 'free');
  assert.equal(detectPricingTier({ id: 'kira-pro', is_free: false, price_input_vnd: 8800 }), 'paid');
  assert.equal(
    detectPricingTier({
      id: 'aion-2.0',
      input_cost_per_million_tokens_usd: 0.844,
      output_cost_per_million_tokens_usd: 1.688,
    }),
    'paid'
  );
  assert.equal(
    detectPricingTier({
      id: 'zero-usd',
      input_cost_per_million_tokens_usd: 0,
      output_cost_per_million_tokens_usd: 0,
    }),
    'free'
  );
  assert.equal(detectPricingTier({ id: 'google/gemma-3-12b-it', owned_by: 'google' }), 'unknown');
});

test('detectModelNatures identifies thinking, vision, image, video, audio, embedding, code, and text', () => {
  assert.deepEqual(
    detectModelNatures({
      id: 'moonshotai/kimi-k3.1-pro',
      model_type: 'vlm',
      supports_thinking: true,
    }),
    ['vision', 'thinking']
  );

  assert.deepEqual(
    detectModelNatures({
      id: 'google/gemini-nano-banana-3',
      architecture: {
        input_modalities: ['image', 'text'],
        output_modalities: ['image', 'text'],
      },
    }),
    ['image', 'vision']
  );

  assert.deepEqual(
    detectModelNatures({ id: 'kira-3.0-video', video_config: { fps: 24 } }),
    ['video']
  );

  assert.deepEqual(
    detectModelNatures({ id: 'kira-3.0-flash-tts' }),
    ['audio']
  );

  assert.deepEqual(
    detectModelNatures({ id: 'nvidia/embed-qa-4', supports_embeddings: true }),
    ['embedding']
  );

  assert.deepEqual(
    detectModelNatures({ id: 'bigcode/starcoder2-15b' }),
    ['code']
  );

  assert.deepEqual(
    detectModelNatures({ id: 'google/gemma-3-12b-it' }),
    ['text']
  );
});

test('classifyRemoteModel normalizes context, output, tools, pricing, and natures', () => {
  const c = classifyRemoteModel({
    id: 'deepseek/r1:free',
    context_window_tokens: 131072,
    maximum_output_tokens: 32768,
    supports_tools: true,
    supports_reasoning: true,
    pricing: { prompt: '0', completion: '0' },
  });

  assert.equal(c.pricingTier, 'free');
  assert.equal(c.priceSummary, 'Free');
  assert.equal(c.contextWindow, 131072);
  assert.equal(c.maxOutputTokens, 32768);
  assert.equal(c.supportsTools, true);
  assert.ok(c.natures.includes('thinking'));
});

test('detectPricingTier handles nested unit pricing and host defaults', () => {
  assert.equal(
    detectPricingTier({
      id: 'deepgram-aura-2',
      pricing: { units: { kind: 'character', rates: { standard: 15000000 } } },
    }),
    'paid'
  );
  assert.equal(
    detectPricingTier({ id: 'qwen3:32b' }, 'http://localhost:11434/v1'),
    'free'
  );
  assert.equal(
    detectPricingTier({ id: 'google/gemma-3-4b-it' }, 'https://integrate.api.nvidia.com/v1'),
    'free'
  );
  assert.equal(detectHostDefaultTier('https://api.deepseek.com/v1')?.pricingTier, 'paid');
});

test('classifyBillingProbeResult detects billing locks, free 200s, and non-chat endpoints', () => {
  const locked = classifyBillingProbeResult(
    429,
    '{"error":{"message":"model_requires_purchase: locked until you configure your billing"}}',
    ['text']
  );
  assert.equal(locked.pricingTier, 'paid');
  assert.equal(locked.billingLocked, true);

  const okFree = classifyBillingProbeResult(200, '{"choices":[]}', ['text']);
  assert.equal(okFree.pricingTier, 'free');

  const imgOnly = classifyBillingProbeResult(
    400,
    '{"error":{"message":"This model does not serve chat. POST /v1/images/generations"}}',
    ['text']
  );
  assert.equal(imgOnly.pricingTier, null);
  assert.ok(imgOnly.natures.includes('image'));
});

test('formatDesktopModelName and stripDesktopLabels round-trip cleanly without clobbering real brackets', () => {
  const labeled = formatDesktopModelName(
    'DeepSeek R1',
    { pricingTier: 'free', natures: ['thinking', 'vision'] },
    true
  );
  assert.equal(labeled, 'DeepSeek R1 [FREE · thinking · vision]');
  assert.equal(
    formatDesktopModelName(labeled, { pricingTier: 'free', natures: ['thinking', 'vision'] }, true),
    'DeepSeek R1 [FREE · thinking · vision]'
  );
  assert.equal(stripDesktopLabels(labeled), 'DeepSeek R1');
  assert.equal(stripDesktopLabels('Custom Model [v2]'), 'Custom Model [v2]');
  assert.equal(
    formatDesktopModelName('Gemma 3', { pricingTier: 'unknown', natures: ['text'] }, true),
    'Gemma 3 [text]'
  );
  assert.equal(
    formatDesktopModelName('Gemma 3', { pricingTier: 'unknown', natures: [] }, 'pills'),
    'Gemma 3 · Text'
  );

  // Color Pills (bracket-free `· Tag` ligature format), Clean Tags & Icon Pills round-trip
  const pillLabeled = formatDesktopModelName(
    'DeepSeek R1',
    { pricingTier: 'free', natures: ['thinking', 'vision'] },
    'pills'
  );
  assert.equal(pillLabeled, 'DeepSeek R1 · Free · Thinking · Vision');
  assert.equal(stripDesktopLabels(pillLabeled), 'DeepSeek R1');
  assert.equal(stripDesktopLabels('Legacy Model \uF8F0 \uF8F2'), 'Legacy Model');
  assert.equal(stripDesktopLabels('Legacy Model [Free] [Thinking]'), 'Legacy Model');

  const cleanLabeled = formatDesktopModelName(
    pillLabeled,
    { pricingTier: 'free', natures: ['thinking', 'vision'] },
    'clean'
  );
  assert.equal(cleanLabeled, 'DeepSeek R1 · Free · Thinking · Vision');
  assert.equal(stripDesktopLabels(cleanLabeled), 'DeepSeek R1');

  const iconLabeled = formatDesktopModelName(
    cleanLabeled,
    { pricingTier: 'free', natures: ['thinking', 'vision'] },
    'icons'
  );
  assert.equal(iconLabeled, 'DeepSeek R1 · 🆓 🧠 👁️');
  assert.equal(stripDesktopLabels(iconLabeled), 'DeepSeek R1');
  assert.equal(
    formatDesktopModelName(iconLabeled, { pricingTier: 'free', natures: ['thinking', 'vision'] }, 'brackets'),
    'DeepSeek R1 [FREE · thinking · vision]'
  );
});

test('extractModalitiesFromNatures and extractCostValues map schema capabilities and cost', () => {
  assert.deepEqual(extractModalitiesFromNatures(['vision', 'thinking']), {
    input: ['text', 'image'],
    output: ['text'],
    attachment: true,
  });
  assert.deepEqual(extractModalitiesFromNatures(['image', 'video']), {
    input: ['text', 'video'],
    output: ['text', 'image', 'video'],
    attachment: true,
  });
  assert.deepEqual(extractCostValues(null, 'free'), { input: 0, output: 0 });
  assert.deepEqual(
    extractCostValues({ input_cost_per_million_tokens_usd: 0.5, output_cost_per_million_tokens_usd: 1.5 }, 'paid'),
    { input: 0.5, output: 1.5 }
  );
  assert.equal(extractCostValues({}, 'paid'), null);
});
