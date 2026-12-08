// GFM ad discovery & auto-tracking tests. Run: node --test server/test/postsDiscovery.test.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-automod-test-'));
process.env.DATA_DIR = tmpDir;
process.env.DB_FILE = 'test-automod.db';
process.env.FB_SYSTEM_USER_ACCESS_TOKEN ||= 'test-token';
process.env.FB_TARGET_PAGE_ID ||= '1363808276826222';
process.env.FB_PRIMARY_ACCOUNT_ID ||= 'act_3936327343175633';

const { store } = await import('../lib/store.js');
const { fb } = await import('../lib/fbClient.js');
const { isGfmAd, initialTrackedAt, discoverAdPosts } = await import('../lib/posts.js');

after(() => {
  try { store.db.close(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

test('isGfmAd matches all GFM medical appeals and excludes Stateside campaigns', () => {
  assert.equal(isGfmAd({
    name: 'Grace UK - FB - Raw Shock 06 Hallway IV',
    campaign: { name: 'GBM Grace - UK - Dec 2026' },
    creative: { object_story_spec: { link_data: { link: 'https://ukw.risehope.online/' } } },
  }), true);

  assert.equal(isGfmAd({
    name: 'Mariana PT - FB - Raw Shock 03 Recliner',
    campaign: { name: 'GBM Mariana - Portugal (PT) - 28 Nov v2' },
    creative: { object_story_spec: { link_data: { link: 'https://ptw.risehope.online/' } } },
  }), true);

  // Future medical fundraiser with generic campaign name linking to risehope.online
  assert.equal(isGfmAd({
    name: 'Video CTA v1',
    campaign: { name: 'Germany Test Campaign' },
    creative: { object_story_spec: { video_data: { call_to_action: { value: { link: 'https://esg.risehope.online/' } } } } },
  }), true);

  // Explicit exclusion even if Stateside tested a risehope.online domain
  assert.equal(isGfmAd({
    name: 'Stateside | v7 risehope domain | broad',
    campaign: { name: 'Stateside Partners | US | Farm Pixel | Warmup' },
    creative: { name: 'Stateside v7 risehope domain probe', object_story_spec: { link_data: { link: 'https://risehope.online/' } } },
  }), false);

  assert.equal(isGfmAd({
    name: 'Hook A v2 | Idle LLC $0 vs Monthly Payouts | LLC Link',
    campaign: { name: 'Stateside Partners | US | LLC Partner | Hook A Test' },
  }), false);
});

test('initialTrackedAt preserves recent post creation times (<=48h) and protects older backlogs', () => {
  const nowMs = Date.parse('2026-12-08T12:00:00.000Z');
  const nowIso = new Date(nowMs).toISOString();
  const twoHoursAgo = new Date(nowMs - 2 * 3600_000).toISOString();
  const tenDaysAgo = new Date(nowMs - 10 * 24 * 3600_000).toISOString();

  assert.equal(initialTrackedAt(twoHoursAgo, nowIso, nowMs), twoHoursAgo);
  assert.equal(initialTrackedAt(tenDaysAgo, nowIso, nowMs), nowIso);
  assert.equal(initialTrackedAt(null, nowIso, nowMs), nowIso);
});

test('discoverAdPosts auto-tracks all GFM ads across statuses, skips Stateside, and honours manual uncheck', async () => {
  const origGet = fb.get;
  const origBatch = fb.batch;
  const nowIso = new Date().toISOString();
  let phase = 1;

  const adsPhase1 = [
    {
      id: 'ad_pt_active',
      name: 'Mariana PT - FB - Raw Shock 06',
      effective_status: 'ACTIVE',
      campaign: { name: 'GBM Mariana - Portugal (PT) - 28 Nov v2' },
      creative: { effective_object_story_id: '1363808276826222_1001', object_story_spec: { link_data: { link: 'https://ptw.risehope.online/' } } },
    },
    {
      id: 'ad_uk_new',
      name: 'Grace UK - FB - Raw Shock 06',
      effective_status: 'PENDING_REVIEW',
      campaign: { name: 'GBM Grace - UK - Dec 2026' },
      creative: { effective_object_story_id: '1363808276826222_1002', object_story_spec: { link_data: { link: 'https://ukw.risehope.online/' } } },
    },
    {
      id: 'ad_uk_archived',
      name: 'GBM Grace UK - Gemini 1x1 - ad v3',
      effective_status: 'ARCHIVED',
      campaign: { name: 'GBM Grace - UK - Warmup (26 Nov)' },
      creative: { effective_object_story_id: '1363808276826222_1003', object_story_spec: { link_data: { link: 'https://ukw.risehope.online/' } } },
    },
    {
      id: 'ad_stateside',
      name: 'Hook A v2 | Idle LLC',
      effective_status: 'ACTIVE',
      campaign: { name: 'Stateside Partners | US | LLC Partner' },
      creative: { effective_object_story_id: '1363808276826222_2001' },
    },
  ];

  const adsPhase2 = [
    ...adsPhase1,
    {
      id: 'ad_uk_recliner',
      name: 'Grace UK - FB - Raw Shock 03 Recliner',
      effective_status: 'ACTIVE',
      campaign: { name: 'GBM Grace - UK - Dec 2026' },
      creative: { effective_object_story_id: '1363808276826222_1004', object_story_spec: { link_data: { link: 'https://ukw.risehope.online/' } } },
    },
  ];

  fb.get = async (reqPath) => {
    if (reqPath === '/me/adaccounts') {
      return { ok: true, body: { data: [{ id: 'act_3936327343175633', name: 'Main', account_status: 1 }] } };
    }
    throw new Error('Unexpected fb.get: ' + reqPath);
  };
  fb.batch = async (ops, ep) => {
    if (ep === 'GET:/act/ads') {
      const list = phase === 1 ? adsPhase1 : adsPhase2;
      return { ok: true, parsed: { a0: { ok: true, body: { data: list } } } };
    }
    if (ep === 'GET:/posts/meta') {
      const parsed = {};
      for (const op of ops) {
        const id = op.relative_url.split('?')[0];
        parsed[op.name] = {
          ok: true,
          body: {
            id,
            message: `Post ${id}`,
            permalink_url: `https://facebook.com/${id}`,
            created_time: id.endsWith('1003') ? '2026-11-26T12:00:00.000Z' : nowIso,
          },
        };
      }
      return { ok: true, parsed };
    }
    throw new Error('Unexpected fb.batch: ' + ep);
  };

  try {
    const r1 = await discoverAdPosts({ force: true });
    assert.equal(r1.ok, true);
    assert.equal(r1.count, 4);
    assert.equal(r1.gfmCount, 3);
    assert.equal(r1.autoTracked, 3);

    const byId = Object.fromEntries(store.listPosts().map((p) => [p.id, p]));
    assert.equal(byId['1363808276826222_1001'].tracked, 1);
    assert.equal(byId['1363808276826222_1002'].tracked, 1);
    assert.equal(byId['1363808276826222_1003'].tracked, 1);
    assert.equal(byId['1363808276826222_1003'].ad_status, 'ENDED');
    assert.equal(byId['1363808276826222_2001'].tracked, 0);
    assert.equal(byId['1363808276826222_2001'].is_gfm, 0);

    // Operator explicitly untracks archived post 1003
    store.setTracked(['1363808276826222_1001', '1363808276826222_1002']);

    // Phase 2 adds newly launched GFM ad 1004; 1003 must remain untracked while 1004 auto-tracks
    phase = 2;
    const r2 = await discoverAdPosts({ force: false });
    assert.equal(r2.ok, true);
    assert.equal(r2.gfmCount, 4);
    assert.equal(r2.autoTracked, 1);

    const byId2 = Object.fromEntries(store.listPosts().map((p) => [p.id, p]));
    assert.equal(byId2['1363808276826222_1003'].tracked, 0);
    assert.equal(byId2['1363808276826222_1003'].untracked_by_human, 1);
    assert.equal(byId2['1363808276826222_1004'].tracked, 1);
  } finally {
    fb.get = origGet;
    fb.batch = origBatch;
  }
});
