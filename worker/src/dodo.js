// Dodo Payments Integration for tunl.ac (Cloudflare Worker / Web Crypto, zero dependencies)
// Routes (mounted under /pay/*):
//   GET  /pay/config   -> Safe public status (configured, mode, available plans)
//   POST /pay/checkout -> Create Dodo Payments Checkout Session (POST /checkouts)
//   POST /pay/portal   -> Create Dodo Customer Portal Session
//   POST /pay/webhook  -> Verify Standard Webhooks HMAC-SHA256 signature & handle events
//
// Required Worker secrets / vars when enabling live billing:
//   DODO_PAYMENTS_API_KEY      (dodo_test_... or dodo_live_...)
//   DODO_PAYMENTS_WEBHOOK_KEY  (whsec_...)
//   DODO_PAYMENTS_ENV          ("test" | "live" — auto-detected from API key prefix if omitted)
//   DODO_PRODUCT_PRO           (pdt_... for Creator Pro monthly)
//   DODO_PRODUCT_STUDIO        (pdt_... for Studio & Streamer monthly)
//   DODO_RETURN_URL            (default: https://tunl.ac/checkout/success/)
//   DODO_WEBHOOK_FORWARD_URL   (optional downstream fulfillment webhook URL)

const DEFAULT_RETURN_URL = 'https://tunl.ac/checkout/success/';
const WEBHOOK_TOLERANCE_SEC = 300; // 5 minutes per Standard Webhooks spec

function jsonResponse(payload, status = 200, corsHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      ...corsHeaders,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

export function getDodoConfig(env) {
  const apiKey = String(env?.DODO_PAYMENTS_API_KEY || '').trim();
  const webhookSecret = String(env?.DODO_PAYMENTS_WEBHOOK_KEY || '').trim();
  const explicitEnv = String(env?.DODO_PAYMENTS_ENV || '').trim().toLowerCase();
  const isLive =
    explicitEnv === 'live' ||
    (explicitEnv !== 'test' && apiKey.startsWith('dodo_live_'));
  const apiBase = isLive
    ? 'https://live.dodopayments.com'
    : 'https://test.dodopayments.com';

  const products = {
    pro_monthly: String(env?.DODO_PRODUCT_PRO || '').trim(),
    studio_monthly: String(env?.DODO_PRODUCT_STUDIO || '').trim(),
  };

  return {
    apiKey,
    webhookSecret,
    mode: isLive ? 'live' : 'test',
    apiBase,
    products,
    returnUrl: String(env?.DODO_RETURN_URL || DEFAULT_RETURN_URL).trim(),
    webhookForwardUrl: String(env?.DODO_WEBHOOK_FORWARD_URL || '').trim(),
    webhookForwardSecret: String(env?.DODO_WEBHOOK_FORWARD_SECRET || '').trim(),
    allowCustomProductId: String(env?.DODO_ALLOW_CUSTOM_PRODUCT_ID || '').toLowerCase() === 'true',
  };
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Verifies a Dodo Payments Standard Webhooks signature using Web Crypto HMAC-SHA256.
 * Spec: signed content = `${webhookId}.${webhookTimestamp}.${rawBody}`
 * Secret format: `whsec_<base64-key>` (or raw base64 key).
 */
export async function verifyStandardWebhook({ rawBody, headers, secret, nowSec = Math.floor(Date.now() / 1000) }) {
  const webhookId = headers.get('webhook-id') || '';
  const webhookTimestamp = headers.get('webhook-timestamp') || '';
  const webhookSignature = headers.get('webhook-signature') || '';

  if (!webhookId || !webhookTimestamp || !webhookSignature) {
    return { ok: false, error: 'Missing required Standard Webhooks headers (webhook-id, webhook-timestamp, webhook-signature)' };
  }

  const tsNum = Number(webhookTimestamp);
  if (!Number.isFinite(tsNum) || Math.abs(nowSec - tsNum) > WEBHOOK_TOLERANCE_SEC) {
    return { ok: false, error: 'Webhook timestamp outside tolerance window' };
  }

  const cleanSecret = String(secret || '').trim().replace(/^whsec_/, '');
  if (!cleanSecret) {
    return { ok: false, error: 'Webhook signing secret not configured' };
  }

  let keyBytes;
  try {
    keyBytes = base64ToBytes(cleanSecret);
  } catch {
    return { ok: false, error: 'Invalid base64 webhook signing secret' };
  }

  const encoder = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );

  const signedPayload = `${webhookId}.${webhookTimestamp}.${rawBody}`;
  const sigBuf = await crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(signedPayload));
  const expectedB64 = bytesToBase64(new Uint8Array(sigBuf));

  const candidates = webhookSignature.trim().split(/\s+/);
  for (const entry of candidates) {
    const comma = entry.indexOf(',');
    if (comma === -1) continue;
    const version = entry.slice(0, comma);
    const sig = entry.slice(comma + 1);
    if (version === 'v1' && constantTimeEqual(sig, expectedB64)) {
      return { ok: true, webhookId, webhookTimestamp: tsNum };
    }
  }

  return { ok: false, error: 'Invalid webhook signature' };
}

