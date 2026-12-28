function toFiniteNumber(val) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

const SKIP_PRICING_KEYS = new Set(['kind', 'unit', 'currency', 'type', 'min_tokens', 'max_tokens', 'threshold']);

function collectNestedNumbers(node, out, depth = 0) {
  if (depth > 5 || node === null || node === undefined) return;
  if (Array.isArray(node)) {
    for (const elem of node) collectNestedNumbers(elem, out, depth + 1);
    return;
  }
  if (typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      if (SKIP_PRICING_KEYS.has(k)) continue;
      collectNestedNumbers(v, out, depth + 1);
    }
    return;
  }
  const n = toFiniteNumber(node);
  if (n !== null && n >= 0) {
    out.push(n);
  }
}

function collectPricingNumbers(item) {
  const nums = [];
  const topCandidates = [
    item?.input_cost_per_million_tokens_usd,
    item?.output_cost_per_million_tokens_usd,
    item?.cached_input_cost_per_million_tokens_usd,
    item?.price_input_vnd,
    item?.price_output_vnd,
    item?.price,
    item?.input_price,
    item?.output_price,
  ];

  for (const val of topCandidates) {
    const n = toFiniteNumber(val);
    if (n !== null && n >= 0) {
      nums.push(n);
    }
  }

  collectNestedNumbers(item?.pricing, nums);
  collectNestedNumbers(item?.cost, nums);
  return nums;
}

function formatPriceSummary(item, pricingTier) {
  if (pricingTier === 'free') return 'Free';

  const cost = extractCostValues(item, pricingTier);
  if (cost && (cost.input > 0 || cost.output > 0)) {
    return `$${cost.input}/$${cost.output} per 1M`;
  }

  const vndIn = toFiniteNumber(item?.price_input_vnd);
  const vndOut = toFiniteNumber(item?.price_output_vnd);
  if (vndIn !== null && vndOut !== null && (vndIn > 0 || vndOut > 0)) {
    return `${vndIn}/${vndOut} VND`;
  }

  if (item?.pricing?.units?.kind) {
    return `Paid (${item.pricing.units.kind})`;
  }

  return pricingTier === 'paid' ? 'Paid' : '';
}

export function extractCostValues(item, pricingTier = 'unknown') {
  if (pricingTier === 'free') {
    return { input: 0, output: 0 };
  }

  const usdIn = toFiniteNumber(item?.input_cost_per_million_tokens_usd);
  const usdOut = toFiniteNumber(item?.output_cost_per_million_tokens_usd);
  if (usdIn !== null && usdOut !== null && (usdIn > 0 || usdOut > 0)) {
    return { input: usdIn, output: usdOut };
  }

  const orPrompt = toFiniteNumber(item?.pricing?.prompt);
  const orComp = toFiniteNumber(item?.pricing?.completion);
  if (orPrompt !== null && orComp !== null && (orPrompt > 0 || orComp > 0)) {
    return {
      input: Number((orPrompt * 1_000_000).toFixed(4)),
      output: Number((orComp * 1_000_000).toFixed(4)),
    };
  }

  return null;
}

export function extractModalitiesFromNatures(natures = []) {
  const list = Array.isArray(natures) ? natures : [];
  const input = ['text'];
  const output = ['text'];

  if (list.includes('vision') && !input.includes('image')) {
    input.push('image');
  }
  if (list.includes('image') && !output.includes('image')) {
    output.push('image');
  }
  if (list.includes('video')) {
    if (!input.includes('video')) input.push('video');
    if (!output.includes('video')) output.push('video');
  }
  if (list.includes('audio')) {
    if (!input.includes('audio')) input.push('audio');
    if (!output.includes('audio')) output.push('audio');
  }

  return {
    input,
    output,
    attachment: input.some((m) => m !== 'text'),
  };
}

const KNOWN_DESKTOP_TOKENS = new Set([
  'free',
  'paid',
  'thinking',
  'vision',
  'image',
  'video',
  'audio',
  'embedding',
  'embed',
  'code',
  'text',
]);

const CLEAN_TAG_LABELS = {
  FREE: 'Free',
  PAID: 'Paid',
  thinking: 'Thinking',
  vision: 'Vision',
  image: 'Image',
  video: 'Video',
  audio: 'Audio',
  embedding: 'Embed',
  code: 'Code',
  text: 'Text',
};

const ICON_PILL_TOKENS = {
  FREE: '🆓',
  PAID: '💎',
  thinking: '🧠',
  vision: '👁️',
  image: '🖼️',
  video: '🎬',
  audio: '🔊',
  embedding: '📐',
  code: '⌨️',
  text: '💬',
};

