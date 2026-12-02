// src/routes/automations.js
// ============================================================================
// Live automation status, history, and manual trigger handlers for
// digitallydefined-dashboard (AutomationsPage.jsx & DashboardPage.jsx).
//
// Reads/writes `automation_status` and `automation_execution` in Supabase
// (via kbSupabase, which degrades gracefully when unconfigured) and dispatches
// real free-tier workflows on demand.
// ============================================================================

import { kbRead, kbUpsert, isKbConfigured } from '../services/kb/kbSupabase.js';
import { evidence } from '../services/kb/evidence.js';
import logger from '../utils/logger.js';

const WORKER_CATALOG = [
  {
    id: 'make-publisher',
    name: 'Make.com Social Publisher',
    kind: 'make-webhook',
    schedule: 'Daily 8:00 AM EST',
    description: 'Auto-publishes roadmap content to Meta, IG, Threads, and Pinterest.',
  },
  {
    id: 'post-publisher',
    name: 'Supabase Post Publisher',
    kind: 'supabase-edge',
    schedule: 'On-demand',
    description: 'Queues and generates content blocks for social channels.',
  },
  {
    id: 'brevo-sync',
    name: 'Brevo Email Sync',
    kind: 'brevo-api',
    schedule: 'Real-time',
    description: 'Syncs new quiz leads into Brevo email lists automatically.',
  },
  {
    id: 'notion-architect',
    name: 'Notion OS Architect',
    kind: 'antigravity-mcp',
    schedule: 'On-demand + Phase 21',
    description: 'Writes leads, metrics, and content blocks to 8 Notion databases.',
  },
  {
    id: 'analytics-loop',
    name: 'Analytics & Optimization Loop',
    kind: 'supabase-edge',
    schedule: 'Daily 6:00 AM EST',
    description: 'Pulls GA4 + Gumroad data, refreshes KB signals, and updates health.',
  },
];

function isWorkerConfigured(workerId) {
  switch (workerId) {
    case 'make-publisher':
      return Boolean(process.env.MAKE_WEBHOOK_URL);
    case 'post-publisher':
      return Boolean(
        process.env.SUPABASE_URL &&
          (process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY)
      );
    case 'brevo-sync':
      return Boolean(process.env.BREVO_API_KEY);
    case 'notion-architect':
      return Boolean(process.env.NOTION_API_KEY);
    case 'analytics-loop':
      return Boolean(
        process.env.SUPABASE_URL &&
          (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY)
      );
    default:
      return false;
  }
}

/**
 * Return live worker statuses for AutomationsPage.jsx (`automation.status`).
 */
export async function getAutomationStatus() {
  const rows = isKbConfigured() ? await kbRead('automation_status') : [];
  const byId = new Map((rows || []).map((r) => [r.id || r.worker_id, r]));

  const workers = WORKER_CATALOG.map((meta) => {
    const row = byId.get(meta.id);
    const configured = isWorkerConfigured(meta.id);
    const health = row?.health || (configured ? 'ready' : 'unconfigured');
    const isActive =
      health === 'healthy' || (health !== 'failing' && configured);

    return {
      id: meta.id,
      name: meta.name,
      kind: row?.kind || meta.kind,
      schedule: row?.schedule || meta.schedule,
      description: meta.description,
      configured,
      health,
      lastStatus: row?.last_status || (configured ? 'ready' : 'never'),
      lastRunAt: row?.last_run_at || null,
      active: isActive,
    };
  });

  const activeWorkers = workers.filter((w) => w.active).map((w) => w.id);
  const activeJobs = workers
    .filter((w) => w.active)
    .map((w) => ({
      id: w.id,
      name: w.name,
      status: w.lastStatus,
      health: w.health,
      lastRunAt: w.lastRunAt,
    }));

  return {
    success: true,
    status: 'success',
    activeWorkers,
    activeJobs,
    workers,
    timestamp: new Date().toISOString(),
  };
}

/**
 * Return automation list + recent execution log (`automation.list`).
 */
export async function listAutomationsAndJobs() {
  const [statusRows, execRows] = isKbConfigured()
    ? await Promise.all([
        kbRead('automation_status'),
        kbRead('automation_execution', 'order=started_at.desc&limit=20'),
      ])
    : [[], []];

  const statusById = new Map((statusRows || []).map((r) => [r.id || r.worker_id, r]));
  const metaById = new Map(WORKER_CATALOG.map((w) => [w.id, w]));

  const automations = WORKER_CATALOG.map((meta) => {
    const row = statusById.get(meta.id);
    const configured = isWorkerConfigured(meta.id);
    const active = row
      ? row.health !== 'failing' && (row.health === 'healthy' || configured)
      : configured;
    return {
      id: meta.id,
      name: meta.name,
      status: active ? 'active' : 'idle',
      health: row?.health || (configured ? 'ready' : 'unconfigured'),
      schedule: row?.schedule || meta.schedule,
      lastRunAt: row?.last_run_at || null,
    };
  });

  const jobs = (execRows || []).map((e) => {
    const meta = metaById.get(e.worker_id);
    return {
      id: e.worker_id || e.run_id,
      runId: e.run_id,
      name: meta?.name || e.worker_id,
      description: e.error
        ? `Failed: ${e.error}`
        : `${meta?.kind || e.kind || 'automation'} (${e.schedule || 'on-demand'})`,
      status: e.status === 'success' ? 'success' : 'failed',
      timestamp: e.finished_at || e.started_at || e.created_at,
    };
  });

  return {
    success: true,
    status: 'success',
    automations,
    jobs,
  };
}

