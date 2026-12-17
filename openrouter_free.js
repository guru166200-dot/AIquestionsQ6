'use strict';

const https = require('https');

/**
 * Curated fallback list of currently active OpenRouter free text/chat models
 * verified against https://openrouter.ai/api/v1/models (ordered by capability
 * & JSON structured output reliability, with OpenRouter's free router first).
 */
const DEFAULT_JSON_FREE_MODELS = [
  'openrouter/free',
  'google/gemma-4-31b-it:free',
  'google/gemma-4-26b-a4b-it:free',
  'z-ai/glm-5.3:free',
  'nvidia/nemotron-3.5-super-vl:free',
  'recursive/flint-v1.1:free',
  'liquid/lfm-3-1.7b:free'
];

const DEFAULT_ALL_FREE_MODELS = [
  ...DEFAULT_JSON_FREE_MODELS,
  'nvidia/nemotron-3-ultra-550b-a55b:free',
  'nvidia/nemotron-3.5-lightning:free',
  'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
  'scaledown/toolcall:free',
  'scaledown/toolcall-fast:free'
];

const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
let cachedCatalog = null;
let cachedAt = 0;

/**
 * Fetch the public OpenRouter models list using built-in https (no API key needed).
 */
function fetchOpenRouterCatalog(timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      {
        hostname: 'openrouter.ai',
        path: '/api/v1/models',
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': 'ExamVaultBot/1.0'
        },
        timeout: timeoutMs
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => { raw += chunk; });
        res.on('end', () => {
          if (res.statusCode !== 200) {
            return reject(new Error(`OpenRouter catalog HTTP ${res.statusCode}`));
          }
          try {
            const parsed = JSON.parse(raw);
            const list = Array.isArray(parsed && parsed.data) ? parsed.data : [];
            resolve(list);
          } catch (e) {
            reject(e);
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error('OpenRouter catalog request timed out'));
    });
  });
}

function isFreeTextModel(m) {
  if (!m || !m.id || m.id.startsWith('~')) return false;
  const isFreeSlug = m.id === 'openrouter/free' || m.id.endsWith(':free');
  if (!isFreeSlug) return false;

  // Exclude audio-only / image-only generators so chat completions never hit non-text models.
  const outModalities = m.architecture && Array.isArray(m.architecture.output_modalities)
    ? m.architecture.output_modalities
    : ['text'];
  return outModalities.includes('text');
}

function prioritizeFreeModels(liveModels) {
  const rankMap = new Map(DEFAULT_ALL_FREE_MODELS.map((id, idx) => [id, idx]));
  return [...liveModels].sort((a, b) => {
    const ra = rankMap.has(a.id) ? rankMap.get(a.id) : 1000;
    const rb = rankMap.has(b.id) ? rankMap.get(b.id) : 1000;
    if (ra !== rb) return ra - rb;
    return (b.context_length || 0) - (a.context_length || 0);
  });
}

/**
 * Resolve available OpenRouter free text models dynamically (cached for 6h),
 * falling back cleanly to DEFAULT_* lists if the catalog cannot be reached.
 */
async function getOpenRouterFreeModels({ jsonOnly = false, forceRefresh = false } = {}) {
  const now = Date.now();
  if (!forceRefresh && cachedCatalog && (now - cachedAt) < CACHE_TTL_MS) {
    const filtered = jsonOnly ? cachedCatalog.filter((m) => m.supportsJson) : cachedCatalog;
    if (filtered.length > 0) return filtered.map((m) => m.id);
  }

  try {
    const rawModels = await fetchOpenRouterCatalog(5000);
    const liveFree = rawModels.filter(isFreeTextModel).map((m) => ({
      id: m.id,
      context_length: m.context_length || 0,
      supportsJson: Array.isArray(m.supported_parameters) && m.supported_parameters.includes('response_format')
    }));

    if (liveFree.length > 0) {
      cachedCatalog = prioritizeFreeModels(liveFree);
      cachedAt = now;
      const filtered = jsonOnly ? cachedCatalog.filter((m) => m.supportsJson) : cachedCatalog;
      if (filtered.length > 0) return filtered.map((m) => m.id);
      return cachedCatalog.map((m) => m.id);
    }
  } catch (e) {
    // Fall back to curated live defaults if network/DNS is temporarily unavailable.
  }

  return jsonOnly ? [...DEFAULT_JSON_FREE_MODELS] : [...DEFAULT_ALL_FREE_MODELS];
}

module.exports = {
  DEFAULT_JSON_FREE_MODELS,
  DEFAULT_ALL_FREE_MODELS,
  getOpenRouterFreeModels
};