export const BADGE_GLYPH_CHARS = {
  FREE: '\uF8F0',
  PAID: '\uF8F1',
  thinking: '\uF8F2',
  vision: '\uF8F3',
  image: '\uF8F4',
  video: '\uF8F5',
  audio: '\uF8F6',
  embedding: '\uF8F7',
  code: '\uF8F8',
  text: '\uF8F9',
};

const BADGE_GLYPH_STRIP_RE = /(?:\s+·\s+|\s+)(?:[\uF8F0-\uF8F9\uE100-\uE109]|[\u{1FB10}-\u{1FB19}])+(?:\s+(?:[\uF8F0-\uF8F9\uE100-\uE109]|[\u{1FB10}-\u{1FB19}])+)*\s*$/u;

const KNOWN_ICON_PILLS = new Set(Object.values(ICON_PILL_TOKENS));

export function normalizeDesktopLabelStyle(styleOrEnabled) {
  if (styleOrEnabled === true) return 'brackets';
  if (styleOrEnabled === false || styleOrEnabled === 'none' || styleOrEnabled === 'off') return 'none';
  if (styleOrEnabled === 'pills' || styleOrEnabled === 'colr') return 'pills';
  if (styleOrEnabled === 'clean' || styleOrEnabled === 'icons' || styleOrEnabled === 'brackets') {
    return styleOrEnabled;
  }
  return 'clean';
}

export function buildDesktopLabelTokens({ pricingTier = 'unknown', natures = [] } = {}) {
  const tokens = [];
  if (pricingTier === 'free') tokens.push('FREE');
  else if (pricingTier === 'paid') tokens.push('PAID');

  if (Array.isArray(natures)) {
    const cleanList = natures
      .map((n) => String(n ?? '').trim().toLowerCase())
      .filter(Boolean);
    const hasNonText = cleanList.some((n) => n !== 'text');
    for (const clean of cleanList) {
      if (hasNonText && clean === 'text') continue;
      if (!tokens.includes(clean)) tokens.push(clean);
    }
  }
  if (tokens.length === 0) {
    tokens.push('text');
  }
  return tokens;
}

function isLabelSegment(seg) {
  const trimmed = String(seg ?? '').trim();
  if (!trimmed) return false;
  if (KNOWN_DESKTOP_TOKENS.has(trimmed.toLowerCase())) return true;
  const wsParts = trimmed.split(/\s+/).filter(Boolean);
  return wsParts.length > 0 && wsParts.every((p) => KNOWN_ICON_PILLS.has(p));
}

export function stripDesktopLabels(name) {
  let raw = String(name ?? '').trim();

  // Strip trailing Color Pill COLR font glyphs (e.g. `Model \uF8F0 \uF8F3`)
  while (BADGE_GLYPH_STRIP_RE.test(raw)) {
    raw = raw.replace(BADGE_GLYPH_STRIP_RE, '').trim();
  }

  // Strip trailing `[Free] [Vision] [Thinking]` or `[FREE · thinking · ...]` bracket labels if present
  while (true) {
    const bracketMatch = raw.match(/^(.*?)\s+\[([^\]]+)\]\s*$/);
    if (!bracketMatch) break;
    const parts = bracketMatch[2]
      .split(/[·|,]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (parts.length > 0 && parts.every((p) => KNOWN_DESKTOP_TOKENS.has(p))) {
      raw = bracketMatch[1].trim();
      continue;
    }
    break;
  }

  // Strip trailing `· Free · Vision · Thinking` or legacy `· 🆓 👁️` segments
  const dotParts = raw.split(/\s+·\s+/);
  while (dotParts.length > 1 && isLabelSegment(dotParts[dotParts.length - 1])) {
    dotParts.pop();
  }
  raw = dotParts.join(' · ').trim();

  return raw;
}

export function formatDesktopModelName(name, meta = {}, styleOrEnabled = true) {
  const baseName = stripDesktopLabels(name);
  if (!baseName) return baseName;
  const style = normalizeDesktopLabelStyle(styleOrEnabled);
  if (style === 'none') return baseName;
  const tokens = buildDesktopLabelTokens(meta);
  if (tokens.length === 0) return baseName;
  if (style === 'pills' || style === 'clean') {
    const cleanLabels = tokens.map((t) => CLEAN_TAG_LABELS[t] ?? t);
    return `${baseName} · ${cleanLabels.join(' · ')}`;
  }
  if (style === 'icons') {
    const icons = tokens.map((t) => ICON_PILL_TOKENS[t]).filter(Boolean);
    if (icons.length === 0) return baseName;
    return `${baseName} · ${icons.join(' ')}`;
  }
  return `${baseName} [${tokens.join(' · ')}]`;
}

