// Financial Health Overview: billing backend (Cloudflare Worker)
//
// Endpoints (all JSON, CORS-limited to APP_ORIGIN):
//   POST /checkout   {email}          -> {url}   Stripe Checkout (subscription, Stripe Tax)
//   GET  /claim?session_id=...        -> {token, pro, email}  after Checkout redirect
//   POST /login      {email}          -> {ok}    emails a one-time sign-in link (only if subscribed)
//   GET  /verify?login=...            -> {token, pro, email}  consumes the sign-in link
//   GET  /status     (Bearer token)   -> {pro, email, periodEnd, status}
//   POST /portal     (Bearer token)   -> {url}   Stripe customer portal (cancel / update card)
//   POST /webhook    (Stripe)         -> keeps subscription status in KV
//
// Bindings: KV namespace SUBS
// Vars:     APP_URL (e.g. https://yuvalis.xyz/financial-health/), APP_ORIGIN (https://yuvalis.xyz),
//           FROM_EMAIL (e.g. "Yuvalis Finance <billing@yuvalis.xyz>")
// Secrets:  STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_PRICE_ID, TOKEN_SECRET, RESEND_API_KEY

const ACTIVE = new Set(['active', 'trialing', 'past_due']); // past_due keeps access during Stripe's retry window
const TOKEN_DAYS = 30;
const LOGIN_TTL = 15 * 60; // seconds

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const cors = corsHeaders(req, env);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    try {
      const r = await route(req, env, url);
      for (const [k, v] of Object.entries(cors)) r.headers.set(k, v);
      return r;
    } catch (e) {
      console.error(e);
      return json({ error: 'server_error' }, 500, cors);
    }
  },
};

async function route(req, env, url) {
  const p = url.pathname.replace(/\/+$/, '');
  if (p === '/webhook' && req.method === 'POST') return webhook(req, env);
  if (p === '/checkout' && req.method === 'POST') return checkout(req, env);
  if (p === '/claim' && req.method === 'GET') return claim(url, env);
  if (p === '/login' && req.method === 'POST') return login(req, env);
  if (p === '/verify' && req.method === 'GET') return verify(url, env);
  if (p === '/status' && req.method === 'GET') return status(req, env);
  if (p === '/portal' && req.method === 'POST') return portal(req, env);
  return json({ error: 'not_found' }, 404);
}

