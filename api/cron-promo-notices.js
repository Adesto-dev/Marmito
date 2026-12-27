'use strict';
// Avis automatique de fin de tarif promotionnel (lancement et parrainage), 7 jours avant.
// Appelee chaque jour par la tache planifiee de Vercel (GET + Authorization: Bearer CRON_SECRET).
//
// Modes :
//  - simulation (par defaut) : lit Stripe et Supabase, n'ecrit rien, n'envoie rien.
//  - live : seulement si PROMO_NOTICES_LIVE vaut exactement "1" et que ?dry=1 est absent.
//  - test individuel : ?test_to=<adresse> envoie UN courriel d'exemple (marque TEST),
//    uniquement vers MAIL_REPLY_TO, sans Stripe ni base de donnees, sans PROMO_NOTICES_LIVE.
// Stripe est utilise en LECTURE SEULE. La table marmito_promo_notices est la preuve d'envoi.

const crypto = require('crypto');
const mailer = require('./_mailer');

const TABLE = 'marmito_promo_notices';
const TZ = 'America/Toronto';
const DAY_MS = 86400000;
const LEASE_MS = 10 * 60 * 1000;
const IDEMPOTENCY_SAFE_MS = 23 * 3600 * 1000;
const MAX_ATTEMPTS = 4;
const TIME_BUDGET_MS = 8000;
const SUB_LOOP_BUDGET_MS = 6000; // le reste est reserve a la detection des renouvellements sans avis
const MAX_ITEMS = 60;
const MAIL_DOMAIN = 'mail.marmito.ca';

const BASE_ENV = ['STRIPE_SECRET_KEY', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY',
  'STRIPE_PRICE_ID_SAVEUR', 'STRIPE_PRICE_ID_CHEF', 'STRIPE_COUPON_LAUNCH_SAVEUR',
  'STRIPE_COUPON_LAUNCH_CHEF', 'STRIPE_COUPON_REFERRAL', 'SITE_URL'];
const MAIL_ENV = ['RESEND_API_KEY', 'MAIL_FROM', 'MAIL_REPLY_TO'];

// ---------- utilitaires ----------

const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
const torontoDay = (ms) => dayFormat.format(new Date(ms));
const dayDiff = (a, b) => Math.round((Date.parse(a + 'T00:00:00Z') - Date.parse(b + 'T00:00:00Z')) / DAY_MS);
const iso = (ms) => new Date(ms).toISOString();
const sleepReal = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const errCode = (e) => String((e && (e.code || e.type || e.name)) || 'error').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 60) || 'error';

function newState() { return { counts: {}, items: [], errors: [] }; }
function bump(st, key, n) { st.counts[key] = (st.counts[key] || 0) + (n || 1); }
function note(st, item) { if (st.items.length < MAX_ITEMS) st.items.push(item); }
function problem(st, where, e) { bump(st, 'errors'); if (st.errors.length < 20) st.errors.push({ where, code: errCode(e) }); }

function authorized(req, secret) {
  if (!secret || secret.length < 16) return false;
  const match = /^Bearer\s+(.+)$/i.exec((req.headers && req.headers.authorization) || '');
  if (!match) return false;
  const a = crypto.createHash('sha256').update(match[1]).digest();
  const b = crypto.createHash('sha256').update(secret).digest();
  return crypto.timingSafeEqual(a, b);
}

function missingEnv(env, names) { return names.filter(name => !env[name]); }

// Une facture ne prouve une promotion que si le rabais a REELLEMENT reduit le montant.
// La simple presence d'un objet discount (ex. facture d'essai a 0 $) ne prouve rien.
function discountObjects(invoice) {
  const out = [];
  const seen = new Set();
  const add = (d) => {
    if (!d || typeof d !== 'object' || !d.coupon) return;
    const key = d.id || 'coupon:' + d.coupon.id;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(d);
  };
  add(invoice.discount);
  for (const d of invoice.discounts || []) add(d);
  return out;
}

// Montant total de rabais applique sur la facture, en cents.
function appliedCents(invoice) {
  if (Array.isArray(invoice.total_discount_amounts)) {
    return invoice.total_discount_amounts.reduce((sum, a) => sum + (a && Number.isFinite(a.amount) ? a.amount : 0), 0);
  }
  const before = typeof invoice.subtotal_excluding_tax === 'number' ? invoice.subtotal_excluding_tax : invoice.subtotal;
  const after = typeof invoice.total_excluding_tax === 'number' ? invoice.total_excluding_tax : invoice.total;
  return Number.isFinite(before) && Number.isFinite(after) ? Math.max(0, before - after) : 0;
}

// Part du rabais venant des coupons de promotion (lancement ou parrainage), en cents.
function promoCents(invoice, promoIds) {
  const objs = discountObjects(invoice);
  const promo = objs.filter(d => promoIds.includes(d.coupon.id));
  if (!promo.length) return 0;
  if (promo.length === objs.length) return appliedCents(invoice);
  let sum = 0;
  for (const a of invoice.total_discount_amounts || []) {
    const id = a && (typeof a.discount === 'string' ? a.discount : a.discount && a.discount.id);
    if (id && promo.some(d => d.id === id)) sum += Number.isFinite(a.amount) ? a.amount : 0;
  }
  return sum;
}

