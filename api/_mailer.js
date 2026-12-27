'use strict';
// Courriels transactionnels Marmito via Resend (aucune dependance : fetch global).
// Ce module ne lit aucune variable d'environnement : tout lui est passe en parametre.
// Il ne journalise jamais la cle d'API, ni le contenu des courriels.

const crypto = require('crypto');

const TEMPLATE_VERSION = 'promo-notice-v1';
const TZ = 'America/Toronto';
const RESEND_URL = 'https://api.resend.com/emails';

function isEmail(value) {
  return typeof value === 'string' && value.length <= 254 &&
    /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$/.test(value);
}

// a***@gmail.com : suffisant pour reconnaitre l'adresse, sans la conserver.
function maskEmail(email) {
  if (!isEmail(email)) return null;
  const [local, domain] = email.split('@');
  return local.slice(0, 1) + '***@' + domain.toLowerCase();
}

// Accepte "Nom <adresse@domaine>" ou "adresse@domaine".
function parseFrom(from) {
  if (typeof from !== 'string') return null;
  const match = /^(?:(.*?)\s*)?<([^<>]+)>$/.exec(from.trim());
  const address = (match ? match[2] : from).trim();
  if (!isEmail(address)) return null;
  return { name: match && match[1] ? match[1].replace(/^"|"$/g, '') : '', address: address.toLowerCase() };
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, ch =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function formatDate(date, lang) {
  return new Intl.DateTimeFormat(lang === 'en' ? 'en-CA' : 'fr-CA',
    { dateStyle: 'long', timeZone: TZ }).format(date);
}

function formatMoney(cents, currency, lang) {
  return new Intl.NumberFormat(lang === 'en' ? 'en-CA' : 'fr-CA',
    { style: 'currency', currency: String(currency).toUpperCase() }).format(cents / 100);
}

const PLAN_LABEL = { saveur: 'Saveur', chef: 'Chef' };

// Courriel bilingue : francais d'abord, anglais ensuite. Le contenu ne depend
// que des parametres (jamais de l'heure) : le meme avis donne toujours le meme message.
function renderNotice(input) {
  const { plan, promoKind, renewalAt, amountCents, currency, siteUrl, replaces, test } = input;
  const plan_ = PLAN_LABEL[plan] || String(plan);
  const when = new Date(renewalAt);
  const link = String(siteUrl).replace(/\/+$/, '') + '/?billing=1';

  const fr = {
    date: formatDate(when, 'fr'),
    amount: formatMoney(amountCents, currency, 'fr'),
    promo: promoKind === 'referral' ? 'rabais de parrainage' : 'offre de lancement'
  };
  const en = {
    date: formatDate(when, 'en'),
    amount: formatMoney(amountCents, currency, 'en'),
    promo: promoKind === 'referral' ? 'referral discount' : 'launch offer'
  };

  const subject = (test ? '[TEST] ' : '') +
    `Marmito : votre tarif passe à ${fr.amount} le ${fr.date} / ` +
    `Your Marmito price changes to ${en.amount} on ${en.date}`;

  const frLines = [
    'Bonjour,',
    `Votre ${fr.promo} Marmito se termine. Le ${fr.date}, votre abonnement ${plan_} sera renouvelé au tarif de ${fr.amount}.`,
    'Vous n’avez rien à faire pour conserver votre forfait.',
    'Pour changer de forfait, mettre à jour votre carte ou résilier avant cette date, ouvrez Marmito puis « Gérer mon abonnement » :',
    link,
    replaces ? 'Cet avis remplace l’avis précédent : la date ou le montant a changé.' : null,
    'Une question ? Répondez simplement à ce courriel.',
    'L’équipe Marmito'
  ].filter(Boolean);
  const enLines = [
    'Hello,',
    `Your Marmito ${en.promo} is ending. On ${en.date}, your ${plan_} subscription will renew at ${en.amount}.`,
    'You do not need to do anything to keep your plan.',
    'To change plan, update your card or cancel before that date, open Marmito and choose “Manage subscription”:',
    link,
    replaces ? 'This notice replaces the previous one: the date or the amount has changed.' : null,
    'Questions? Simply reply to this email.',
    'The Marmito team'
  ].filter(Boolean);

  const testFr = test ? 'Ceci est un courriel de TEST. Aucune action n’est requise.' : null;
  const testEn = test ? 'This is a TEST email. No action is required.' : null;

  const text = [testFr, testEn, frLines.join('\n\n'), '------', enLines.join('\n\n')]
    .filter(Boolean).join('\n\n');

  const block = (lines) => lines.map(line => line === link
    ? `<p style="margin:0 0 14px"><a href="${escapeHtml(link)}" style="color:#b4531a">${escapeHtml(link)}</a></p>`
    : `<p style="margin:0 0 14px">${escapeHtml(line)}</p>`).join('');
  const html = '<!doctype html><html lang="fr"><body style="margin:0;padding:24px;background:#faf6f1;' +
    'font-family:Arial,Helvetica,sans-serif;color:#2b2b2b;line-height:1.5">' +
    '<div style="max-width:560px;margin:0 auto;background:#ffffff;padding:24px;border-radius:8px">' +
    (test ? `<p style="margin:0 0 14px;font-weight:bold;color:#b00020">${escapeHtml(testFr)}<br>${escapeHtml(testEn)}</p>` : '') +
    block(frLines) +
    '<hr style="border:none;border-top:1px solid #e5ded4;margin:20px 0">' +
    block(enLines) +
    '</div></body></html>';

  return { subject, text, html, templateVersion: TEMPLATE_VERSION };
}

// Empreinte SHA-256 du contenu exact (destinataire compris). L'adresse n'est pas conservee.
function payloadSha256({ from, replyTo, to, subject, text, html }) {
  const canonical = JSON.stringify({
    v: TEMPLATE_VERSION, from, reply_to: replyTo || null,
    to: String(to).trim().toLowerCase(), subject, text, html
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

function safeCode(value, fallback) {
  const cleaned = String(value || '').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 40);
  return cleaned || fallback;
}

// Envoi d'un seul courriel. Resultat classe selon la certitude :
//  { ok:true, id }
//  { ok:false, certain:true,  retryable:true|false, status, code, retryAfterSec? }  : le courriel n'est PAS parti
//  { ok:false, certain:false, status?, code }                                       : resultat inconnu
async function sendMail({ apiKey, from, replyTo, to, subject, text, html, idempotencyKey, timeoutMs, fetchImpl }) {
  const doFetch = fetchImpl || fetch;
  const body = { from, to: [to], subject, text, html };
  if (replyTo) body.reply_to = replyTo;
  const headers = { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' };
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || 5000);
  let response;
  try {
    response = await doFetch(RESEND_URL, {
      method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal
    });
  } catch (e) {
    clearTimeout(timer);
    return { ok: false, certain: false, code: e && e.name === 'AbortError' ? 'timeout' : 'network_error' };
  }
  clearTimeout(timer);

  let json = null;
  try { json = await response.json(); } catch (e) { json = null; }
  const status = response.status;
  const name = safeCode(json && json.name, 'error');

  if (status >= 200 && status < 300) {
    if (json && typeof json.id === 'string' && json.id) return { ok: true, id: json.id };
    return { ok: false, certain: false, status, code: 'no_message_id' };
  }
  if (status === 429) {
    const header = response.headers && typeof response.headers.get === 'function'
      ? Number(response.headers.get('retry-after')) : NaN;
    return { ok: false, certain: true, retryable: true, status, code: 'rate_limited',
      retryAfterSec: Number.isFinite(header) && header > 0 ? header : undefined };
  }
  if (status === 401 || status === 403) {
    return { ok: false, certain: true, retryable: true, status, code: 'auth_' + status, config: true };
  }
  if (status === 409) {
    // Idempotence : un envoi identique est peut-etre en cours ou deja parti.
    return { ok: false, certain: false, status, code: name };
  }
  if (status >= 400 && status < 500) {
    return { ok: false, certain: true, retryable: false, status, code: name };
  }
  return { ok: false, certain: false, status, code: 'http_' + status };
}

module.exports = {
  TEMPLATE_VERSION, isEmail, maskEmail, parseFrom, renderNotice, payloadSha256, sendMail
};
