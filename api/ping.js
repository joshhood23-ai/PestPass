// PestPass anonymous usage counter — receive endpoint.
// Receives one ping per app visit: { id: <random on-device install ID>, v: <app version> },
// where a visit is a fresh open or a return after 30+ minutes in the background
// (t: 'resume'), plus time pings carrying foreground seconds since the last
// flush (t: 'tick' every 20s while the app is visible and on hide; t: 'end'
// as the final flush on pagehide), and a feature-open ping (t: 'ev',
// e: <feature name>) fired when a user opens a feature — only the feature's
// name, counted in aggregate.
// A session is counted at visit start (open/resume, non-bot only): counting
// it on the end ping lost every session whose browser never delivered a
// hide/close event, which mobile browsers routinely skip (fix 2026-10-30).
// Stores ONLY: daily + total open counts, the set of SHA-256-hashed IDs (for unique
// counts), per-version open counts, session seconds, per-feature open counts,
// per-device-type visit counts bucketed from the request's user-agent (the
// user-agent itself is never stored), and — on visit pings that carry one —
// the exam state selected on the device (st: 'ga' | 'fl' | 'tx' | 'nc'), counted as
// per-state distinct-user sets plus per-state visit counts, so the owner can
// see which state's exams people are studying for.
// Bot/automated user-agents are counted in opens and in their device bucket, but
// their IDs NEVER enter the user sets — bots are not users, new or otherwise
// (directive 2026-10-24). The same applies to per-feature user sets.
// No IP addresses, no personal data, no study data.
// Backing store: Upstash Redis via its REST API (env: UPSTASH_REDIS_REST_URL/TOKEN,
// or the Vercel KV aliases KV_REST_API_URL/TOKEN).
//
// NOTE: this handler never async-iterates the request stream — on this Vercel runtime
// that hangs POST requests. It uses the runtime-parsed body (the client sends JSON),
// with a short bounded event-based fallback so a request can never hang here.
const crypto = require('crypto');

function redisConfig() {
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
  return url && token ? { url: url.replace(/\/$/, ''), token } : null;
}

// Counter days run midnight to midnight Eastern (the owner's timezone), not UTC
// (directive 2026-10-24).
function easternDay(date) {
  const p = {};
  new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(date || new Date()).forEach(x => { p[x.type] = x.value; });
  return p.year + '-' + p.month + '-' + p.day;
}

function parseBodyValue(b) {
  if (b == null) return null;
  if (typeof b === 'object' && !Buffer.isBuffer(b)) return b;
  const s = Buffer.isBuffer(b) ? b.toString('utf8') : String(b);
  try { return JSON.parse(s); } catch (e) { return null; }
}

// Coarse device class from the user-agent header. Only the bucket label is
// stored — never the user-agent string itself. Bot/automation first, because
// those agents often also carry platform tokens.
function deviceBucket(ua) {
  const s = String(ua || '');
  if (/bot|crawler|spider|crawling|headless|phantom|selenium|puppeteer|playwright|lighthouse|slurp|scraper|curl\/|wget|python-requests|python-urllib|axios|okhttp|go-http-client|java\/|libwww|httpclient/i.test(s)) return 'Bot / automated';
  if (/android/i.test(s)) return 'Android';
  if (/iphone|ipad|ipod/i.test(s)) return 'iPhone / iPad';
  if (/windows|macintosh|mac os x|linux|cros/i.test(s)) return 'Desktop';
  return 'Other';
}

// Origin guard (audit 2026-12-24): same rule as the Cloudflare port —
// foreign Origin/Referer host drops silently (204); absent headers count.
function foreignOrigin(req) {
  const h = req.headers || {};
  const raw = h.origin || h.referer;
  if (!raw) return false;
  try {
    const host = new URL(raw).hostname;
    return ['pestpass.app', 'www.pestpass.app', 'pest-pass.vercel.app'].indexOf(host) < 0;
  } catch (e) { return true; }
}

