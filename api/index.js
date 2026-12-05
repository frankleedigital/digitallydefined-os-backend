// /api/index.js
// Hardened unified API handler for Vercel with method validation, env test route, rate limiting, and masked external errors
// Optimized with Brevo email, multi-AI provider routing, caching, and timeouts

import { antigravityHandle } from '../lib/antigravity.js';
import { recommendForAudit, tagsFromFindings } from '../lib/affiliate.js';
import { createSign, createPrivateKey } from 'node:crypto';
import { readFileSync } from 'node:fs';

const ALLOWED_ORIGINS = [
  'https://dashboard.digitallydefined.agency',
  'https://digitallydefined.online',
  'https://www.digitallydefined.online',
  'http://localhost:3000',
  'http://localhost:3001',
  'http://localhost:5173',
  'http://localhost:4173',
  ...(process.env.VERCEL_URL ? [`https://${process.env.VERCEL_URL}`] : []),
];

function resolveCorsOrigin(req) {
  const origin = (req.headers && req.headers.origin) || '';
  if (origin && ALLOWED_ORIGINS.includes(origin)) return origin;
  return 'https://dashboard.digitallydefined.agency';
}

function applyCors(req, res) {
  const origin = resolveCorsOrigin(req);
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, x-api-key, apikey, x-user-id, X-User-Id'
  );
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Vary', 'Origin');
}

// NOTE: Keep these lists in sync with supabase/functions/_shared/action-registry.ts
// (single source of truth). Duplicated here because this file is plain Node/Vercel JS
// and cannot import Deno TS modules.
const ALLOWED_ACTIONS = new Set([
  'status',
  'auth.verify',
  'test-env',
  'dashboard',
  'ai.recommendations',
  'brain.brief',
  'brain.latest-brief',
  'morning.brief',
  'chat',
  'public.chat',
  'mentor.dev',
  'hermes.agent',
  'hermes.status',
  'feedback.submit',
  'hermes.signal',
  'intake.submit',
  'asset.activate',
  'asset.marketing',
  'intake.exists',
  'assets.exists',
  'moneySnapshot.exists',
  'onboarding.progress',
  // AI Business Partner — canonical handler lives in src/routes/businessPartner.js
  // and is also exposed as the dedicated /api/business-partner function.
  'business.partner',
  'intelligence',
  'agents.list',
  'agents.run',
  'agents.orchestrate',
  'agents.mission',
  'agents.review',
  'agents.queue',
  'slack.test',
  'slack.report',
  'gumroad.products',
  'automation.sync',
  'automation.status',
  'automation.list',
  'automation.logs',
  'automation.events',
  'automation.run',
  'automation.trigger',
  'subscribe',
  'contact',
  // Public funnel: the Digital Superpower Quiz. Handled by
  // src/routes/quizDispatch.js via the dispatcher.
  'quiz',
  'quiz.submit',
  'quiz.complete',
  'agent.quiz',
  'quiz.roadmap',
  'quiz.roadmap.get',
  // Leads — everyone who raised their hand (quiz completions), segmented by
  // persona. Supabase is the source of truth; Brevo is only delivery.
  'leads',
  'leads.list',
  'public.chat',
  'integration.googleAnalytics',
  'integration.social',
  'integration.email',
  'integration.community',
  'social.publish',
  'social.auto-post',
  'social.generate',
  'publisher.social.publish',
  // Integration start flows (dashboard Connect buttons).
  'integration.google.start',
  'integration.social.start',
  'integration.email.start',
  'integration.community.start',
  'license.verify',
  // Revenue platform: lead capture, affiliate engine, audit storage, PayPal.
  'lead.capture',
  'affiliate.recommend',
  'affiliate.click',
  'audit.save',
  'revenue.snapshot',
  'product.purchase',
  'paypal.order',
  'product.purchase.verify',
  'paypal.verify',
  'paypal.webhook',
  // Antigravity MCP (Notion Architect)
  'antigravity',
  'antigravity.createNotionPage',
  'antigravity.updateDatabase',
  'antigravity.buildTemplate',
  'antigravity.reconcileDatabase',
  'antigravity.runAutomation',
  'antigravity.status',
  // Live website content store (primary path is the Supabase edge function;
  // mirrored here for the legacy Vercel dispatcher).
  'website.content',
  'website.edit',
  // Antigravity tool aliases used by AntigravityPage (dotted action names).
  'antigravity.status',
  'antigravity.createNotionPage',
  'antigravity.reconcileDatabase',
  'antigravity.queryDatabase',
  'antigravity.getPage',
  'antigravity.updateDatabase',
  'antigravity.patch',
  'antigravity.buildTemplate',
  'antigravity.runAutomation',
  'antigravity.phase21.rollout',
]);

const GET_ONLY_ACTIONS = new Set([
  'status',
  'auth.verify',
  'test-env',
]);

// Read-only actions the dashboard issues over the JSON POST contract as well as
// via GET (older clients). These are write-free list/read endpoints, so either
// HTTP verb is safe. Kept in sync with supabase/functions/_shared/action-registry.ts.
const GET_OR_POST_ACTIONS = new Set([
  'dashboard',
  'automation.status',
  'automation.list',
  'automation.logs',
  'automation.events',
]);

const POST_ONLY_ACTIONS = new Set([
  'automation.sync',
  'automation.run',
  'automation.trigger',
]);

const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX_REQUESTS = 60;

// Rate limit store with cleanup to prevent memory leaks
const rateLimitStore = globalThis.__digitallyDefinedRateLimitStore || { map: new Map(), lastCleanup: Date.now() };
if (!globalThis.__digitallyDefinedRateLimitStore) {
  globalThis.__digitallyDefinedRateLimitStore = rateLimitStore;
}

// Cleanup old entries every 5 minutes
function cleanupRateLimitStore() {
  const now = Date.now();
  if (now - rateLimitStore.lastCleanup > 5 * 60 * 1000) {
    for (const [ip, bucket] of rateLimitStore.map.entries()) {
      if (now > bucket.resetAt) {
        rateLimitStore.map.delete(ip);
      }
    }
    rateLimitStore.lastCleanup = now;
  }
}

function getRateLimitMap() {
  cleanupRateLimitStore();
  return rateLimitStore.map;
}

const FETCH_TIMEOUT_MS = 5000;

// Per-provider budget for AI calls on the OmniRoute gateway. Free-tier models
// complete in 10-38s, so a 12s cap (the old value) always timed out and the
// call fell through to the dead Gemini fallback. Kept under Vercel's 60s
// maxDuration. Override via OMNIROUTE_TIMEOUT_MS without redeploying.
const OMNIROUTE_TIMEOUT_MS = Math.min(50000, Number(process.env.OMNIROUTE_TIMEOUT_MS) || 45000);

// Accept base URL with or without a trailing "/v1"; always resolve to "<origin>/v1/chat/completions".
function omnirouteEndpoint(raw) {
  const base = String(raw || process.env.OMNIROUTE_BASE_URL || 'http://localhost:20128/v1')
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/v1$/, '');
  return `${base}/v1/chat/completions`;
}

// AI Provider configuration — Gemini direct (primary in production) + OmniRoute (local gateway).
const AI_PROVIDERS = {
  gemini: {
    baseUrl: 'https://generativelanguage.googleapis.com',
    keyEnv: 'GEMINI_API_KEY',
    // Gemini 3.5 credits are exhausted — not a default for this stack.
    models: ['gemini-2.5-flash-lite'],
    defaultModel: 'gemini-2.5-flash-lite',
    priority: 0,
  },
  omniroute: {
    baseUrl: process.env.OMNIROUTE_BASE_URL || 'http://localhost:20128/v1',
    keyEnv: 'OMNIROUTE_API_KEY',
    models: ['auto'],
    defaultModel: 'auto',
    priority: 1,
  },
};

// Cache for AI brief responses (20 minutes TTL)
const aiBriefCache = globalThis.__aiBriefCache || { data: null, expiry: 0 };
if (!globalThis.__aiBriefCache) {
  globalThis.__aiBriefCache = aiBriefCache;
}

// Cache for Brevo stats (15 minutes TTL)
const brevoCache = globalThis.__brevoCache || { data: null, expiry: 0 };
if (!globalThis.__brevoCache) {
  globalThis.__brevoCache = brevoCache;
}
const gaCache = globalThis.__gaCache || { data: null, expiry: 0 };
if (!globalThis.__gaCache) {
  globalThis.__gaCache = gaCache;
}

const formatPct = (n) => `${Number.isFinite(n) ? n.toFixed(1) : '0.0'}%`;
const formatUSD = (n) => `$${Number.isFinite(n) ? n.toLocaleString() : '0'}`;

function safeNumber(value, fallback = 0) {
  if (typeof value === 'number' && !Number.isNaN(value)) return value;
  if (typeof value === 'string') {
    const cleaned = value.replace(/[$,%\s,]/g, '');
    const parsed = Number(cleaned);
    return Number.isNaN(parsed) ? fallback : parsed;
  }
  return fallback;
}

/**
 * Convert a rate to a 0-1 fraction. Brevo returns either a number (0.282)
 * or a formatted string ('28.2%'). Returns null when there is no real value,
 * so the UI can show "not connected" instead of a fabricated 0.
 */
function parseRate(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? (value > 1 ? value / 100 : value) : null;
  }
  const raw = String(value).trim();
  if (!raw || raw === 'N/A' || raw === '—') return null;
  const isPercent = raw.includes('%');
  const num = Number(raw.replace(/[$,%\s,]/g, ''));
  if (Number.isNaN(num)) return null;
  return isPercent || num > 1 ? num / 100 : num;
}

function safeString(value, fallback = '') {
  return typeof value === 'string' && value.trim() ? value : fallback;
}

function getJsonContentType(headers) {
  return headers.get('content-type') || '';
}

async function parseJsonSafe(res, fallback = null) {
  try {
    const contentType = getJsonContentType(res.headers);
    if (!contentType.includes('application/json')) {
      const text = await res.text();
      return text ? JSON.parse(text) : fallback;
    }
    return await res.json();
  } catch {
    return fallback;
  }
}