const promoIdsOf = (env) => [env.STRIPE_COUPON_LAUNCH_SAVEUR, env.STRIPE_COUPON_LAUNCH_CHEF, env.STRIPE_COUPON_REFERRAL].filter(Boolean);
const isReferralInvoice = (invoice, env) => discountObjects(invoice).some(d => d.coupon.id === env.STRIPE_COUPON_REFERRAL);
const newestFirst = (a, b) => (b.created - a.created) || String(b.id).localeCompare(String(a.id));

const netOf = (invoice) => (typeof invoice.total_excluding_tax === 'number' ? invoice.total_excluding_tax : invoice.total);

// ---------- acces a la table (comparer-et-remplacer atomique) ----------

async function loadRows(db, subscriptionId) {
  const { data, error } = await db.from(TABLE).select('*').eq('stripe_subscription_id', subscriptionId);
  if (error) throw error;
  return data || [];
}

// Un seul UPDATE ... WHERE : renvoie ok=true seulement si EXACTEMENT une ligne a ete modifiee.
async function cas(db, id, filters, patch) {
  let query = db.from(TABLE).update(patch).eq('id', id);
  for (const key of Object.keys(filters)) query = query.eq(key, filters[key]);
  const { data, error } = await query.select();
  if (error) return { ok: false, error, row: null };
  return { ok: Array.isArray(data) && data.length === 1, row: data && data[0] || null, error: null };
}

function matchRow(rows, facts) {
  const exact = rows.find(r => r.renewal_day === facts.renewalDay && (r.next_amount_cents || 0) === facts.amountCents);
  if (exact) return exact;
  return rows.find(r => r.renewal_day === facts.renewalDay && r.next_amount_cents == null &&
    ['skipped', 'review', 'missed'].includes(r.status)) || null;
}

function latestSent(rows) {
  return rows.filter(r => r.status === 'sent')
    .sort((a, b) => String(b.sent_at).localeCompare(String(a.sent_at)))[0] || null;
}

// ---------- verifications rapides, sans appel reseau ----------

function quickChecks(ctx, sub) {
  const { env, now } = ctx;
  if (sub.cancel_at_period_end || sub.cancel_at || sub.pause_collection) return { exclude: 'cancelling_or_paused' };
  if (!sub.items || !sub.items.data || sub.items.data.length !== 1) return { exclude: 'unsupported_items' };
  const priceId = sub.items.data[0].price && sub.items.data[0].price.id;
  const plan = priceId === env.STRIPE_PRICE_ID_CHEF ? 'chef' : priceId === env.STRIPE_PRICE_ID_SAVEUR ? 'saveur' : null;
  if (!plan) return { exclude: 'unknown_price' };
  const userId = sub.metadata && sub.metadata.supabase_user_id;
  if (!userId) return { exclude: 'no_user' };
  // Un parrain qui recoit des jours bonus est en essai : la vraie date est trial_end.
  const trialMs = sub.trial_end ? sub.trial_end * 1000 : 0;
  const renewalAtMs = sub.status === 'trialing' && trialMs > now() ? trialMs : sub.current_period_end * 1000;
  if (!Number.isFinite(renewalAtMs)) return { exclude: 'no_date' };
  const renewalDay = torontoDay(renewalAtMs);
  const daysLeft = dayDiff(renewalDay, torontoDay(now()));
  return { plan, priceId, userId, renewalAtMs, renewalDay, daysLeft };
}

// ---------- evaluation complete d'un abonnement (Stripe en lecture seule) ----------
// Retourne { type: 'eligible' | 'exclude' | 'review' | 'error', reason, facts, review }