function readBody(req) {
  const parsed = parseBodyValue(req.body);
  if (parsed) return Promise.resolve(parsed);
  if (req.body != null) return Promise.resolve(null); // body present but unparseable
  // Fallback: collect the raw stream via events, bounded to 2.5s so we never hang.
  return new Promise(resolve => {
    const chunks = [];
    let done = false;
    const finish = v => { if (!done) { done = true; resolve(v); } };
    const timer = setTimeout(() => finish(null), 2500);
    try {
      req.on('data', c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on('end', () => { clearTimeout(timer); finish(parseBodyValue(Buffer.concat(chunks))); });
      req.on('error', () => { clearTimeout(timer); finish(null); });
    } catch (e) { clearTimeout(timer); finish(null); }
  });
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') { res.status(405).json({ error: 'POST only' }); return; }
  if (foreignOrigin(req)) { res.status(204).end(); return; }
  const cfg = redisConfig();
  if (!cfg) { res.status(503).json({ error: 'counter store not configured' }); return; }

  const body = await readBody(req);
  const id = body && typeof body.id === 'string' ? body.id : '';
  const v = body && typeof body.v === 'string' ? body.v : '?';
  if (!/^[A-Za-z0-9-]{16,64}$/.test(id) || !(v === '?' || /^v?\d{1,3}\.\d{1,3}$/.test(v))) {
    res.status(400).json({ error: 'bad ping' }); return;
  }

  const FEATURES = ['quiz', 'flashcards', 'spaced-review', 'study-guides', 'bookmarks',
    'visual-id', 'insect-id', 'photo-frenzy', 'bug-blitz', 'survival', 'beat-the-clock',
    'math-drill', 'boss-battle', 'mock-exam'];

  const day = easternDay();
  const hash = crypto.createHash('sha256').update(id).digest('hex');
  let pipeline;
  if (body.t === 'end' || body.t === 'tick') {
    // Time ping: foreground seconds accumulated since the last flush. Adds
    // time only — the session itself was already counted at visit start.
    // Bot/automated agents never add time (they are not users).
    const secs = Math.floor(Number(body.secs));
    if (!Number.isFinite(secs) || secs < 1 || secs > 43200) {
      res.status(400).json({ error: 'bad secs' }); return;
    }
    if (deviceBucket(req.headers && req.headers['user-agent']) === 'Bot / automated') {
      res.status(204).end(); return;
    }
    pipeline = [
      ['INCRBY', 'pp:time:total', secs],
      ['INCRBY', 'pp:time:day:' + day, secs]
    ];
  } else if (body.t === 'ev') {
    // Feature-open ping: aggregate counts per feature name (allowlisted).
    const e = typeof body.e === 'string' ? body.e : '';
    if (FEATURES.indexOf(e) < 0) {
      res.status(400).json({ error: 'bad feature' }); return;
    }
    const evBucket = deviceBucket(req.headers && req.headers['user-agent']);
    pipeline = [
      ['INCR', 'pp:feat:' + e + ':total'],
      ['INCR', 'pp:feat:' + e + ':day:' + day],
      ...(evBucket === 'Bot / automated' ? [] : [['SADD', 'pp:feat:' + e + ':users', hash]])
    ];
  } else if (body.t === undefined || body.t === 'resume') {
    // Open ping (no t) and resume ping (t: 'resume') both count as one visit.
    // Any other t is rejected below — an unknown type used to fall into
    // this branch and count as an open/session (audit5 A-3).
    // Bots still count as visits (opens + device bucket) but their IDs are kept
    // out of the user sets, so they never appear as users — new or returning.
    const bucket = deviceBucket(req.headers && req.headers['user-agent']);
    // Exam state picked on the device (allowlisted; older app versions send
    // none). State user sets follow the same bot rule as every user set;
    // state visit counts include bots, like the device buckets do.
    const STATES = ['ga', 'fl', 'tx', 'nc'];
    const st = STATES.indexOf(body.st) >= 0 ? body.st : null;
    const userAdds = bucket === 'Bot / automated' ? [] : [
      ['SADD', 'pp:users:all', hash],
      ['SADD', 'pp:users:day:' + day, hash],
      // A session is one visit; it is counted here, at visit start, so a
      // session is never lost when the browser drops the closing events.
      ['INCR', 'pp:sessions:total'],
      ['INCR', 'pp:sessions:day:' + day],
      ...(st ? [
        ['SADD', 'pp:state:' + st + ':users', hash],
        ['SADD', 'pp:state:' + st + ':day:' + day, hash]
      ] : [])
    ];
    pipeline = [
      ['INCR', 'pp:opens:total'],
      ['INCR', 'pp:opens:day:' + day],
      ...userAdds,
      ['HINCRBY', 'pp:versions', v, 1],
      ['HINCRBY', 'pp:devices:all', bucket, 1],
      ['HINCRBY', 'pp:devices:day:' + day, bucket, 1],
      ...(st ? [
        ['HINCRBY', 'pp:states:visits', st, 1],
        ['HINCRBY', 'pp:states:visits:day:' + day, st, 1]
      ] : [])
    ];
  } else {
    res.status(400).json({ error: 'bad type' }); return;
  }

  // Day-scoped keys expire after 90 days (see Cloudflare port).
  const dayKeys = [...new Set(pipeline.map(c => c[1]).filter(k => typeof k === 'string' && k.indexOf(':day:') >= 0))];
  dayKeys.forEach(k => pipeline.push(['EXPIRE', k, 7776000]));

  try {
    const r = await fetch(cfg.url + '/pipeline', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + cfg.token, 'Content-Type': 'application/json' },
      body: JSON.stringify(pipeline)
    });
    if (!r.ok) { res.status(502).json({ error: 'store error' }); return; }
  } catch (e) {
    res.status(502).json({ error: 'store unreachable' }); return;
  }
  res.status(204).end();
};
