// Cloudflare Pages Function: /api/community
//
// One anonymous data-collection endpoint for every community feature: filing
// timelines, RFE reports, downgrade/switch outcomes, cost brackets, monthly
// polls, the milestone wall, open questions, and post-green-card plans.
// No email, no receipt numbers, no identity — every record is aggregate fodder.
//
//   POST {type, ...fields}         → stored as cd:<type>:<uuid>, TTL 2 years
//   GET  ?type=X[&cat=][&pollId=]  → per-type aggregates (wall returns latest 20)
//   GET  ?type=question + Bearer ADMIN_TOKEN → raw questions (owner only)
//
// Shares the SUBSCRIBERS namespace under cd:/crl: — subscriber-listing consumers
// must skip both prefixes.

const CATS = ['EB1', 'EB2', 'EB3', 'EW', 'EB4', 'SR', 'EB5', 'EB5R', 'EB5H', 'EB5I',
  'F1', 'F2A', 'F2B', 'F3', 'F4'];
const COUNTRIES = ['China', 'India', 'Taiwan', 'Mexico', 'Philippines', 'Other'];
const CENTERS = ['NSC', 'TSC', 'Potomac', 'MSC', 'other-center', 'guangzhou', 'other-consulate', 'unknown'];
const TIMELINE_KEYS = ['filed', 'receipt', 'biometrics', 'ead', 'interview', 'approved'];
const RFE_TYPES = ['medical', 'financial', 'relationship', 'other'];
const SWITCH_ACTIONS = ['downgrade', 'upgrade', 'switched', 'porting', 'premium', 'none'];
const SWITCH_OUTCOMES = ['faster', 'same', 'regret', 'pending'];
const COST_BRACKETS = ['lt5k', 'b5to10k', 'b10to15k', 'gt15k'];
const POSTGC_PLANS = ['buy-home', 'change-job', 'move-state', 'naturalize', 'none'];
const TTL_S = 730 * 24 * 3600;
const IP_DAILY_CAP = 20;

// UI-15（2026-11-11 用户拍板）：评论关闭写入、只读观察 4 周（观察期自上线日
// 起算）。开启时 POST type=comment 一律 403 {"error":"comments_paused"}；
// commentLike 与 timeline/rfe/switch/cost/poll/wall/question/postgc 全部
// 不受影响，GET 读取照常。恢复写入：把 COMMENTS_PAUSED 改回 false 即可
// （仅此一处开关），前端闸在 src/CommunityPage.jsx 的 BulletinTalk，同批恢复。
// UI-C1 裁决 A（2026-12-09 用户点选）：观察期满，恢复评论写入。
const COMMENTS_PAUSED = false;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });

const isDate = (v) => typeof v === 'string' && /^20\d{2}-\d{2}-\d{2}$/.test(v) && !isNaN(Date.parse(v));

// Wall messages: no links, no phone-ish digit runs, hard length cap. Conservative
// on purpose — a public wall with zero moderation must fail closed.
const sanitizeWallMsg = (msg) => {
  if (typeof msg !== 'string') return '';
  const t = msg.trim().slice(0, 60);
  if (/https?:|www\.|\.com|\.cn|\d{6,}|微信|weixin|wx|vx|qq/i.test(t)) return '';
  return t;
};

// 排期讨论区的评论：同样的零审核前提下 fail closed（禁链接/联系方式），但允许更长。
const sanitizeCommentMsg = (msg) => {
  if (typeof msg !== 'string') return '';
  const t = msg.trim().slice(0, 300);
  if (/https?:|www\.|\.com|\.cn|\d{6,}|微信|weixin|wx|vx|qq/i.test(t)) return '';
  return t;
};
const sanitizeName = (name) => {
  if (typeof name !== 'string') return '';
  const t = name.trim().slice(0, 16);
  if (/https?:|www\.|\.com|\.cn|\d{6,}|微信|weixin|wx|vx|qq/i.test(t)) return '';
  return t;
};

