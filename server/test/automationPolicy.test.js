import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Isolate SQLite to a temp directory before importing modules that touch store.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-automod-policy-'));
process.env.DB_PATH = path.join(tmpDir, 'test-policy.db');

const { DEFAULT_POLICY, decide } = await import('../lib/automation.js');

test('DEFAULT_POLICY disables requireAiDelete for scam/ai/fake accusations', () => {
  for (const cat of ['scam_accusation', 'ai_accusation', 'fake_accusation']) {
    assert.equal(DEFAULT_POLICY[cat].action, 'delete', `${cat} action should be delete`);
    assert.equal(DEFAULT_POLICY[cat].minSeverity, 4, `${cat} minSeverity should be 4`);
    assert.equal(DEFAULT_POLICY[cat].requireAiDelete, false, `${cat} must not require AI delete`);
  }
  assert.equal(DEFAULT_POLICY.safe.action, 'off');
  assert.equal(DEFAULT_POLICY.negative_criticism.action, 'off');
});

test('decide auto-deletes scam/fake/ai accusations at severity >= 4 even when AI hedges with review', () => {
  const scamReview = { category: 'scam_accusation', severity: 9, recommended_action: 'review', is_hidden: 0 };
  assert.equal(decide(scamReview, DEFAULT_POLICY).action, 'delete');

  const fakeReview = { category: 'fake_accusation', severity: 7, recommended_action: 'review', is_hidden: 0 };
  assert.equal(decide(fakeReview, DEFAULT_POLICY).action, 'delete');

  const aiReview = { category: 'ai_accusation', severity: 5, recommended_action: 'review', is_hidden: 0 };
  assert.equal(decide(aiReview, DEFAULT_POLICY).action, 'delete');

  // Below minSeverity still skipped
  const lowSev = { category: 'scam_accusation', severity: 3, recommended_action: 'review', is_hidden: 0 };
  assert.equal(decide(lowSev, DEFAULT_POLICY).action, null);

  // Safe and negative_criticism remain off by default
  assert.equal(decide({ category: 'safe', severity: 0, recommended_action: 'keep', is_hidden: 0 }, DEFAULT_POLICY).action, null);
  assert.equal(decide({ category: 'negative_criticism', severity: 3, recommended_action: 'review', is_hidden: 0 }, DEFAULT_POLICY).action, null);
});
