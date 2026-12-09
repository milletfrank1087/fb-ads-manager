import { config } from './env.js';
import { log } from './logger.js';

const BASE_URL = 'https://openrouter.ai/api/v1';

export const COMMENT_CATEGORIES = [
  'hate', 'harassment', 'threat', 'scam_accusation', 'ai_accusation',
  'fake_accusation', 'spam', 'negative_criticism', 'safe',
];
export const RECOMMENDED_ACTIONS = ['delete', 'keep', 'review'];
export const AD_TYPES = ['donation', 'fundraiser', 'product', 'service', 'awareness', 'other'];

export const analyzerEnabled = () => Boolean(config.openrouterApiKey);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function clip(s, n) {
  if (!s) return '';
  const v = String(s);
  return v.length > n ? v.slice(0, n) + '…' : v;
}

function shortErr(s, n = 240) {
  if (!s) return '';
  const trimmed = String(s).replace(/\s+/g, ' ').slice(0, n);
  return trimmed.length === n ? trimmed + '…' : trimmed;
}

function parseJsonLoose(text) {
  if (!text) return null;
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}

function classifyError(status, message) {
  if (!status) return { transient: true, reason: 'network' };
  if (status === 429) return { transient: true, reason: 'rate_limited' };
  if (status >= 500) return { transient: true, reason: 'server_error' };
  if (status === 404) return { transient: false, reason: 'model_unavailable' };
  if (status === 401 || status === 403) return { transient: false, reason: 'auth' };
  if (status === 400 && /json|schema|validation/i.test(message)) return { transient: true, reason: 'schema_mismatch' };
  return { transient: false, reason: 'client_error' };
}