export function detectHostDefaultTier(baseURL) {
  if (!baseURL) return null;
  try {
    const host = new URL(baseURL).hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '0.0.0.0' ||
      host.endsWith('.local')
    ) {
      return { pricingTier: 'free', priceSummary: 'Free (Local)' };
    }
    if (host === 'integrate.api.nvidia.com') {
      return { pricingTier: 'free', priceSummary: 'Free (NIM Tier)' };
    }
    if (
      host === 'api.openai.com' ||
      host === 'api.anthropic.com' ||
      host === 'api.deepseek.com' ||
      host === 'api.x.ai'
    ) {
      return { pricingTier: 'paid', priceSummary: 'Paid (API)' };
    }
  } catch {
    return null;
  }
  return null;
}

const BILLING_ERROR_PATTERN =
  /model_requires_purchase|configure.{0,20}bill|add.{0,20}bill|payment.{0,12}required|insufficient_quota|insufficient.{0,12}credit|insufficient.{0,12}balance|buy.{0,12}credit|make a purchase|upgrade.{0,15}plan|paid.{0,10}tier|requires.{0,15}plan|requires.{0,15}subscription|no.{0,10}credits|out.{0,10}of.{0,10}credits|\bbilling\b/i;

export function classifyBillingProbeResult(status, responseText, existingNatures = []) {
  const txt = String(responseText ?? '');
  const natures = Array.isArray(existingNatures) ? [...existingNatures] : [];

  if (/\/v1\/images\/generations|does not serve chat.*image/i.test(txt) && !natures.includes('image')) {
    natures.push('image');
  }
  if (/\/v1\/audio\/(speech|transcriptions)|does not serve chat.*audio/i.test(txt) && !natures.includes('audio')) {
    natures.push('audio');
  }
  if (/\/v1\/embeddings/i.test(txt) && !natures.includes('embedding')) {
    natures.push('embedding');
  }

  if (status === 200) {
    return { pricingTier: 'free', priceSummary: 'Free (verified)', natures, billingLocked: false };
  }

  if (status === 402 || (status >= 400 && status < 500 && BILLING_ERROR_PATTERN.test(txt))) {
    return {
      pricingTier: 'paid',
      priceSummary: 'Paid (billing required)',
      natures,
      billingLocked: true,
    };
  }

  return { pricingTier: null, priceSummary: '', natures, billingLocked: false };
}

/**
 * Detect whether a remote `/models` entry is free, paid, or unknown (no pricing info).
 */
export function detectPricingTier(item, baseURL = '') {
  const id = String(item?.id ?? item ?? '').toLowerCase();

  if (item && typeof item === 'object') {
    if (item.is_free === true || item.free === true) return 'free';
    const explicitTier = String(item.tier ?? item.pricing_tier ?? '').toLowerCase();
    if (explicitTier === 'free') return 'free';
    if (/:free\b/i.test(id) || /-free$/i.test(id) || /\/free$/i.test(id)) return 'free';

    if (item.is_free === false || item.free === false) return 'paid';
    if (explicitTier === 'paid' || explicitTier === 'pro') return 'paid';

    const nums = collectPricingNumbers(item);
    if (nums.length > 0) {
      return nums.some((n) => n > 0) ? 'paid' : 'free';
    }

    const hostFallback = detectHostDefaultTier(baseURL);
    return hostFallback ? hostFallback.pricingTier : 'unknown';
  }

  if (/:free\b/i.test(id) || /-free$/i.test(id) || /\/free$/i.test(id)) return 'free';
  const hostFallback = detectHostDefaultTier(baseURL);
  return hostFallback ? hostFallback.pricingTier : 'unknown';
}

/**
 * Detect model natures (thinking, vision, image, video, audio, embedding, code, text)
 * from explicit API capability fields and common model naming patterns.
 */
