// tunlMP Native Cloudflare Durable Object Relay (WebSocket Hibernation API)
// Drop-in wire-compatible replacement for Supabase Realtime on Cloudflare Workers Paid ($5/mo).
// - Uses WebSocket Hibernation API (`ctx.acceptWebSocket`) so idle rooms pay $0 duration.
// - Stores all per-socket room/presence state in `ws.serializeAttachment()` so hibernation is lossless.
// - Speaks the exact tunlMP Phoenix JSON wire protocol: phx_join, phx_leave, presence (track/state/diff),
//   broadcast (self: false|true), and phoenix heartbeat.

const DEFAULT_MAX_MSG_BYTES = 65_536;
const DEFAULT_MAX_ROOM_CCU = 20;

function safeJsonParse(raw) {
  if (typeof raw !== 'string') return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function safeSend(ws, data) {
  try {
    ws.send(typeof data === 'string' ? data : JSON.stringify(data));
    return true;
  } catch {
    return false;
  }
}

function getAttachment(ws) {
  try {
    const att = ws.deserializeAttachment();
    if (att && typeof att === 'object' && att.topics && typeof att.topics === 'object') {
      return att;
    }
  } catch {}
  return { id: `p_${Math.random().toString(36).slice(2, 10)}`, topics: {} };
}

function setAttachment(ws, att) {
  try {
    ws.serializeAttachment(att);
  } catch {}
}

export class TunlRoom {
  constructor(ctx, env, opts = {}) {
    this.ctx = ctx;
    this.env = env || {};
    this.createPair = opts.createWebSocketPair || (() => new WebSocketPair());
  }

  async fetch(request) {
    const upgrade = request.headers.get('Upgrade');
    if (!upgrade || upgrade.toLowerCase() !== 'websocket') {
      return new Response(
        JSON.stringify({
          error: 'Expected WebSocket upgrade (connect with wss://tunl.ac/ws)',
          engine: 'cloudflare-durable-object',
        }),
        {
          status: 426,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Access-Control-Allow-Origin': '*',
            Upgrade: 'websocket',
          },
        },
      );
    }

    const pair = this.createPair();
    const client = pair[0];
    const server = pair[1];

    this.ctx.acceptWebSocket(server);
    setAttachment(server, {
      id: `p_${crypto.randomUUID().slice(0, 8)}`,
      topics: {},
    });

    return new Response(null, {
      status: 101,
      webSocket: client,
    });
  }

  webSocketMessage(ws, rawMessage) {
    const maxBytes = Number(this.env?.TUNL_MAX_MSG_BYTES || DEFAULT_MAX_MSG_BYTES);
    if (typeof rawMessage !== 'string' || rawMessage.length > maxBytes) return;

    const frame = safeJsonParse(rawMessage);
    if (!frame || typeof frame !== 'object' || typeof frame.topic !== 'string' || typeof frame.event !== 'string') {
      return;
    }

    const topic = frame.topic.trim();
    const event = frame.event;
    const payload = frame.payload && typeof frame.payload === 'object' ? frame.payload : {};
    const ref = frame.ref ?? null;

    // 1. Phoenix heartbeat
    if (topic === 'phoenix' && event === 'heartbeat') {
      safeSend(ws, {
        topic: 'phoenix',
        event: 'phx_reply',
        payload: { status: 'ok', response: {} },
        ref,
      });
      return;
    }

    const att = getAttachment(ws);

    // 2. Join room (`phx_join`)
    if (event === 'phx_join') {
      if (!topic || topic.length > 120) {
        safeSend(ws, {
          topic,
          event: 'phx_reply',
          payload: { status: 'error', response: { reason: 'invalid topic' } },
          ref,
        });
        return;
      }

      const maxCcu = Number(this.env?.TUNL_DO_MAX_ROOM_CCU ?? DEFAULT_MAX_ROOM_CCU);
      const sockets = this.ctx.getWebSockets();
      const alreadyJoined = Boolean(att.topics[topic]);

      if (maxCcu > 0 && !alreadyJoined) {
        let activeInTopic = 0;
        for (const peer of sockets) {
          const pAtt = getAttachment(peer);
          if (pAtt.topics[topic]) activeInTopic += 1;
        }
        if (activeInTopic >= maxCcu) {
          safeSend(ws, {
            topic,
            event: 'phx_reply',
            payload: {
              status: 'error',
              response: { reason: `Room reached concurrent player limit (${maxCcu}).` },
            },
            ref,
          });
          return;
        }
      }

      const broadcastSelf = Boolean(payload?.config?.broadcast?.self);
      const rawKey = String(payload?.config?.presence?.key || att.id).trim();
      const presenceKey = (rawKey || att.id).slice(0, 48);
      const phxRef = `do_${att.id}_${Date.now() % 1_000_000}`;

      att.topics[topic] = {
        broadcastSelf,
        presenceKey,
        presenceMeta: null,
        phxRef,
      };
      setAttachment(ws, att);

      safeSend(ws, {
        topic,
        event: 'phx_reply',
        payload: { status: 'ok', response: {} },
        ref,
      });

      // Send current presence_state snapshot of peers already tracked on this topic
      const snapshot = {};
      for (const peer of sockets) {
        const pAtt = getAttachment(peer);
        const entry = pAtt.topics[topic];
        if (entry && entry.presenceMeta) {
          snapshot[entry.presenceKey] = { metas: [entry.presenceMeta] };
        }
      }

      safeSend(ws, {
        topic,
        event: 'presence_state',
        payload: snapshot,
        ref: null,
      });
      return;
    }

    // 3. Leave room (`phx_leave`)
    if (event === 'phx_leave') {
      const prev = att.topics[topic];
      if (prev) {
        delete att.topics[topic];
        setAttachment(ws, att);
        this._broadcastPresenceLeave(ws, topic, prev);
      }
      safeSend(ws, {
        topic,
        event: 'phx_reply',
        payload: { status: 'ok', response: {} },
        ref,
      });
      return;
    }

    const entry = att.topics[topic];
    if (!entry) return;

    // 4. Presence track
    if (event === 'presence' && payload.event === 'track') {
      const rawMeta = payload.payload && typeof payload.payload === 'object' ? payload.payload : {};
      const enriched = Object.assign({}, rawMeta, { phx_ref: entry.phxRef });
      entry.presenceMeta = enriched;
      setAttachment(ws, att);

      if (ref !== null) {
        safeSend(ws, {
          topic,
          event: 'phx_reply',
          payload: { status: 'ok', response: {} },
          ref,
        });
      }

      const diff = JSON.stringify({
        topic,
        event: 'presence_diff',
        payload: {
          joins: { [entry.presenceKey]: { metas: [enriched] } },
          leaves: {},
        },
        ref: null,
      });

      for (const peer of this.ctx.getWebSockets()) {
        const pAtt = getAttachment(peer);
        if (pAtt.topics[topic]) {
          safeSend(peer, diff);
        }
      }
      return;
    }

    // 5. Broadcast fan-out (pre-serialized once)
    if (event === 'broadcast') {
      const out = JSON.stringify({
        topic,
        event: 'broadcast',
        payload,
        ref: null,
      });

      for (const peer of this.ctx.getWebSockets()) {
        if (peer === ws && !entry.broadcastSelf) continue;
        const pAtt = getAttachment(peer);
        if (pAtt.topics[topic]) {
          safeSend(peer, out);
        }
      }
    }
  }

  webSocketClose(ws) {
    this._cleanupSocket(ws);
  }

  webSocketError(ws) {
    this._cleanupSocket(ws);
  }

  _cleanupSocket(ws) {
    const att = getAttachment(ws);
    const topics = Object.keys(att.topics || {});
    for (const topic of topics) {
      const entry = att.topics[topic];
      delete att.topics[topic];
      this._broadcastPresenceLeave(ws, topic, entry);
    }
    setAttachment(ws, att);
    try {
      ws.close();
    } catch {}
  }

  _broadcastPresenceLeave(leavingWs, topic, entry) {
    if (!entry || !entry.presenceMeta) return;
    const diff = JSON.stringify({
      topic,
      event: 'presence_diff',
      payload: {
        joins: {},
        leaves: { [entry.presenceKey]: { metas: [entry.presenceMeta] } },
      },
      ref: null,
    });
    for (const peer of this.ctx.getWebSockets()) {
      if (peer === leavingWs) continue;
      const pAtt = getAttachment(peer);
      if (pAtt.topics[topic]) {
        safeSend(peer, diff);
      }
    }
  }
}