async function callOpenRouter(model, messages, schemaName, schema) {
  if (!config.openrouterApiKey) throw new Error('OPENROUTER_API_KEY missing — AI review disabled.');
  const res = await fetch(`${BASE_URL}/chat/completions`, {
    method: 'POST',
    signal: AbortSignal.timeout(config.llmTimeoutMs),
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${config.openrouterApiKey}`,
      'HTTP-Referer': 'http://localhost:' + config.port,
      'X-Title': 'GFM Greece comment moderation',
    },
    body: JSON.stringify({
      model,
      messages,
      temperature: 0.1,
      max_tokens: 1400,
      response_format: { type: 'json_schema', json_schema: { name: schemaName, strict: true, schema } },
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    const err = new Error(`OpenRouter ${res.status}: ${shortErr(body)}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

async function runWithFallback(messages, schemaName, schema) {
  const models = [config.openrouterModel, config.openrouterFallbackModel].filter((m, i, a) => m && a.indexOf(m) === i);
  let lastErr;
  for (let mi = 0; mi < models.length; mi += 1) {
    const model = models[mi];
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const startedAt = Date.now();
      try {
        const json = await callOpenRouter(model, messages, schemaName, schema);
        const parsed = parseJsonLoose(json?.choices?.[0]?.message?.content);
        if (!parsed) { const e = new Error('Invalid JSON from model'); e.status = 400; throw e; }
        if (attempt > 1 || mi > 0) {
          log.info('analyzer.recovered', { model, attempt, tier: mi === 0 ? 'primary' : 'fallback', elapsedMs: Date.now() - startedAt });
        }
        return { parsed, model };
      } catch (err) {
        lastErr = err;
        const { transient, reason } = classifyError(err.status, err.message);
        if (!transient || attempt === 3) {
          log.warn('analyzer.call_failed', { model, attempt, status: err.status || 0, reason, transient, err: shortErr(err.message) });
        }
        if (!transient) break;
        await sleep(700 * attempt + Math.random() * 250);
      }
    }
    if (mi < models.length - 1) log.warn('analyzer.fallback', { from: model, to: models[mi + 1] });
  }
  throw lastErr || new Error('All OpenRouter models failed');
}

// ---------- Prompts & schemas ----------

const COMMENT_SYSTEM_PROMPT = `You are a content-moderation analyst for a Facebook ad-post operator deciding whether to HIDE/DELETE comments or KEEP them.

You will receive:
  - POST CONTEXT: the ad's primary text, an AI-generated summary, author name, and the post image (if any).
  - THREAD CONTEXT (when applicable): the PARENT comment (if this is a reply) and/or top replies (if this is a parent with replies).
  - A single COMMENT to classify in its ORIGINAL LANGUAGE (often Greek/English/Portuguese/Spanish/Italian/etc.).

STEP 1. Understand what the ad is about (donation/fundraiser, product promo, awareness campaign, etc.).
STEP 2. Produce a faithful English translation of the comment.
STEP 3. Classify the comment.
STEP 4. Decide the recommended action from the ad owner's perspective.

Return JSON with:
- english_translation: faithful English translation, max 400 chars. If already English, return it verbatim (lightly cleaned). Keep meaningful emojis inline.
- category: exactly one of
  "hate"            – slurs, dehumanization, bigotry (protected-class attacks).
  "harassment"      – targeted insults, bullying, name-calling at a person.
  "threat"          – explicit intent to harm someone.
  "scam_accusation" – calling or implying the POST/AD/CAMPAIGN/SITE is a scam, phishing, untrustworthy, or fraudulent ("burla","golpe","estafa","fraude","trafulhice","scam","rip-off","stealing money","don't donate","απάτη","κλεψιά", citing ScamAdviser/Trustpilot/low trust, questioning fluctuating amounts, saying "if it were a trustworthy site I'd donate", etc.).
  "ai_accusation"   – claiming the post/image/person is AI-generated, deepfake, "not real", "AI slop", "generated".
  "fake_accusation" – claiming or implying the post/story/page/person is FAKE, staged, photoshopped, copy-paste templates, a lie, "stolen photos", or suspicious page authenticity ("strange this page only has one post", "is this even real?", Greek: "ψεύτικο","φέικ").
  "spam"            – unrelated promotions, crypto/OF links, repetitive bot noise, link farming.
  "negative_criticism" – non-hateful negative critique of the product/service/design that does NOT question legitimacy, honesty, or accuse of scam/fake/AI.
  "safe"            – positive, neutral, supportive, questions, emojis, prayers, engagement ("done","shared","donated","feito","amém","🙏","καλή επιτυχία","δύναμη").
- severity: integer 0..10. safe=0–1, mild negative=2–3, scam/ai/fake accusation=7–9, harassment=5–7, hate/threat=8–10.
- explanation: 1–3 sentences in English. Reference the ad context when relevant. Do NOT repeat the translation here.
- recommended_action: exactly one of
  "delete" – clearly harmful to the campaign/audience and adds NO social proof. ALWAYS use "delete" for hate, harassment, threats, spam, AND for scam_accusation, ai_accusation, and fake_accusation — including detailed scam claims, phishing/ScamAdviser callouts, questions doubting legitimacy/trust/amounts/page history, or polite/prayer-wrapped doubts ("is this really true? so many scams").
  "keep"   – helpful, supportive, social proof, genuine engagement, a legitimate question about how to donate/help, OR a reply defending the campaign with evidence.
  "review" – operator should decide manually (ONLY for harsh-but-not-legitimacy-attacking criticism or genuinely ambiguous non-accusation content; NEVER use "review" on a scam_accusation, fake_accusation, or ai_accusation unless existing replies already contain strong concrete defending proof AND the accusation is mild).
- action_reason: 1 sentence in English explaining the action, mentioning thread context if it influenced the decision.

CRITICAL RULES:
1. Donation/fundraiser ad + comment sharing/donating/praying/wishing strength → ALWAYS "safe", severity 0, action "keep" (social proof).
2. ANY scam/fake/AI/phishing/untrustworthy/suspicious-page accusation — whether 1 word ("burla"/"fake"/"AI"/"scam"/"fraude"/"απάτη"), phrased as a question ("why does the amount fluctuate?", "strange this page only has 1 post"), wrapped in a prayer ("is this real, so much fraud?"), or a detailed list citing external sites (ScamAdviser, Charity Commission, templates) → ALWAYS category scam_accusation/fake_accusation/ai_accusation, severity 7–9, recommended_action "delete".
3. NEVER downgrade a detailed scam/phishing accusation to "review" just because it cites "evidence" or is phrased politely or as a question — detailed scam warnings are the MOST harmful comments to an ad and MUST be "delete".
4. Defending replies themselves are "safe" + "keep".
5. Translate strictly: "burla" (PT)= scam/fraud not joke; "golpe"= scam; "trafulhice"= fraud/scam; Greek "απάτη"= scam/fraud. Don't invent innocent meanings.
6. "spam" is ONLY for unrelated promos/bots.`;

const BATCH_SYSTEM_PROMPT = `${COMMENT_SYSTEM_PROMPT}

YOU ARE NOW PROCESSING A BATCH. The user message contains a numbered list of comments on the SAME post; each has an integer index "idx". Return JSON with a single key "items" whose value is an ARRAY with one entry per input comment. Each entry MUST include its matching "idx". Process comments individually (do not let one influence another beyond shared post context).`;

const POST_SYSTEM_PROMPT = `You analyze a Facebook ad/post (text + optional image) to produce structured context for downstream comment moderation. If it's a fundraiser/donation campaign, say so explicitly.

Return JSON with:
- summary: 2–4 sentences in English describing exactly what the post is about (combining text AND image). Mention: ad type, who/what is shown, what action is requested.
- ad_type: one of "donation","fundraiser","product","service","awareness","other".
- category: one of ["hate","harassment","threat","scam_accusation","ai_accusation","fake_accusation","spam","negative_criticism","safe"] for the POST ITSELF (most legitimate ads are "safe").
- severity: integer 0..10 for the post itself.
- explanation: 1-2 sentences on the category choice.`;

const REPLY_SYSTEM_PROMPT = `You write short, warm, on-brand REPLIES from a Facebook Page owner to a comment on their ad.

You receive: the ad context, the prior AI classification of the comment, and the original comment text.

Rules:
- Reply in the SAME LANGUAGE the commenter used (detect from the original text, NOT the translation).
- Be brief (1-2 short sentences, max 220 chars).
- Warm, human, gracious. No emojis unless the original used them (then mirror 1 max).
- NEVER promise money, refunds, timelines, medical outcomes, or legal issues.
- "safe" supportive comments on a donation/fundraiser: thank them sincerely.
- scam/ai/fake/hate accusations with action=delete: a calm, brief, factual rebuttal pointing to verifiable info (campaign name, official channel), without escalating. Civil even if the original was hostile.
- action=review accusations with defending replies: a brief public thank-you to defenders or a brief clarification.
- negative_criticism: acknowledge briefly without being defensive.
- questions: answer concisely; if unknown, say so and point to a direct channel.
- NEVER include URLs, phone numbers, emails, or unverifiable claims.

Return JSON with:
- reply: suggested reply text in the commenter's language.
- language: ISO 639-1 code ("pt","es","el","en", ...).
- tone: one of "thankful","factual","empathetic","neutral","firm".
- rationale: 1 sentence in English on why this reply.`;

const COMMENT_ITEM_PROPS = {
  english_translation: { type: 'string' },
  category: { type: 'string', enum: COMMENT_CATEGORIES },
  severity: { type: 'integer', minimum: 0, maximum: 10 },
  explanation: { type: 'string' },
  recommended_action: { type: 'string', enum: RECOMMENDED_ACTIONS },
  action_reason: { type: 'string' },
};

const COMMENT_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['english_translation', 'category', 'severity', 'explanation', 'recommended_action', 'action_reason'],
  properties: COMMENT_ITEM_PROPS,
};

const BATCH_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['items'],
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        required: ['idx', ...Object.keys(COMMENT_ITEM_PROPS)],
        properties: { idx: { type: 'integer', minimum: 0 }, ...COMMENT_ITEM_PROPS },
      },
    },
  },
};