async function evaluate(ctx, sub, quick) {
  const { stripe, db, env } = ctx;
  let invoices;
  try {
    invoices = await stripe.invoices.list({ subscription: sub.id, status: 'paid', limit: 100, expand: ['data.discounts'] });
  } catch (e) { return { type: 'error', reason: 'invoices_' + errCode(e) }; }
  if (invoices.has_more) return { type: 'error', reason: 'too_many_invoices' };
  const paid = invoices.data || [];

  // Promotion REELLEMENT appliquee : coupon de lancement ou de parrainage ET rabais > 0 sur la facture.
  // Une facture d'essai a 0 $ ou un objet discount sans effet ne compte pas.
  const promoIds = promoIdsOf(env);
  const promos = paid.filter(i => promoCents(i, promoIds) > 0).sort(newestFirst);
  if (!promos.length) return { type: 'exclude', reason: 'no_promo' };
  const promoInvoice = promos[0];
  const promoKind = promos.some(i => isReferralInvoice(i, env)) ? 'referral' : 'launch';

  const base = {
    userId: quick.userId, customerId: String(sub.customer), subscriptionId: sub.id, plan: quick.plan,
    promoKind, promoInvoiceId: promoInvoice.id, renewalAtMs: quick.renewalAtMs,
    renewalDay: quick.renewalDay, daysLeft: quick.daysLeft
  };
  const review = (reason) => ({ type: 'review', reason, review: base });

  if (sub.schedule) return review('schedule');

  // Si une facture payee APRES la derniere promotion est deja au tarif normal, la hausse a eu lieu.
  // Un renouvellement ordinaire de l'historique n'exclut plus l'abonnement.
  const afterPromo = paid.filter(i => i.created > promoInvoice.created && i.billing_reason === 'subscription_cycle' && netOf(i) > 0);
  if (afterPromo.length) {
    return afterPromo.some(i => appliedCents(i) > 0) ? review('other_discount_after_promo') : { type: 'exclude', reason: 'promo_already_ended' };
  }

  try {
    const { data: profiles, error } = await db.from('profiles').select('stripe_subscription_id').eq('id', quick.userId);
    if (error) throw error;
    if (!profiles || profiles.length !== 1 || profiles[0].stripe_subscription_id !== sub.id) return review('profile_mismatch');
  } catch (e) { return { type: 'error', reason: 'profile_' + errCode(e) }; }

  let upcoming;
  try { upcoming = await stripe.invoices.retrieveUpcoming({ subscription: sub.id }); }
  catch (e) { return review('upcoming_error'); }

  const lines = upcoming.lines && upcoming.lines.data || [];
  const line = lines[0];
  if (lines.length !== 1 || !line || line.proration || (line.quantity || 1) !== 1 ||
      !line.price || line.price.id !== quick.priceId) return review('upcoming_shape');
  if (typeof line.price.unit_amount === 'number' && line.amount !== line.price.unit_amount) return review('price_mismatch');
  // Ce qui compte : le rabais reellement applique a la PROCHAINE facture, pas l'existence d'un objet discount.
  if (appliedCents(upcoming) > 0 || (upcoming.starting_balance || 0) !== 0 ||
      upcoming.amount_due !== upcoming.total) return review('balance_or_discount');
  if (!Number.isInteger(upcoming.total) || upcoming.total <= 0 || !/^[a-z]{3}$/.test(String(upcoming.currency))) return review('upcoming_amount');
  const upcomingSeconds = upcoming.next_payment_attempt || upcoming.period_end;
  if (upcomingSeconds && Math.abs(upcomingSeconds * 1000 - quick.renewalAtMs) > 2 * DAY_MS) return review('date_mismatch');

  if (!(netOf(upcoming) > netOf(promoInvoice))) return { type: 'exclude', reason: 'no_price_increase' };

  let email = null;
  try { email = await ctx.getUserEmail(quick.userId); } catch (e) { return { type: 'error', reason: 'user_' + errCode(e) }; }
  // Adresse normalisee une seule fois : l'empreinte et l'envoi utilisent exactement cette chaine.
  email = typeof email === 'string' ? email.trim().toLowerCase() : null;
  if (!mailer.isEmail(email)) return review('no_email');

  return { type: 'eligible', facts: Object.assign({}, base, { amountCents: upcoming.total, currency: upcoming.currency, email }) };
}

// ---------- message ----------

function buildMessage(ctx, facts, replaces) {
  const notice = mailer.renderNotice({
    plan: facts.plan, promoKind: facts.promoKind, renewalAt: facts.renewalAtMs,
    amountCents: facts.amountCents, currency: facts.currency, siteUrl: ctx.env.SITE_URL, replaces: !!replaces
  });
  // Cet objet est a la fois hache ET envoye : le destinataire de l'empreinte est exactement celui de l'envoi.
  const payload = {
    from: ctx.env.MAIL_FROM || '', replyTo: ctx.env.MAIL_REPLY_TO || null,
    to: facts.email, subject: notice.subject, text: notice.text, html: notice.html
  };
  return { notice, payload, sha: mailer.payloadSha256(payload) };
}

function rowFields(facts, msg) {
  return {
    plan: facts.plan, promo_kind: facts.promoKind, promo_invoice_id: facts.promoInvoiceId,
    renewal_at: iso(facts.renewalAtMs), next_amount_cents: facts.amountCents, currency: facts.currency,
    days_before_renewal: facts.daysLeft, late: facts.daysLeft < 7,
    email_masked: mailer.maskEmail(facts.email), payload_sha256: msg.sha
  };
}

// ---------- ecriture de traces sans envoi (review, missed) ----------

async function recordNonSend(ctx, st, base, status, reason, extra) {
  const row = Object.assign({
    user_id: base.userId, stripe_customer_id: base.customerId, stripe_subscription_id: base.subscriptionId,
    plan: base.plan, promo_kind: base.promoKind, promo_invoice_id: base.promoInvoiceId || null,
    renewal_at: iso(base.renewalAtMs), renewal_day: base.renewalDay, days_before_renewal: base.daysLeft,
    status, reason
  }, extra || {});
  const { error } = await ctx.db.from(TABLE).insert(row);
  if (!error) { bump(st, status === 'review' ? 'recorded_review' : 'recorded_' + status); return; }
  if (error.code !== '23505') { problem(st, 'record_' + status, error); return; }
  // Existe deja : on met a jour la raison si la ligne est encore ignoree.
  const rows = await loadRows(ctx.db, base.subscriptionId);
  const existing = rows.find(r => r.renewal_day === base.renewalDay && (r.next_amount_cents || 0) === (row.next_amount_cents || 0));
  if (existing && ['review', 'skipped', 'missed'].includes(existing.status)) {
    await cas(ctx.db, existing.id, { status: existing.status }, { reason, last_evaluated_at: iso(ctx.now()) });
  }
}