// ---------- handlers ----------
async function checkout(req, env) {
  const { email } = await body(req);
  const e = cleanEmail(email);
  if (!e) return json({ error: 'invalid_email' }, 400);
  const existing = await getSub(env, e);
  if (existing && ACTIVE.has(existing.status)) return json({ error: 'already_subscribed' }, 409);
  const s = await stripe(env, 'POST', '/v1/checkout/sessions', {
    mode: 'subscription',
    'line_items[0][price]': env.STRIPE_PRICE_ID,
    'line_items[0][quantity]': '1',
    customer_email: e,
    'automatic_tax[enabled]': 'true',
    billing_address_collection: 'required',
    'tax_id_collection[enabled]': 'true',
    allow_promotion_codes: 'true',
    client_reference_id: e,
    success_url: `${env.APP_URL}?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: env.APP_URL,
  });
  return json({ url: s.url });
}

async function claim(url, env) {
  const id = url.searchParams.get('session_id') || '';
  if (!/^cs_[A-Za-z0-9_]+$/.test(id)) return json({ error: 'invalid_session' }, 400);
  const s = await stripe(env, 'GET', `/v1/checkout/sessions/${id}?expand[]=subscription`);
  if (s.status !== 'complete' || !s.subscription) return json({ error: 'not_paid' }, 402);
  const email = cleanEmail(s.customer_details?.email || s.customer_email || s.client_reference_id);
  if (!email) return json({ error: 'no_email' }, 400);
  await saveSub(env, email, s.subscription, s.customer);
  const sub = await getSub(env, email);
  return json({ token: await signToken(env, email), pro: ACTIVE.has(sub.status), email });
}

async function login(req, env) {
  const { email } = await body(req);
  const e = cleanEmail(email);
  if (!e) return json({ error: 'invalid_email' }, 400);
  const sub = await getSub(env, e);
  // Always answer the same way so the endpoint can't be used to check who is a customer.
  if (sub && ACTIVE.has(sub.status)) {
    const rl = `rl:${e}`;
    if (await env.SUBS.get(rl)) return json({ ok: true });
    await env.SUBS.put(rl, '1', { expirationTtl: 60 });
    const t = randomId();
    await env.SUBS.put(`ml:${t}`, e, { expirationTtl: LOGIN_TTL });
    const link = `${env.APP_URL}?login=${t}`;
    await sendEmail(env, e, 'Your sign-in link for Financial Health Overview',
      `<p>Click to sign in and unlock Pro on this device:</p><p><a href="${link}">Sign in to Financial Health Overview</a></p><p>This link works once and expires in 15 minutes. If you didn't ask for it, you can ignore this email.</p>`);
  }
  return json({ ok: true });
}

async function verify(url, env) {
  const t = url.searchParams.get('login') || '';
  if (!/^[A-Za-z0-9_-]{20,}$/.test(t)) return json({ error: 'invalid_link' }, 400);
  const email = await env.SUBS.get(`ml:${t}`);
  if (!email) return json({ error: 'expired_link' }, 410);
  await env.SUBS.delete(`ml:${t}`);
  const sub = await getSub(env, email);
  return json({ token: await signToken(env, email), pro: !!sub && ACTIVE.has(sub.status), email });
}

async function status(req, env) {
  const email = await readToken(req, env);
  if (!email) return json({ error: 'unauthorized' }, 401);
  const sub = await getSub(env, email);
  return json({ pro: !!sub && ACTIVE.has(sub.status), email, status: sub?.status || 'none', periodEnd: sub?.periodEnd || null });
}

async function portal(req, env) {
  const email = await readToken(req, env);
  if (!email) return json({ error: 'unauthorized' }, 401);
  const sub = await getSub(env, email);
  if (!sub?.customer) return json({ error: 'no_customer' }, 404);
  const s = await stripe(env, 'POST', '/v1/billing_portal/sessions', { customer: sub.customer, return_url: env.APP_URL });
  return json({ url: s.url });
}

async function webhook(req, env) {
  const raw = await req.text();
  if (!(await verifyStripeSig(raw, req.headers.get('stripe-signature') || '', env.STRIPE_WEBHOOK_SECRET))) {
    return json({ error: 'bad_signature' }, 400);
  }
  const evt = JSON.parse(raw);
  const o = evt.data?.object || {};
  switch (evt.type) {
    case 'checkout.session.completed': {
      const email = cleanEmail(o.customer_details?.email || o.customer_email || o.client_reference_id);
      if (email && o.subscription) await saveSub(env, email, o.subscription, o.customer);
      break;
    }
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted': {
      const email = await emailForCustomer(env, o.customer);
      if (email) await saveSub(env, email, o, o.customer);
      break;
    }
  }
  return json({ received: true });
}

// ---------- storage ----------
async function saveSub(env, email, subOrId, customer) {
  const sub = typeof subOrId === 'string' ? await stripe(env, 'GET', `/v1/subscriptions/${subOrId}`) : subOrId;
  const rec = {
    status: sub.status,
    subscription: sub.id,
    customer: typeof customer === 'string' ? customer : sub.customer,
    periodEnd: sub.current_period_end || sub.items?.data?.[0]?.current_period_end || null,
    updated: Date.now(),
  };
  await env.SUBS.put(`sub:${email}`, JSON.stringify(rec));
  if (rec.customer) await env.SUBS.put(`cust:${rec.customer}`, email);
}
async function getSub(env, email) {
  const v = await env.SUBS.get(`sub:${email}`);
  return v ? JSON.parse(v) : null;
}
async function emailForCustomer(env, customer) {
  if (!customer) return null;
  const known = await env.SUBS.get(`cust:${customer}`);
  if (known) return known;
  const c = await stripe(env, 'GET', `/v1/customers/${customer}`);
  return cleanEmail(c.email);
}