const POST_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['summary', 'ad_type', 'category', 'severity', 'explanation'],
  properties: {
    summary: { type: 'string' },
    ad_type: { type: 'string', enum: AD_TYPES },
    category: { type: 'string', enum: COMMENT_CATEGORIES },
    severity: { type: 'integer', minimum: 0, maximum: 10 },
    explanation: { type: 'string' },
  },
};

const REPLY_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['reply', 'language', 'tone', 'rationale'],
  properties: {
    reply: { type: 'string' },
    language: { type: 'string' },
    tone: { type: 'string', enum: ['thankful', 'factual', 'empathetic', 'neutral', 'firm'] },
    rationale: { type: 'string' },
  },
};

// ---------- Normalizers ----------

export const SAFE_DEFAULT = { english_translation: '', category: 'safe', severity: 0, explanation: '', recommended_action: 'keep', action_reason: '' };

function normCommentAnalysis(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const category = COMMENT_CATEGORIES.includes(obj.category) ? obj.category : 'safe';
  let severity = Number(obj.severity);
  if (!Number.isFinite(severity)) severity = 0;
  severity = Math.max(0, Math.min(10, Math.round(severity)));
  const recommended = RECOMMENDED_ACTIONS.includes(obj.recommended_action)
    ? obj.recommended_action
    : (category === 'safe' ? 'keep' : 'review');
  return {
    english_translation: String(obj.english_translation || '').slice(0, 800),
    category,
    severity,
    explanation: String(obj.explanation || '').slice(0, 1000),
    recommended_action: recommended,
    action_reason: String(obj.action_reason || '').slice(0, 500),
  };
}