// ---------- envoi d'une ligne ----------

async function attemptSend(ctx, st, sub, row) {
  const { db, stripe } = ctx;
  const nowMs = ctx.now();

  if (row.status === 'sending') {
    if (row.lease_until && Date.parse(row.lease_until) > nowMs) { bump(st, 'in_progress'); return; }
    if (row.first_send_at && Date.parse(row.first_send_at) <= nowMs - IDEMPOTENCY_SAFE_MS) {
      const r = await cas(db, row.id, { claim_token: row.claim_token, status: 'sending' },
        { status: 'uncertain', reason: 'idempotency_window_elapsed' });
      bump(st, r.ok ? 'uncertain' : 'conflicts');
      return;
    }
  }
  if (row.next_retry_at && Date.parse(row.next_retry_at) > nowMs) { bump(st, 'waiting_retry'); return; }
  if (row.attempts >= MAX_ATTEMPTS) {
    const to = row.status === 'sending' ? 'uncertain' : 'failed';
    const filters = row.status === 'sending' ? { claim_token: row.claim_token, status: 'sending' } : { status: row.status };
    const r = await cas(db, row.id, filters, { status: to, reason: 'attempts_exhausted' });
    bump(st, r.ok ? to : 'conflicts');
    return;
  }

  // Reverification complete juste avant l'envoi (abonnement, date, montant, destinataire).
  let fresh;
  try { fresh = await stripe.subscriptions.retrieve(sub.id); } catch (e) { problem(st, 'recheck_retrieve', e); return; }
  const quick = quickChecks(ctx, fresh);
  const ev = quick.exclude ? { type: 'exclude', reason: quick.exclude } : await evaluate(ctx, fresh, quick);
  const sameKey = ev.type === 'eligible' && ev.facts.renewalDay === row.renewal_day &&
    ev.facts.amountCents === row.next_amount_cents && ev.facts.currency === row.currency && ev.facts.plan === row.plan;
  if (ev.type === 'error') { problem(st, 'recheck', { code: ev.reason }); return; }
  if (!sameKey) {
    const reason = ev.type === 'eligible' ? 'changed_before_send' : 'recheck_' + ev.reason;
    if (row.status === 'sending') {
      const r = await cas(db, row.id, { claim_token: row.claim_token, status: 'sending' },
        { status: 'uncertain', reason: 'changed_while_unknown' });
      bump(st, r.ok ? 'uncertain' : 'conflicts');
    } else {
      const r = await cas(db, row.id, { status: row.status }, { status: 'skipped', reason });
      bump(st, r.ok ? 'skipped' : 'conflicts');
    }
    return;
  }

  const msg = buildMessage(ctx, ev.facts, row.supersedes_id);
  if (msg.sha !== row.payload_sha256) {
    if (row.status === 'sending') {
      const r = await cas(db, row.id, { claim_token: row.claim_token, status: 'sending' },
        { status: 'uncertain', reason: 'payload_changed_while_unknown' });
      bump(st, r.ok ? 'uncertain' : 'conflicts');
      return;
    }
    const patch = rowFields(ev.facts, msg);
    // Le SQL interdit de modifier le contenu d'une reprise deja echue (next_retry_at doit rester dans le futur).
    // On repousse donc la reprise de 2 s dans la meme ecriture, puis on attend avant la prise.
    if (row.status === 'failed_retry') patch.next_retry_at = iso(ctx.now() + 2000);
    const upd = await cas(db, row.id, { status: row.status }, patch);
    if (!upd.ok) { bump(st, 'conflicts'); return; }
    row = upd.row;
    if (row.status === 'failed_retry' && row.next_retry_at && Date.parse(row.next_retry_at) > ctx.now()) {
      const waitMs = Date.parse(row.next_retry_at) - ctx.now() + 1000;
      if (ctx.now() - ctx.startedMs + waitMs > TIME_BUDGET_MS - 2000) { bump(st, 'waiting_retry'); return; }
      await ctx.sleep(waitMs);
    }
  }

  // Une ligne deja en 'sending' est une reprise apres plantage : le premier appel a peut-etre abouti.
  const resumed = row.status === 'sending';
  // Prise atomique (bail de 10 minutes, nouveau jeton). Un seul processus peut gagner.
  const token = crypto.randomUUID();
  const claimPatch = { status: 'sending', attempts: row.attempts + 1, claim_token: token, lease_until: iso(nowMs + LEASE_MS) };
  // L'empreinte fait partie de la condition du UPDATE : la prise echoue si le contenu stocke a change.
  const claimFilters = { status: row.status, attempts: row.attempts, send_generation: row.send_generation, payload_sha256: msg.sha };
  if (row.status === 'failed_retry') claimPatch.send_generation = row.send_generation + 1;
  if (row.status === 'sending') claimFilters.claim_token = row.claim_token;
  const claim = await cas(db, row.id, claimFilters, claimPatch);
  if (!claim.ok) { bump(st, 'conflicts'); return; }
  const claimed = claim.row;
  const idempotencyKey = claimed.idempotency_key || `promo-notice/${claimed.id}/${claimed.send_generation}`;

  const fenced = { claim_token: token, status: 'sending' };

  // Garde-fou : le contenu reellement envoye doit correspondre a l'empreinte enregistree a la prise.
  if (claimed.payload_sha256 !== msg.sha || mailer.payloadSha256(msg.payload) !== claimed.payload_sha256) {
    const stopped = await cas(db, claimed.id, fenced, { status: 'failed', lease_until: null, last_error: 'payload_hash_mismatch', reason: 'payload_hash_mismatch' });
    bump(st, stopped.ok ? 'failed' : 'fence_lost'); problem(st, 'payload_hash', { code: 'payload_hash_mismatch' });
    return;
  }

  let result;
  // Doute herite : sur une reprise, un echec certain de CET appel ne prouve pas que le precedent a echoue.
  let sawUnknown = resumed;
  for (let tries = 1; ; tries++) {
    result = await ctx.mailer.sendMail(Object.assign({
      apiKey: ctx.env.RESEND_API_KEY, idempotencyKey, timeoutMs: 5000
    }, msg.payload));
    if (result.ok) break;
    if (!result.certain) sawUnknown = true;
    // Une erreur CERTAINE apres un resultat inconnu ne prouve pas que le premier appel a echoue.
    if (result.certain) break;
    if (tries >= 3 || ctx.now() - ctx.startedMs > TIME_BUDGET_MS - 3000) break;
    await ctx.sleep(tries * 700);
  }

  let patch;
  let outcome;
  if (result.ok) {
    patch = { status: 'sent', provider_message_id: result.id, sent_at: iso(ctx.now()), lease_until: null, last_error: null, reason: null };
    outcome = claimed.late ? 'sent_late' : 'sent';
  } else if (sawUnknown) {
    // Resultat global inconnu : jamais de nouvelle cle ni de renvoi automatique, verification manuelle dans Resend.
    patch = { status: 'uncertain', lease_until: null, reason: 'unknown_result',
      last_error: ((result.certain ? 'unknown_then_' : '') + String(result.code || 'unknown')).slice(0, 300) };
    outcome = 'uncertain';
  } else if (result.certain && result.retryable && claimed.attempts < MAX_ATTEMPTS) {
    const delayMs = result.config ? 6 * 3600 * 1000 : Math.max(3600 * 1000, (result.retryAfterSec || 0) * 1000);
    patch = { status: 'failed_retry', next_retry_at: iso(ctx.now() + delayMs), lease_until: null,
      last_error: result.code, reason: 'send_' + result.code };
    outcome = 'failed_retry';
  } else {
    patch = { status: 'failed', lease_until: null, last_error: result.code, reason: 'send_' + result.code };
    outcome = 'failed';
  }
  const done = await cas(db, claimed.id, fenced, patch);
  if (done.ok) bump(st, outcome); else { bump(st, 'fence_lost'); problem(st, 'finish', { code: 'fence_lost' }); }
  note(st, { sub: sub.id, decision: done.ok ? outcome : 'fence_lost', code: result.ok ? undefined : result.code });
}

