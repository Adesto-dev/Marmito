'use strict';
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const { requireIdentity, sendError } = require('./_auth');
const terminal = new Set(['canceled','incomplete_expired']);
const conflict = (res) => res.status(409).json({
  code:'MANAGE_SUBSCRIPTION',
  error:'Un abonnement ou un accès payant existe déjà. Utilisez la gestion des abonnements.'
});

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Méthode non autorisée' });
  try {
    const { user, admin } = await requireIdentity(req);
    const plan = req.body?.plan;
    if (!['saveur', 'chef'].includes(plan)) return res.status(400).json({ error: 'Formule invalide' });
    const priceId = plan === 'chef' ? process.env.STRIPE_PRICE_ID_CHEF : process.env.STRIPE_PRICE_ID_SAVEUR;
    if (!priceId) return res.status(503).json({ error: 'Tarif non configuré' });
    const { data: profile, error: profileError } = await admin.from('profiles')
      .select('plan,referred_by,stripe_customer_id,stripe_subscription_id').eq('id', user.id).single();
    if (profileError || !profile) return res.status(409).json({ error: 'Profil introuvable' });

    // A paid base plan is never changed by creating a second subscription.
    // A temporary bonus does not change the base plan.
    if (profile.plan !== 'free' || profile.stripe_subscription_id) return conflict(res);
    const origin = process.env.SITE_URL;
    if (!origin || !/^https:\/\//.test(origin)) return res.status(503).json({ error: 'SITE_URL HTTPS requis' });

    // Reuse a stable customer for this authenticated account, including before its first payment.
    // Never associate a historical customer solely on the basis of an email address.
    let customerId = profile.stripe_customer_id;
    if (!customerId) {
      const historical = await stripe.customers.list({email: user.email, limit:100});
      if (historical.has_more) return conflict(res);
      for (const customer of historical.data) {
        const subs = await stripe.subscriptions.list({customer:customer.id,status:'all',limit:100});
        if (subs.has_more || subs.data.some(s => !terminal.has(s.status) && s.metadata?.supabase_user_id === user.id)) return conflict(res);
      }
      const customer = await stripe.customers.create(
        {email:user.email,metadata:{supabase_user_id:user.id}},
        {idempotencyKey:'marmito-customer-'+user.id}
      );

      // Only set a missing link. If another request won, use its stored ID.
      const {error: linkError} = await admin.from('profiles').update({stripe_customer_id:customer.id})
        .eq('id',user.id).is('stripe_customer_id',null);
      if (linkError) throw linkError;
      const {data: linked,error: readError} = await admin.from('profiles').select('plan,stripe_customer_id,stripe_subscription_id').eq('id',user.id).single();
      if (readError || !linked?.stripe_customer_id) throw readError || new Error('Stripe customer link unavailable');
      if (linked.plan !== 'free' || linked.stripe_subscription_id) return conflict(res);
      customerId = linked.stripe_customer_id;
    }

    const subs = await stripe.subscriptions.list({customer:customerId,status:'all',limit:100});
    if (subs.has_more || subs.data.some(s => !terminal.has(s.status))) return conflict(res);

    // Reuse an existing unpaid Checkout Session, rather than opening a second one.
    const pending = await stripe.checkout.sessions.list({customer:customerId,status:'open',limit:100});
    if (pending.has_more || pending.data.length > 1) return conflict(res);
    const handlePending = session => {
      if (session.client_reference_id === user.id && session.metadata?.plan === plan && session.mode === 'subscription' && session.url)
        return res.status(200).json({url:session.url});
      return res.status(409).json({
        code:'CHECKOUT_PENDING',
        error:'Une autre session de paiement est déjà ouverte. Terminez-la ou attendez son expiration avant de changer de forfait.'
      });
    };
    if (pending.data.length === 1) return handlePending(pending.data[0]);
    const recent = await stripe.checkout.sessions.list({customer:customerId,limit:1});
    if (recent.data[0]?.status === 'open') return handlePending(recent.data[0]);

    const params = {
      mode: 'subscription',
      payment_method_types: ['card'],
      line_items: [{ price: priceId, quantity: 1 }],
      success_url: `${origin.replace(/\/$/, '')}/?upgraded=1&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin.replace(/\/$/, '')}/?cancelled=1`,
      client_reference_id: user.id,
      customer: customerId,
      metadata: { supabase_user_id: user.id, plan },
      subscription_data: { metadata: { supabase_user_id: user.id, plan } }
    };

    // Preserve the current first-paid-month referral and launch coupon behavior.
    let validReferral = false;
    if (profile.referred_by && process.env.STRIPE_COUPON_REFERRAL) {
      const { data: referrer, error: refError } = await admin.from('profiles')
        .select('id').eq('referral_code', profile.referred_by).neq('id', user.id).maybeSingle();
      if (refError) throw refError;
      validReferral = !!referrer;
      if (validReferral) params.metadata.referred_by = profile.referred_by;
    }

    const launchCoupon = plan === 'chef' ? process.env.STRIPE_COUPON_LAUNCH_CHEF : process.env.STRIPE_COUPON_LAUNCH_SAVEUR;
    let coupon = launchCoupon;

    if (validReferral) {
      const customers = await stripe.customers.list({ email: user.email, limit: 100 });
      if (customers.has_more) throw new Error('Too many Stripe customer records to verify referral eligibility');
      const customerIds = new Set(customers.data.map(c => c.id));
      customerIds.add(customerId);
      let previouslyPaid = false;
      for (const id of customerIds) {
        const invoices = await stripe.invoices.list({ customer: id, status: 'paid', limit: 100 });
        if (invoices.has_more) { previouslyPaid = true; break; }
        if (invoices.data.some(i => i.amount_paid > 0)) { previouslyPaid = true; break; }
      }

      if (!previouslyPaid) {
        const referralCoupon = await stripe.coupons.retrieve(process.env.STRIPE_COUPON_REFERRAL);
        if (referralCoupon.valid && referralCoupon.percent_off === 50 && referralCoupon.duration === 'once') {
          coupon = referralCoupon.id;
          params.metadata.referral_first_month = 'true';
        } else {
          throw new Error('Referral coupon must be 50% and duration once');
        }
      }
    }

    if (coupon) params.discounts = [{ coupon }];

    // Recheck the subscription immediately before creating a session. Use the same
    // idempotency key across concurrent choices for this checkout generation.
    const recheck = await stripe.subscriptions.list({customer:customerId,status:'all',limit:100});
    if (recheck.has_more || recheck.data.some(s=>!terminal.has(s.status))) return conflict(res);

    const session = await stripe.checkout.sessions.create(params, {
      idempotencyKey: `marmito-checkout-${user.id}-${customerId}-${recent.data[0]?.id || 'initial'}`
    });
    return res.status(200).json({ url: session.url });
  } catch (error) {
    return sendError(res, error);
  }
};