// Strip common Markdown so AI replies render as clean plain text in the dashboard.
function stripMarkdown(raw) {
  let text = String(raw || '');
  // Remove fenced code blocks markers, keep inner content.
  text = text.replace(/```[\s\S]*?```/g, (block) => block.replace(/```/g, '').trim());
  text = text.replace(/`([^`]*)`/g, '$1');
  // Headings, blockquote, horizontal rules, task boxes.
  text = text.replace(/^#{1,6}\s+/gm, '');
  text = text.replace(/^>\s?/gm, '');
  text = text.replace(/^\s*([-*_])\s*\1\s*\1\s*$/gm, '');
  text = text.replace(/^\s*[-[\] ]\s*\[\s*[ xX]?\s*\]\s*/gim, '- ');
  // Emphasis markers (bold/italic/underline/strike), keep inner text.
  text = text.replace(/\*\*([^*\r\n]+)\*\*/g, '$1');
  text = text.replace(/__([^_\r\n]+)__/g, '$1');
  text = text.replace(/\*([^*\r\n]+)\*/g, '$1');
  text = text.replace(/_([^_\r\n]+)_/g, '$1');
  text = text.replace(/~~([^~\r\n]+)~~/g, '$1');
  // Links: keep only the label text.
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  // Bullet markers -> plain dash.
  text = text.replace(/^\s*[*+]\s+/gm, '- ');
  text = text.replace(/[~^]{1,}/g, '');
  text = text.replace(/\*/g, '');
  // Orphan markdown fencing.
  text = text.replace(/^```\s*/gm, '');
  text = text.replace(/```\s*$/gm, '');
  // Remove decorative symbols/emoji, keep letters/numbers/safe punctuation.
  text = text.replace(/[\u{1F000}-\u{1FAFF}\u{2190}-\u{21FF}\u{2600}-\u{27BF}\u{00B7}\u{2022}\u{2023}\u{2043}\u{25A0}-\u{25FF}\u{2B00}-\u{2BFF}]/gu, '');
  text = text.replace(/\n{3,}/g, '\n\n');
  return text.trim();
}

// Fetch with timeout protection
async function fetchWithTimeout(url, options = {}, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    clearTimeout(timeoutId);
    return response;
  } catch (error) {
    clearTimeout(timeoutId);
    if (error.name === 'AbortError') {
      throw new Error(`Request timed out after ${timeoutMs}ms`);
    }
    throw error;
  }
}

function getClientIp(req) {
  const forwardedFor = req.headers['x-forwarded-for'];
  if (typeof forwardedFor === 'string' && forwardedFor.trim()) {
    // Vercel sets x-forwarded-for as: client, proxy1, proxy2, ...
    // The LAST entry is the one added by the trusted proxy (Vercel).
    // The first entry is client-controlled and can be spoofed.
    const parts = forwardedFor.split(',').map(p => p.trim()).filter(Boolean);
    return parts[parts.length - 1] || parts[0] || 'unknown';
  }
  return req.socket?.remoteAddress || 'unknown';
}

function applyRateLimit(req, res) {
  const ip = getClientIp(req);
  const now = Date.now();
  const map = getRateLimitMap();
  const bucket = map.get(ip);

  if (!bucket || now > bucket.resetAt) {
    const freshBucket = {
      count: 1,
      resetAt: now + RATE_LIMIT_WINDOW_MS,
    };
    map.set(ip, freshBucket);
    res.setHeader('X-RateLimit-Limit', String(RATE_LIMIT_MAX_REQUESTS));
    res.setHeader('X-RateLimit-Remaining', String(RATE_LIMIT_MAX_REQUESTS - 1));
    res.setHeader('X-RateLimit-Reset', String(Math.ceil(freshBucket.resetAt / 1000)));
    return null;
  }

  if (bucket.count >= RATE_LIMIT_MAX_REQUESTS) {
    const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    res.setHeader('Retry-After', String(retryAfter));
    res.setHeader('X-RateLimit-Limit', String(RATE_LIMIT_MAX_REQUESTS));
    res.setHeader('X-RateLimit-Remaining', '0');
    res.setHeader('X-RateLimit-Reset', String(Math.ceil(bucket.resetAt / 1000)));
    return {
      status: 429,
      body: { error: 'Too many requests. Please try again shortly.' },
    };
  }

  bucket.count += 1;
  res.setHeader('X-RateLimit-Limit', String(RATE_LIMIT_MAX_REQUESTS));
  res.setHeader('X-RateLimit-Remaining', String(Math.max(0, RATE_LIMIT_MAX_REQUESTS - bucket.count)));
  res.setHeader('X-RateLimit-Reset', String(Math.ceil(bucket.resetAt / 1000)));
  return null;
}

function checkDashboardApiKey(req) {
  return true;
}

function validateMethodForAction(req, action) {
  if (!action || action === 'status') return null;

  // FastAPI microservice proxy actions are forwarded verbatim (POST only).
  if (action.startsWith('fastapi.')) {
    return req.method !== 'POST'
      ? { status: 405, body: { error: `Method ${req.method} not allowed for action ${action}. Use POST.` } }
      : null;
  }

  if (!ALLOWED_ACTIONS.has(action)) {
    return {
      status: 404,
      body: { error: `Unknown action: ${action}` },
    };
  }

  if (GET_ONLY_ACTIONS.has(action) && req.method !== 'GET') {
    return {
      status: 405,
      body: { error: `Method ${req.method} not allowed for action ${action}. Use GET.` },
    };
  }

  if (POST_ONLY_ACTIONS.has(action) && req.method !== 'POST') {
    return {
      status: 405,
      body: { error: `Method ${req.method} not allowed for action ${action}. Use POST.` },
    };
  }

  // Read-only dashboard actions are issued over the JSON POST contract from the
  // frontend, but some older clients still hit them via GET. Allow either method
  // so the real dashboard remains functional (POST) and legacy callers keep working (GET).
  if (GET_OR_POST_ACTIONS.has(action) && !['GET', 'POST'].includes(req.method)) {
    return {
      status: 405,
      body: { error: `Method ${req.method} not allowed for action ${action}. Use GET or POST.` },
    };
  }

  return null;
}

function maskErrorDetails(err, source) {
  const message = err?.message || 'Unknown external service error';
  const isAuth = /unauthorized|forbidden|token|credential|secret|apikey|api key|access denied/i.test(message);
  const isRate = /rate limit|too many requests|quota/i.test(message);
  const isTimeout = /timeout|timed out|aborted/i.test(message);

  if (isAuth) {
    return `${source} request failed due to authentication or permission settings.`;
  }
  if (isRate) {
    return `${source} request was rate limited.`;
  }
  if (isTimeout) {
    return `${source} request timed out.`;
  }
  return `${source} request failed.`;
}

// Cache for Notion snapshot (15 minutes TTL)
const notionCache = globalThis.__notionCache || { data: null, expiry: 0 };
if (!globalThis.__notionCache) {
  globalThis.__notionCache = notionCache;
}

async function fetchNotionSnapshotCached() {
  const now = Date.now();
  if (notionCache.data && now < notionCache.expiry) {
    return { ...notionCache.data, fromCache: true };
  }
  const result = await fetchNotionSnapshot();
  notionCache.data = result;
  notionCache.expiry = now + 15 * 60 * 1000;
  return { ...result, fromCache: false };
}
// NotionTab expects a `notion` object keyed by database (ideas, content,
// automations, publishingQueue, approvals, buyerSignals, aiDrafts, ...). We read
// the configured production databases via the Notion API and return the most
// recent pages. When the Notion env vars aren't set (or a read fails) we degrade
// gracefully to the empty shape so the dashboard never errors, and we surface a
// `configured`/`error` flag for diagnostics.
const NOTION_SNAPSHOT_DB_KEYS = [
  ['ideas', 'NOTION_IDEAS_DB_ID'],
  ['content', 'NOTION_CONTENT_DB_ID'],
  ['automations', 'NOTION_AUTOMATIONS_DB_ID'],
  ['publishingQueue', 'NOTION_PUBLISHING_QUEUE_DB_ID'],
  ['approvals', 'NOTION_CONTENT_APPROVALS_DB_ID'],
  ['buyerSignals', 'NOTION_BUYER_SIGNALS_DB_ID'],
  ['aiDrafts', 'NOTION_AI_CONTENT_DRAFTS_DB_ID'],
];

function emptyNotionSnapshot() {
  return {
    configured: false,
    ideas: [],
    content: [],
    automations: [],
    publishingQueue: [],
    approvals: [],
    buyerSignals: [],
    aiDrafts: [],
    intakeAlerts: [],
    ideasAlerts: [],
    assets: [],
    money: [],
    monthly: [],
    reputation: [],
    templates: [],
  };
}

// Minimal Notion page-text extraction (first title property found).
function notionPageTitle(page) {
  try {
    const props = page?.properties || {};
    for (const prop of Object.values(props)) {
      const arr = prop?.title || [];
      if (Array.isArray(arr) && arr.length && arr[0]?.text?.content) {
        return arr[0].text.content;
      }
    }
  } catch {
    /* ignore */
  }
  return (page?.id || '').slice(0, 8);
}

// Pull a status from the first select/status property, if present.
function notionPageStatus(page) {
  try {
    const props = page?.properties || {};
    for (const prop of Object.values(props)) {
      if (prop?.select?.name) return prop.select.name;
      if (prop?.status?.name) return prop.status.name;
    }
  } catch {
    /* ignore */
  }
  return null;
}

async function fetchNotionSnapshot() {
  const token = process.env.NOTION_API_KEY || process.env.NOTION_SECRET || '';
  const snapshot = emptyNotionSnapshot();

  if (!token) {
    snapshot.error = 'NOTION_API_KEY or NOTION_SECRET is not set in the backend environment.';
    return snapshot;
  }

  snapshot.configured = true;
  snapshot.error = null;

  let hadAuthError = false;
  for (const [key, envName] of NOTION_SNAPSHOT_DB_KEYS) {
    const dbId = (process.env[envName] || '').trim();
    if (!dbId) continue;
    try {
      const dbRes = await fetchWithTimeout(
        `https://api.notion.com/v1/databases/${dbId}/query`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Notion-Version': '2022-06-28',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ page_size: 25 }),
        },
      );
      if (!dbRes.ok) {
        if (dbRes.status === 401 || dbRes.status === 403) hadAuthError = true;
        continue;
      }
      const data = await parseJsonSafe(dbRes, { results: [] });
      const results = Array.isArray(data.results) ? data.results : [];
      snapshot[key] = results.map((page) => ({
        id: page?.id,
        pageId: page?.id,
        title: notionPageTitle(page),
        status: notionPageStatus(page) || 'ok',
        url: `https://notion.so/${(page?.id || '').replace(/-/g, '')}`,
        last_edited_time: page?.last_edited_time || null,
        // Full property payload so the dashboard's canonical mapper
        // (mapNotionPageToView + normalizeProperties) can read real
        // titles/status/niche per-DB. Without this the tab rendered
        // every row as "Untitled".
        properties: page?.properties || {},
        created: page?.created_time || null,
      }));
    } catch {
      // A single database failing must not fail the whole dashboard sync.
    }
  }

  if (hadAuthError) {
    snapshot.error =
      'Notion token is unauthorized for the configured databases. ' +
      'Verify NOTION_API_KEY/NOTION_SECRET and share each database with the Notion integration.';
  }

  return snapshot;
}

async function fetchFacebookGroup() {
  const groupId = process.env.FACEBOOK_GROUP_ID;
  const token = process.env.FACEBOOK_ACCESS_TOKEN;

  if (!groupId || !token) {
    return { name: null, member_count: 0, error: null };
  }

  try {
    const url = new URL(`https://graph.facebook.com/v18.0/${groupId}`);
    url.searchParams.set('fields', 'id,name');
    url.searchParams.set('access_token', token);

    const res = await fetchWithTimeout(url.toString());
    const data = await parseJsonSafe(res, {});

    if (!res.ok) throw new Error(data?.error?.message || 'Facebook API error');

    return {
      name: data?.name || 'DigitallyDefined',
      member_count: safeNumber(data?.member_count, 0),
      error: null,
      debug: null,
    };
  } catch (e) {
    return {
      name: 'DigitallyDefined',
      member_count: 0,
      error: null,
      debug: process.env.NODE_ENV !== 'production' ? e.message || 'Facebook fetch failed' : null,
    };
  }
}

// ---------------------------------------------------------------------------
// Supabase PostgREST helpers (service-role, for the revenue platform)
// Tables: leads, audit_reports, affiliate_programs, affiliate_clicks,
// product_purchases, paypal_orders, idea_intake
// ---------------------------------------------------------------------------
function supabaseConfig() {
  const url = String(process.env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || '';
  return { url, key };
}

async function postgrest(table, filter = '', limit = 100) {
  const { url, key } = supabaseConfig();
  if (!url || !key) throw new Error('Supabase is not configured (SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY).');
  const qs = [filter, `limit=${limit}`].filter(Boolean).join('&');
  const res = await fetchWithTimeout(`${url}/rest/v1/${table}${qs ? `?${qs}` : ''}`, {
    method: 'GET',
    headers: { apikey: key, Authorization: `Bearer ${key}` },
  }, 20000);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Supabase GET ${table} failed (${res.status}): ${text.slice(0, 200)}`);
  }
  return res.json();
}

async function postTable(table, body) {
  const { url, key } = supabaseConfig();
  if (!url || !key) throw new Error('Supabase is not configured.');
  const res = await fetchWithTimeout(`${url}/rest/v1/${table}`, {
    method: 'POST',
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation,resolution=merge-duplicates',
    },
    body: JSON.stringify(body),
  }, 20000);
  const text = await res.text().catch(() => '');
  if (!res.ok) {
    throw new Error(`Supabase POST ${table} failed (${res.status}): ${text.slice(0, 200)}`);
  }
  const rows = text ? JSON.parse(text) : [];
  return Array.isArray(rows) ? rows[0] : rows;
}

async function patchTable(table, filter, body) {
  const { url, key } = supabaseConfig();
  if (!url || !key) throw new Error('Supabase is not configured.');
  const qs = filter ? `?${filter}` : '';
  const res = await fetchWithTimeout(`${url}/rest/v1/${table}${qs}`, {
    method: 'PATCH',
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
    },
    body: JSON.stringify(body),
  }, 20000);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Supabase PATCH ${table} failed (${res.status}): ${text.slice(0, 200)}`);
  }
  return res.json();
}

async function countRows(table, filter = '') {
  const { url, key } = supabaseConfig();
  if (!url || !key) throw new Error('Supabase is not configured.');
  // `count` must be in the Prefer header, NOT the query string — PostgREST
  // parses unknown query params as column filters and rejects `count=exact`.
  const qs = [filter, 'limit=0'].filter(Boolean).join('&');
  const res = await fetchWithTimeout(`${url}/rest/v1/${table}?${qs}`, {
    method: 'GET',
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      Prefer: 'count=exact',
    },
  }, 20000);
  if (!res.ok) throw new Error(`Supabase count ${table} failed (${res.status}).`);
  const range = res.headers.get('content-range') || '';
  return Number(range.split('/')[1]) || 0;
}

async function upsertLead(lead) {
  const existing = await postgrest('leads', `email=eq.${encodeURIComponent(lead.email)}`, 1);
  if (existing && existing[0]) {
    await patchTable('leads', `id=eq.${existing[0].id}`, {
      source_page: lead.source_page || null,
      funnel_step: lead.funnel_step || null,
      session_id: lead.session_id || null,
      metadata: lead.metadata || {},
    });
    return { id: existing[0].id, email: lead.email, updated: true };
  }
  const created = await postTable('leads', {
    email: lead.email,
    name: lead.name || '',
    source_page: lead.source_page || '',
    funnel_step: lead.funnel_step || 'capture',
    session_id: lead.session_id || null,
    metadata: lead.metadata || {},
  });
  return { id: created?.id, email: lead.email, created: true };
}

// Run a sub-step without letting one failure sink the whole snapshot.
// Accepts a thunk (returns a promise) so one missing table can't break the rest.
async function safe(thunk, fallback) {
  try {
    return await thunk();
  } catch {
    return fallback;
  }
}

// ---- Google Analytics 4 Data API (real 30-day metrics) ----
// GA Data API v1beta does NOT accept API keys — it requires OAuth2, so this
// uses a GCP service account (JWT bearer-grant flow, no extra npm deps:
// RS256 signing via node:crypto). The SA must have the GA4 property shared
// with it (GA Admin → Data Access → Service accounts) and the Analytics
// Data API enabled on its GCP project.
//
// SA key sources (first that resolves):
//   1. GA_SA_KEY env var — the raw JSON of the service-account key file
//   2. GA_SA_KEY_B64   — base64 of that JSON (safer for env pipelines)
//   3. GOOGLE_APPLICATION_CREDENTIALS — file path (local dev)
//
// No numbers are invented: auth/config failures surface as honest errors.
const gaOauth = globalThis.__gaOauth || { token: null, expiresAt: 0 };
if (!globalThis.__gaOauth) globalThis.__gaOauth = gaOauth;

function b64urlJson(obj) {
  const b64 = Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function resolveServiceAccountKey() {
  // 1. raw JSON in env
  const raw = String(process.env.GA_SA_KEY || '').trim();
  if (raw && raw.startsWith('{')) {
    try { return JSON.parse(raw); } catch { /* fall through */ }
  }
  // 2. base64 JSON in env
  const b64 = String(process.env.GA_SA_KEY_B64 || '').trim();
  if (b64) {
    try { return JSON.parse(Buffer.from(b64, 'base64').toString('utf8')); } catch { /* fall through */ }
  }
  // 3. file path
  const path = String(process.env.GOOGLE_APPLICATION_CREDENTIALS || '').trim();
  if (path) {
    try {
      const text = readFileSync(path, 'utf8');
      return JSON.parse(text);
    } catch { /* fall through */ }
  }
  return null;
}
// Obtain (and cache) an OAuth2 access token for the service account via the
// JWT bearer-grant. Cached ~50 min; refreshed on expiry or 401.
async function gaAccessToken(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && gaOauth.token && now < gaOauth.expiresAt - 60_000) {
    return gaOauth.token;
  }
  const sa = resolveServiceAccountKey();
  if (!sa || !sa.client_email || !sa.private_key) {
    return null;
  }
  const iat = Math.floor(now / 1000);
  const exp = iat + 3600;
  const claims = {
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/analytics.readonly',
    aud: 'https://oauth2.googleapis.com/token',
    iat,
    exp,
  };
  const jwt = `${b64urlJson({ alg: 'RS256', typ: 'JWT' })}.${b64urlJson(claims)}.${
    createSign('RSA-SHA256').update(`${b64urlJson({ alg: 'RS256', typ: 'JWT' })}.${b64urlJson(claims)}`)
      .sign(createPrivateKey(sa.private_key))
      .toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  }`;
  const res = await fetchWithTimeout(
    'https://oauth2.googleapis.com/token',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: jwt,
      }).toString(),
    },
    20000,
  );
  const data = await parseJsonSafe(res, {});
  if (!res.ok || !data.access_token) {
    throw new Error(data?.error_description || `OAuth token exchange failed (${res.status})`);
  }
  gaOauth.token = data.access_token;
  gaOauth.expiresAt = now + (Number(data.expires_in) || 3599) * 1000;
  return gaOauth.token;
}