export function detectModelNatures(item) {
  const obj = item && typeof item === 'object' ? item : {};
  const id = String(obj.id ?? obj.modelID ?? item ?? '');
  const name = String(obj.name ?? '');
  const text = `${id} ${name}`.toLowerCase();

  const inputModalities = new Set(
    [
      ...(Array.isArray(obj.input_modalities) ? obj.input_modalities : []),
      ...(Array.isArray(obj.architecture?.input_modalities) ? obj.architecture.input_modalities : []),
      ...(Array.isArray(obj.input_types) ? obj.input_types : []),
      ...(Array.isArray(obj.capabilities?.input) ? obj.capabilities.input : []),
    ].map((s) => String(s).toLowerCase())
  );

  const outputModalities = new Set(
    [
      ...(Array.isArray(obj.output_modalities) ? obj.output_modalities : []),
      ...(Array.isArray(obj.architecture?.output_modalities) ? obj.architecture.output_modalities : []),
      ...(Array.isArray(obj.capabilities?.output) ? obj.capabilities.output : []),
    ].map((s) => String(s).toLowerCase())
  );

  const supportedParams = new Set(
    (Array.isArray(obj.supported_parameters) ? obj.supported_parameters : []).map((s) =>
      String(s).toLowerCase()
    )
  );

  const modelType = String(obj.type ?? obj.model_type ?? '').toLowerCase();
  const natures = [];

  const isEmbedding =
    obj.supports_embeddings === true ||
    modelType === 'embedding' ||
    /\b(embed|embedding|embedqa|bge-|nvclip)\b/i.test(text);
  if (isEmbedding) natures.push('embedding');

  const isVideo =
    obj.supports_video_input === true ||
    obj.video_config != null ||
    modelType === 'video' ||
    inputModalities.has('video') ||
    outputModalities.has('video') ||
    /(^|[-_/\s])(video|veo|sora|kling)([-_/\s:]|$)/i.test(text);
  if (isVideo) natures.push('video');

  const isImageGen =
    obj.supports_image_generation === true ||
    obj.emits_images === true ||
    modelType === 'image' ||
    Array.from(outputModalities).some((m) => m === 'image' || m.startsWith('image/')) ||
    /(^|[-_/\s])(image|imagen|dall-e|flux|midjourney|nano-banana)([-_/\s:]|$)/i.test(text);
  if (isImageGen) natures.push('image');

  const isAudio =
    obj.supports_audio_input === true ||
    modelType === 'audio' ||
    modelType === 'tts' ||
    modelType === 'transcription' ||
    inputModalities.has('audio') ||
    outputModalities.has('audio') ||
    /(^|[-_/\s])(tts|whisper|audio|speech|transcribe|voice)([-_/\s:]|$)/i.test(text);
  if (isAudio) natures.push('audio');

  const isVision =
    modelType === 'vlm' ||
    obj.supports_image_input === true ||
    Array.from(inputModalities).some((m) => m === 'image' || m.startsWith('image/'));
  if (isVision) natures.push('vision');

  const isThinking =
    obj.supports_thinking === true ||
    obj.supports_reasoning === true ||
    obj.capabilities?.reasoning?.supported === true ||
    Boolean(obj.compatibility?.reasoningField) ||
    obj.reasoning != null ||
    supportedParams.has('reasoning') ||
    supportedParams.has('include_reasoning') ||
    /(^|[-_/\s])(r1|qwq|o1|o3|o4|reason|reasoning|reason2|thinking|think)([-_/\s:]|$)/i.test(text);
  if (isThinking) natures.push('thinking');

  const isCode = /(^|[-_/\s])(codex|coder|coding|starcoder\d*|codellama)([-_/\s:]|$)/i.test(text);
  if (isCode) natures.push('code');

  if (natures.length === 0) {
    natures.push('text');
  }

  return natures;
}

export function extractContextWindow(item) {
  const candidates = [
    item?.context_length,
    item?.context_window,
    item?.context_window_tokens,
    item?.input_limit,
  ];
  for (const c of candidates) {
    const n = toFiniteNumber(c);
    if (n !== null && n > 0) return Math.floor(n);
  }
  return null;
}

export function extractMaxOutputTokens(item) {
  const candidates = [
    item?.maximum_output_tokens,
    item?.max_output_tokens,
    item?.output_limit,
  ];
  for (const c of candidates) {
    const n = toFiniteNumber(c);
    if (n !== null && n > 0) return Math.floor(n);
  }
  return null;
}

export function classifyRemoteModel(item, baseURL = '') {
  const hostFallback = detectHostDefaultTier(baseURL);

  if (typeof item === 'string') {
    const pricingTier = detectPricingTier(item, baseURL);
    return {
      id: item,
      ownedBy: '',
      contextWindow: null,
      maxOutputTokens: null,
      supportsTools: null,
      pricingTier,
      priceSummary: pricingTier === 'free' ? (hostFallback?.priceSummary || 'Free') : (hostFallback?.priceSummary || ''),
      natures: detectModelNatures(item),
    };
  }

  const id = String(item?.id ?? item?.name ?? '');
  const pricingTier = detectPricingTier(item, baseURL);
  const natures = detectModelNatures(item);
  const cost = extractCostValues(item, pricingTier);
  const supportedParams = Array.isArray(item?.supported_parameters)
    ? item.supported_parameters
    : [];
  const supportsTools =
    typeof item?.supports_tools === 'boolean'
      ? item.supports_tools
      : supportedParams.includes('tools')
        ? true
        : null;

  const formattedPrice = formatPriceSummary(item, pricingTier);
  const priceSummary =
    formattedPrice || (pricingTier !== 'unknown' && hostFallback ? hostFallback.priceSummary : '');

  return {
    id,
    ownedBy: item?.owned_by ? String(item.owned_by) : '',
    contextWindow: extractContextWindow(item),
    maxOutputTokens: extractMaxOutputTokens(item),
    supportsTools,
    pricingTier,
    priceSummary,
    costInput: cost ? cost.input : null,
    costOutput: cost ? cost.output : null,
    natures,
  };
}