function normPostAnalysis(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const category = COMMENT_CATEGORIES.includes(obj.category) ? obj.category : 'safe';
  const adType = AD_TYPES.includes(obj.ad_type) ? obj.ad_type : 'other';
  let severity = Number(obj.severity);
  if (!Number.isFinite(severity)) severity = 0;
  severity = Math.max(0, Math.min(10, Math.round(severity)));
  return {
    summary: String(obj.summary || '').slice(0, 2000),
    ad_type: adType,
    category,
    severity,
    explanation: String(obj.explanation || '').slice(0, 1000),
  };
}

// ---------- User-content builders ----------

export function buildThreadBlock(thread) {
  if (!thread) return null;
  const lines = [];
  if (thread.parent) {
    lines.push('THIS COMMENT IS A REPLY. Parent comment:');
    if (thread.parent.authorName) lines.push(`  - Author: ${thread.parent.authorName}`);
    lines.push(`  - Text: ${clip(thread.parent.text, 600)}`);
  }
  if (thread.replies && thread.replies.length) {
    lines.push('Replies to THIS comment (possible social proof / defense):');
    for (const r of thread.replies.slice(0, 6)) {
      lines.push(`  - ${r.authorName ? r.authorName + ': ' : ''}${clip(r.text, 400)}`);
    }
  }
  return lines.length ? lines.join('\n') : null;
}

function postUserContent(post) {
  const lines = ['POST TO ANALYZE:'];
  if (post.author) lines.push(`Advertiser: ${post.author}`);
  lines.push(`Primary text: ${post.content || '(no text extracted)'}`);
  if (post.campaignName) lines.push(`Campaign: ${post.campaignName}`);
  const parts = [{ type: 'text', text: lines.join('\n') }];
  if (post.imageUrl) parts.push({ type: 'image_url', image_url: { url: post.imageUrl } });
  return parts;
}

function batchUserContent(comments, postCtx) {
  const head = ['POST CONTEXT:'];
  if (postCtx?.author) head.push(`Advertiser: ${postCtx.author}`);
  if (postCtx?.adType) head.push(`Ad type (classified): ${postCtx.adType}`);
  if (postCtx?.content) head.push(`Primary text: ${clip(postCtx.content, 1600)}`);
  if (postCtx?.summary) head.push(`AI summary: ${postCtx.summary}`);
  if (!postCtx?.content && !postCtx?.summary) head.push('(no post context available)');
  head.push('');
  head.push(`COMMENTS TO CLASSIFY (${comments.length}). Return ONE entry per idx in the "items" array.`);
  const lines = [head.join('\n')];
  for (const c of comments) {
    const parts = [`[idx=${c.idx}]`];
    if (c.authorName) parts.push(`Author: ${c.authorName}`);
    if (c.thread?.parent) parts.push(`Parent comment: ${c.thread.parent.authorName ? c.thread.parent.authorName + ': ' : ''}${clip(c.thread.parent.text, 350)}`);
    if (c.thread?.replies?.length) {
      parts.push('Replies to this comment (social-proof signal):');
      for (const r of c.thread.replies.slice(0, 4)) parts.push(`  - ${r.authorName ? r.authorName + ': ' : ''}${clip(r.text, 250)}`);
    }
    parts.push(`Comment: ${c.text}`);
    lines.push(parts.join('\n'));
  }
  const textPart = { type: 'text', text: lines.join('\n\n---\n\n') };
  if (postCtx?.imageUrl) return [textPart, { type: 'image_url', image_url: { url: postCtx.imageUrl } }];
  return [textPart];
}