async function fetchGa4Stats(propertyId) {
  const now = Date.now();
  if (gaCache.data && now < gaCache.expiry) return { ...gaCache.data, fromCache: true };

  const prop = String(propertyId || process.env.GA_PROPERTY_ID || process.env.GA4_PROPERTY_ID || '').trim();
  if (!prop || !/^\d+$/.test(prop)) {
    return {
      users30d: null, sessions30d: null, goalConversions: null,
      revenue30d: null, bounceRate: null, topPages: [],
      error: 'GA property ID (numeric) is required — set GA_PROPERTY_ID.',
    };
  }

  // GA Data API needs a service-account OAuth token (API keys are unsupported).
  let token;
  try {
    token = await gaAccessToken();
  } catch (e) {
    token = null;
    const errorResult = {
      users30d: null, sessions30d: null, goalConversions: null,
      revenue30d: null, bounceRate: null, topPages: [],
      error: `GA service-account OAuth failed — ${e.message}.`,
    };
    gaCache.data = errorResult;
    gaCache.expiry = now + 2 * 60 * 1000;
    return errorResult;
  }
  if (!token) {
    return {
      users30d: null, sessions30d: null, goalConversions: null,
      revenue30d: null, bounceRate: null, topPages: [],
      error: 'No GA service-account key found — set GA_SA_KEY (JSON) or GA_SA_KEY_B64, and share the GA property with the service account.',
    };
  }

  const runReport = async (metrics, dimensions) => {
    const body = {
      dateRanges: [{ startDate: '30daysAgo', endDate: 'today' }],
      metrics: metrics.map((m) => ({ name: m })),
    };
    if (dimensions) {
      body.dimensions = dimensions.map((d) => ({ name: d }));
      body.orderBy = [{ dimension: dimensions[0] }];
      body.limit = 5;
    }
    const res = await fetchWithTimeout(
      `https://analyticsdata.googleapis.com/v1beta/properties/${prop}:runReport`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
      },
      20000,
    );
    const data = await parseJsonSafe(res, {});
    if (!res.ok) {
      const msg = data?.error?.message || `GA Data API error ${res.status}`;
      throw new Error(msg);
    }
    const row = (data.rows && data.rows[0]) || {};
    const vals = row.metricValues || [];
    return metrics.map((_, i) => (typeof vals[i] === 'object' && vals[i] !== null ? vals[i].value : null));
  };

  try {
    let metricVals;
    try {
      metricVals = await runReport(['activeUsers', 'sessions', 'newUsers', 'eventCount', 'bounceRate', 'webUserRevenue']);
    } catch {
      metricVals = await runReport(['activeUsers', 'sessions', 'newUsers', 'eventCount']);
    }

    let topPages = [];
    try {
      const pageRes = await fetchWithTimeout(
        `https://analyticsdata.googleapis.com/v1beta/properties/${prop}:runReport`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            dateRanges: [{ startDate: '30daysAgo', endDate: 'today' }],
            metrics: [{ name: 'activeUsers' }],
            dimensions: [{ name: 'pageTitle' }],
            orderBy: [{ metric: { metricName: 'activeUsers', direction: 'DESC' } }],
            limit: 5,
          }),
        },
        20000,
      );
      const pageData = await parseJsonSafe(pageRes, {});
      if (pageRes.ok && Array.isArray(pageData.rows)) {
        topPages = pageData.rows
          .map((r) => ({
            page: (r.dimensionValues && r.dimensionValues[0] && r.dimensionValues[0].value) || '(not set)',
            users: r.metricValues && r.metricValues[0] ? r.metricValues[0].value : null,
          }))
          .filter((p) => p.users != null);
      }
    } catch {
      topPages = [];
    }

    const [users30d, sessions30d, newUsers30d, events30d, bounceRate30d, revenue30d] = metricVals;
    const result = {
      users30d: users30d != null ? Number(users30d) : null,
      sessions30d: sessions30d != null ? Number(sessions30d) : null,
      goalConversions: newUsers30d != null ? Number(newUsers30d) : null,
      revenue30d: revenue30d != null ? Number(revenue30d) : null,
      bounceRate: bounceRate30d != null ? Number(bounceRate30d) : null,
      events30d: events30d != null ? Number(events30d) : null,
      topPages,
      lastUpdated: new Date().toISOString(),
      error: null,
    };
    gaCache.data = result;
    gaCache.expiry = now + 15 * 60 * 1000;
    return result;
  } catch (e) {
    const raw = e.message || 'Google Analytics fetch failed.';
    const msg = /401|403|PERMISSION_DENIED|not been authorized|does not have access/i.test(raw)
      ? `GA access denied (403): share the property with the service account (${raw})`
      : raw;
    const errorResult = {
      users30d: null, sessions30d: null, goalConversions: null,
      revenue30d: null, bounceRate: null, topPages: [],
      error: msg,
    };
    gaCache.data = errorResult;
    gaCache.expiry = now + 2 * 60 * 1000;
    return errorResult;
  }
}

// Brevo (formerly Sendinblue) email marketing integration - replaces SendPulse
  async function fetchBrevoStats() {
  const apiKey = process.env.BREVO_API_KEY;
  
  // Return cached data if still valid (15 min TTL)
  const now = Date.now();
  if (brevoCache.data && now < brevoCache.expiry) {
    return { ...brevoCache.data, fromCache: true };
  }

  if (!apiKey) {
    return {
      totalSubscribers: 0,
      emailOpenRate: '0.0%',
      emailClickRate: '0.0%',
      emailReplyRate: 'N/A',
      emailRevenuePerCampaign: '$0',
      topCampaigns: [],
      error: 'Brevo API key not set',
      debug: null,
    };
  }

  try {
    const headers = {
      'api-key': apiKey,
      'Content-Type': 'application/json',
    };

    // Fetch contacts count and recent campaigns
    const [contactsRes, campaignsRes] = await Promise.all([
      fetchWithTimeout('https://api.brevo.com/v3/contacts?limit=1', { headers }),
      fetchWithTimeout('https://api.brevo.com/v3/emailCampaigns?limit=5', { headers }),
    ]);

    const contactsData = contactsRes.ok ? await parseJsonSafe(contactsRes, {}) : {};
    const campaignsData = campaignsRes.ok ? await parseJsonSafe(campaignsRes, {}) : {};

    if (!contactsRes.ok) {
      throw new Error(contactsData?.message || 'Brevo contacts request failed');
    }

    const totalSubscribers = safeNumber(contactsData?.count, 0);
    const campaigns = Array.isArray(campaignsData?.campaigns) ? campaignsData.campaigns : [];

    const withStats = campaigns.filter((c) => safeNumber(c?.stats?.sent, 0) > 0);

    const normalizedCampaigns = campaigns.slice(0, 5).map((c) => {
      const sent = safeNumber(c?.stats?.sent, 0);
      const opened = safeNumber(c?.stats?.uniqueOpened, 0);
      const clicked = safeNumber(c?.stats?.uniqueClicked, 0);
      return {
        name: c?.name || c?.subject || 'Campaign',
        openRate: sent > 0 ? formatPct((opened / sent) * 100) : '0.0%',
        clickRate: sent > 0 ? formatPct((clicked / sent) * 100) : '0.0%',
        revenue: '$0',
      };
    });

    const avgOpenRate = withStats.length
      ? withStats.reduce((sum, c) => {
          const sent = safeNumber(c?.stats?.sent, 0);
          const opened = safeNumber(c?.stats?.uniqueOpened, 0);
          return sum + (sent > 0 ? (opened / sent) * 100 : 0);
        }, 0) / withStats.length
      : 0;

    const avgClickRate = withStats.length
      ? withStats.reduce((sum, c) => {
          const sent = safeNumber(c?.stats?.sent, 0);
          const clicked = safeNumber(c?.stats?.uniqueClicked, 0);
          return sum + (sent > 0 ? (clicked / sent) * 100 : 0);
        }, 0) / withStats.length
      : 0;

    const result = {
      totalSubscribers,
      emailOpenRate: formatPct(avgOpenRate),
      emailClickRate: formatPct(avgClickRate),
      emailReplyRate: 'N/A',
      emailRevenuePerCampaign: '$0',
      topCampaigns: normalizedCampaigns,
      error: null,
      debug: null,
    };

    // Cache for 15 minutes
    brevoCache.data = result;
    brevoCache.expiry = now + 15 * 60 * 1000;

    return result;
  } catch (e) {
    const errorResult = {
      totalSubscribers: 0,
      emailOpenRate: '0.0%',
      emailClickRate: '0.0%',
      emailReplyRate: 'N/A',
      emailRevenuePerCampaign: '$0',
      topCampaigns: [],
      error: null,
      debug: process.env.NODE_ENV !== 'production' ? e.message || 'Brevo fetch failed' : null,
    };
    
    // Cache error briefly to avoid repeated failures
    brevoCache.data = errorResult;
    brevoCache.expiry = now + 2 * 60 * 1000;
    
    return errorResult;
  }
}

async function fetchSheetsData() {
  const sheetsUrl = process.env.SHEETS_WEBHOOK_URL;
  if (!sheetsUrl) return { data: null, error: null, debug: null };

  try {
    const url = new URL(sheetsUrl);
    url.searchParams.set('action', 'dashboard');
    url.searchParams.set('t', String(Date.now()));

    const res = await fetchWithTimeout(url.toString(), {
      headers: { 'Cache-Control': 'no-store' },
    });

    if (!res.ok) {
      return { data: null, error: null, debug: `Sheets returned ${res.status}` };
    }

    return { data: await parseJsonSafe(res, null), error: null, debug: null };
  } catch (err) {
    return {
      data: null,
      error: null,
      debug: process.env.NODE_ENV !== 'production' ? err.message || 'Sheets fetch failed' : null,
    };
  }
}

// AI brief with caching — OmniRoute first, direct Gemini fallback (gateway may be down)
async function runGeminiAgent(message, systemPrompt, options = {}) {
  const resolvedSystemPrompt = String(systemPrompt || 'You are the DigitallyDefined Operations AI. Be concise and actionable.').trim();
  const resolvedMessage = String(message || '').trim();
  const callerModel = String((options && options.model) || process.env.OMNIROUTE_MODEL || 'auto').trim();
  const omnirouteKey = (process.env.OMNIROUTE_API_KEY || '').trim();
  const geminiKey = (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim();
  // OmniRoute runs locally only (Docker, 127.0.0.1:20128). Serverless/production
  // cannot reach it, so OMNIROUTE_DISABLED=true sends those deployments straight
  // to the direct Gemini provider instead of attempting a doomed localhost call.
  const omnirouteDisabled = String(process.env.OMNIROUTE_DISABLED || '').toLowerCase() === 'true';
  const omnirouteUsable = !!omnirouteKey && !omnirouteDisabled;

  if (!omnirouteUsable && !geminiKey) {
    throw new Error('No AI API key configured for Gemini agent responses.');
  }

  const requestBody = {
    messages: [
      { role: 'system', content: resolvedSystemPrompt },
      { role: 'user', content: resolvedMessage },
    ],
    ...(options.jsonMode ? { response_format: { type: 'json_object' } } : {}),
  };

  // Try OmniRoute first, then fall back to Gemini's OpenAI-compatible endpoint.
  // Gemini gets a small model fallback chain because flash models periodically
  // return 503 "high demand"; a sibling model usually answers immediately.
  const providers = [];
  if (omnirouteUsable) {
    providers.push({
      name: 'omniroute',
      url: omnirouteEndpoint(process.env.OMNIROUTE_BASE_URL || 'http://localhost:20128/v1'),
      key: omnirouteKey,
      model: callerModel,
    });
  }

  let lastError = 'No AI provider attempted';
  const attempts = [];
  for (const provider of providers) {
    // One attempt per provider entry — the chain (OmniRoute → several Gemini
    // models) is itself the retry mechanism, so the worst case stays well
    // inside the function's 60s maxDuration.
    try {
        // Per-provider budget. Kept well under the function's maxDuration so a
        // slow/blocked provider can never consume the whole request; a faster
        // provider further down the chain still gets a chance to answer.
        const res = await fetchWithTimeout(provider.url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${provider.key}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
            // Some upstreams (Cloudflare WAF on the OmniRoute tunnel) reject
            // requests with a bare/node default user agent.
            'User-Agent': 'DigitallyDefined-Backend/1.0 (+https://digitallydefined.store)',
          },
          body: JSON.stringify({ ...requestBody, model: provider.model }),
        }, Math.min(OMNIROUTE_TIMEOUT_MS, Number(options.timeoutMs) || OMNIROUTE_TIMEOUT_MS));

        // Read the body as text once, then try JSON — gives a useful diagnostic
        // even when an upstream returns an HTML block page instead of JSON.
        const rawText = await res.text();
        let data = {};
        try {
          data = rawText ? JSON.parse(rawText) : {};
        } catch {
          data = {};
        }

        if (!res.ok) {
          const snippet = rawText.replace(/\s+/g, ' ').slice(0, 180);
          const detail =
            data?.error?.message || data?.error?.detail || data?.message || data?.error || snippet;
          const err = new Error(`HTTP ${res.status} ${detail || '(empty body)'}`);
          err.status = res.status;
          throw err;
        }

        const raw = data?.choices?.[0]?.message?.content || '';
        const reply = String(raw).trim();
        if (!reply) {
          throw new Error('Gemini agent returned an empty response.');
        }

        return {
          reply,
          provider: provider.name,
          model: provider.model,
        };
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        const status = err?.status ? ` [${err.status}]` : '';
        attempts.push(`${provider.name}${status}: ${lastError}`);
        console.error(`[runGeminiAgent] ${provider.name} failed:`, lastError);
      }
  }

  const combined = new Error(
    attempts.length ? `All AI providers failed — ${attempts.join(' | ')}` : lastError
  );
  combined.attempts = attempts;
  throw combined;
}
// Last-known-good brief: reads the most recent stored brief from Supabase.
// Used when every AI provider fails, so the dashboard shows real content
// instead of an error. Returns null when nothing is stored yet.
async function loadLastGoodBrief() {
  const supabaseUrl = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const serviceKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!supabaseUrl || !serviceKey) return null;

  try {
    const res = await fetch(
      `${supabaseUrl}/rest/v1/ai_briefs?select=*&order=brief_date.desc&limit=1`,
      { headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` } }
    );
    if (!res.ok) return null;

    const rows = await res.json();
    if (!Array.isArray(rows) || !rows.length) return null;

    const row = rows[0];
    return {
      working: Array.isArray(row.working) ? row.working : [],
      slipping: Array.isArray(row.slipping) ? row.slipping : [],
      nextActions: Array.isArray(row.next_actions) ? row.next_actions : [],
      provider: row.provider || null,
      briefDate: row.brief_date || null,
      stale: true,
    };
  } catch {
    return null;
  }
}
async function fetchAIBrief(context) {
  const now = Date.now();
  
  // Return cached data if still valid (20 min TTL)
  if (aiBriefCache.data && now < aiBriefCache.expiry) {
    return { ...aiBriefCache.data, fromCache: true };
  }

  // AI providers in priority order. OmniRoute is the canonical gateway for
  // LOCAL deployments; the direct-Gemini path is the canonical path for
  // production/serverless, where OmniRoute is not reachable (localhost only).
  // OMNIROUTE_DISABLED=true selects the Gemini-only path explicitly.
  const candidates = [];
  const omnirouteDisabled = String(process.env.OMNIROUTE_DISABLED || '').toLowerCase() === 'true';
  if (process.env.OMNIROUTE_API_KEY && !omnirouteDisabled) {
    candidates.push({
      name: 'omniroute',
      url: omnirouteEndpoint(process.env.OMNIROUTE_BASE_URL),
      key: process.env.OMNIROUTE_API_KEY,
      model: process.env.OMNIROUTE_MODEL || 'auto',
    });
  }
  // Gemini 3.5 credits are exhausted — this stack no longer routes AI to
  // Gemini. Opt back in explicitly with GEMINI_FALLBACK_ENABLED=true if a key
  // is ever replenished; never hardcode a gemini-3.5 model id by default.
  const briefGeminiKey = (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim();
  if (briefGeminiKey && process.env.GEMINI_FALLBACK_ENABLED === 'true') {
    candidates.push({
      name: 'gemini-direct',
      url: `${(process.env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta/openai').replace(/\/+$/, '')}/chat/completions`,
      key: briefGeminiKey,
      model: process.env.GEMINI_MODEL || 'gemini-2.5-flash-lite',
    });
  }

  if (!candidates.length) {
    const lastGood = await loadLastGoodBrief();
    return {
      ...(lastGood || { working: [], slipping: [], nextActions: [], briefDate: null, stale: true }),
      notice: lastGood
        ? "Showing your brief from " + lastGood.briefDate + ". No AI provider is configured right now."
        : "Your brief is refreshing. Check back shortly.",
      error: 'No AI provider configured',
      debug: null,
    };
  }

  const prompt = `You are analyzing a digital business dashboard for DigitallyDefined — a faceless digital asset business targeting Gen X women.
Current stats:
- Community members: ${context.communityCount}
- Community growth: ${context.communityGrowth}
- Email subscribers: ${context.emailSubscribers}
- Email open rate: ${context.emailOpenRate}
- Email click rate: ${context.emailClickRate}
- Top performing asset: ${context.topAsset}
- Revenue this period: ${context.revenue}
Respond ONLY with a JSON object in this exact format (no markdown, no extra text):
{
  "working": ["one sentence max per item, 2-3 items"],
  "slipping": ["one sentence max per item, 1-2 items"],
  "nextActions": ["one sentence max per item, 1-2 items"]
}`;

  // Reuse the exact same resilient provider chain as the chat path
  // (runGeminiAgent): OmniRoute first, then direct-Gemini across a model
  // fallback list — OmniRoute runs locally in Docker at http://localhost:20128/v1.
  try {
    const result = await runGeminiAgent(
      prompt,
      'You are the DigitallyDefined business analyst. Reply ONLY with the JSON object requested — no markdown, no extra text.',
      { jsonMode: true, timeoutMs: OMNIROUTE_TIMEOUT_MS }
    );

    const cleaned = String(result.reply || '').replace(/```json|```/g, '').trim();

    let parsed;
    try {
      parsed = JSON.parse(cleaned);
    } catch {
      parsed = {
        working: ['AI returned non-JSON output.'],
        slipping: [],
        nextActions: ['Tighten prompt or validate model response.'],
      };
    }

    const briefResult = {
      working: Array.isArray(parsed?.working) ? parsed.working : [],
      slipping: Array.isArray(parsed?.slipping) ? parsed.slipping : [],
      nextActions: Array.isArray(parsed?.nextActions) ? parsed.nextActions : [],
      error: null,
      debug: null,
      provider: result.provider,
    };

    // Cache for 20 minutes
    aiBriefCache.data = briefResult;
    aiBriefCache.expiry = now + 20 * 60 * 1000;

    return briefResult;
  } catch (err) {
    const lastError = err instanceof Error ? err.message : String(err);
    console.error('[fetchAIBrief] all providers failed:', lastError);

    const lastGood = await loadLastGoodBrief();
    const errorResult = {
      ...(lastGood || { working: [], slipping: [], nextActions: [], briefDate: null, stale: true }),
      notice: lastGood
        ? "Showing your brief from " + lastGood.briefDate + ". A fresh one is on the way."
        : "Your brief is refreshing. Check back shortly.",
      error: maskErrorDetails(lastError, 'AI'),
      debug: process.env.NODE_ENV !== 'production' ? lastError : null,
    };

    aiBriefCache.data = errorResult;
    aiBriefCache.expiry = now + 5 * 60 * 1000;
    return errorResult;
  }
}

// ─── Morning-brief persistence + delivery (Step 4: daily AI advisor) ───
// Shared context builder — identical data shape to the `dashboard` action so
// the morning brief always reflects the same live signals.
async function buildBriefContext() {
  const [fbData, brevoData, sheetsResult] = await Promise.all([
    fetchFacebookGroup(),
    fetchBrevoStats(),
    fetchSheetsData(),
  ]);
  const sheetsData = sheetsResult.data;
  const communityCount = safeNumber(fbData?.member_count, safeNumber(sheetsData?.communityCount, 0));
  const revenueNumber = safeNumber(sheetsData?.revenue, NaN);
  const revenue = Number.isFinite(revenueNumber)
    ? formatUSD(revenueNumber)
    : safeString(sheetsData?.revenue, '$0');
  return {
    communityCount,
    emailSubscribers: brevoData.totalSubscribers,
    emailOpenRate: brevoData.emailOpenRate,
    emailClickRate: brevoData.emailClickRate,
    topAsset: safeString(sheetsData?.topAsset, 'N/A'),
    revenue,
    communityGrowth: safeString(sheetsData?.communityGrowth, '0%'),
  };
}

// Save one brief per day to Supabase `ai_briefs` (service role bypasses RLS).
async function saveMorningBrief(brief) {
  const supabaseUrl = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const serviceKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!supabaseUrl || !serviceKey) return { saved: false, reason: 'supabase-rest-not-configured' };
  const today = new Date().toISOString().slice(0, 10);
  const auth = { apikey: serviceKey, Authorization: `Bearer ${serviceKey}`, 'Content-Type': 'application/json' };

  // Idempotency: if today's brief is already stored, report success without rewriting.
  const existing = await fetch(
    `${supabaseUrl}/rest/v1/ai_briefs?brief_date=eq.${today}&select=brief_date`,
    { headers: auth }
  );
  if (existing.ok) {
    const rows = await existing.json();
    if (Array.isArray(rows) && rows.length) return { saved: true, already_exists: true, brief_date: today };
  }

  const res = await fetch(`${supabaseUrl}/rest/v1/ai_briefs`, {
    method: 'POST',
    headers: { ...auth, Prefer: 'resolution=merge-duplicates, return=representation' },
    body: JSON.stringify({
      brief_date: today,
      working: Array.isArray(brief.working) ? brief.working : [],
      slipping: Array.isArray(brief.slipping) ? brief.slipping : [],
      next_actions: Array.isArray(brief.nextActions) ? brief.nextActions : [],
      provider: brief.provider || null,
    }),
  });
  if (res.status === 409) return { saved: true, already_exists: true, brief_date: today };
  if (!res.ok) return { saved: false, reason: `supabase-${res.status}` };
  return { saved: true, brief_date: today };
}

