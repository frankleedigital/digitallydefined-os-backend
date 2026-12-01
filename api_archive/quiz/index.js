/**
 * Digital Superpower Quiz API Handler
 * Endpoint: /api?action=quiz  (routed by backend/api/index.js)
 *
 * Accepts:  { action: 'quiz', answers: { q1: 'builder', ... }, name?, email? }
 * Returns:  { success: true, data: { superpowerName, superpowerDescription,
 *             recommendedPathways, confidenceScore, persona,
 *             strengths, blindspots, businessModel,
 *             steps, estimatedTime, tools, nextAction } }
 *
 * This handler now delegates to src/agents/quiz.js (processQuiz) via an
 * adapter layer that preserves the legacy response schema so existing
 * consumers (dashboard, external API clients) keep working unchanged.
 */
import { processQuiz } from '../../src/agents/quiz.js';

const ALLOWED_ORIGINS = new Set([
  'https://dashboard.digitallydefined.agency',
  'https://digitallydefined.online',
  'https://www.digitallydefined.online',
  'http://localhost:3000',
  'http://localhost:5173',
  'http://localhost:4173',
]);

/**
 * Adapter: normalize processQuiz output into the legacy digitalSuperpowerAgent
 * response schema. processQuiz already returns most legacy fields; this fills
 * in the few shape differences:
 *   - legacy exposed `steps` (top-level); processQuiz exposes `roadmapSteps`.
 *   - legacy exposed a nested `roadmap` object for consumers that expect it.
 *   - `steps` is aliased to `roadmapSteps` for backward compatibility.
 */
function adaptQuizResult(result) {
  const steps = Array.isArray(result.roadmapSteps) ? result.roadmapSteps : [];
  const estimatedTime = result.estimatedTime || '30-60 days';
  const tools = Array.isArray(result.tools) ? result.tools : [];
  const aiTools = Array.isArray(result.aiTools) ? result.aiTools : [];
  const nextAction = result.nextAction || 'Map your expertise to a teachable framework';

  return {
    ...result,
    // Legacy top-level fields preserved.
    steps,
    estimatedTime,
    tools,
    nextAction,
    // Nested roadmap object for consumers expecting result.roadmap.* (e.g. IntelligencePage).
    roadmap: {
      steps,
      estimatedTime,
      tools,
      aiTools,
      nextAction,
    },
  };
}

export default async function handler(req, res) {
  // -- CORS --
  const origin = req.headers && req.headers.origin;
  const corsOrigin = origin && ALLOWED_ORIGINS.has(origin) ? origin : 'https://dashboard.digitallydefined.agency';
  res.setHeader('Access-Control-Allow-Origin', corsOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-api-key, Authorization');
  res.setHeader('Vary', 'Origin');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method not allowed' });
  }

  // -- Body parsing --
  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { return res.status(400).json({ success: false, error: 'Invalid JSON' }); }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return res.status(400).json({ success: false, error: 'Body must be a JSON object' });
  }

  // -- Extract answers (support both body.answers and direct body) --
  const answers = body.answers || body;

  // Coerce answer values to strings for schema safety (legacy accepted any).
  const safeAnswers = {};
  if (answers && typeof answers === 'object' && !Array.isArray(answers)) {
    for (const [k, v] of Object.entries(answers)) {
      safeAnswers[k] = v == null ? '' : String(v);
    }
  }

  const legacyAnsweredKeys = Object.keys(safeAnswers).filter(k => safeAnswers[k]);

  if (legacyAnsweredKeys.length === 0 && !body.persona && !body.superpower) {
    return res.status(400).json({
      success: false,
      error: 'Missing quiz answers. Expected { q1: "builder", q2: "creator", ... }',
    });
  }

  try {
    const result = await processQuiz({
      answers: safeAnswers,
      persona: body.persona,
      superpower: body.superpower,
      mode: 'freeMode',
    });

    const data = adaptQuizResult(result);
    if (body.name) data.name = body.name;
    if (body.email) data.email = body.email;

    return res.status(200).json({
      success: true,
      agent: 'digital-superpower-quiz',
      data,
    });
  } catch (err) {
    console.error('[quiz] Agent error:', err);
    return res.status(500).json({
      success: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