// ---------- traitement d'un abonnement ----------

async function handleEligible(ctx, st, sub, facts) {
  const rows = await loadRows(ctx.db, sub.id);
  let row = matchRow(rows, facts);
  const prevSent = latestSent(rows);
  const replaces = row ? row.supersedes_id : (prevSent ? prevSent.id : null);
  const msg = buildMessage(ctx, facts, replaces);
  const item = { sub: sub.id, plan: facts.plan, kind: facts.promoKind, renewalDay: facts.renewalDay,
    daysLeft: facts.daysLeft, email: mailer.maskEmail(facts.email), sha: msg.sha.slice(0, 12),
    amount: (facts.amountCents / 100).toFixed(2) + ' ' + String(facts.currency).toUpperCase() };

  // Fin de fenetre : on garde une trace, on n'envoie plus.
  if (facts.daysLeft <= 1) {
    if (row && ['sent', 'uncertain', 'failed', 'missed'].includes(row.status)) { bump(st, 'already_' + row.status); return; }
    item.decision = ctx.live ? 'missed' : 'would_record_missed';
    note(st, item);
    if (!ctx.live) { bump(st, 'would_record_missed'); return; }
    if (row && ['reserved', 'failed_retry'].includes(row.status)) {
      const r = await cas(ctx.db, row.id, { status: row.status }, { status: 'missed', reason: 'window_passed' });
      bump(st, r.ok ? 'missed' : 'conflicts');
    } else if (!row) {
      await recordNonSend(ctx, st, facts, 'missed', 'window_passed', Object.assign(
        { next_amount_cents: facts.amountCents, currency: facts.currency, email_masked: mailer.maskEmail(facts.email) }));
      bump(st, 'missed');
    }
    return;
  }

  if (row && row.status === 'sent') { bump(st, 'already_sent'); item.decision = 'already_sent'; note(st, item); return; }
  if (row && ['uncertain', 'failed'].includes(row.status)) { bump(st, 'already_' + row.status); item.decision = 'already_' + row.status; note(st, item); return; }

  if (!ctx.live) {
    let decision = facts.daysLeft < 7 ? 'would_send_late' : 'would_send';
    if (row && row.status === 'sending') decision = row.lease_until && Date.parse(row.lease_until) > ctx.now() ? 'in_progress' : 'would_resume';
    if (row && row.next_retry_at && Date.parse(row.next_retry_at) > ctx.now()) decision = 'waiting_retry';
    item.decision = decision; item.replaces = !!replaces;
    if (ctx.params.preview === '1' && !ctx.previewed) { item.preview = { subject: msg.notice.subject, text: msg.notice.text }; ctx.previewed = true; }
    bump(st, decision); note(st, item);
    return;
  }

  // ----- live -----
  if (!row) {
    const insert = Object.assign({
      user_id: facts.userId, stripe_customer_id: facts.customerId, stripe_subscription_id: sub.id,
      renewal_day: facts.renewalDay, supersedes_id: prevSent ? prevSent.id : null
    }, rowFields(facts, msg));
    const { data, error } = await ctx.db.from(TABLE).insert(insert).select();
    if (error && error.code === '23505') { bump(st, 'race_lost_insert'); return; }
    if (error || !data || data.length !== 1) { problem(st, 'insert', error || { code: 'no_row' }); return; }
    row = data[0];
    bump(st, 'reserved');
    // Anciennes lignes en attente d'une autre date ou d'un autre montant : remplacees.
    for (const stale of rows.filter(r => ['reserved', 'failed_retry'].includes(r.status))) {
      await cas(ctx.db, stale.id, { status: stale.status }, { status: 'skipped', reason: 'superseded_by_new_key' });
    }
  } else if (['skipped', 'review', 'missed'].includes(row.status)) {
    const revived = await cas(ctx.db, row.id, { status: row.status },
      Object.assign({ status: 'reserved', reason: null, last_error: null }, rowFields(facts, msg)));
    if (!revived.ok) { bump(st, 'conflicts'); return; }
    row = revived.row;
    bump(st, 'reevaluated');
  }
  item.decision = 'processing'; note(st, item);
  await attemptSend(ctx, st, sub, row);
}