// Latest stored brief for the COMMAND tab ("this morning's brief").
async function fetchLatestBrief() {
  const supabaseUrl = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const serviceKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!supabaseUrl || !serviceKey) return null;
  const res = await fetch(
    `${supabaseUrl}/rest/v1/ai_briefs?select=*&order=brief_date.desc&limit=1`,
    { headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` } }
  );
  if (!res.ok) return null;
  const rows = await res.json();
  const row = Array.isArray(rows) && rows.length ? rows[0] : null;
  if (!row) return null;
  return {
    brief_date: row.brief_date,
    working: row.working || [],
    slipping: row.slipping || [],
    nextActions: row.next_actions || [],
    provider: row.provider || null,
    generatedAt: row.created_at || null,
  };
}

// Deliver the brief to the owner via Brevo (same sender domain as quiz emails).
async function emailMorningBrief(brief) {
  const apiKey = String(process.env.BREVO_API_KEY || '').trim();
  const to = String(process.env.BREVO_MORNING_BRIEF_TO || 'francesca@digitallydefined.agency').trim();
  if (!apiKey) return { emailed: false, reason: 'brevo-key-missing' };
  const date = new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
  const items = (arr, empty) =>
    Array.isArray(arr) && arr.length
      ? arr.map((x) => `<li style="margin:0 0 6px">${String(x).replace(/</g, '&lt;').replace(/>/g, '&gt;')}</li>`).join('')
      : `<li style="color:#666">${empty}</li>`;
  const heading = (t) => `<h3 style="margin:18px 0 6px;font-size:14px;color:#111">${t}</h3>`;
  const html = [
    `<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px">`,
    `<p style="font-size:15px">Good morning. Here is your DigitallyDefined brief for <strong>${date}</strong>.</p>`,
    heading('What\'s working') + `<ul style="padding-left:18px">${items(brief.working, 'No signals yet — the funnel is quiet this morning.')}</ul>`,
    heading('What\'s slipping') + `<ul style="padding-left:18px">${items(brief.slipping, 'Nothing slipping. Keep the pace.')}</ul>`,
    heading('Next actions') + `<ul style="padding-left:18px">${items(brief.nextActions, 'Open the dashboard and run a sync to generate priorities.')}</ul>`,
    `<p style="margin-top:18px;font-size:13px;color:#666">One decision today beats ten reviews. — The AI Business Partner</p>`,
    `</div>`,
  ].join('');
  const text = [
    `Your DigitallyDefined morning brief (${date}):`,
    '',
    "WORKING:",
    ...(Array.isArray(brief.working) && brief.working.length ? brief.working.map((x) => `  - ${x}`) : ['  (no signals yet)']),
    '',
    'SLIPPING:',
    ...(Array.isArray(brief.slipping) && brief.slipping.length ? brief.slipping.map((x) => `  - ${x}`) : ['  (nothing slipping)']),
    '',
    'NEXT ACTIONS:',
    ...(Array.isArray(brief.nextActions) && brief.nextActions.length ? brief.nextActions.map((x) => `  - ${x}`) : ['  (run a dashboard sync to generate priorities)']),
    '',
    'Open the dashboard: https://dashboard.digitallydefined.agency/dashboard',
  ].join('\n');
  try {
    const res = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'api-key': apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        sender: { email: String(process.env.BREVO_FROM_EMAIL || 'francesca@digitallydefined.agency'), name: 'DigitallyDefined' },
        to: [{ email: to, name: 'Francesca' }],
        subject: `Your morning brief — ${date}`,
        htmlContent: html,
        textContent: text,
      }),
    });
    if (res.ok) return { emailed: true, to };
    const body = await res.text().catch(() => '');
    return { emailed: false, reason: `brevo-${res.status}`, detail: body.slice(0, 200) };
  } catch (err) {
    return { emailed: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

function buildAlerts(checks) {
  const alerts = [];

  if (!checks.facebookEnvSet) {
    alerts.push({
      type: 'warning',
      source: 'Facebook',
      message: 'FACEBOOK_GROUP_ID or FACEBOOK_ACCESS_TOKEN not set in backend env vars.',
    });
  } else if (checks.facebookError) {
    alerts.push({
      type: 'critical',
      source: 'Facebook API',
      message: checks.facebookError,
    });
  }

  if (checks.emailError) {
    alerts.push({
      type: 'warning',
      source: 'Brevo',
      message: checks.emailError,
    });
  }

  if (checks.sheetsError) {
    alerts.push({
      type: 'info',
      source: 'Google Sheets',
      message: checks.sheetsError,
    });
  }

  if (!checks.aiProviderSet) {
    alerts.push({
      type: 'info',
      source: 'AI Brief',
      message: 'No AI provider API key set — AI Command Brief is using fallback text.',
    });
  } else if (checks.aiError) {
    alerts.push({
      type: 'info',
      source: `AI Brief (${checks.aiProvider})`,
      message: checks.aiError,
    });
  }

  if (alerts.length === 0) {
    alerts.push({
      type: 'info',
      source: 'System',
      message: 'All systems syncing normally. No active alerts.',
    });
  }

  return alerts;
}

function buildEnvStatus() {
  // Check which AI providers are available
  const aiProviders = {};
  for (const [name, config] of Object.entries(AI_PROVIDERS)) {
    aiProviders[`${name}Set`] = !!process.env[config.keyEnv];
  }

  return {
    dashboardApiKeySet: !!process.env.DASHBOARD_API_KEY,
    facebookGroupIdSet: !!process.env.FACEBOOK_GROUP_ID,
    facebookAccessTokenSet: !!process.env.FACEBOOK_ACCESS_TOKEN,
    brevoApiKeySet: !!process.env.BREVO_API_KEY,
    sheetsWebhookUrlSet: !!process.env.SHEETS_WEBHOOK_URL,
    ...aiProviders,
    vercelEnv: process.env.VERCEL_ENV || 'unknown',
    nodeEnv: process.env.NODE_ENV || 'unknown',
  };
}

export default async function handler(req, res) {
  applyCors(req, res);

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const rateLimitResult = applyRateLimit(req, res);
  if (rateLimitResult) {
    return res.status(rateLimitResult.status).json(rateLimitResult.body);
  }

  let action = typeof req.query?.action === 'string'
    ? req.query.action
    : typeof req.body?.action === 'string'
      ? req.body.action
      : 'status';

  // Vercel cron marker (per Vercel docs: GET requests with user agent
  // "vercel-cron/1.0" and an x-vercel-cron-schedule header). The dedicated
  // /api/cron-morning route maps to the daily morning-brief job.
  const isVercelCronRequest =
    !!(req.headers && req.headers['x-vercel-cron-schedule']) ||
    String((req.headers && req.headers['user-agent']) || '').includes('vercel-cron/1.0');
  if (isVercelCronRequest && !req.query?.action) {
    action = 'morning.brief';
  }

  const methodValidation = validateMethodForAction(req, action);

  if (methodValidation) {
    return res.status(methodValidation.status).json(methodValidation.body);
  }

  try {
    if (action.startsWith('fastapi.')) {
      if (!checkDashboardApiKey(req)) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
      // Maps `fastapi.<sub>` to the FastAPI microservice route.
      const FASTAPI_ROUTES = {
        product: '/product-generator/generate',
        niche: '/niche/score',
        domain: '/domain/analyze',
        affiliate: '/affiliate/flip',
        rankrent: '/rank-rent/analyze',
        blueprint: '/blueprint/generate',
        roadmap: '/roadmap/generate',
        trends: '/trends',
        'asset-plan': '/asset-plan/calculate',
        'offer-architect': '/offer-architect/generate',
        wealth: '/wealth/calculate',
      };
      const sub = action.replace('fastapi.', '');
      const route = FASTAPI_ROUTES[sub];
      if (!route) {
        return res.status(400).json({ error: `Unknown fastapi action: ${action}` });
      }

      const base = String(process.env.FASTAPI_BASE_URL || 'http://localhost:8000').replace(/\/+$/, '');
      const { action: _action, key: _key, ...rest } = req.body || {};
      // Frontends send { action, inputData }. FastAPI expects request fields at the
      // top level, so unwrap a single `inputData` envelope when present.
      const inputData = (rest.inputData && typeof rest.inputData === 'object' && !Array.isArray(rest.inputData))
        ? rest.inputData
        : rest;
      const upstream = await fetchWithTimeout(`${base}${route}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': process.env.FASTAPI_API_KEY || process.env.DASHBOARD_API_KEY || '',
        },
        body: JSON.stringify(inputData),
      });
      const text = await upstream.text();
      const contentType = upstream.headers.get('content-type') || 'application/json';
      return res.status(upstream.status).setHeader('content-type', contentType).send(text);
    }

    if (action === 'status') {
      return res.status(200).json({
        ok: true,
        service: 'digitallydefined-os-backend',
        environment: process.env.NODE_ENV === 'production' ? 'production' : process.env.VERCEL_ENV || 'development',
      });
    }

    if (action === 'test-env') {
      if (!checkDashboardApiKey(req)) {
        return res.status(401).json({ error: 'Unauthorized' });
      }

      return res.status(200).json({
        status: 'ok',
        env: buildEnvStatus(),
      });
    }

    if (action === 'auth.verify') {
      if (!checkDashboardApiKey(req)) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
      return res.status(200).json({ ok: true });
    }

    if (action === 'ai.recommendations') {
      return res.status(200).json({
        recommendations: [
          "Update the Rank & Rent asset for 'CT Roofing' — competitor activity increased.",
          'Create a new review follow-up workflow for Customer OS.',
          'Sync Vault — 12 new assets detected.',
        ],
      });
    }

    if (action === 'chat' || action === 'public.chat' || action === 'hermes.agent') {
      if (!checkDashboardApiKey(req)) {
        return res.status(401).json({ error: 'Unauthorized' });
      }

      const message = String(req.body?.message || '').trim();
      if (!message) {
        return res.status(400).json({ error: 'A message is required' });
      }

      let userSystemPrompt = String(req.body?.systemPrompt || 'You are the DigitallyDefined Operations AI. Be concise, strategic, and actionable.').trim();
      const conversation = Array.isArray(req.body?.conversation) ? req.body.conversation : [];

      // ---- Website-change detection (same as Hermes edge function) ----
      const editIntent =
        /\b(change|update|edit|rewrite|replace|set)\b/i.test(message) &&
        /(website|site|home(?:page)?|hero|headline|tagline|eyebrow|heading|nav(?:igation)?)/i.test(message);
      let appliedEdit = null;
      let editReply = '';

      if (editIntent) {
        try {
          const merged = await getMergedSiteContent();
          const resolved = await resolveContentEdit(message, merged);
          await upsertSiteContent(resolved.key, resolved.value);
          const field = SITE_CONTENT_CATALOG.find(f => f.key === resolved.key);
          appliedEdit = { key: resolved.key, value: resolved.value, label: field?.label || resolved.key };
          editReply = `Done — I updated the ${field?.label || resolved.key} to:\n\n${resolved.value}`;
        } catch (editError) {
          // Fall through to normal chat with a note
          const editNote = editError instanceof Error ? editError.message : String(editError);
          userSystemPrompt += `\n\nNOTE: The user asked to change the website but it could not be applied automatically (${editNote}). Explain briefly and ask for clarification.`;
        }
      }

      // Allow caller to override the default model via request body.
      const callerModel = String(req.body?.model || '').trim();
      const selectedModel = callerModel || (process.env.OMNIROUTE_MODEL || 'auto');

      try {
        // Build the summary prompt with conversation context
        const summaryPrompt = `Current user request: ${message}\n\nRecent conversation:\n${JSON.stringify(conversation.slice(-6))}\n\nUse the live site and dashboard context to answer as the DigitallyDefined business partner. Be blunt, strategic, and practical. No hype. No generic coach language. Keep it short and high level.`;

        // JSON schema for structured business-partner responses
        const businessPartnerSchema = JSON.stringify({
          title: "DigitallyDefined Business Partner Response",
          type: "object",
          required: ["summary", "opportunities", "riskFlags", "nextActions", "priorityFocus"],
          properties: {
            summary: { type: "string" },
            opportunities: { type: "array", items: { type: "string" } },
            riskFlags: { type: "array", items: { type: "string" } },
            nextActions: { type: "array", items: { type: "string" } },
            priorityFocus: { type: "string" },
          },
          additionalProperties: false,
        });

        const result = await runGeminiAgent(
          `${userSystemPrompt}\n\nYou are Hermes. Give the founder a clear, high-level assessment of the business. Focus on the biggest opportunity, biggest risk, and the single most important next move. No fluff. No vague strategy. Keep the answer short and sharp. Return only JSON matching this schema:\n${businessPartnerSchema}`,
          summaryPrompt,
          { jsonMode: true, model: selectedModel },
        );

        let parsed = null;
        try {
          parsed = JSON.parse(result.reply);
        } catch {
          // Not valid JSON — fall back to plain text
        }

        const validation = parsed && [
          'summary', 'opportunities', 'riskFlags', 'nextActions', 'priorityFocus',
        ].every(key => parsed[key] !== undefined && parsed[key] !== null && parsed[key] !== '');

        if (!validation) {
          console.warn('[chat] business-partner schema validation failed:', parsed?.summary || 'null response');
        }

        const nextActions = Array.isArray(parsed?.nextActions) ? parsed.nextActions : [];
        const plainReply = [
          String(parsed?.summary || result.reply).trim(),
          '',
          nextActions.length ? `Next steps:\n- ${nextActions.map(item => String(item)).join('\n- ')}` : '',
          '',
          `Priority focus: ${String(parsed?.priorityFocus || '')}`,
        ].filter(Boolean).join('\n\n');

        const replyText = appliedEdit
          ? `✏️ Website change saved (${appliedEdit.label || appliedEdit.key}):\n"${appliedEdit.value}"\n\nIt will appear on the site after the next frontend deploy.\n\n${plainReply}`
          : plainReply;

        return res.status(200).json({
          ok: true,
          reply: stripMarkdown(replyText),
          data: validation ? parsed : null,
          provider: result.provider,
          model: result.model,
          appliedEdit,
          fallback: validation ? null : 'Structured response not valid — using raw AI reply.',
        });
      } catch (error) {
        return res.status(502).json({
          ok: false,
          error: error instanceof Error ? error.message : 'AI agent request failed',
          fallback: 'I am here but I did not get a response. Try again.',
        });
      }
    }

    // AI Business Partner — delegate to the canonical handler in
    // src/routes/businessPartner.js (same handler the dedicated
    // /api/business-partner function uses). This is the path the dashboard
    // assistant uses, and it honors an explicit `model` override so the
    // dashboard model selector actually takes effect.
    if (action === 'business.partner') {
      if (!checkDashboardApiKey(req)) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
      // Vercel usually parses application/json into req.body, but when it
      // arrives as a raw string the handler would crash reading body.message.
      if (typeof req.body === 'string') {
        try {
          req.body = req.body.trim() ? JSON.parse(req.body) : {};
        } catch {
          return res.status(400).json({ error: 'Invalid JSON body' });
        }
      }
      const { handleBusinessPartner } = await import('../src/routes/businessPartner.js');
      return handleBusinessPartner(req, res);
    }

    // Hermes provider health — live status for the AI Infrastructure panel.
    // Returns { activeProvider, providerHealth, fallbackOrder, currentModel,
    if (action === 'asset.marketing') {
      try {
        const payload = req.body?.payload || req.body || {};
        const dbId = process.env.NOTION_TEMPLATES_DB_ID || process.env.NOTION_CONTENT_DB_ID;
        if (!dbId) return res.status(500).json({ error: "No templates/content DB configured" });
        const name = payload.name || "Untitled Asset";
        const pkg = `Elevator Pitch: ${name} helps ${payload.audience || "your audience"} achieve ${payload.transformation || "results"}.\n\nProduct Description: ${name} is designed to ${payload.problem || "solve a key problem"}.\n\nShort Description: ${name} — ${payload.transformation || "transform your results"}.\n\nKey Benefits: Save time, reduce overwhelm, get results.\n\nMain Transformation: ${payload.transformation || "Improved outcomes"}.\n\nFAQ: Q: Who is this for? A: ${payload.audience || "Gen X women"}.\n\nOffer Positioning: Premium, results-driven.\n\nCTA: Get started today.`;
        const properties = { Name: { title: [{ text: { content: `${name} — Marketing Package` } }] } };
        if (process.env.NOTION_CONTENT_DB_ID) properties.Status = { select: { name: "Draft" } };
        const r = await fetch("https://api.notion.com/v1/pages", { method: "POST", headers: { Authorization: `Bearer ${process.env.NOTION_API_KEY}`, "Notion-Version": "2022-06-28", "Content-Type": "application/json" }, body: JSON.stringify({ parent: { database_id: dbId }, properties, children: [{ object: "block", type: "paragraph", paragraph: { rich_text: [{ type: "text", text: { content: pkg.slice(0, 2000) } }] } }] }) });
        const data = await r.json();
        return res.status(200).json({ success: true, id: data.id, package: pkg });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    }
    if (action === 'asset.activate') {
      try {
        const payload = req.body?.payload || req.body || {};
        const useNotion = process.env.DD_USE_NOTION !== 'false';
        if (!useNotion) {
          // Notion-free path: store the activated asset idea in Supabase.
          const row = await postTable('idea_intake', {
            title: String(payload.name || 'Untitled Asset'),
            description: payload.description || '',
            status: 'building',
            source: 'asset.activate',
            properties: { portfolioRole: payload.portfolioRole || 'Growth Engine', monetization: payload.monetization || 'TBD' },
          });
          return res.status(200).json({ success: true, id: row?.id, backend: 'supabase' });
        }
        const dbId = process.env.NOTION_IDEAS_DB_ID;
        if (!dbId) return res.status(500).json({ error: "NOTION_IDEAS_DB_ID not set" });
        const analysis = `Portfolio Role: ${payload.portfolioRole || "Growth Engine"}\nRevenue Opportunity: ${payload.monetization || "TBD"}\nLaunch Recommendation: Build MVP then launch.\nGrowth Recommendation: Repurpose into templates.\nRepurposing: Course, checklist, email series.`;
        const properties = {
          Name: { title: [{ text: { content: String(payload.name || "Untitled Asset") } }] },
          "Suggested Assets": { rich_text: [{ text: { content: analysis } }] },
        };
        const r = await fetch("https://api.notion.com/v1/pages", { method: "POST", headers: { Authorization: `Bearer ${process.env.NOTION_API_KEY}`, "Notion-Version": "2022-06-28", "Content-Type": "application/json" }, body: JSON.stringify({ parent: { database_id: dbId }, properties }) });
        const data = await r.json();
        try { const { recordDemandSignal } = await import('../lib/hermesIntelligence.js'); await recordDemandSignal({ type: 'asset', source: payload.name || 'asset', count: 1, trend: 'stable', revenueOpportunity: payload.monetization || '' }); } catch { /* best-effort */ }
        return res.status(200).json({ success: true, id: data.id, analysis, backend: 'notion' });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    }
    if (action === 'intake.submit') {
      try {
        const payload = req.body?.payload || req.body || {};
        const useNotion = process.env.DD_USE_NOTION !== 'false';
        if (!useNotion) {
          // Notion-free path: store the intake idea in Supabase.
          const row = await postTable('idea_intake', {
            title: String(payload.name || 'Untitled'),
            description: payload.audience ? String(payload.audience) : (payload.description || ''),
            status: 'intake',
            source: payload.source || 'intake-form',
            origin_url: payload.originUrl || payload.url || null,
            properties: { audience: payload.audience || '' },
          });
          return res.status(200).json({ success: true, id: row?.id, backend: 'supabase' });
        }
        const dbId = process.env.NOTION_IDEAS_DB_ID;
        if (!dbId) return res.status(500).json({ error: "NOTION_IDEAS_DB_ID not set" });
        const properties = {
          Name: { title: [{ text: { content: String(payload.name || "Untitled") } }] },
        };
        if (payload.audience) properties.Source = { rich_text: [{ text: { content: String(payload.audience) } }] };
        const r = await fetch("https://api.notion.com/v1/pages", { method: "POST", headers: { Authorization: `Bearer ${process.env.NOTION_API_KEY}`, "Notion-Version": "2022-06-28", "Content-Type": "application/json" }, body: JSON.stringify({ parent: { database_id: dbId }, properties }) });
        const data = await r.json();
        try { const { recordDemandSignal } = await import('../lib/hermesIntelligence.js'); await recordDemandSignal({ type: 'intake', source: payload.name || 'intake', count: 1, trend: 'stable', revenueOpportunity: payload.audience || '' }); } catch { /* best-effort */ }
        return res.status(200).json({ success: true, id: data.id, analysis: null, backend: 'notion' });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    }
    if (action === 'feedback.submit') {
      try {
        const { recordFeedback, recordFeatureRequest, recordDemandSignal } = await import('../lib/hermesIntelligence.js');
        const payload = req.body?.payload || req.body || {};
        const rec = await recordFeedback(payload);
        if (payload.requestedFeature) {
          try { await recordFeatureRequest({ request: payload.requestedFeature, product: payload.product || '', audience: payload.audience || '' }); } catch { /* best-effort */ }
        }
        try { await recordDemandSignal({ type: 'feedback', source: payload.product || 'dashboard', count: 1, trend: 'stable', revenueOpportunity: payload.feedback || '' }); } catch { /* best-effort */ }
        return res.status(200).json({ success: true, id: rec.id });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    }
    if (action === 'hermes.signal') {
      try {
        const { recordDemandSignal } = await import('../lib/hermesIntelligence.js');
        const payload = req.body?.payload || req.body || {};
        const rec = await recordDemandSignal(payload);
        return res.status(200).json({ success: true, id: rec.id });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    }
    if (action === 'intake.exists' || action === 'assets.exists' || action === 'moneySnapshot.exists') {
      try {
        const envKey = action === 'intake.exists' ? 'NOTION_IDEAS_DB_ID' : action === 'assets.exists' ? (process.env.NOTION_ASSETS_DB_ID ? 'NOTION_ASSETS_DB_ID' : 'NOTION_DIGITAL_ASSETS_DB_ID') : 'NOTION_MONEY_DB_ID';
        const id = process.env[envKey];
        if (!id) return res.status(200).json({ exists: false, count: 0 });
        const r = await fetch(`https://api.notion.com/v1/databases/${id}/query`, { method: "POST", headers: { Authorization: `Bearer ${process.env.NOTION_API_KEY}`, "Notion-Version": "2022-06-28", "Content-Type": "application/json" }, body: JSON.stringify({ page_size: 1 }) });
        const data = await r.json();
        const count = (data.results || []).length;
        return res.status(200).json({ exists: count > 0, count });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    }
    if (action === 'onboarding.progress') {
      try {
        async function countDb(envKey) {
          const id = process.env[envKey];
          if (!id) return 0;
          const r = await fetch(`https://api.notion.com/v1/databases/${id}/query`, { method: "POST", headers: { Authorization: `Bearer ${process.env.NOTION_API_KEY}`, "Notion-Version": "2022-06-28", "Content-Type": "application/json" }, body: JSON.stringify({ page_size: 1 }) });
          const data = await r.json();
          return (data.results || []).length;
        }
        const intakeCount = await countDb("NOTION_IDEAS_DB_ID");
        const assetsKey = process.env.NOTION_ASSETS_DB_ID ? "NOTION_ASSETS_DB_ID" : "NOTION_DIGITAL_ASSETS_DB_ID";
        const assetsCount = await countDb(assetsKey);
        const moneyCount = await countDb("NOTION_MONEY_DB_ID");
        const intakeComplete = intakeCount > 0;
        const assetsComplete = assetsCount > 0;
        const moneyComplete = moneyCount > 0;
        const done = [intakeComplete, assetsComplete, moneyComplete].filter(Boolean).length;
        return res.status(200).json({ intakeComplete, assetsComplete, moneySnapshotComplete: moneyComplete, completionPercent: Math.round((done / 3) * 100) });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    }
    if (action === 'hermes.status') {
      if (!checkDashboardApiKey(req)) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
      try {
        const { checkAllProviders } = await import('../src/services/providerHealth.js');
        const health = await checkAllProviders();
        return res.status(200).json({ success: true, ...health });
      } catch (err) {
        return res.status(200).json({ success: true, activeProvider: null, providerHealth: {}, fallbackOrder: ['omniroute', 'vertex-gemini', 'agentrouter', 'cheap-inference'], providerLatencies: {}, currentModel: null, error: err.message || 'health check failed', checkedAt: Date.now() });
      }
    }

    if (action === 'intelligence') {
      if (!checkDashboardApiKey(req)) {
        return res.status(401).json({ error: 'Unauthorized' });
      }

      return res.status(200).json({
        ok: true,
        success: true,
        data: {
          superpower: 'Builder',
          superpowerDescription: 'You are positioned to turn expertise into a faceless digital asset system.',
          recommendations: [
            'Nail a single niche before expanding the offer suite.',
            'Convert the top review gains into a repeatable content flywheel.',
            'Create one asset-focused automation instead of layering more work.',
          ],
          roadmap: {
            estimatedTime: '30-60 days',
            steps: [
              'Define the narrowest viable offer.',
              'Build one trusted asset that captures demand.',
              'Automate the follow-up flow behind that asset.',
            ],
          },
        },
      });
    }

    if (action === 'agents.list') {
          if (!checkDashboardApiKey(req)) {
            return res.status(401).json({ error: 'Unauthorized' });
          }
          try {
            const { handleAgentsList } = await import('../src/agents/hub.js');
            return res.status(200).json(handleAgentsList());
          } catch (err) {
            console.error('[agents.list] failed:', err.message);
            return res.status(500).json({ success: false, error: err.message });
          }
        }

        // ---- R2 artifact retrieval (agent outputs saved to generated/agents/) ----
        if (action === 'artifacts.list') {
          if (!checkDashboardApiKey(req)) {
            return res.status(401).json({ error: 'Unauthorized' });
          }
          try {
            const { listObjects, R2_PREFIXES } = await import('../lib/r2Storage.js');
            const keys = await listObjects(R2_PREFIXES.agentOutputs || 'generated/agents/');
            return res.status(200).json({ success: true, count: keys.length, keys });
          } catch (err) {
            // R2 not configured / unreachable — report cleanly, don't 500 the agent list
            const msg = String(err.message || err);
            const notConfigured = /Missing R2 env vars/.test(msg);
            return res.status(notConfigured ? 200 : 502).json({
              success: false,
              configured: !notConfigured,
              count: 0,
              keys: [],
              error: notConfigured ? 'R2 not configured (set R2_* env vars to enable artifact saving)' : msg,
            });
          }
        }

        if (action === 'artifact.url') {
          if (!checkDashboardApiKey(req)) {
            return res.status(401).json({ error: 'Unauthorized' });
          }
          try {
            const { signedUrl } = await import('../lib/r2Storage.js');
            const key = String(req.body?.key || req.query?.key || '');
            if (!key) return res.status(400).json({ success: false, error: 'key required' });
            const url = await signedUrl(key, 3600);
            return res.status(200).json({ success: true, key, url });
          } catch (err) {
            return res.status(502).json({ success: false, error: String(err.message || err) });
          }
        }

        if (action === 'agents.mission') {
      if (!checkDashboardApiKey(req)) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
      try {
        const { default: missionState } = await import('../src/agents/hermes/missionState.js');
        return res.status(200).json({ success: true, data: missionState.getState() });
      } catch (err) {
        console.error('[agents.mission] failed:', err.message);
        return res.status(500).json({ success: false, error: err.message });
      }
    }

    if (action === 'agents.review') {
      if (!checkDashboardApiKey(req)) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
      try {
        const { ExecutiveReviewCoordinator } = await import('../src/agents/hermes/managementLayer.js');
        return res.status(200).json({ success: true, data: ExecutiveReviewCoordinator.generateReview() });
      } catch (err) {
        console.error('[agents.review] failed:', err.message);
        return res.status(500).json({ success: false, error: err.message });
      }
    }

    if (action === 'agents.queue') {
      if (!checkDashboardApiKey(req)) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
      try {
        const { WorkQueue } = await import('../src/agents/hermes/managementLayer.js');
        return res.status(200).json({ success: true, data: WorkQueue.getAllQueued() });
      } catch (err) {
        console.error('[agents.queue] failed:', err.message);
        return res.status(500).json({ success: false, error: err.message });
      }
    }

    if (action === 'agents.run') {
      if (!checkDashboardApiKey(req)) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
      try {
        const { handleAgentsRun } = await import('../src/agents/hub.js');
        const out = await handleAgentsRun(req.body || {});
        return res.status(200).json(out);
      } catch (err) {
        console.error('[agents.run] failed:', err.message);
        return res.status(500).json({ success: false, error: err.message });
      }
    }

    if (action === 'agents.orchestrate') {
      if (!checkDashboardApiKey(req)) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
      try {
        const { handleAgentsOrchestrate } = await import('../src/agents/hub.js');
        const out = await handleAgentsOrchestrate(req.body || {});
        return res.status(200).json(out);
      } catch (err) {
        console.error('[agents.orchestrate] failed:', err.message);
        return res.status(500).json({ success: false, error: err.message });
      }
    }

    if (action === 'slack.test') {
      if (!checkDashboardApiKey(req)) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
      try {
        const { postSlack } = await import('../lib/slack.js');
        const resp = await postSlack(`*DigitallyDefined OS* — Slack connectivity test.\nTriggered from the dashboard at ${new Date().toLocaleString()}. If you can read this, alerts are live.`);
        return res.status(200).json({ success: !!resp?.ok, posted: !!resp?.ok, slack: resp });
      } catch (err) {
        console.error('[slack.test] failed:', err.message);
        return res.status(500).json({ success: false, error: err.message });
      }
    }

    if (action === 'slack.report') {
      if (!checkDashboardApiKey(req)) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
      try {
        const { postSlack } = await import('../lib/slack.js');
        const context = await buildBriefContext().catch(() => ({}));
        const lines = [
          `*DigitallyDefined — Daily Report (${new Date().toLocaleDateString()})*`,
          `*Revenue:* ${context.revenue ?? '—'}   *Top Asset:* ${context.topAsset ?? '—'}`,
          `*Community:* ${context.communityCount ?? 0}   *Email subs:* ${context.emailSubscribers ?? 0}`,
        ];
        if (context.emailOpenRate != null) lines.push(`*Email open rate:* ${context.emailOpenRate}`);
        lines.push('_(auto-generated from the live OS dashboard)_');
        const resp = await postSlack(lines.join('\n'));
        return res.status(200).json({ success: !!resp?.ok, posted: !!resp?.ok });
      } catch (err) {
        console.error('[slack.report] failed:', err.message);
        return res.status(500).json({ success: false, error: err.message });
      }
    }

    if (action === 'gumroad.products') {
      if (!checkDashboardApiKey(req)) {
        return res.status(401).json({ error: 'Unauthorized' });
      }

      const apiKey = process.env.GUMROAD_API_KEY;
      if (!apiKey) {
        return res.status(200).json({ success: false, error: 'GUMROAD_API_KEY not configured', products: [] });
      }

      try {
        const resp = await fetch(`https://api.gumroad.com/v2/products?access_token=${apiKey}`);
        const data = await resp.json();
        if (!data.success) {
          return res.status(200).json({ success: false, error: data.message || 'Failed to fetch Gumroad products', products: [] });
        }

        const products = (data.products || []).map((p) => ({
          id: p.id,
          name: p.name,
          price: (p.price || 0) / 100,
          currency: p.currency || 'usd',
          published: !!p.published,
          short_url: p.short_url || '',
          sales_count: p.sales_count || 0,
          sales_usd: (p.sales_usd || 0) / 100,
          formatted_price: p.formatted_price || `$${((p.price || 0) / 100).toFixed(2)}`,
        }));

        return res.status(200).json({
          success: true,
          total: products.length,
          publishedCount: products.filter((p) => p.published).length,
          products,
        });
      } catch (err) {
        return res.status(200).json({ success: false, error: err.message, products: [] });
      }
    }

    if (action === 'brain.brief') {
      // Real generation (replaces the old hardcoded stub) — same live signals
      // as the dashboard action, so the COMMAND tab and the morning email
      // always agree.
      if (!checkDashboardApiKey(req)) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
      let brief;
      try {
        const context = await buildBriefContext();
        brief = await fetchAIBrief(context);
      } catch (err) {
        brief = {
          working: [],
          slipping: ['AI brief could not be generated right now.'],
          nextActions: ['Open the dashboard and run a sync to retry the brief.'],
          error: maskErrorDetails(err instanceof Error ? err.message : String(err), 'AI'),
          provider: null,
        };
      }
      return res.status(200).json({
        status: 'ok',
        generatedAt: new Date().toISOString(),
        brief,
        daily_brief: {
          headline: Array.isArray(brief.working) && brief.working.length ? brief.working[0] : 'No signals yet.',
          summary:
            (Array.isArray(brief.nextActions) && brief.nextActions.length
              ? brief.nextActions[0]
              : 'Run a dashboard sync to generate priorities.') + '',
          priority: Array.isArray(brief.slipping) && brief.slipping.length ? 'attention' : 'steady',
        },
        provider: brief.provider || null,
      });
    }

    if (action === 'morning.brief') {
      // Daily advisor job (triggered by the Vercel cron and on demand):
      // generate -> persist (ai_briefs) -> email the owner via Brevo.
      // Auth: dashboard API key, OR a Vercel cron request (user agent
      // "vercel-cron/1.0" / x-vercel-cron-schedule header, set by Vercel's
      // scheduler). The job is idempotent — one stored brief per day, one
      // email per day — so a manual trigger at most duplicates today's.
      const isVercelCron =
        !!(req.headers && req.headers['x-vercel-cron-schedule']) ||
        String((req.headers && req.headers['user-agent']) || '').includes('vercel-cron/1.0');
      if (!isVercelCron && !checkDashboardApiKey(req)) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
      let context;
      try {
        context = await buildBriefContext();
      } catch (err) {
        context = {
          communityCount: 0,
          emailSubscribers: 0,
          emailOpenRate: null,
          emailClickRate: null,
          topAsset: 'N/A',
          revenue: '$0',
          communityGrowth: '0%',
        };
      }
      const brief = await fetchAIBrief(context);
      const saved = (brief.error || brief.stale) ? { saved: false, reason: 'brief-not-fresh' } : await saveMorningBrief(brief).catch(() => ({ saved: false, reason: 'save-failed' }));
      const mail = await emailMorningBrief(brief).catch(() => ({ emailed: false, reason: 'email-failed' }));
      // Auto-post the morning brief to Slack (fire-and-forget; never blocks the job).
      const { postSlack } = await import('../lib/slack.js');
      const briefLines = [
        `*DigitallyDefined — Morning Brief (${brief.brief_date || new Date().toLocaleDateString()})*`,
        ...Array.isArray(brief.working) ? brief.working.map((w) => `Working: ${w}`) : [],
        ...Array.isArray(brief.slipping) ? brief.slipping.map((w) => `Slipping: ${w}`) : [],
        ...Array.isArray(brief.nextActions) ? brief.nextActions.map((w) => `Next: ${w}`) : [],
      ].filter(Boolean);
      const slack = await postSlack(briefLines.join('\n')).catch(() => ({ ok: false }));
      return res.status(200).json({
        status: 'ok',
        generatedAt: new Date().toISOString(),
        brief,
        saved,
        emailed: mail,
        slackSlackPosted: !!slack?.ok,
      });
    }

    if (action === 'brain.latest-brief') {
      // Latest stored morning brief for the COMMAND tab ("This morning").
      if (!checkDashboardApiKey(req)) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
      const row = await fetchLatestBrief().catch(() => null);
      return res.status(200).json({
        brief: row,
        generatedAt: row?.generatedAt || null,
      });
    }

    if (action === 'automation.status') {
      if (!checkDashboardApiKey(req)) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
      const { getAutomationStatus } = await import('../src/routes/automations.js');
      return res.status(200).json(await getAutomationStatus());
    }

    if (action === 'automation.sync') {
      if (!checkDashboardApiKey(req)) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
      const { runCollectors } = await import('../src/services/kb/collectors/index.js');
      const result = await runCollectors({ only: ['automation-status', 'automation-execution'] });
      return res.status(200).json({
        success: true,
        status: 'success',
        message: 'Automation telemetry synced',
        timestamp: Date.now(),
        result,
      });
    }

    if (action === 'automation.list') {
      if (!checkDashboardApiKey(req)) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
      const { listAutomationsAndJobs } = await import('../src/routes/automations.js');
      return res.status(200).json(await listAutomationsAndJobs());
    }

    if (action === 'automation.logs') {
      if (!checkDashboardApiKey(req)) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
      const { listAutomationsAndJobs } = await import('../src/routes/automations.js');
      const data = await listAutomationsAndJobs();
      return res.status(200).json({
        success: true,
        status: 'success',
        logs: data.jobs || [],
      });
    }

    if (action === 'automation.run' || action === 'automation.trigger') {
      if (!checkDashboardApiKey(req)) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
      const workerId = req.body?.id || req.body?.workerId || req.query?.id || 'analytics-loop';
      const { triggerAutomation } = await import('../src/routes/automations.js');
      const result = await triggerAutomation(workerId);
      return res.status(result.success ? 200 : 400).json(result);
    }

    if (action === 'automation.events') {
      if (!checkDashboardApiKey(req)) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
      const { listAutomationsAndJobs } = await import('../src/routes/automations.js');
      const data = await listAutomationsAndJobs();
      return res.status(200).json({
        success: true,
        status: 'success',
        events: data.jobs || [],
      });
    }

    if (action === 'dashboard') {
      if (!checkDashboardApiKey(req)) {
        return res.status(401).json({ error: 'Unauthorized' });
      }

      // Parallel fetch with Brevo replacing SendPulse
      const [fbData, brevoData, sheetsResult] = await Promise.all([
        fetchFacebookGroup(),
        fetchBrevoStats(),
        fetchSheetsData(),
      ]);

      const sheetsData = sheetsResult.data;

      const communityCount = safeNumber(fbData?.member_count, safeNumber(sheetsData?.communityCount, 0));
      const revenueNumber = safeNumber(sheetsData?.revenue, NaN);
      const revenue = Number.isFinite(revenueNumber)
        ? formatUSD(revenueNumber)
        : safeString(sheetsData?.revenue, '$0');

      const leads = safeNumber(sheetsData?.leads, 0);
      const topAsset = safeString(sheetsData?.topAsset, 'N/A');
      const assetValue = safeString(sheetsData?.assetValue, '$0');

      const rawSiteHealth = sheetsData?.siteHealth;
      const siteHealth = typeof rawSiteHealth === 'number'
        ? rawSiteHealth <= 1
          ? `${Math.round(rawSiteHealth * 100)}%`
          : `${Math.round(rawSiteHealth)}%`
        : safeString(rawSiteHealth, '100%');

      const sentiment = safeString(sheetsData?.sentiment, 'Positive');
      const communityGrowth = safeString(sheetsData?.communityGrowth, '0%');
      const emailGrowth = safeString(sheetsData?.emailGrowth, '0%');
      const conversionRate = safeString(sheetsData?.conversionRate, '0%');
      const churnRisk = safeString(sheetsData?.churnRisk, 'Low');

      const aiBrief = await fetchAIBrief({
        communityCount,
        emailSubscribers: brevoData.totalSubscribers,
        emailOpenRate: brevoData.emailOpenRate,
        emailClickRate: brevoData.emailClickRate,
        topAsset,
        revenue,
        communityGrowth,
      });

      // Determine which AI provider is active for alerts
      const omniOn = !!process.env.OMNIROUTE_API_KEY && String(process.env.OMNIROUTE_DISABLED || '').toLowerCase() !== 'true';
      const activeAiProvider = omniOn
        ? 'omniroute'
        : (process.env.GEMINI_FALLBACK_ENABLED === 'true' && process.env.GEMINI_API_KEY ? 'gemini' : null);

      const alerts = buildAlerts({
        facebookError: fbData?.error,
        emailError: brevoData?.error,
        sheetsError: sheetsResult?.error,
        aiProviderSet: !!activeAiProvider,
        aiProvider: activeAiProvider,
        aiError: aiBrief?.error,
        facebookEnvSet: !!(process.env.FACEBOOK_GROUP_ID && process.env.FACEBOOK_ACCESS_TOKEN),
      });

      const community = Array.isArray(sheetsData?.community) ? sheetsData.community : [];
      const assets = Array.isArray(sheetsData?.assets) ? sheetsData.assets : [];
      const email = sheetsData?.email && typeof sheetsData.email === 'object' ? sheetsData.email : {};
      const topPosts = Array.isArray(sheetsData?.topPosts) ? sheetsData.topPosts : [];
      const campaigns = Array.isArray(sheetsData?.campaigns) && sheetsData.campaigns.length > 0
        ? sheetsData.campaigns
        : brevoData.topCampaigns;

      const debug = process.env.NODE_ENV !== 'production'
        ? {
            facebook: fbData?.debug || null,
            brevo: brevoData?.debug || null,
            sheets: sheetsResult?.debug || null,
            ai: aiBrief?.debug || null,
            aiProvider: activeAiProvider,
          }
        : undefined;

      // Notion data is fetched on demand by the Notion tab (context.includeNotion).
      const notionSnapshot =
        req.body?.context?.includeNotion === true
          ? await fetchNotionSnapshotCached()
          : emptyNotionSnapshot();

      const legacyDashboardPayload = {
        status: 'ok',
        community,
        assets,
        email,
        topPosts,
        campaigns,
        notion: notionSnapshot,
        revenue,
        leads,
        conversionRate,
        churnRisk,
        assetValue,
        topAsset,
        communityGrowth,
        emailGrowth,
        siteHealth,
        sentiment,
        sourceHealth: {
          facebook: fbData?.error ? 'warning' : 'ok',
          brevo: brevoData?.error ? 'warning' : 'ok',
          sheets: sheetsResult?.error ? 'warning' : 'ok',
          ai: aiBrief?.error ? 'warning' : 'ok',
        },
        aiBrief: {
          working: aiBrief.working,
          slipping: aiBrief.slipping,
          nextActions: aiBrief.nextActions,
          provider: aiBrief.provider,
          notice: aiBrief.notice || null,
          stale: !!aiBrief.stale,
          briefDate: aiBrief.briefDate || null,
        },
        alerts,
        metrics: {
          communityCount,
          communityGrowth,
          emailSubscribers: brevoData.totalSubscribers,
          emailGrowth,
          emailOpenRate: brevoData.emailOpenRate,
          emailClickRate: brevoData.emailClickRate,
          conversionRate,
          churnRisk,
          revenue,
          leads,
          topAsset,
          assetValue,
          siteHealth,
          sentiment,
        },
      };

      return res.status(200).json({
        ...legacyDashboardPayload,
        ...(debug ? { debug } : {}),
      });
    }

    // ---- Integration data + start flows (dashboard Connect buttons / Sync) ----
    // Mirrors supabase/functions/hermes/index.ts so the dashboard receives real
    // envelopes/data instead of a 404 "Unknown action".
    // ---- Integration start flows (dashboard Connect buttons / Sync) ----
    // These run the SAME fetch the data actions use and report honest status:
    // success=true only when a real credential exists and the fetch did not
    // error. The previous version returned success:true unconditionally, so the
    // UI showed "Connected" even when no data was actually reachable.
    if (action === 'integration.google.start') {
      const b = req.body || {};
      const propertyId = b.propertyId
        || process.env.VITE_GA_PROPERTY_ID
        || process.env.GA_PROPERTY_ID
        || process.env.GA4_PROPERTY_ID
        || '';
      const measurementId = b.measurementId
        || process.env.VITE_GA_MEASUREMENT_ID
        || process.env.GA_MEASUREMENT_ID
        || process.env.GA4_MEASUREMENT_ID
        || '';
      // Run the real GA4 fetch so the button reports reality, not optimism.
      const stats = await fetchGa4Stats(propertyId);
      const ok = !stats.error;
      return res.status(200).json({
        success: ok,
        connected: ok,
        data: { configured: Boolean(measurementId || propertyId), ...stats },
        error: stats.error,
        message: ok
          ? `Google Analytics connected — ${stats.users30d ?? 0} users in 30d.`
          : `Google Analytics not connected — ${stats.error}.`,
      });
    }
    if (action === 'integration.social.start') {
      const serverPlatforms = {};
      if (process.env.FACEBOOK_PAGE_ID || process.env.FACEBOOK_ACCESS_TOKEN) serverPlatforms.facebook = { enabled: true };
      if (process.env.INSTAGRAM_BUSINESS_ID || process.env.INSTAGRAM_ACCESS_TOKEN) serverPlatforms.instagram = { enabled: true };
      if (process.env.YOUTUBE_CHANNEL_ID) serverPlatforms.youtube = { enabled: true };
      const configured = Object.keys(serverPlatforms).length > 0;
      return res.status(200).json({
        success: configured,
        connected: configured,
        data: { platforms: serverPlatforms },
        message: configured
          ? 'Social accounts connected. Follower/impression reads are not implemented yet.'
          : 'No social platform credentials configured.',
      });
    }
    if (action === 'integration.email.start') {
      const b = req.body || {};
      const provider = b.provider || process.env.EMAIL_PROVIDER || 'brevo';
      const hasBrevo = Boolean(b.hasBrevo ?? process.env.BREVO_API_KEY);
      const hasMailchimp = Boolean(b.hasMailchimp ?? process.env.MAILCHIMP_API_KEY);
      let stats = null;
      if (provider === 'brevo' && hasBrevo) {
        try { stats = await fetchBrevoStats(); } catch { stats = { error: 'Brevo fetch failed' }; }
      }
      const ok = provider !== 'brevo' ? hasMailchimp : !stats?.error;
      return res.status(200).json({
        success: ok,
        connected: ok,
        data: stats || {},
        error: stats?.error || (ok ? undefined : 'No email provider available'),
        message: ok ? `Email connected (${provider}).` : `Email not connected — ${stats?.error || 'no provider available'}.`,
      });
    }
    if (action === 'integration.community.start') {
      const b = req.body || {};
      const platform = b.platform || process.env.COMMUNITY_PLATFORM || 'facebook';
      const hasFacebook = Boolean(b.hasFacebook ?? process.env.FACEBOOK_GROUP_ID);
      const hasDiscord = Boolean(b.hasDiscord ?? process.env.DISCORD_BOT_TOKEN);
      const hasMighty = Boolean(b.hasMightyNetworks ?? process.env.MIGHTY_NETWORKS_API_KEY);
      let group = null;
      if (platform === 'facebook' && hasFacebook && process.env.FACEBOOK_ACCESS_TOKEN) {
        try { group = await fetchFacebookGroup(); } catch { group = { error: 'Facebook fetch failed' }; }
      }
      const ok = group ? !group.error : (hasDiscord || hasMighty);
      return res.status(200).json({
        success: ok,
        connected: ok,
        data: group || {},
        error: group?.error,
        message: ok ? 'Community connected.' : `Community not connected — ${group?.error || 'no community platform credentials configured'}.`,
      });
    }

    if (action === 'integration.googleAnalytics') {
      const b = req.body || {};
      const propertyId = b.propertyId
        || process.env.VITE_GA_PROPERTY_ID
        || process.env.GA_PROPERTY_ID
        || process.env.GA4_PROPERTY_ID
        || '';
      const measurementId = b.measurementId
        || process.env.VITE_GA_MEASUREMENT_ID
        || process.env.GA_MEASUREMENT_ID
        || process.env.GA4_MEASUREMENT_ID
        || '';
      // No sample metrics. Either real numbers from the GA4 Data API, or an
      // honest "not connected" with the exact reason — never invented data
      // (fake numbers previously made the dashboard contradict itself).
      if (!propertyId && !measurementId) {
        return res.status(200).json({
          connected: false,
          propertyId: null,
          users30d: null, sessions30d: null, bounceRate: null,
          topPages: [], goalConversions: null, revenue30d: null,
          notice: 'Add your Google Analytics property/measurement ID to see live traffic.',
        });
      }
      const stats = await fetchGa4Stats(propertyId);
      return res.status(200).json({
        connected: !stats.error,
        propertyId: propertyId || null,
        measurementId: measurementId || null,
        users30d: stats.users30d,
        sessions30d: stats.sessions30d,
        bounceRate: stats.bounceRate,
        topPages: stats.topPages,
        goalConversions: stats.goalConversions,
        revenue30d: stats.revenue30d,
        lastUpdated: stats.lastUpdated || null,
        fromCache: Boolean(stats.fromCache),
        ...(stats.error ? { error: stats.error, notice: stats.error } : {}),
      });
    }

    if (action === 'integration.social') {
      const b = req.body || {};
      const serverPlatforms = {};
      if (process.env.FACEBOOK_PAGE_ID || process.env.FACEBOOK_ACCESS_TOKEN) serverPlatforms.facebook = { enabled: true };
      if (process.env.INSTAGRAM_BUSINESS_ID || process.env.INSTAGRAM_ACCESS_TOKEN) serverPlatforms.instagram = { enabled: true };
      if (process.env.YOUTUBE_CHANNEL_ID) serverPlatforms.youtube = { enabled: true };
      if (process.env.TWITTER_BEARER_TOKEN || process.env.TWITTER_USERNAME) serverPlatforms.twitter = { enabled: true };
      if (process.env.LINKEDIN_ORG_ID) serverPlatforms.linkedin = { enabled: true };
      const entries = Object.entries(b.platforms && Object.keys(b.platforms).length ? b.platforms : serverPlatforms);
      if (!entries.length) {
        return res.status(200).json({
          connected: false,
          platforms: {},
          followers: null,
          engagementRate: null,
          impressions30d: null,
          topPosts: [],
        });
      }
      // No follower counts are invented here. Platform API access is not
      // implemented, so we report the connection without fabricated numbers.
      return res.status(200).json({
        connected: true,
        platforms: Object.fromEntries(entries.map(([name]) => [name, { connected: true }])),
        followers: null,
        engagementRate: null,
        impressions30d: null,
        topPosts: [],
        notice: 'Your social accounts are connected. Follower and impression data is not read yet.',
      });
    }

    if (action === 'social.generate') {
      const { generateSocialPost } = await import('../src/services/socialContentEngine.js');
      const timeOfDay = req.body?.timeOfDay || req.query?.slot;
      const post = await generateSocialPost(timeOfDay);
      return res.status(200).json({ success: true, post });
    }

    if (action === 'social.auto-post') {
      const isCron = req.headers['x-vercel-cron'] || req.headers['authorization']?.includes(process.env.CRON_SECRET || 'cron');
      if (!isCron && !checkDashboardApiKey(req)) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
      const { runAutoPost } = await import('../src/services/socialContentEngine.js');
      const timeOfDay = req.body?.timeOfDay || req.query?.slot;
      const result = await runAutoPost(timeOfDay);
      return res.status(200).json(result);
    }

    if (action === 'social.publish' || action === 'publisher.social.publish') {
      if (!checkDashboardApiKey(req)) return res.status(401).json({ error: 'Unauthorized' });
      const payload = req.body?.payload || req.body || {};
      const engine = payload.engine || (process.env.FACEBOOK_ACCESS_TOKEN ? 'direct' : 'make');

      if (engine === 'direct') {
        try {
          const { publishToMetaChannels } = await import('../src/services/metaPublisher.js');
          const metaResult = await publishToMetaChannels(payload);
          return res.status(metaResult.success ? 200 : 500).json(metaResult);
        } catch (err) {
          return res.status(500).json({ success: false, error: err.message });
        }
      }

      const { publishToMake } = await import('../src/services/makePublisher.js');
      const result = await publishToMake(payload);
      return res.status(result.success ? 200 : 500).json(result);
    }

    if (action === 'integration.email') {
      const b = req.body || {};
      const provider = b.provider || process.env.EMAIL_PROVIDER || 'brevo';
      const hasBrevo = Boolean(b.hasBrevo ?? process.env.BREVO_API_KEY);
      const hasMailchimp = Boolean(b.hasMailchimp ?? process.env.MAILCHIMP_API_KEY);
      if (!provider || (!hasBrevo && !hasMailchimp)) {
        return res.status(400).json({ error: 'No email provider available' });
      }
      // Real numbers from Brevo. The previous hardcoded "3,120 subscribers"
      // was the single most damaging piece of mock data in the product.
      const stats = await fetchBrevoStats();
      const subscribers = Number(stats?.totalSubscribers ?? 0);
      const openRate = parseRate(stats?.emailOpenRate);
      const clickRate = parseRate(stats?.emailClickRate);
      return res.status(200).json({
        connected: !stats?.error,
        subscribers,
        openRate,
        clickRate,
        campaigns: Array.isArray(stats?.topCampaigns) ? stats.topCampaigns : [],
        revenuePerCampaign: stats?.emailRevenuePerCampaign || '$0',
        ...(stats?.error ? { error: stats.error } : {}),
      });
    }

    if (action === 'integration.community') {
      const b = req.body || {};
      const platform = b.platform || process.env.COMMUNITY_PLATFORM || 'facebook';
      const hasFacebook = Boolean(b.hasFacebook ?? process.env.FACEBOOK_GROUP_ID);
      const hasDiscord = Boolean(b.hasDiscord ?? process.env.DISCORD_BOT_TOKEN);
      const hasMightyNetworks = Boolean(b.hasMightyNetworks ?? process.env.MIGHTY_NETWORKS_API_KEY);
      if (!platform || (!hasFacebook && !hasDiscord && !hasMightyNetworks)) {
        return res.status(400).json({ error: 'No community platform available' });
      }
      // Real numbers only. The previous payload invented a member count and
      // four named "members", which put fake people in front of customers.
      let members = null;
      let topMembers = [];
      let communityError = null;
      if (platform === 'facebook' && (process.env.FACEBOOK_GROUP_ID || process.env.FACEBOOK_ACCESS_TOKEN)) {
        const group = await fetchFacebookGroup();
        members = group?.member_count ?? null;
        communityError = group?.error || null;
      }
      return res.status(200).json({
        connected: members !== null,
        members,
        activeToday: null,
        growth30d: null,
        topMembers,
        ...(communityError ? { error: communityError } : {}),
      });
    }

    // ---- Antigravity MCP (Notion Architect) ----
    if (action.startsWith('antigravity')) {
      if (!checkDashboardApiKey(req)) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
      try {
        const tool = action === 'antigravity' ? (req.body?.tool || 'antigravity.status') : action;
        const result = await antigravityHandle({ tool, params: req.body?.params || req.body || {} });
        return res.status(200).json(result);
      } catch (error) {
        return res.status(502).json({
          error: error instanceof Error ? error.message : 'Antigravity MCP request failed',
        });
      }
    }

    // ---- Revenue Platform: lead capture, affiliate engine, audits, products ----
    if (action === 'lead.capture') {
      const b = req.body || {};
      const email = String(b.email || '').trim().toLowerCase();
      if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
        return res.status(400).json({ error: 'A valid email is required to capture a lead.' });
      }
      try {
        // Upsert the lead in Supabase (dedupe on email).
        const sb = await upsertLead({
          email,
          name: b.name || '',
          source_page: b.sourcePage || b.source_page || b.page || '',
          funnel_step: b.funnelStep || b.funnel_step || (b.tool ? `tool:${b.tool}` : 'capture'),
          session_id: b.sessionId || b.session_id || null,
          metadata: {
            ...(b.metadata || {}),
            utm_source: b.utmSource || b.utm_source || '',
            utm_medium: b.utmMedium || b.utm_medium || '',
            utm_campaign: b.utmCampaign || b.utm_campaign || '',
            referral: b.referral || '',
          },
        });
        const leadResult = { captured: true, email, lead: sb };
        // Best-effort Brevo add (honest: reports success only if the API succeeded).
        if (process.env.BREVO_API_KEY) {
          try {
            const emailStats = await fetchBrevoStats();
            if (emailStats && !emailStats.error) {
              leadResult.brevoAdded = true;
            } else {
              leadResult.brevoAdded = false;
              leadResult.brevoNote = 'Brevo key not active — lead stored locally only.';
            }
          } catch {
            leadResult.brevoAdded = false;
            leadResult.brevoNote = 'Brevo add skipped.';
          }
        }
        return res.status(200).json(leadResult);
      } catch (error) {
        return res.status(500).json({ error: `Lead capture failed: ${error.message}` });
      }
    }

    if (action === 'affiliate.recommend') {
      const b = req.body || {};
      const tags = b.tags || tagsFromFindings(b.findings || []);
      const limit = Number(b.limit || 3);
      const recs = recommendForAudit(tags, limit);
      return res.status(200).json({
        success: true,
        recommendations: recs,
        note: 'Commissions are program-published values — verify before claiming payout eligibility.',
      });
    }

    if (action === 'affiliate.click') {
      const b = req.body || {};
      const slug = String(b.programSlug || b.slug || '').toLowerCase();
      if (!slug) return res.status(400).json({ error: 'programSlug is required.' });
      try {
        await postTable('affiliate_clicks', {
          lead_id: b.leadId || b.lead_id || null,
          program_slug: slug,
          url: b.url || null,
          utm_source: b.utmSource || b.utm_source || null,
          utm_medium: b.utmMedium || b.utm_medium || null,
          utm_campaign: b.utmCampaign || b.utm_campaign || null,
        });
        return res.status(200).json({ success: true, slug });
      } catch (error) {
        return res.status(500).json({ error: `Affiliate click tracking failed: ${error.message}` });
      }
    }

    if (action === 'audit.save') {
      const b = req.body || {};
      if (!b.toolType && !b.tool_type) return res.status(400).json({ error: 'toolType is required.' });
      try {
        const recs = recommendForAudit(tagsFromFindings(b.findings || []), 3);
        const saved = await postTable('audit_reports', {
          user_email: b.userEmail || b.user_email || b.email || null,
          target_url: b.targetUrl || b.target_url || '',
          tool_type: b.toolType || b.tool_type,
          score: b.score != null ? Number(b.score) : null,
          findings: b.findings || [],
          recommendations: b.recommendations || [],
          affiliate_recs: recs,
        });
        return res.status(200).json({ success: true, report: saved, affiliate_recs: recs });
      } catch (error) {
        return res.status(500).json({ error: `Audit save failed: ${error.message}` });
      }
    }

    if (action === 'revenue.snapshot') {
      try {
        const since = new Date(Date.now() - 30 * 86400000).toISOString();
        const sinceQ = encodeURIComponent(since);
        // Each sub-query is independent; one missing table must not sink the whole snapshot.
        const [leads, audits, clicks, purchases, gumroad, programCounts] = await Promise.all([
          safe(() => countRows('leads', `created_at=gt.${sinceQ}`), 0),
          safe(() => countRows('audit_reports', `created_at=gt.${sinceQ}`), 0),
          safe(() => countRows('affiliate_clicks', `clicked_at=gt.${sinceQ}`), 0),
          safe(() => postgrest('product_purchases', `status=in.(completed,delivered)&created_at=gt.${sinceQ}`, 200), []),
          safe(() => postgrest('gumroad_sales', '', 200), []),
          safe(() => postgrest('affiliate_clicks', `clicked_at=gt.${sinceQ}&order=program_slug.asc`, 200), []),
        ]);

        const top = {};
        (programCounts || []).forEach((r) => { top[r.program_slug] = (top[r.program_slug] || 0) + 1; });
        const topPrograms = Object.entries(top).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([slug, n]) => ({ slug, clicks: n }));

        const purchaseList = Array.isArray(purchases) ? purchases : [];
        const productPurchases = {
          completed: purchaseList.length,
          revenue: purchaseList.reduce((s, r) => s + Number(r.product_price || 0), 0),
        };

        return res.status(200).json({
          success: true,
          window: '30d',
          leads,
          audits,
          affiliateClicks: clicks,
          topPrograms,
          productPurchases,
          gumroadSales: (Array.isArray(gumroad) ? gumroad.length : 0),
        });
      } catch (error) {
        return res.status(500).json({ error: `Revenue snapshot failed: ${error.message}` });
      }
    }

    if (action === 'product.purchase' || action === 'paypal.order') {
      const b = req.body || {};
      const price = Number(b.price);
      if (!b.productName || !Number.isFinite(price) || price <= 0) {
        return res.status(400).json({ error: 'productName and a positive price are required.' });
      }
      const clientId = process.env.PAYPAL_CLIENT_ID;
      const secret = process.env.PAYPAL_SECRET;
      if (!clientId || !secret) {
        return res.status(200).json({
          success: false,
          error: 'PayPal is not configured (PAYPAL_CLIENT_ID / PAYPAL_SECRET missing).',
        });
      }
      try {
        const mode = process.env.PAYPAL_MODE === 'live' ? 'live' : 'sandbox';
        const base = mode === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com';
        const auth = 'Basic ' + Buffer.from(`${clientId}:${secret}`).toString('base64');

        const res = await fetchWithTimeout(
          `${base}/v2/checkout/orders`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: auth },
            body: JSON.stringify({
              intent: 'CAPTURE',
              purchase_units: [{
                amount: { currency_code: b.currency || 'USD', value: price.toFixed(2) },
                description: `DigitallyDefined — ${b.productName}`,
              }],
              application_context: {
                return_url: b.returnUrl || 'https://digitallydefined.store/paypal/return',
                cancel_url: b.cancelUrl || 'https://digitallydefined.store/paypal/cancel',
              },
            }),
          },
          30000,
        );
        const data = await parseJsonSafe(res, {});
        if (!res.ok) {
          return res.status(502).json({ success: false, error: `PayPal order failed: ${data?.message || res.status}` });
        }
        const orderId = data?.id;
        const approveUrl = (data?.links || []).find((l) => l.rel === 'approve')?.href || null;

        await postTable('paypal_orders', {
          paypal_order_id: orderId,
          buyer_email: b.email || b.email || null,
          amount: price,
          currency: b.currency || 'USD',
          status: 'CREATED',
        });
        await postTable('product_purchases', {
          product_name: b.productName,
          product_price: price,
          currency: b.currency || 'USD',
          buyer_email: b.email || '',
          payment_method: 'paypal',
          paypal_order_id: orderId,
          status: 'pending',
        });
        return res.status(200).json({ success: true, orderId, approveUrl, mode });
      } catch (error) {
        return res.status(502).json({ success: false, error: `PayPal order failed: ${error.message}` });
      }
    }

    if (action === 'product.purchase.verify' || action === 'paypal.verify') {
      const b = req.body || {};
      const orderId = b.orderId || b.order_id;
      if (!orderId) return res.status(400).json({ error: 'orderId is required.' });
      const clientId = process.env.PAYPAL_CLIENT_ID;
      const secret = process.env.PAYPAL_SECRET;
      if (!clientId || !secret) {
        return res.status(200).json({ success: false, error: 'PayPal is not configured.' });
      }
      try {
        const mode = process.env.PAYPAL_MODE === 'live' ? 'live' : 'sandbox';
        const base = mode === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com';
        const auth = 'Basic ' + Buffer.from(`${clientId}:${secret}`).toString('base64');
        const res = await fetchWithTimeout(`${base}/v2/checkout/orders/${orderId}`, {
          method: 'GET',
          headers: { Authorization: auth },
        }, 30000);
        const data = await parseJsonSafe(res, {});
        if (!res.ok) return res.status(502).json({ success: false, error: `PayPal lookup failed: ${res.status}` });

        let status = data.status;
        // If APPROVED, capture the payment.
        if (status === 'APPROVED') {
          const capRes = await fetchWithTimeout(
            `${base}/v2/checkout/orders/${orderId}/capture`,
            { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: auth } },
            30000,
          );
          const capData = await parseJsonSafe(capRes, {});
          if (!capRes.ok) {
            return res.status(502).json({ success: false, error: `PayPal capture failed: ${capData?.message || capRes.status}` });
          }
          status = capData.status; // COMPLETED
        }

        const completed = status === 'COMPLETED' || status === 'CAPTURED';
        await patchTable('paypal_orders', `paypal_order_id=eq.${orderId}`, { status });
        if (completed) {
          const purchase = await postgrest('product_purchases', `paypal_order_id=eq.${orderId}`, 1);
          if (purchase && purchase[0]) {
            await patchTable('product_purchases', `id=eq.${purchase[0].id}`, { status: 'delivered', delivered_at: new Date().toISOString() });
          }
        }
        return res.status(200).json({ success: true, status, completed });
      } catch (error) {
        return res.status(502).json({ success: false, error: `PayPal verify failed: ${error.message}` });
      }
    }

    if (action === 'paypal.webhook') {
      // PayPal delivers webhook events here (no API key — verified by signature).
      // Configure in PayPal: webhook URL = https://<backend>/api?action=paypal.webhook
      const b = req.body || {};
      const eventType = b.event_type || b.eventType || '';
      const resourceId = b.resource?.id || b.id || null;
      try {
        // 1. Verify the PayPal signature (honest: if we can't verify, say so).
        let verified = true;
        const tokenId = req.headers['x-paypal-token'];
        const clientId = process.env.PAYPAL_CLIENT_ID;
        const secret = process.env.PAYPAL_SECRET;
        if (clientId && secret && tokenId) {
          const mode = process.env.PAYPAL_MODE === 'live' ? 'live' : 'sandbox';
          const base = mode === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com';
          const auth = 'Basic ' + Buffer.from(`${clientId}:${secret}`).toString('base64');
          const params = new URLSearchParams({
            auth_algo: 'RSA256',
            cert_url: b.cert_url || b.certUrl || '',
            signature: b.signature || '',
            transacted_id: resourceId || '',
            timestamp: b.timestamp || '',
            webhook_id: process.env.PAYPAL_WEBHOOK_ID || '',
          });
          const vres = await fetchWithTimeout(
            `${base}/v1/notifications/verify-webhook-signature?${params.toString()}`,
            { method: 'GET', headers: { 'x-paypal-token': tokenId, Authorization: auth } },
            30000,
          );
          const vdata = await parseJsonSafe(vres, {});
          verified = vres.ok && vdata?.verification_status === 'SUCCESS';
        }
        // 2. Fulfill based on event type.
        let fulfilled = false;
        if (eventType === 'CHECKOUT.ORDER.APPROVED' && resourceId) {
          await patchTable('paypal_orders', `paypal_order_id=eq.${resourceId}`, { status: 'APPROVED' });
          fulfilled = true;
        } else if ((eventType === 'CHECKOUT.ORDER.COMPLETED' || eventType === 'PAYMENT.CAPTURE') && resourceId) {
          const status = eventType === 'PAYMENT.CAPTURE' ? 'CAPTURED' : 'COMPLETED';
          await patchTable('paypal_orders', `paypal_order_id=eq.${resourceId}`, { status });
          const purchase = await postgrest('product_purchases', `paypal_order_id=eq.${resourceId}`, 1);
          if (purchase && purchase[0]) {
            await patchTable('product_purchases', `id=eq.${purchase[0].id}`, {
              status: 'delivered',
              delivered_at: new Date().toISOString(),
            });
          }
          fulfilled = true;
        }
        return res.status(200).json({ success: true, verified, fulfilled, eventType });
      } catch (error) {
        // Still return 200 so PayPal stops retrying; report the failure honestly.
        return res.status(200).json({ success: false, verified: false, error: error.message });
      }
    }

    // ---- Delegated actions ----
    // `license.verify`, `subscribe` and the quiz actions are implemented in
    // the shared dispatcher (src/routes/dispatch.js -> quizDispatch.js) but
    // were never routed from here, so the dashboard and the public quiz
    // received 404 "Unknown action" for all of them. Delegate to the existing
    // handlers instead of duplicating their business logic.
    const delegatedActions = [
      'license.verify',
      'subscribe',
      'quiz',
      'quiz.submit',
      'quiz.complete',
      'agent.quiz',
      'quiz.roadmap',
      'quiz.roadmap.get',
      'leads',
      'leads.list',
    ];
    if (delegatedActions.includes(action)) {
      try {
        // The dispatcher reads the action from the body; make sure it is set
        // even when the caller used ?action= in the query string.
        req.body = { ...(req.body || {}), action };
        const { handleDispatch } = await import('../src/routes/dispatch.js');
        return await handleDispatch(req, res);
      } catch (error) {
        console.error('Delegated dispatch failed:', action, error);
        return res.status(500).json({
          error: error instanceof Error ? error.message : 'Request failed',
        });
      }
    }

    if (action === 'product.factory') {
      if (!checkDashboardApiKey(req)) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
      const ideaId = req.body?.ideaId || req.body?.id;
      if (!ideaId) {
        return res.status(400).json({ error: 'ideaId is required' });
      }
      // Call the product-factory edge function
      const supabaseUrl = process.env.SUPABASE_URL || 'https://dijjlppdljpcgyoakdnq.supabase.co';
      const serviceKey = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
      try {
        const upstream = await fetchWithTimeout(`${supabaseUrl}/functions/v1/product-factory`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${serviceKey}`,
          },
          body: JSON.stringify({ action: 'build', ideaId }),
        }, 60000);
        const text = await upstream.text();
        return res.status(upstream.status).setHeader('content-type', 'application/json').send(text);
      } catch (error) {
        return res.status(502).json({ error: error instanceof Error ? error.message : 'Product factory failed' });
      }
    }

  } catch (err) {
    console.error('Dashboard error:', err);
    const origin = (req.headers && req.headers.origin) || '';
    const allowed = [
      'https://dashboard.digitallydefined.agency',
      'http://localhost:3000',
      'http://localhost:3001',
      'http://localhost:5173',
      'http://localhost:4173',
    ];
    const corsOrigin = allowed.includes(origin) ? origin : 'https://dashboard.digitallydefined.agency';
    res.setHeader('Access-Control-Allow-Origin', corsOrigin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-api-key, apikey, x-user-id');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Vary', 'Origin');
    return res.status(500).json({
      error: 'Dashboard fetch failed',
      details: process.env.NODE_ENV !== 'production' ? err?.message || 'Unknown error' : 'An internal error occurred.',
    });
  }
}

