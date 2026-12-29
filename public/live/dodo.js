// Frontend Dodo Payments Checkout Client for tunl.ac/pricing/
// Talks to /pay/config and /pay/checkout (Cloudflare Worker) OR optional direct Dodo payment links.

const envPill = document.getElementById('dodo-env-pill');
const statusBox = document.getElementById('checkout-status');
const agreeCheckbox = document.getElementById('checkout-terms-agree');
const emailInput = document.getElementById('checkout-email');
const nameInput = document.getElementById('checkout-name');
const planButtons = Array.from(document.querySelectorAll('[data-dodo-plan]'));

// Optional direct Dodo Payments buy links (drop in https://checkout.dodopayments.com/buy/pdt_... anytime)
const DIRECT_PAYMENT_LINKS = {
  pro_monthly: '',
  studio_monthly: '',
};

let serverConfig = null;

function showStatus(message, kind = 'info') {
  if (!statusBox) return;
  statusBox.textContent = message;
  statusBox.classList.remove('hidden', 'err', 'ok');
  if (kind === 'err') statusBox.classList.add('err');
  else if (kind === 'ok') statusBox.classList.add('ok');
}

function clearStatus() {
  statusBox?.classList.add('hidden');
}

async function loadDodoConfig() {
  try {
    const res = await fetch('/pay/config', { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    if (!data || data.provider !== 'dodo_payments') return;
    serverConfig = data;
    if (envPill) {
      if (data.configured) {
        envPill.textContent =
          data.mode === 'live'
            ? 'Live Checkout Active · Dodo Payments'
            : 'Sandbox Mode · Dodo Payments';
      } else {
        envPill.textContent = 'Dodo Payments Integrated · Launching Paid Tiers Soon';
      }
    }
  } catch {
    // Static preview or route not yet attached on edge worker
    if (envPill) {
      envPill.textContent = 'Powered by Dodo Payments (Merchant of Record)';
    }
  }
}

async function startCheckout(plan, btn) {
  clearStatus();

  if (!agreeCheckbox || !agreeCheckbox.checked) {
    showStatus(
      'Please check the agreement box above to confirm our Terms of Service, Privacy Policy, and Refund Policy before continuing to Dodo Payments checkout.',
      'err',
    );
    agreeCheckbox?.focus();
    return;
  }

  const email = (emailInput?.value || '').trim();
  const name = (nameInput?.value || '').trim();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    showStatus('Please enter a valid billing email address (or leave it blank to enter at checkout).', 'err');
    emailInput?.focus();
    return;
  }

  // Fallback 1: Direct hosted Dodo Payment Link if configured statically
  const directLink = DIRECT_PAYMENT_LINKS[plan];
  if (directLink && (!serverConfig || !serverConfig.configured)) {
    const target = new URL(directLink);
    if (email) target.searchParams.set('email', email);
    if (name) target.searchParams.set('fullName', name);
    target.searchParams.set('redirect_url', `${location.origin}/checkout/success/?plan=${encodeURIComponent(plan)}`);
    location.href = target.toString();
    return;
  }

  const origLabel = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Connecting to Dodo Payments...';

  try {
    const res = await fetch('/pay/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        plan,
        quantity: 1,
        terms_accepted: true,
        customer: {
          ...(email ? { email } : {}),
          ...(name ? { name } : {}),
        },
        metadata: {
          page: location.pathname,
        },
      }),
    });

    const data = await res.json().catch(() => null);
    if (res.ok && data?.checkout_url) {
      showStatus('Redirecting securely to Dodo Payments checkout...', 'ok');
      location.href = data.checkout_url;
      return;
    }

    if (data?.code === 'dodo_not_configured' || res.status === 404 || res.status === 503) {
      showStatus(
        'Paid subscriptions via Dodo Payments are currently completing live merchant activation. All core 3D game creation features are free on Starter right now — or email support@tunl.ac for early Pro/Studio access.',
        'info',
      );
      return;
    }

    showStatus(data?.error || 'Could not initialize Dodo Payments checkout. Please try again or contact support@tunl.ac.', 'err');
  } catch {
    showStatus(
      'Paid checkout via Dodo Payments is being finalized. You can start building free on Starter immediately, or contact support@tunl.ac for early Pro access.',
      'info',
    );
  } finally {
    btn.disabled = false;
    btn.textContent = origLabel;
  }
}

for (const btn of planButtons) {
  btn.addEventListener('click', () => startCheckout(btn.dataset.dodoPlan, btn));
}

loadDodoConfig();
