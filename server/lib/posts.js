import { fb } from './fbClient.js';
import { store } from './store.js';
import { config } from './env.js';
import { log } from './logger.js';

const POST_FIELDS = 'id,message,created_time,permalink_url,full_picture';
const ALL_AD_STATUSES = [
  'ACTIVE', 'PAUSED', 'CAMPAIGN_PAUSED', 'ADSET_PAUSED',
  'IN_PROCESS', 'WITH_ISSUES', 'PENDING_REVIEW', 'PREAPPROVED',
  'DISAPPROVED', 'ARCHIVED',
];
const LIVE_OR_PAUSED_STATUSES = new Set([
  'ACTIVE', 'PAUSED', 'CAMPAIGN_PAUSED', 'ADSET_PAUSED',
  'IN_PROCESS', 'WITH_ISSUES', 'PENDING_REVIEW', 'PREAPPROVED',
]);

const NON_GFM_RE = /\b(stateside|llc\s*partner|owner\s*program|farm\s*pixel|prove you'?re american)\b/i;
const GFM_KEYWORDS_RE = /\b(gfm|gbm|glioblastom[ae]?|dipg|leuk[ae]m[ia]*|leucem[ia]*|glejak|sarcom[ae]?|tumou?r|cancer|cancro|imunoterap|immunotherap|dendritic|celulas dendriticas|iozk|mariana|grace|serafina|lucia|olivia|mia|natalia|carmen|willow|sofia|chloe|emily|hoperise)\b/i;
const GFM_HOST_RE = /(?:^|\.)risehope\.online$|hoperise|gofund/i;

const ACCOUNTS_CACHE_MS = 60 * 60 * 1000;
const RECENT_AD_POST_MS = 48 * 60 * 60 * 1000;
const MAX_AD_PAGES = 10;

let cachedAccounts = null;
let cachedAccountsAt = 0;

const pagePrefix = () => `${config.targetPageId}_`;

function optRegex(name) {
  const raw = (process.env[name] || '').trim();
  if (!raw) return null;
  try { return new RegExp(raw, 'i'); } catch { return null; }
}

function creativeLinks(creative) {
  const spec = creative?.object_story_spec || {};
  const af = creative?.asset_feed_spec || {};
  const links = [
    spec.link_data?.link,
    spec.link_data?.call_to_action?.value?.link,
    spec.video_data?.call_to_action?.value?.link,
    ...(Array.isArray(af.link_urls) ? af.link_urls.map((u) => u?.website_url) : []),
  ];
  return links.filter(Boolean);
}

// Identifies RiseHope / medical-fundraiser ("GFM") ads on the ad account and excludes
// unrelated campaigns (e.g. Stateside Partners US LLC tests) even if they probe shared domains.
export function isGfmAd(ad, postBody = null) {
  const labelText = [ad?.campaign?.name, ad?.name, ad?.creative?.name].filter(Boolean).join(' ');
  const customExclude = optRegex('CM_GFM_EXCLUDE_REGEX');
  if (NON_GFM_RE.test(labelText) || (customExclude && customExclude.test(labelText))) return false;

  const customInclude = optRegex('CM_GFM_INCLUDE_REGEX');
  if (customInclude && customInclude.test(labelText)) return true;
  if (GFM_KEYWORDS_RE.test(labelText)) return true;

  for (const rawUrl of creativeLinks(ad?.creative)) {
    try {
      const u = new URL(rawUrl);
      if (GFM_HOST_RE.test(u.hostname) || GFM_HOST_RE.test(rawUrl)) return true;
    } catch {
      if (GFM_HOST_RE.test(String(rawUrl))) return true;
    }
  }
  if (postBody?.message && GFM_KEYWORDS_RE.test(postBody.message) && !NON_GFM_RE.test(postBody.message)) {
    return true;
  }
  return false;
}

export function initialTrackedAt(createdTimeIso, nowIso, nowMs = Date.now()) {
  const ms = createdTimeIso ? Date.parse(createdTimeIso) : NaN;
  if (Number.isFinite(ms) && ms <= nowMs + 3_600_000 && (nowMs - ms) <= RECENT_AD_POST_MS) {
    return createdTimeIso;
  }
  return nowIso;
}

function postRow(p, source, extra = {}) {
  return {
    id: p.id,
    source,
    message: p.message ?? null,
    permalink_url: p.permalink_url ?? null,
    picture_url: p.full_picture ?? null,
    created_time: p.created_time ? new Date(p.created_time).toISOString() : null,
    ...extra,
  };
}

const AD_FIELDS = 'id,name,effective_status,campaign{name},creative{effective_object_story_id,object_story_id,name,object_story_spec{link_data{link,call_to_action{value{link}}},video_data{call_to_action{value{link}}}},asset_feed_spec{link_urls}}';
const AD_FILTER = JSON.stringify([{ field: 'effective_status', operator: 'IN', value: ALL_AD_STATUSES }]);

// Every ad account the system-user token can see (cached 1h unless forced).
// FB_AD_ACCOUNT_IDS narrows it to a comma-separated list if set.
async function adAccounts(force = false) {
  if (!force && cachedAccounts && (Date.now() - cachedAccountsAt) < ACCOUNTS_CACHE_MS) {
    return { ok: true, accounts: cachedAccounts };
  }
  const res = await fb.get('/me/adaccounts', { fields: 'id,name,account_status', limit: 100 }, 'GET:/me/adaccounts');
  if (!res.ok) return { ok: false, message: res.message || 'ad accounts read failed' };
  let accounts = res.body?.data || [];
  const only = (process.env.FB_AD_ACCOUNT_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (only.length) accounts = accounts.filter((a) => only.includes(a.id));
  cachedAccounts = accounts;
  cachedAccountsAt = Date.now();
  return { ok: true, accounts };
}

// Discovers all Page posts promoted by ads across allowed ad accounts (active, paused, pending,
// rejected, and archived), groups ads per post, and auto-tracks every GFM ad post on the account
// unless the operator explicitly untracked it.
export async function discoverAdPosts({ force = false } = {}) {
  const acc = await adAccounts(force);
  if (!acc.ok) return acc;
  if (!acc.accounts.length) return { ok: true, count: 0, gfmCount: 0, autoTracked: 0, accounts: 0 };

  const ads = [];
  const res = await fb.batch(
    acc.accounts.map((a, i) => ({ name: `a${i}`, relative_url: `${a.id}/ads?fields=${encodeURIComponent(AD_FIELDS)}&filtering=${encodeURIComponent(AD_FILTER)}&limit=200` })),
    'GET:/act/ads',
  );
  if (!res.ok) return { ok: false, message: res.message || 'ads read failed' };
  for (const [i, a] of acc.accounts.entries()) {
    const sub = res.parsed[`a${i}`];
    if (!sub?.ok) { log.warn('posts.discover.account_failed', { account: a.id, error: sub?.body?.error?.message }); continue; }
    const accountActive = Number(a.account_status) === 1;
    const push = (rows) => ads.push(...rows.map((ad) => ({ ...ad, accountName: a.name, accountActive })));
    push(sub.body?.data || []);
    let next = sub.body?.paging?.next ? sub.body.paging.cursors?.after : null;
    for (let page = 1; next && page < MAX_AD_PAGES; page += 1) {
      const more = await fb.get(`/${a.id}/ads`, { fields: AD_FIELDS, filtering: AD_FILTER, limit: 200, after: next }, 'GET:/act/ads');
      if (!more.ok) break;
      push(more.body?.data || []);
      next = more.body?.paging?.next ? more.body.paging.cursors?.after : null;
    }
  }

  const byPost = new Map();
  let foreignGfmAds = 0;
  for (const ad of ads) {
    const postId = ad.creative?.effective_object_story_id || ad.creative?.object_story_id;
    const gfm = isGfmAd(ad);
    if (!postId || !postId.startsWith(pagePrefix())) {
      if (gfm) foreignGfmAds += 1;
      continue;
    }
    const g = byPost.get(postId) || { ads: new Set(), campaigns: new Set(), active: false, liveOrPaused: false, hasGfm: false, nonGfmExcluded: false };
    g.ads.add(ad.name);
    if (ad.campaign?.name) g.campaigns.add(ad.campaign.name);
    if (ad.effective_status === 'ACTIVE' && ad.accountActive) g.active = true;
    if (LIVE_OR_PAUSED_STATUSES.has(ad.effective_status)) g.liveOrPaused = true;
    if (gfm) g.hasGfm = true;
    else if (NON_GFM_RE.test([ad?.campaign?.name, ad?.name, ad?.creative?.name].filter(Boolean).join(' '))) g.nonGfmExcluded = true;
    byPost.set(postId, g);
  }
  if (foreignGfmAds) log.warn('posts.discover.foreign_gfm_ads', { count: foreignGfmAds, pageId: config.targetPageId });

  const ids = [...byPost.keys()];
  const seen = new Set(ids);
  const existingById = new Map(store.listPosts().map((p) => [p.id, p]));
  for (const p of existingById.values()) {
    if (p.source === 'ad' && !seen.has(p.id)) store.db.prepare("UPDATE posts SET ad_status = 'ENDED' WHERE id = ?").run(p.id);
  }

  // Steady-state runs only hit Graph for post metadata on newly discovered or incomplete posts.
  const metaIds = force ? ids : ids.filter((id) => {
    const ex = existingById.get(id);
    return !ex || !ex.created_time || !ex.permalink_url;
  });
  let metaParsed = {};
  if (metaIds.length) {
    const meta = await fb.batch(
      metaIds.map((id, i) => ({ name: `p${i}`, relative_url: `${id}?fields=${POST_FIELDS}` })),
      'GET:/posts/meta',
      { tokenKind: 'page' },
    );
    if (!meta.ok && ids.some((id) => !existingById.has(id))) {
      return { ok: false, message: meta.message || 'post read failed' };
    }
    if (meta.ok) metaIds.forEach((id, i) => { if (meta.parsed[`p${i}`]?.ok) metaParsed[id] = meta.parsed[`p${i}`].body; });
  }

  const autoTrackStmt = store.db.prepare('UPDATE posts SET tracked = 1, tracked_at = COALESCE(tracked_at, ?) WHERE id = ? AND tracked = 0 AND untracked_by_human = 0');
  const nowIso = new Date().toISOString();
  let gfmCount = 0;
  let autoTracked = 0;
  for (const id of ids) {
    const g = byPost.get(id);
    const existing = existingById.get(id);
    const body = metaParsed[id] || { id };
    const msg = body.message ?? existing?.message ?? '';
    if (!g.hasGfm && !g.nonGfmExcluded && msg && GFM_KEYWORDS_RE.test(msg) && !NON_GFM_RE.test(msg)) {
      g.hasGfm = true;
    }
    const createdIso = body.created_time ? new Date(body.created_time).toISOString() : existing?.created_time || null;
    if (g.hasGfm) gfmCount += 1;

    store.upsertPost(postRow({ ...body, id }, 'ad', {
      ad_names: [...g.ads].join(' · '),
      campaign_names: [...g.campaigns].join(' · '),
      ad_status: g.active ? 'ACTIVE' : g.liveOrPaused ? 'PAUSED' : 'ENDED',
      is_gfm: g.hasGfm ? 1 : 0,
    }));

    if (g.hasGfm && !existing?.tracked && !existing?.untracked_by_human) {
      const info = autoTrackStmt.run(initialTrackedAt(createdIso, nowIso), id);
      if (info.changes > 0) autoTracked += 1;
    }
  }
  return { ok: true, count: ids.length, gfmCount, autoTracked };
}

async function discoverPagePosts() {
  const res = await fb.get(`/${config.targetPageId}/published_posts`, { fields: POST_FIELDS, limit: 50 }, 'GET:/page/published_posts', { tokenKind: 'page' });
  if (!res.ok) return { ok: false, message: res.message || 'page posts read failed' };
  const posts = res.body?.data || [];
  for (const p of posts) store.upsertPost(postRow(p, 'page'));
  return { ok: true, count: posts.length };
}

export async function discover({ force = false, includePage = true } = {}) {
  const ads = await discoverAdPosts({ force });
  const page = includePage ? await discoverPagePosts() : { ok: true, skipped: true };
  log.info('posts.discover', { ads: ads.count ?? ads.message, gfmAds: ads.gfmCount ?? 0, autoTracked: ads.autoTracked ?? 0, page: page.skipped ? 'skipped' : (page.count ?? page.message) });
  return { ok: ads.ok || page.ok, ads, page };
}

// Accepts "{pageId}_{postId}", a bare numeric post id, or a Facebook URL.
function parsePostRef(input) {
  const s = String(input || '').trim();
  if (!s) return { error: 'Paste a post link or ID.' };
  if (/^\d+_\d+$/.test(s)) return { id: s };
  if (/^\d+$/.test(s)) return { id: `${pagePrefix()}${s}` };
  const numeric = s.match(/(?:story_fbid=|fbid=|\/posts\/|\/videos\/|\/permalink\/)(\d{6,})/);
  if (numeric) return { id: `${pagePrefix()}${numeric[1]}` };
  const pfbid = s.match(/pfbid[0-9A-Za-z]+/);
  if (pfbid) {
    const known = store.listPosts().find((p) => (p.permalink_url || '').includes(pfbid[0]));
    if (known) return { id: known.id };
    return { error: 'That link uses a pfbid code that can’t be converted. Click "Refresh list" first, or paste the numeric post ID.' };
  }
  return { error: 'Couldn’t find a post ID in that text.' };
}

export async function addManual(input) {
  const ref = parsePostRef(input);
  if (ref.error) return { ok: false, message: ref.error };
  if (!ref.id.startsWith(pagePrefix())) return { ok: false, message: 'That post belongs to a different Page.' };
  const res = await fb.get(`/${ref.id}`, { fields: POST_FIELDS }, 'GET:/posts/manual', { tokenKind: 'page' });
  if (!res.ok) return { ok: false, message: res.message || 'Could not read that post with the Page token.' };
  const existing = store.getPost(ref.id);
  store.upsertPost(postRow({ ...res.body, id: ref.id }, existing?.source || 'manual', { is_gfm: existing?.is_gfm || 0 }));
  const tracked = store.listTrackedPosts().map((p) => p.id);
  store.setTracked([...new Set([...tracked, ref.id])]);
  return { ok: true, post: store.getPost(ref.id) };
}