export async function handleDodoPayments(request, url, env, fetchImpl, corsHeaders) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  const subPath = url.pathname.slice('/pay'.length).replace(/\/+$/, '') || '/';
  const cfg = getDodoConfig(env);

  // 1. GET /pay/config — safe public checkout readiness
  if (request.method === 'GET' && subPath === '/config') {
    const enabledPlans = Object.entries(cfg.products)
      .filter(([, pid]) => Boolean(pid))
      .map(([plan]) => plan);
    return jsonResponse(
      {
        ok: true,
        provider: 'dodo_payments',
        merchant_of_record: 'Dodo Payments',
        configured: Boolean(cfg.apiKey && enabledPlans.length > 0),
        mode: cfg.mode,
        plans: enabledPlans,
        return_url: cfg.returnUrl,
      },
      200,
      corsHeaders,
    );
  }

  // 2. POST /pay/checkout — create hosted Dodo Payments Checkout Session
  if (request.method === 'POST' && subPath === '/checkout') {
    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ ok: false, error: 'Invalid JSON request body' }, 400, corsHeaders);
    }

    if (body?.terms_accepted !== true) {
      return jsonResponse(
        {
          ok: false,
          code: 'terms_required',
          error: 'Please accept the Terms of Service, Privacy Policy, and Refund Policy before continuing to checkout.',
        },
        400,
        corsHeaders,
      );
    }

    const planKey = String(body?.plan || '').trim();
    let productId = planKey && cfg.products[planKey] ? cfg.products[planKey] : '';
    if (!productId && cfg.allowCustomProductId && typeof body?.product_id === 'string' && /^pdt_[A-Za-z0-9_-]+$/.test(body.product_id.trim())) {
      productId = body.product_id.trim();
    }

    if (!cfg.apiKey || !productId) {
      return jsonResponse(
        {
          ok: false,
          code: 'dodo_not_configured',
          provider: 'dodo_payments',
          mode: cfg.mode,
          error: 'Paid checkout is being finalized. You can use tunl.ac Starter free right now or email support@tunl.ac for early access.',
        },
        503,
        corsHeaders,
      );
    }

    const quantity = Math.max(1, Math.min(20, Number(body?.quantity || 1) | 0));
    const returnUrl = new URL(cfg.returnUrl);
    if (planKey) returnUrl.searchParams.set('plan', planKey);

    const payload = {
      product_cart: [{ product_id: productId, quantity }],
      return_url: returnUrl.toString(),
      metadata: {
        source: 'tunl.ac',
        plan: planKey || 'custom',
        terms_accepted_at: new Date().toISOString(),
        ...(body?.metadata && typeof body.metadata === 'object'
          ? Object.fromEntries(
              Object.entries(body.metadata)
                .slice(0, 8)
                .map(([k, v]) => [String(k).slice(0, 40), String(v).slice(0, 120)]),
            )
          : {}),
      },
    };

    const email = String(body?.customer?.email || '').trim();
    const name = String(body?.customer?.name || '').trim();
    if (email || name) {
      payload.customer = {};
      if (email) payload.customer.email = email;
      if (name) payload.customer.name = name;
    }

    const dodoRes = await fetchImpl(`${cfg.apiBase}/checkouts`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
    });

    const rawText = await dodoRes.text();
    let dodoJson = null;
    try {
      dodoJson = JSON.parse(rawText);
    } catch {
      dodoJson = null;
    }

    if (!dodoRes.ok || !dodoJson?.checkout_url) {
      return jsonResponse(
        {
          ok: false,
          code: 'dodo_checkout_error',
          status: dodoRes.status,
          error: dodoJson?.message || dodoJson?.error || 'Failed to create Dodo Payments checkout session',
        },
        dodoRes.status >= 400 && dodoRes.status < 600 ? dodoRes.status : 502,
        corsHeaders,
      );
    }

    return jsonResponse(
      {
        ok: true,
        provider: 'dodo_payments',
        mode: cfg.mode,
        session_id: dodoJson.session_id || '',
        checkout_url: dodoJson.checkout_url,
      },
      200,
      corsHeaders,
    );
  }

  // 3. POST /pay/portal — create Dodo Payments Customer Portal session for self-serve billing
  if (request.method === 'POST' && subPath === '/portal') {
    if (!cfg.apiKey) {
      return jsonResponse({ ok: false, code: 'dodo_not_configured', error: 'Dodo Payments API key not configured' }, 503, corsHeaders);
    }
    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ ok: false, error: 'Invalid JSON request body' }, 400, corsHeaders);
    }
    const customerId = String(body?.customer_id || '').trim();
    if (!/^cus_[A-Za-z0-9_-]+$/.test(customerId)) {
      return jsonResponse({ ok: false, error: 'Valid Dodo customer_id (cus_...) is required' }, 400, corsHeaders);
    }

    const dodoRes = await fetchImpl(
      `${cfg.apiBase}/customers/${encodeURIComponent(customerId)}/customer-portal/session`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfg.apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ send_email: Boolean(body?.send_email) }),
      },
    );
    const data = await dodoRes.json().catch(() => ({}));
    if (!dodoRes.ok) {
      return jsonResponse(
        { ok: false, error: data?.message || data?.error || 'Could not create customer portal session' },
        dodoRes.status,
        corsHeaders,
      );
    }
    return jsonResponse({ ok: true, link: data.link || data.url || '' }, 200, corsHeaders);
  }

  // 4. POST /pay/webhook — Dodo Payments Standard Webhooks receiver
  if (request.method === 'POST' && subPath === '/webhook') {
    if (!cfg.webhookSecret) {
      return jsonResponse({ ok: false, error: 'DODO_PAYMENTS_WEBHOOK_KEY not configured' }, 500, corsHeaders);
    }

    const rawBody = await request.text();
    const verified = await verifyStandardWebhook({
      rawBody,
      headers: request.headers,
      secret: cfg.webhookSecret,
    });

    if (!verified.ok) {
      return jsonResponse({ ok: false, error: verified.error }, 401, corsHeaders);
    }

    let event;
    try {
      event = JSON.parse(rawBody);
    } catch {
      return jsonResponse({ ok: false, error: 'Invalid JSON webhook payload' }, 400, corsHeaders);
    }

    const eventType = String(event?.type || 'unknown');

    // Optional forwarding hook when downstream entitlement DB is wired up later
    if (cfg.webhookForwardUrl) {
      try {
        await fetchImpl(cfg.webhookForwardUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-tunl-webhook-id': verified.webhookId,
            'x-tunl-event-type': eventType,
            ...(cfg.webhookForwardSecret ? { Authorization: `Bearer ${cfg.webhookForwardSecret}` } : {}),
          },
          body: rawBody,
        });
      } catch {
        // Do not fail acknowledgement if optional forward target is unreachable
      }
    }

    return jsonResponse(
      {
        received: true,
        provider: 'dodo_payments',
        webhook_id: verified.webhookId,
        event_type: eventType,
      },
      200,
      corsHeaders,
    );
  }

  return jsonResponse({ ok: false, error: 'Not found' }, 404, corsHeaders);
}
