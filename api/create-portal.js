'use strict';
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const { requireIdentity, sendError } = require('./_auth');

const terminal = new Set(['canceled', 'incomplete_expired']);
const active = new Set(['active', 'trialing']);
const actions = new Set(['status','manage','change','cancel','payment']);

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Méthode non autorisée' });
  try {
    const { user, admin } = await requireIdentity(req);
    const action = req.body?.action || 'manage';
    if (!actions.has(action)) return res.status(400).json({ error: 'Action invalide' });
    const { data: profile, error } = await admin.from('profiles')
      .select('plan,stripe_customer_id,stripe_subscription_id').eq('id', user.id).single();
    if (error || !profile || !['free','saveur','chef'].includes(profile.plan))
      return res.status(503).json({ error: 'Profil indisponible' });

    const customerId = profile.stripe_customer_id;
    const state = {
      plan: profile.plan, billingPlan: null, state: 'unlinked',
      canManage: false, canChange: false, canCancel: false,
      canCheckout: profile.plan === 'free' && !profile.stripe_subscription_id,
      cancelAt: null, cancelScheduled: false, periodEnd: null, status: null
    };
    let subscription = null;
    if (customerId) {
      const {data,has_more} = await stripe.subscriptions.list({customer: customerId, status: 'all', limit: 100});
      if (has_more) return res.status(409).json({error:'Vérification manuelle requise'});
      const live = data.filter(s => !terminal.has(s.status));

      // The authenticated profile supplies the customer ID; never accept IDs from the browser.
      if (live.some(s => s.metadata?.supabase_user_id !== user.id))
        return res.status(409).json({error:'Vérification manuelle requise'});
      subscription = live.length === 1 ? live[0] : null;
      state.canManage = true;
      state.state = live.length ? 'attention' : 'none';
      state.canCheckout = live.length === 0 && profile.plan === 'free' && !profile.stripe_subscription_id;
      if (subscription) {
        state.status = subscription.status;
        const items = subscription.items?.data || [];
        const priceId = items.length === 1 ? items[0].price?.id : null;
        state.billingPlan = priceId && priceId === process.env.STRIPE_PRICE_ID_CHEF ? 'chef'
          : priceId && priceId === process.env.STRIPE_PRICE_ID_SAVEUR ? 'saveur' : null;
        const end = subscription.current_period_end || items[0]?.current_period_end;
        state.periodEnd = Number.isFinite(end) ? end : null;
        const cancellation = subscription.cancel_at || (subscription.cancel_at_period_end ? state.periodEnd : null);
        state.cancelAt = Number.isFinite(cancellation) ? cancellation : null;
        state.cancelScheduled = !!subscription.cancel_at_period_end || !!state.cancelAt;
        if (active.has(subscription.status)) {
          state.state = 'active';
          state.canCancel = !state.cancelScheduled;
          state.canChange = !!state.billingPlan && !state.cancelScheduled && items.length === 1 && !subscription.schedule;
        }
      }
    } else if (profile.stripe_subscription_id) {
      state.state = 'attention';
      state.canCheckout = false;
    }
    if (action === 'status') return res.status(200).json(state);
    if (!state.canManage) return res.status(404).json({ error: 'Aucun compte Stripe associé' });
    if ((action === 'change' && !state.canChange) || (action === 'cancel' && !state.canCancel))
      return res.status(409).json({error:'Cette action doit être effectuée dans le portail général ou avec le support'});

    const origin = process.env.SITE_URL;
    if (!origin || !/^https:\/\//.test(origin)) return res.status(503).json({ error: 'SITE_URL HTTPS requis' });
    const returnUrl = origin.replace(/\/$/, '') + '/?billing=1';
    const params = {customer: customerId, return_url: returnUrl};
    if (action !== 'manage') {
      const flow = {change:'subscription_update',cancel:'subscription_cancel',payment:'payment_method_update'}[action];
      params.flow_data = {type: flow, after_completion: {type:'redirect',redirect:{return_url:returnUrl}}};
      if (action === 'change' || action === 'cancel') params.flow_data[flow] = {subscription:subscription.id};
    }
    const session = await stripe.billingPortal.sessions.create(params);
    return res.status(200).json({url:session.url});
  } catch (error) {
    return sendError(res, error);
  }
};
