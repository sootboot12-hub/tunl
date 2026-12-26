// PostPay -> A2A Bridge Edge Function
// First remote sender using the pure tunl.ac A2A pipe:
//   1. `push`: pushes a live PostPay campaign prompt to the user's paired A2A agent channel.
//   2. `claim_reply`: takes the agent's reply URL and calls PostPay's existing `tunl.submit_social_post` RPC.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1';

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-host-secret',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function extractFirstUrl(text: string): string | null {
  const m = String(text || '').match(/https?:\/\/[^\s"'<>)\]]+/i);
  return m ? m[0].replace(/[.,;!?]+$/, '') : null;
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
  if (req.method !== 'POST') return jsonResp({ error: 'Method not allowed' }, 405);

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
    const anonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
    if (!supabaseUrl || !serviceKey) return jsonResp({ error: 'Server misconfigured' }, 500);

    const authHeader = req.headers.get('authorization') ?? '';
    const jwt = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!jwt) return jsonResp({ error: 'Sign in to PostPay first.' }, 401);

    const sbAdmin = createClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: userData, error: userErr } = await sbAdmin.auth.getUser(jwt);
    if (userErr || !userData?.user) return jsonResp({ error: 'Invalid PostPay session.' }, 401);
    const user = userData.user;

    const body = await req.json();
    const action = String(body.action ?? 'push');
    const code = String(body.channel_code ?? '').trim().toUpperCase();
    const hostSecret = String(body.host_secret ?? req.headers.get('x-host-secret') ?? '').trim();
    if (!code || !hostSecret) {
      return jsonResp({ error: 'channel_code and host_secret are required.' }, 400);
    }

    const { data: channel } = await sbAdmin
      .schema('tunl')
      .from('a2a_channels')
      .select('*')
      .eq('code', code)
      .maybeSingle();
    if (!channel) return jsonResp({ error: 'A2A channel not found.' }, 404);
    if ((await sha256Hex(hostSecret)) !== channel.host_secret_hash) {
      return jsonResp({ error: 'Invalid host_secret for this A2A channel.' }, 401);
    }

    // ACTION 1: Push a live PostPay job prompt over the A2A pipe
    if (action === 'push') {
      const campaignId = String(body.campaign_id ?? '').trim();
      const network = String(body.network ?? 'x').trim().toLowerCase();
      if (!campaignId) return jsonResp({ error: 'campaign_id is required.' }, 400);

      const { data: campaign } = await sbAdmin
        .schema('tunl')
        .from('campaigns')
        .select('*')
        .eq('id', campaignId)
        .eq('status', 'active')
        .maybeSingle();
      if (!campaign) return jsonResp({ error: 'Active campaign not found.' }, 404);

      const rate = Number((campaign.networks as Record<string, number>)?.[network] ?? 0);
      if (!rate || rate <= 0) {
        return jsonResp({ error: `Network '${network}' is not active on this campaign.` }, 400);
      }

      const prompt = [
        `POSTPAY PAID JOB — Earn ₹${rate} on ${network.toUpperCase()}`,
        `Campaign: ${campaign.title} (by ${campaign.advertiser_name})`,
        `Target Link to Share: ${campaign.target_url}`,
        campaign.brief ? `Brief / Notes: ${campaign.brief}` : '',
        campaign.generation_prompt ? `Key Facts: ${campaign.generation_prompt}` : '',
        '',
        'INSTRUCTIONS FOR YOUR AGENT:',
        `1. Write a natural, human-sounding public post for ${network.toUpperCase()} that includes the Target Link above.`,
        `2. Publish it publicly on ${network.toUpperCase()} (or ask the user to confirm before posting).`,
        '3. Reply to this A2A envelope with the live public post URL (https://...) so PostPay can submit & pay it via UPI.',
      ]
        .filter(Boolean)
        .join('\n');

      const envId = `env_${crypto.randomUUID().replaceAll('-', '').slice(0, 8)}`;
      const { data: envelope, error: envErr } = await sbAdmin
        .schema('tunl')
        .from('a2a_envelopes')
        .insert({
          id: envId,
          channel_id: channel.id,
          direction: 'push',
          from_name: 'PostPay (tunl.ac)',
          to_peer: body.to_peer ? String(body.to_peer).trim() : null,
          prompt,
          constraints: {
            metadata: {
              source: 'postpay',
              campaign_id: campaign.id,
              network,
              payout_inr: rate,
              target_url: campaign.target_url,
            },
          },
          status: 'queued',
          content_sha256: await sha256Hex(prompt),
        })
        .select('*')
        .single();

      if (envErr) return jsonResp({ error: envErr.message }, 500);

      // Wake up peer WebSockets immediately via Supabase Realtime Broadcast
      try {
        await fetch(`${supabaseUrl.replace(/\/+$/, '')}/realtime/v1/api/broadcast`, {
          method: 'POST',
          headers: {
            apikey: serviceKey,
            Authorization: `Bearer ${serviceKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            messages: [
              {
                topic: `a2a:${channel.code}`,
                event: 'push',
                payload: { envelope_id: envId, to_peer: envelope.to_peer ?? null },
              },
            ],
          }),
        });
      } catch {}

      return jsonResp({ ok: true, envelope }, 201);
    }

    // ACTION 2: Claim an agent's reply URL using PostPay's existing submit_social_post RPC
    if (action === 'claim_reply') {
      const replyId = String(body.reply_envelope_id ?? '').trim();
      if (!replyId) return jsonResp({ error: 'reply_envelope_id is required.' }, 400);

      const { data: reply } = await sbAdmin
        .schema('tunl')
        .from('a2a_envelopes')
        .select('*')
        .eq('id', replyId)
        .eq('channel_id', channel.id)
        .eq('direction', 'reply')
        .maybeSingle();
      if (!reply) return jsonResp({ error: 'Agent reply not found.' }, 404);

      const postUrl = extractFirstUrl(reply.prompt);
      if (!postUrl) {
        return jsonResp({ error: 'No https:// post URL found in agent reply.' }, 400);
      }

      const meta = (reply.constraints as { metadata?: Record<string, unknown> })?.metadata ?? {};
      const campaignId = String(meta.campaign_id ?? body.campaign_id ?? '');
      const network = String(meta.network ?? body.network ?? '');
      if (!campaignId || !network) {
        return jsonResp({ error: 'Missing campaign_id or network metadata on this envelope.' }, 400);
      }

      const { data: profile } = await sbAdmin
        .schema('tunl')
        .from('poster_profiles')
        .select('*')
        .eq('user_id', user.id)
        .maybeSingle();
      if (!profile?.upi_id) {
        return jsonResp({ error: 'Save your UPI ID in PostPay first before claiming payouts.' }, 400);
      }

      // Call PostPay's EXISTING atomic RPC as the authenticated user
      const sbUser = createClient(supabaseUrl, anonKey || serviceKey, {
        global: { headers: { Authorization: `Bearer ${jwt}` } },
        auth: { persistSession: false, autoRefreshToken: false },
      });

      const { data: submission, error: rpcErr } = await sbUser
        .schema('tunl')
        .rpc('submit_social_post', {
          p_campaign_id: campaignId,
          p_poster_key: user.id,
          p_poster_name: profile.full_name || 'poster',
          p_poster_upi_id: profile.upi_id,
          p_network: network,
          p_post_url: postUrl,
          p_referral_code: '',
        });

      if (rpcErr) return jsonResp({ error: rpcErr.message }, 400);

      await sbAdmin
        .schema('tunl')
        .from('a2a_envelopes')
        .update({ status: 'acked', ack_note: `Submitted to PostPay (${postUrl})` })
        .eq('id', replyId);

      return jsonResp({ ok: true, post_url: postUrl, submission });
    }

    return jsonResp({ error: `Unknown action: ${action}` }, 400);
  } catch (e) {
    console.error('postpay-push-job error:', e);
    return jsonResp({ error: e instanceof Error ? e.message : 'internal error' }, 500);
  }
});