async function handleSub(ctx, st, sub, quick) {
  bump(st, 'examined');
  if (quick.exclude) { bump(st, 'excluded_' + quick.exclude); return; }
  if (quick.daysLeft >= 8) {
    bump(st, 'waiting');
    if (quick.daysLeft <= 10) note(st, { sub: sub.id, plan: quick.plan, renewalDay: quick.renewalDay, daysLeft: quick.daysLeft, decision: 'watching' });
    return;
  }
  if (quick.daysLeft < -1) { bump(st, 'excluded_past_renewal'); return; }

  const ev = await evaluate(ctx, sub, quick);
  if (ev.type === 'error') { problem(st, 'evaluate', { code: ev.reason }); note(st, { sub: sub.id, decision: 'error', code: ev.reason }); return; }
  if (ev.type === 'exclude') { bump(st, 'excluded_' + ev.reason); return; }
  if (ev.type === 'review') {
    note(st, { sub: sub.id, plan: quick.plan, renewalDay: quick.renewalDay, daysLeft: quick.daysLeft, decision: ctx.live ? 'review' : 'would_review', reason: ev.reason });
    if (!ctx.live) { bump(st, 'would_review_' + ev.reason); return; }
    bump(st, 'review_' + ev.reason);
    await recordNonSend(ctx, st, ev.review, 'review', ev.reason);
    return;
  }
  await handleEligible(ctx, st, sub, ev.facts);
}

// ---------- nettoyage en debut de passage (live) ----------

async function sweep(ctx, st) {
  const today = torontoDay(ctx.now());
  const nowMs = ctx.now();
  const { data, error } = await ctx.db.from(TABLE).select('*').in('status', ['sending', 'reserved', 'failed_retry']);
  if (error) { problem(st, 'sweep', error); return; }
  for (const row of data || []) {
    if (row.status === 'sending') {
      const expired = row.lease_until && Date.parse(row.lease_until) <= nowMs;
      if (expired && row.first_send_at && Date.parse(row.first_send_at) <= nowMs - IDEMPOTENCY_SAFE_MS) {
        const r = await cas(ctx.db, row.id, { claim_token: row.claim_token, status: 'sending' },
          { status: 'uncertain', reason: 'idempotency_window_elapsed' });
        if (r.ok) bump(st, 'swept_uncertain');
      }
    } else if (dayDiff(row.renewal_day, today) <= 1) {
      const r = await cas(ctx.db, row.id, { status: row.status }, { status: 'missed', reason: 'window_passed' });
      if (r.ok) bump(st, 'swept_missed');
    }
  }
}

// ---------- renouvellements sans avis (trace durable) ----------