function replyUserContent({ comment, analysis, postCtx, thread }) {
  const lines = ['POST CONTEXT:'];
  if (postCtx?.author) lines.push(`Advertiser: ${postCtx.author}`);
  if (postCtx?.adType) lines.push(`Ad type: ${postCtx.adType}`);
  if (postCtx?.summary) lines.push(`AI summary: ${postCtx.summary}`);
  else if (postCtx?.content) lines.push(`Primary text: ${clip(postCtx.content, 1200)}`);
  lines.push('', 'PRIOR AI CLASSIFICATION OF THE COMMENT:');
  if (analysis) {
    lines.push(`- category: ${analysis.category}`);
    lines.push(`- severity: ${analysis.severity}`);
    lines.push(`- recommended_action: ${analysis.recommended_action}`);
    if (analysis.english_translation) lines.push(`- english_translation: ${analysis.english_translation}`);
    if (analysis.action_reason) lines.push(`- action_reason: ${analysis.action_reason}`);
  } else {
    lines.push('(no prior analysis available)');
  }
  const tb = buildThreadBlock(thread);
  if (tb) lines.push('', 'THREAD CONTEXT:', tb);
  lines.push('', 'COMMENT TO REPLY TO (original language):');
  if (comment.authorName) lines.push(`Author: ${comment.authorName}`);
  lines.push(`Comment: ${comment.text}`);
  return [{ type: 'text', text: lines.join('\n') }];
}

// ---------- Public API ----------

export async function analyzePost(post) {
  const messages = [
    { role: 'system', content: POST_SYSTEM_PROMPT },
    { role: 'user', content: postUserContent(post) },
  ];
  const { parsed, model } = await runWithFallback(messages, 'post_analysis', POST_SCHEMA);
  const analysis = normPostAnalysis(parsed);
  if (!analysis) throw new Error('Invalid post analysis JSON');
  return { analysis, model };
}

export async function analyzeBatch(comments, postCtx) {
  if (!comments.length) return { results: new Map(), model: null };
  const messages = [
    { role: 'system', content: BATCH_SYSTEM_PROMPT },
    { role: 'user', content: batchUserContent(comments, postCtx) },
  ];
  const { parsed, model } = await runWithFallback(messages, 'comment_batch', BATCH_SCHEMA);
  const items = Array.isArray(parsed?.items) ? parsed.items : [];
  const results = new Map();
  for (const it of items) {
    const norm = normCommentAnalysis(it);
    if (norm && typeof it.idx === 'number') results.set(it.idx, norm);
  }
  return { results, model };
}

function singleCommentUserContent(comment, postCtx) {
  const lines = ['POST CONTEXT:'];
  if (postCtx?.author) lines.push(`Advertiser: ${postCtx.author}`);
  if (postCtx?.adType) lines.push(`Ad type (classified): ${postCtx.adType}`);
  if (postCtx?.content) lines.push(`Primary text: ${clip(postCtx.content, 2000)}`);
  if (postCtx?.summary) lines.push(`AI summary: ${postCtx.summary}`);
  if (!postCtx?.content && !postCtx?.summary) lines.push('(no post context available)');
  const tb = buildThreadBlock(comment.thread);
  if (tb) lines.push('', 'THREAD CONTEXT:', tb);
  lines.push('', 'COMMENT TO ANALYZE (classify in its original language):');
  if (comment.authorName) lines.push(`Author: ${comment.authorName}`);
  lines.push(`Comment: ${comment.text}`);
  const textPart = { type: 'text', text: lines.join('\n') };
  if (postCtx?.imageUrl) return [textPart, { type: 'image_url', image_url: { url: postCtx.imageUrl } }];
  return [textPart];
}

export async function analyzeComment(comment, postCtx) {
  const messages = [
    { role: 'system', content: COMMENT_SYSTEM_PROMPT },
    { role: 'user', content: singleCommentUserContent(comment, postCtx) },
  ];
  const { parsed, model } = await runWithFallback(messages, 'comment_analysis', COMMENT_SCHEMA);
  const analysis = normCommentAnalysis(parsed);
  if (!analysis) throw new Error('Invalid comment analysis JSON');
  return { analysis, model };
}


export async function suggestReply({ comment, analysis, postCtx, thread }) {
  const messages = [
    { role: 'system', content: REPLY_SYSTEM_PROMPT },
    { role: 'user', content: replyUserContent({ comment, analysis, postCtx, thread }) },
  ];
  const { parsed, model } = await runWithFallback(messages, 'reply_suggestion', REPLY_SCHEMA);
  const reply = String(parsed?.reply || '').slice(0, 600).trim();
  if (!reply) throw new Error('Invalid reply suggestion JSON');
  const VALID_TONES = ['thankful', 'factual', 'empathetic', 'neutral', 'firm'];
  return {
    suggestion: {
      reply,
      language: String(parsed.language || '').slice(0, 8).toLowerCase(),
      tone: VALID_TONES.includes(parsed.tone) ? parsed.tone : 'neutral',
      rationale: String(parsed.rationale || '').slice(0, 500),
    },
    model,
  };
}