export async function onRequestPost(context) {
  const { request, env } = context;

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  try {
    const rlKey = `crl:${ip}:${new Date().toISOString().slice(0, 10)}`;
    const n = parseInt((await env.SUBSCRIBERS.get(rlKey)) || '0', 10);
    if (n >= IP_DAILY_CAP) return json({ error: 'rate limited' }, 429);
    await env.SUBSCRIBERS.put(rlKey, String(n + 1), { expirationTtl: 86400 });
  } catch { /* limiter must never block reporting */ }

  let body;
  try {
    const raw = await request.text();
    if (raw.length > 2048) return json({ error: 'too large' }, 413);
    body = JSON.parse(raw);
  } catch { return json({ error: 'bad json' }, 400); }

  const type = body.type;

  // UI-15 后端闸：暂停期 comment 写入直接拒绝。旧缓存页面的发帖框收到 403 后
  // 走 UI-10 的拒收文案，不会静默失败。恢复方法见上方 COMMENTS_PAUSED 注释。
  if (COMMENTS_PAUSED && type === 'comment') {
    return json({ error: 'comments_paused' }, 403);
  }

  const cat = CATS.includes(body.cat) ? body.cat : null;
  const country = COUNTRIES.includes(body.country) ? body.country : 'Other';
  let rec = null;

  if (type === 'timeline') {
    if (!cat) return json({ error: 'cat required' }, 400);
    const dates = {};
    for (const k of TIMELINE_KEYS) {
      if (isDate(body.dates?.[k])) dates[k] = body.dates[k];
    }
    if (!dates.filed) return json({ error: 'filed date required' }, 400);
    // Chronology sanity: every later milestone must not precede filing.
    for (const k of Object.keys(dates)) {
      if (dates[k] < dates.filed && k !== 'filed') return json({ error: 'dates out of order' }, 400);
    }
    const center = CENTERS.includes(body.center) ? body.center : 'unknown';
    const path = body.path === 'cp' ? 'cp' : 'aos';
    rec = { cat, country, path, center, dates };
  } else if (type === 'rfe') {
    if (!cat) return json({ error: 'cat required' }, 400);
    const got = body.got === true;
    const rfeType = got && RFE_TYPES.includes(body.rfeType) ? body.rfeType : null;
    if (got && !rfeType) return json({ error: 'rfeType required' }, 400);
    rec = { cat, country, got, rfeType };
  } else if (type === 'switch') {
    if (!cat) return json({ error: 'cat required' }, 400);
    const action = SWITCH_ACTIONS.includes(body.action) ? body.action : null;
    const outcome = action && action !== 'none' && SWITCH_OUTCOMES.includes(body.outcome) ? body.outcome : null;
    if (!action) return json({ error: 'action required' }, 400);
    rec = { cat, country, action, outcome };
  } else if (type === 'cost') {
    if (!cat) return json({ error: 'cat required' }, 400);
    if (!COST_BRACKETS.includes(body.bracket)) return json({ error: 'bracket required' }, 400);
    rec = { cat, country, bracket: body.bracket };
  } else if (type === 'poll') {
    const pollId = typeof body.pollId === 'string' && /^[a-z0-9-]{4,40}$/.test(body.pollId) ? body.pollId : null;
    const choice = typeof body.choice === 'string' && /^[a-z0-9-]{1,24}$/.test(body.choice) ? body.choice : null;
    if (!pollId || !choice) return json({ error: 'pollId/choice required' }, 400);
    rec = { pollId, choice, cat, country };
  } else if (type === 'wall') {
    const days = Number(body.days);
    if (!Number.isFinite(days) || days < 0 || days > 15000) return json({ error: 'days required' }, 400);
    rec = { cat, country, days: Math.round(days), message: sanitizeWallMsg(body.message) };
  } else if (type === 'question') {
    const text = typeof body.text === 'string' ? body.text.trim().slice(0, 200) : '';
    if (text.length < 4) return json({ error: 'text required' }, 400);
    rec = { cat, country, text };
  } else if (type === 'postgc') {
    if (!POSTGC_PLANS.includes(body.plan)) return json({ error: 'plan required' }, 400);
    rec = { cat, country, plan: body.plan };
  } else if (type === 'comment') {
    const text = sanitizeCommentMsg(body.message);
    if (text.length < 2) return json({ error: 'message required' }, 400);
    rec = { cat, country, name: sanitizeName(body.name), message: text, likes: 0 };
    // 回复只做一层：回复的是回复时，挂到最顶层那条上，replyTo 记被回复人的昵称。
    if (body.parentId !== undefined && body.parentId !== null) {
      const pid = typeof body.parentId === 'string' && /^[a-zA-Z0-9-]{8,64}$/.test(body.parentId) ? body.parentId : null;
      if (!pid) return json({ error: 'bad parentId' }, 400);
      try {
        const praw = await env.SUBSCRIBERS.get(`cd:comment:${pid}`);
        if (!praw) return json({ error: 'parent not found' }, 404);
        const par = JSON.parse(praw);
        rec.parentId = par.parentId || pid;
        rec.replyTo = sanitizeName(par.name);
      } catch { return json({ error: 'failed' }, 500); }
    }
  } else if (type === 'commentLike') {
    // 点赞是对既有记录的原地 +1，不走下面的「新建记录」路径。KV 读改写有并发丢失
    // 的可能，这个规模可接受；重新 put 会刷新 TTL——被点赞的评论活得更久，符合直觉。
    const likeId = typeof body.id === 'string' && /^[a-zA-Z0-9-]{8,64}$/.test(body.id) ? body.id : null;
    if (!likeId) return json({ error: 'id required' }, 400);
    const likeKey = `cd:comment:${likeId}`;
    try {
      const raw = await env.SUBSCRIBERS.get(likeKey);
      if (!raw) return json({ error: 'not found' }, 404);
      const r = JSON.parse(raw);
      r.likes = (r.likes || 0) + 1;
      await env.SUBSCRIBERS.put(likeKey, JSON.stringify(r), { expirationTtl: TTL_S });
      return json({ ok: true, likes: r.likes });
    } catch { return json({ error: 'failed' }, 500); }
  } else {
    return json({ error: 'unknown type' }, 400);
  }

  rec.ts = new Date().toISOString();
  const id = (crypto.randomUUID && crypto.randomUUID()) || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  await env.SUBSCRIBERS.put(`cd:${type}:${id}`, JSON.stringify(rec), { expirationTtl: TTL_S });
  return json({ ok: true });
}

