function requireLiveCronPosts() {
  const flag = String(process.env.LIVE_CRON_POSTS || process.env.CRON_LIVE_POSTS || '0').trim().toLowerCase();
  return flag === '1' || flag === 'true' || flag === 'yes';
}

function guardLivePost(result) {
  if (!requireLiveCronPosts()) {
    return { ...result, ok: false, target: result.target, error: 'Live cron posts are disabled. Set LIVE_CRON_POSTS=1 after wiring tokens.', liveDisabled: true };
  }
  return null;
}

function safeMetaImport() {
  try {
    const mod = require('../config/meta.json');
    return mod && mod.facebook ? mod.facebook : {};
  } catch {
    return {};
  }
}

const FACEBOOK_API = 'https://graph.facebook.com/v21.0';

function getPageToken() {
  const fromEnv = (process.env.FACEBOOK_ACCESS_TOKEN || '').trim();
  if (fromEnv) return fromEnv;
  const fromMeta = safeMetaImport();
  return (fromMeta.access_token || '').trim();
}

function getGroupId() {
  const fromEnv = process.env.FACEBOOK_GROUP_ID || '';
  if (fromEnv) return fromEnv;
  const fromMeta = safeMetaImport();
  return fromMeta.group_id || '';
}

function getPageId() {
  const fromEnv = process.env.FACEBOOK_PAGE_ID || '';
  if (fromEnv) return fromEnv;
  const fromMeta = safeMetaImport();
  return fromMeta.page_id || '';
}

function headers() {
  const token = getPageToken();
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
}

export async function postToPage(message) {
  const guard = guardLivePost({ target: 'facebook-page' });
  if (guard) return guard;
  try {
    const pageId = getPageId();
    const token = getPageToken();
    const res = await fetch(`https://graph.facebook.com/v21.0/${pageId}/feed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message, access_token: token }),
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    if (!res.ok) throw new Error(data?.error?.message || text || `Facebook post error ${res.status}`);
    return { target: 'facebook-page', ok: true, postId: data.id };
  } catch (err) {
    return { target: 'facebook-page', ok: false, error: err.message };
  }
}

export async function postToGroup(message) {
  const guard = guardLivePost({ target: 'facebook-group' });
  if (guard) return guard;
  try {
    const groupId = getGroupId();
    const token = getPageToken();
    const res = await fetch(`https://graph.facebook.com/v21.0/${groupId}/feed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message, access_token: token }),
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    if (!res.ok) throw new Error(data?.error?.message || text || `Facebook group post error ${res.status}`);
    return { target: 'facebook-group', ok: true, postId: data.id };
  } catch (err) {
    return { target: 'facebook-group', ok: false, error: err.message };
  }
}

export async function publishToFacebook(options = {}) {
  const {
    message = '',
    toPage = false,
    toGroup = false,
  } = options;

  const results = [];
  const errors = [];

  if (toPage) {
    try {
      const pageResult = await postToPage(message);
      results.push({ target: 'page', ...pageResult });
    } catch (e) {
      errors.push({ target: 'page', error: e.message });
    }
  }

  if (toGroup) {
    try {
      const groupResult = await postToGroup(message);
      results.push({ target: 'group', ...groupResult });
    } catch (e) {
      errors.push({ target: 'group', error: e.message });
    }
  }

  return {
    ok: results.length > 0,
    results,
    errors,
  };
}

export const facebookEnv = {
  hasToken: !!getPageToken(),
  hasPageId: !!getPageId(),
  hasGroupId: !!getGroupId(),
};
