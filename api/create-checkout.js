'use strict';
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const { requireIdentity, sendError } = require('./_auth');
const terminal = new Set(['canceled', 'incomplete_expired']);

const conflict = (res) => res.status(409).json({
  code: 'MANAGE_SUBSCRIPTION',
  error: 'Un abonnement ou un accès payant existe déjà. Utilisez la gestion des abonnements.'
});

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method !== 'POST') {
    return res.status(405).json({
      error: 'Méthode non autorisée'
    });
  }

  try {
    const { user, admin } = await requireIdentity(req);
    const plan = req.body?.plan;
    const lang = req.body?.lang;
    const locale = lang === 'fr' ? 'fr-CA' : lang === 'en' ? 'en' : 'auto';

    if (!['saveur', 'chef'].includes(plan)) {
      return res.status(400).json({
        error: 'Formule invalide'
      });
    }

    const priceId = plan === 'chef'
      ? process.env.STRIPE_PRICE_ID_CHEF
      : process.env.STRIPE_PRICE_ID_SAVEUR;

    if (!priceId) {
      return res.status(503).json({
        error: 'Tarif non configuré'
      });
    }

    const { data: profile, error: profileError } = await admin
      .from('profiles')
      .select('plan,referred_by,stripe_customer_id,stripe_subscription_id')
      .eq('id', user.id)
      .single();

    if (profileError || !profile) {
      return res.status(409).json({
        error: 'Profil introuvable'
      });
    }

    if (profile.plan !== 'free' || profile.stripe_subscription_id) {
      return conflict(res);
    }

    const origin = process.env.SITE_URL;

    if (!origin || !/^https:\/\//.test(origin)) {
      return res.status(503).json({
        error: 'SITE_URL HTTPS requis'
      });
    }

    let customerId = profile.stripe_customer_id;

    if (!customerId) {
      const historical = await stripe.customers.list({
        email: user.email,
        limit: 100
      });

      if (historical.has_more) {
        return conflict(res);
      }

      for (const customer of historical.data) {
        const subs = await stripe.subscriptions.list({
          customer: customer.id,
          status: 'all',
          limit: 100
        });

        if (
          subs.has_more ||
          subs.data.some(
            s => !terminal.has(s.status) &&
              s.metadata?.supabase_user_id === user.id
          )
        ) {
          return conflict(res);
        }
      }

      const customer = await stripe.customers.create(
        {
          email: user.email,
          metadata: {
            supabase_user_id: user.id
          }
        },
        {
          idempotencyKey: 'marmito-customer-' + user.id
        }
      );

      const { error: linkError } = await admin
        .from('profiles')
        .update({
          stripe_customer_id: customer.id
        })
        .eq('id', user.id)
        .is('stripe_customer_id', null);

      if (linkError) {
        throw linkError;
      }

      const { data: linked, error: readError } = await admin
        .from('profiles')
        .select('plan,stripe_customer_id,stripe_subscription_id')
        .eq('id', user.id)
        .single();

      if (readError || !linked?.stripe_customer_id) {
        throw readError || new Error('Stripe customer link unavailable');
      }

      if (linked.plan !== 'free' || linked.stripe_subscription_id) {
        return conflict(res);
      }

      customerId = linked.stripe_customer_id;
    }

    const subs = await stripe.subscriptions.list({
      customer: customerId,
      status: 'all',
      limit: 100
    });

    if (
      subs.has_more ||
      subs.data.some(s => !terminal.has(s.status))
    ) {
      return conflict(res);
    }

    // Gestion sécurisée des changements de forfait avant paiement.
    const sessions = stripe.checkout.sessions;

    const pendingConflict = () => res.status(409).json({
      code: 'CHECKOUT_PENDING',
      error: 'Une autre session de paiement doit être vérifiée. Réessayez dans un instant ou contactez-nous.'
    });

    const sessionCustomer = s =>
      typeof s?.customer === 'string'
        ? s.customer
        : s?.customer?.id;

    const ownedUnpaid = s =>
      !!s &&
      sessionCustomer(s) === customerId &&
      s.mode === 'subscription' &&
      s.client_reference_id === user.id &&
      s.metadata?.supabase_user_id === user.id &&
      ['saveur', 'chef'].includes(s.metadata?.plan) &&
      s.payment_status === 'unpaid' &&
      !s.subscription;

    const canReuse = s =>
      ownedUnpaid(s) &&
      s.status === 'open' &&
      s.metadata.plan === plan &&
      s.consent_collection?.terms_of_service === 'required' &&
      (s.locale || 'auto') === locale &&
      !!s.url;

    const pending = await sessions.list({
      customer: customerId,
      status: 'open',
      limit: 100
    });

    if (pending.has_more || pending.data.length > 1) {
      return pendingConflict();
    }

    const recent = await sessions.list({
      customer: customerId,
      limit: 1
    });

    const last = recent.data[0];

    const open = pending.data[0] ||
      (last?.status === 'open' ? last : null);

    let generation = last?.id || 'initial';

    if (open) {
      if (
        !ownedUnpaid(open) ||
        open.status !== 'open' ||
        last?.id !== open.id
      ) {
        return pendingConflict();
      }

      // Réutiliser seulement une session au même forfait, consentement et locale.
      if (canReuse(open)) {
        return res.status(200).json({
          url: open.url
        });
      }

      // Configuration différente : expirer uniquement la session impayée.
      let expired;

      try {
        expired = await sessions.expire(open.id);
      } catch (error) {
        return pendingConflict();
      }

      if (
        !ownedUnpaid(expired) ||
        expired.id !== open.id ||
        expired.status !== 'expired'
      ) {
        return pendingConflict();
      }

      generation = expired.id;
    }

    const params = {
      mode: 'subscription',
      locale,
      consent_collection: { terms_of_service: 'required' },
      payment_method_types: ['card'],
      line_items: [
        {
          price: priceId,
          quantity: 1
        }
      ],
      success_url: `${origin.replace(/\/$/, '')}/?upgraded=1&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin.replace(/\/$/, '')}/?cancelled=1`,
      client_reference_id: user.id,
      customer: customerId,
      metadata: {
        supabase_user_id: user.id,
        plan
      },
      subscription_data: {
        metadata: {
          supabase_user_id: user.id,
          plan
        }
      }
    };

    // Préserver les offres de lancement et le parrainage.
    let validReferral = false;

    if (profile.referred_by && process.env.STRIPE_COUPON_REFERRAL) {
      const { data: referrer, error: refError } = await admin
        .from('profiles')
        .select('id')
        .eq('referral_code', profile.referred_by)
        .neq('id', user.id)
        .maybeSingle();

      if (refError) {
        throw refError;
      }

      validReferral = !!referrer;

      if (validReferral) {
        params.metadata.referred_by = profile.referred_by;
      }
    }

    const launchCoupon = plan === 'chef'
      ? process.env.STRIPE_COUPON_LAUNCH_CHEF
      : process.env.STRIPE_COUPON_LAUNCH_SAVEUR;

    let coupon = launchCoupon;

    if (validReferral) {
      const customers = await stripe.customers.list({
        email: user.email,
        limit: 100
      });

      if (customers.has_more) {
        throw new Error(
          'Too many Stripe customer records to verify referral eligibility'
        );
      }

      const customerIds = new Set(
        customers.data.map(c => c.id)
      );

      customerIds.add(customerId);

      let previouslyPaid = false;

      for (const id of customerIds) {
        const invoices = await stripe.invoices.list({
          customer: id,
          status: 'paid',
          limit: 100
        });

        if (invoices.has_more) {
          previouslyPaid = true;
          break;
        }

        if (invoices.data.some(i => i.amount_paid > 0)) {
          previouslyPaid = true;
          break;
        }
      }

      if (!previouslyPaid) {
        const referralCoupon = await stripe.coupons.retrieve(
          process.env.STRIPE_COUPON_REFERRAL
        );

        if (
          referralCoupon.valid &&
          referralCoupon.percent_off === 50 &&
          referralCoupon.duration === 'once'
        ) {
          coupon = referralCoupon.id;
          params.metadata.referral_first_month = 'true';
        } else {
          throw new Error(
            'Referral coupon must be 50% and duration once'
          );
        }
      }
    }

    if (coupon) {
      params.discounts = [{ coupon }];
    }

    // Revérifier le profil avant toute nouvelle session.
    const {
      data: current,
      error: currentError
    } = await admin
      .from('profiles')
      .select('plan,stripe_customer_id,stripe_subscription_id')
      .eq('id', user.id)
      .single();

    if (currentError || !current) {
      return res.status(503).json({
        error: 'Profil indisponible'
      });
    }

    if (
      current.plan !== 'free' ||
      current.stripe_subscription_id ||
      current.stripe_customer_id !== customerId
    ) {
      return conflict(res);
    }

    const recheck = await stripe.subscriptions.list({
      customer: customerId,
      status: 'all',
      limit: 100
    });

    if (
      recheck.has_more ||
      recheck.data.some(s => !terminal.has(s.status))
    ) {
      return conflict(res);
    }

    const openNow = await sessions.list({
      customer: customerId,
      status: 'open',
      limit: 100
    });

    if (openNow.has_more || openNow.data.length > 1) {
      return pendingConflict();
    }

    if (openNow.data.length === 1) {
      if (canReuse(openNow.data[0])) {
        return res.status(200).json({
          url: openNow.data[0].url
        });
      }

      return pendingConflict();
    }

    const newest = (
      await sessions.list({
        customer: customerId,
        limit: 1
      })
    ).data[0];

    if (newest?.status === 'open') {
      if (canReuse(newest)) {
        return res.status(200).json({
          url: newest.url
        });
      }

      return pendingConflict();
    }

    if ((newest?.id || 'initial') !== generation) {
      return pendingConflict();
    }

    // Protection contre la création de sessions concurrentes.
    const session = await sessions.create(params, {
      idempotencyKey: `marmito-checkout-${user.id}-${customerId}-${generation}`
    });

    return res.status(200).json({
      url: session.url
    });

  } catch (error) {
    return sendError(res, error);
  }
};