async function listType(env, type) {
  const out = [];
  let cursor;
  do {
    const list = await env.SUBSCRIBERS.list({ prefix: `cd:${type}:`, cursor });
    for (const k of list.keys) {
      try {
        const rec = JSON.parse(await env.SUBSCRIBERS.get(k.name));
        if (rec) out.push(rec);
      } catch { /* skip */ }
    }
    cursor = list.list_complete ? null : list.cursor;
  } while (cursor);
  return out;
}

const median = (arr) => {
  if (!arr.length) return null;
  const s = arr.slice().sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);

export async function onRequestGet(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const type = url.searchParams.get('type');
  const cat = url.searchParams.get('cat');

  if (type === 'question') {
    // Raw text only for the owner — public exposure of free text is an abuse vector.
    const auth = request.headers.get('Authorization') || '';
    if (!env.ADMIN_TOKEN || auth !== `Bearer ${env.ADMIN_TOKEN}`) return json({ error: 'unauthorized' }, 401);
    const rows = await listType(env, 'question');
    return json({ total: rows.length, questions: rows.sort((a, b) => (b.ts || '').localeCompare(a.ts || '')) });
  }

  if (type === 'timeline') {
    const rows = (await listType(env, 'timeline')).filter((r) => !cat || r.cat === cat);
    const durTo = (k) => rows.filter((r) => r.dates.filed && r.dates[k])
      .map((r) => daysBetween(r.dates.filed, r.dates[k])).filter((d) => d >= 0 && d < 4000);
    const byCenter = {};
    for (const r of rows) byCenter[r.center] = (byCenter[r.center] || 0) + 1;
    return json({
      total: rows.length,
      medians: { receipt: median(durTo('receipt')), ead: median(durTo('ead')), interview: median(durTo('interview')), approved: median(durTo('approved')) },
      counts: { receipt: durTo('receipt').length, ead: durTo('ead').length, interview: durTo('interview').length, approved: durTo('approved').length },
      byCenter,
    });
  }

  if (type === 'rfe') {
    const rows = (await listType(env, 'rfe')).filter((r) => !cat || r.cat === cat);
    const types = {};
    for (const r of rows) if (r.got && r.rfeType) types[r.rfeType] = (types[r.rfeType] || 0) + 1;
    return json({ total: rows.length, gotRfe: rows.filter((r) => r.got).length, types });
  }

  if (type === 'switch') {
    const rows = (await listType(env, 'switch')).filter((r) => !cat || r.cat === cat);
    const actions = {}, outcomes = {};
    for (const r of rows) {
      actions[r.action] = (actions[r.action] || 0) + 1;
      if (r.outcome) outcomes[r.outcome] = (outcomes[r.outcome] || 0) + 1;
    }
    return json({ total: rows.length, actions, outcomes });
  }

  if (type === 'cost') {
    const rows = (await listType(env, 'cost')).filter((r) => !cat || r.cat === cat);
    const brackets = {};
    for (const r of rows) brackets[r.bracket] = (brackets[r.bracket] || 0) + 1;
    return json({ total: rows.length, brackets });
  }

  if (type === 'poll') {
    const pollId = url.searchParams.get('pollId') || '';
    const rows = (await listType(env, 'poll')).filter((r) => r.pollId === pollId);
    const choices = {};
    for (const r of rows) choices[r.choice] = (choices[r.choice] || 0) + 1;
    return json({ total: rows.length, choices });
  }

  if (type === 'comment') {
    // 评论需要带 id（点赞要用），listType 丢弃了 key，这里单独列
    const out = [];
    let cursor;
    do {
      const list = await env.SUBSCRIBERS.list({ prefix: 'cd:comment:', cursor });
      for (const k of list.keys) {
        try {
          const rec = JSON.parse(await env.SUBSCRIBERS.get(k.name));
          if (rec) out.push({ id: k.name.slice('cd:comment:'.length), ...rec });
        } catch { /* skip */ }
      }
      cursor = list.list_complete ? null : list.cursor;
    } while (cursor);
    out.sort((a, b) => (b.ts || '').localeCompare(a.ts || ''));
    return json({
      total: out.length,
      comments: out.slice(0, 300).map((r) => ({
        id: r.id, name: r.name || '', message: r.message || '',
        cat: r.cat || '', ts: r.ts, likes: r.likes || 0,
        parentId: r.parentId || null, replyTo: r.replyTo || '',
      })),
    });
  }

  if (type === 'wall') {
    const rows = await listType(env, 'wall');
    rows.sort((a, b) => (b.ts || '').localeCompare(a.ts || ''));
    return json({ total: rows.length, entries: rows.slice(0, 20).map((r) => ({ days: r.days, message: r.message || '', cat: r.cat || '', ts: r.ts })) });
  }

  if (type === 'postgc') {
    const rows = await listType(env, 'postgc');
    const plans = {};
    for (const r of rows) plans[r.plan] = (plans[r.plan] || 0) + 1;
    return json({ total: rows.length, plans });
  }

  return json({ error: 'unknown type' }, 400);
}