async function recordExecution(workerId, ok, summary = {}, errorMsg = null, durationMs = 0) {
  if (!isKbConfigured()) return;
  const nowIso = new Date().toISOString();
  const meta = WORKER_CATALOG.find((w) => w.id === workerId);
  const runId = `run:${workerId}:${nowIso}`;
  const statusStr = ok ? 'success' : 'failed';

  await Promise.all([
    kbUpsert(
      'automation_status',
      {
        id: workerId,
        worker_id: workerId,
        kind: meta?.kind || 'on-demand',
        schedule: meta?.schedule || 'on-demand',
        owner: 'dashboard',
        last_run_at: nowIso,
        last_status: statusStr,
        health: ok ? 'healthy' : 'failing',
        evidence: [evidence('automation_status', workerId, `manual trigger ${statusStr}`)],
        updated_at: nowIso,
      },
      'id'
    ),
    kbUpsert(
      'automation_execution',
      {
        run_id: runId,
        worker_id: workerId,
        kind: meta?.kind || 'on-demand',
        schedule: meta?.schedule || 'on-demand',
        started_at: nowIso,
        finished_at: nowIso,
        duration_ms: durationMs,
        status: statusStr,
        output_summary: summary,
        error: errorMsg,
        retry_count: 0,
        evidence: [evidence('automation_execution', runId, `manual trigger ${statusStr}`)],
      },
      'run_id'
    ),
  ]);
}

/**
 * Trigger a specific worker on demand (`automation.trigger` / `automation.run`).
 */
export async function triggerAutomation(workerId) {
  const id = String(workerId || '').trim();
  if (!id) {
    return { success: false, status: 'error', error: 'Worker id is required' };
  }

  const start = Date.now();
  try {
    let result = null;

    if (id === 'make-publisher') {
      if (!process.env.MAKE_WEBHOOK_URL) {
        throw new Error('MAKE_WEBHOOK_URL is not configured in backend env');
      }
      const { runAutoPost } = await import('../services/socialContentEngine.js');
      result = await runAutoPost();
    } else if (id === 'post-publisher') {
      const { generateSocialPost } = await import('../services/socialContentEngine.js');
      result = await generateSocialPost({ platform: 'facebook', topic: 'faceless digital real estate' });
    } else if (id === 'brevo-sync') {
      const key = process.env.BREVO_API_KEY;
      if (!key) throw new Error('BREVO_API_KEY is not configured');
      const res = await fetch('https://api.brevo.com/v3/account', {
        headers: { 'api-key': key, Accept: 'application/json' },
      });
      if (!res.ok) {
        const txt = await res.text().catch(() => '');
        throw new Error(`Brevo API ${res.status}: ${txt.slice(0, 160)}`);
      }
      const acct = await res.json();
      result = { connected: true, email: acct.email || null, plan: acct.plan?.[0]?.type || 'free' };
    } else if (id === 'notion-architect') {
      if (!process.env.NOTION_API_KEY) throw new Error('NOTION_API_KEY is not configured');
      const { collectNotionInventory } = await import('../services/kb/collectors/notionInventory.js');
      result = await collectNotionInventory();
    } else if (id === 'analytics-loop') {
      const { runCollectors } = await import('../services/kb/collectors/index.js');
      result = await runCollectors({
        only: ['ga4-signals', 'quiz-leads', 'product-sales', 'automation-status'],
      });
    } else {
      throw new Error(`Unknown automation worker: ${id}`);
    }

    const durationMs = Date.now() - start;
    await recordExecution(id, true, result || {}, null, durationMs);
    logger.info('Automation triggered', { workerId: id, durationMs });

    return {
      success: true,
      status: 'success',
      id,
      durationMs,
      result,
    };
  } catch (err) {
    const durationMs = Date.now() - start;
    await recordExecution(id, false, {}, err.message, durationMs).catch(() => {});
    logger.warn('Automation trigger failed', { workerId: id, error: err.message });
    return {
      success: false,
      status: 'error',
      id,
      durationMs,
      error: err.message,
    };
  }
}

export default {
  getAutomationStatus,
  listAutomationsAndJobs,
  triggerAutomation,
};