async function scanRenewed(ctx, st) {
  let invoices;
  try {
    invoices = await ctx.stripe.invoices.list({ status: 'paid', created: { gte: Math.floor(ctx.now() / 1000) - 3 * 86400 }, limit: 100 });
  } catch (e) { problem(st, 'scan_list', e); return; }
  if (invoices.has_more) bump(st, 'scan_list_truncated');
  const promoIds = promoIdsOf(ctx.env);
  const seen = new Set();
  for (const inv of invoices.data || []) {
    if (inv.billing_reason !== 'subscription_cycle' || !inv.subscription) continue;
    if (ctx.now() - ctx.startedMs > TIME_BUDGET_MS) { bump(st, 'scan_deferred_time_budget'); break; }
    const subId = typeof inv.subscription === 'string' ? inv.subscription : inv.subscription.id;
    if (seen.has(subId) || seen.size >= 20) continue;
    seen.add(subId);
    try {
      const sub = await ctx.stripe.subscriptions.retrieve(subId);
      const userId = sub.metadata && sub.metadata.supabase_user_id;
      const priceId = sub.items && sub.items.data && sub.items.data[0] && sub.items.data[0].price && sub.items.data[0].price.id;
      const plan = priceId === ctx.env.STRIPE_PRICE_ID_CHEF ? 'chef' : priceId === ctx.env.STRIPE_PRICE_ID_SAVEUR ? 'saveur' : null;
      if (!userId || !plan) continue;
      const all = await ctx.stripe.invoices.list({ subscription: subId, status: 'paid', limit: 100, expand: ['data.discounts'] });
      if (all.has_more) continue;
      // Seule la TRANSITION compte : la facture payante precedente avait un rabais de promotion,
      // celle-ci n'en a plus et coute plus cher. Un renouvellement ordinaire suivant n'est pas signale.
      const before = (all.data || []).filter(i => i.id !== inv.id && i.created < inv.created && netOf(i) > 0).sort(newestFirst)[0];
      if (!before || promoCents(before, promoIds) <= 0) continue;
      if (promoCents(inv, promoIds) > 0 || !(netOf(inv) > netOf(before))) continue;
      const day = torontoDay(inv.created * 1000);
      const rows = await loadRows(ctx.db, subId);
      if (rows.some(r => Math.abs(dayDiff(r.renewal_day, day)) <= 2)) continue;
      const promoKind = isReferralInvoice(before, ctx.env) ? 'referral' : 'launch';
      bump(st, ctx.live ? 'recorded_renewed_without_notice' : 'would_record_renewed_without_notice');
      note(st, { sub: subId, decision: ctx.live ? 'renewed_without_notice' : 'would_record_renewed_without_notice', renewalDay: day });
      if (ctx.live) {
        const base = { userId, customerId: String(sub.customer), subscriptionId: subId, plan, promoKind,
          promoInvoiceId: before.id, renewalAtMs: inv.created * 1000, renewalDay: day, daysLeft: 0 };
        await recordNonSend(ctx, st, base, 'missed', 'renewed_without_notice',
          { next_amount_cents: inv.total, currency: inv.currency });
      }
    } catch (e) { problem(st, 'scan', e); }
  }
}

// Une seule lecture : lignes recentes deja reglees. En cas d'erreur, on trie seulement par urgence.
async function settledKeys(ctx) {
  const keys = new Set();
  try {
    const since = torontoDay(ctx.now() - 3 * DAY_MS);
    const { data, error } = await ctx.db.from(TABLE).select('stripe_subscription_id,renewal_day,status')
      .in('status', ['sent', 'uncertain', 'failed', 'missed']).gte('renewal_day', since);
    if (!error) for (const r of data || []) keys.add(r.stripe_subscription_id + '|' + r.renewal_day);
  } catch (e) { /* tri par urgence seulement */ }
  return keys;
}

// ---------- modes ----------

async function runTest(ctx, params) {
  const missing = missingEnv(ctx.env, ['SITE_URL', 'MAIL_REPLY_TO'].concat(params.dry === '1' ? [] : ['RESEND_API_KEY', 'MAIL_FROM']));
  if (missing.length) return { status: 503, body: { mode: 'test', ok: false, missing } };
  const target = String(params.test_to || '').trim().toLowerCase();
  if (!mailer.isEmail(target) || target !== String(ctx.env.MAIL_REPLY_TO).trim().toLowerCase()) {
    return { status: 403, body: { mode: 'test', ok: false, error: 'test_to_not_allowed' } };
  }
  if (params.dry !== '1') {
    const from = mailer.parseFrom(ctx.env.MAIL_FROM);
    if (!from || !from.address.endsWith('@' + MAIL_DOMAIN)) return { status: 503, body: { mode: 'test', ok: false, error: 'mail_from_invalid' } };
  }
  const notice = mailer.renderNotice({
    plan: 'saveur', promoKind: params.kind === 'referral' ? 'referral' : 'launch',
    renewalAt: ctx.now() + 7 * DAY_MS, amountCents: 599, currency: 'cad', siteUrl: ctx.env.SITE_URL, replaces: false, test: true
  });
  if (params.dry === '1') return { status: 200, body: { mode: 'test', ok: true, sent: false, dry: true, subject: notice.subject } };
  const result = await ctx.mailer.sendMail({
    apiKey: ctx.env.RESEND_API_KEY, from: ctx.env.MAIL_FROM, replyTo: ctx.env.MAIL_REPLY_TO,
    to: target, subject: notice.subject, text: notice.text, html: notice.html, timeoutMs: 8000
  });
  return { status: result.ok ? 200 : 502, body: { mode: 'test', ok: result.ok, sent: result.ok, id: result.ok ? result.id : undefined, code: result.ok ? undefined : result.code } };
}