// ---------- Stripe ----------
async function stripe(env, method, path, params) {
  const init = { method, headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, 'Stripe-Version': '2024-06-20' } };
  if (params) {
    init.headers['Content-Type'] = 'application/x-www-form-urlencoded';
    init.body = new URLSearchParams(params).toString();
  }
  const r = await fetch(`https://api.stripe.com${path}`, init);
  const d = await r.json();
  if (!r.ok) throw new Error(`Stripe ${path}: ${d.error?.message || r.status}`);
  return d;
}

async function verifyStripeSig(raw, header, secret, toleranceSec = 300) {
  if (!secret) return false;
  const parts = Object.fromEntries(header.split(',').map(kv => { const i = kv.indexOf('='); return [kv.slice(0, i).trim(), kv.slice(i + 1)]; }));
  const sigs = header.split(',').filter(kv => kv.trim().startsWith('v1=')).map(kv => kv.trim().slice(3));
  const t = Number(parts.t);
  if (!t || !sigs.length || Math.abs(Date.now() / 1000 - t) > toleranceSec) return false;
  const expected = await hmacHex(secret, `${t}.${raw}`);
  return sigs.some(s => timingSafeEqual(s, expected));
}

// ---------- tokens ----------
async function signToken(env, email) {
  const payload = b64url(JSON.stringify({ e: email, exp: Math.floor(Date.now() / 1000) + TOKEN_DAYS * 86400 }));
  return `${payload}.${await hmacHex(env.TOKEN_SECRET, payload)}`;
}
async function readToken(req, env) {
  const m = (req.headers.get('authorization') || '').match(/^Bearer\s+([A-Za-z0-9_-]+)\.([0-9a-f]{64})$/);
  if (!m) return null;
  if (!timingSafeEqual(m[2], await hmacHex(env.TOKEN_SECRET, m[1]))) return null;
  try {
    const p = JSON.parse(fromB64url(m[1]));
    return p.exp > Date.now() / 1000 ? cleanEmail(p.e) : null;
  } catch { return null; }
}

// ---------- email ----------
async function sendEmail(env, to, subject, html) {
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: env.FROM_EMAIL, to: [to], subject, html }),
  });
  if (!r.ok) throw new Error(`Resend: ${r.status} ${await r.text()}`);
}

// ---------- helpers ----------
function corsHeaders(req, env) {
  const origin = req.headers.get('origin');
  const allowed = (env.APP_ORIGIN || '').split(',').map(s => s.trim()).filter(Boolean);
  const h = { 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type,Authorization', 'Access-Control-Max-Age': '86400', Vary: 'Origin' };
  if (origin && allowed.includes(origin)) h['Access-Control-Allow-Origin'] = origin;
  return h;
}
function json(d, status = 200, extra = {}) {
  return new Response(JSON.stringify(d), { status, headers: { 'Content-Type': 'application/json', ...extra } });
}
async function body(req) { try { return await req.json(); } catch { return {}; } }
function cleanEmail(e) {
  e = String(e || '').trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length <= 254 ? e : null;
}
async function hmacHex(secret, msg) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const s = await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(msg));
  return [...new Uint8Array(s)].map(b => b.toString(16).padStart(2, '0')).join('');
}
function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
function randomId() {
  const b = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64url(s) { return btoa(unescape(encodeURIComponent(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function fromB64url(s) { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return decodeURIComponent(escape(atob(s))); }

export const _test = { verifyStripeSig, signToken, readToken, hmacHex, cleanEmail };