async function runNotices(ctx, params) {
  const st = newState();
  const live = ctx.live;
  const missing = missingEnv(ctx.env, live ? BASE_ENV.concat(MAIL_ENV) : BASE_ENV);
  if (missing.length) return { status: 503, body: { mode: live ? 'live' : 'simulation', ok: false, missing } };
  if (!/^https:\/\//.test(ctx.env.SITE_URL)) return { status: 503, body: { ok: false, error: 'site_url_https_required' } };
  if (live) {
    const from = mailer.parseFrom(ctx.env.MAIL_FROM);
    if (!from || !from.address.endsWith('@' + MAIL_DOMAIN) || !mailer.isEmail(ctx.env.MAIL_REPLY_TO)) {
      return { status: 503, body: { mode: 'live', ok: false, error: 'mail_config_invalid' } };
    }
  }
  if (live) await sweep(ctx, st);

  let subs = [];
  try {
    for (const status of ['active', 'trialing']) {
      subs = subs.concat(await ctx.stripe.subscriptions.list({ status, limit: 100 }).autoPagingToArray({ limit: 1000 }));
    }
  } catch (e) { problem(st, 'list_subscriptions', e); return { status: 502, body: { mode: live ? 'live' : 'simulation', ok: false, errors: st.errors } }; }

  // Verifications locales d'abord (aucun appel reseau) : exclusions et abonnements encore loin de la fenetre.
  const work = subs.map(sub => ({ sub, quick: quickChecks(ctx, sub) }));
  const needsNetwork = (w) => !w.quick.exclude && w.quick.daysLeft <= 7 && w.quick.daysLeft >= -1;
  for (const w of work.filter(x => !needsNetwork(x))) {
    try { await handleSub(ctx, st, w.sub, w.quick); } catch (e) { problem(st, 'sub', e); }
  }
  // Les autres : du plus urgent au moins urgent. Un abonnement reporte aujourd'hui devient plus urgent demain,
  // donc la fin de la liste n'est jamais exclue de facon durable.
  // Ceux qui ont deja un avis regle pour cette date (envoye, incertain, echoue, manque) passent en dernier :
  // ils ne sont que reverifies, ils ne doivent jamais faire attendre ceux qui n'ont pas encore leur avis.
  const settled = await settledKeys(ctx);
  const isSettled = (w) => settled.has(w.sub.id + '|' + w.quick.renewalDay) ? 1 : 0;
  const urgent = work.filter(needsNetwork).sort((a, b) => (isSettled(a) - isSettled(b)) ||
    (a.quick.daysLeft - b.quick.daysLeft) || String(a.sub.id).localeCompare(String(b.sub.id)));
  let deferred = 0;
  for (const w of urgent) {
    if (ctx.now() - ctx.startedMs > SUB_LOOP_BUDGET_MS) {
      if (isSettled(w)) { bump(st, 'deferred_already_notified'); continue; }
      deferred++; bump(st, 'deferred_time_budget');
      if (deferred <= 10) note(st, { sub: w.sub.id, renewalDay: w.quick.renewalDay, daysLeft: w.quick.daysLeft, decision: 'deferred_time_budget' });
      continue;
    }
    try { await handleSub(ctx, st, w.sub, w.quick); } catch (e) { problem(st, 'sub', e); }
  }
  await scanRenewed(ctx, st);

  return { status: 200, body: { mode: live ? 'live' : 'simulation', ok: st.counts.errors ? false : true, incomplete: deferred > 0, examined: subs.length,
    counts: st.counts, items: st.items, errors: st.errors, durationMs: ctx.now() - ctx.startedMs } };
}

async function run(deps, params) {
  const ctx = Object.assign({ now: Date.now, sleep: sleepReal, mailer, params }, deps);
  ctx.startedMs = ctx.now();
  ctx.live = ctx.env.PROMO_NOTICES_LIVE === '1' && params.dry !== '1' && !params.test_to;
  if (params.test_to) return runTest(ctx, params);
  return runNotices(ctx, params);
}

// ---------- point d'entree Vercel ----------

function realDeps(env) {
  const Stripe = require('stripe');
  const { createClient } = require('@supabase/supabase-js');
  const db = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  return {
    env, db,
    stripe: new Stripe(env.STRIPE_SECRET_KEY),
    getUserEmail: async (userId) => {
      const { data, error } = await db.auth.admin.getUserById(userId);
      if (error) throw error;
      return data && data.user && data.user.email || null;
    }
  };
}

async function handle(req, res, depsFactory) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') return res.status(405).json({ error: 'method_not_allowed' });
  if (!authorized(req, process.env.CRON_SECRET)) return res.status(401).json({ error: 'unauthorized' });
  const params = Object.fromEntries(new URL(req.url || '/', 'http://localhost').searchParams.entries());
  try {
    const deps = depsFactory(process.env);
    const { status, body } = await run(deps, params);
    console.log('[Marmito promo notices]', JSON.stringify({ mode: body.mode, ok: body.ok, counts: body.counts, errors: body.errors }));
    return res.status(status).json(body);
  } catch (e) {
    console.error('[Marmito promo notices] run_failed', errCode(e));
    return res.status(500).json({ error: 'run_failed' });
  }
}

module.exports = (req, res) => handle(req, res, realDeps);
module.exports._handle = handle;
module.exports._run = run;
module.exports._authorized = authorized;
