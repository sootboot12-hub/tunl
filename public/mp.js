// tunlMP — Zero-Dependency 1-Line Multiplayer SDK (https://tunl.ac/mp.js)
// Features: Per-game room isolation, dynamic relay routing via mp-gate,
// live Presence + Host Election, 15 Hz auto-throttled state sync, and built-in QR widget.

(function (global) {
  'use strict';

  const DEFAULT_WS_URL = 'wss://tunl.ac/ws';
  const DEFAULT_GATE_URL = 'https://tunl.ac/mp';
  const PALETTE = ['#fafafa', '#22d3ee', '#10b981', '#f59e0b', '#a78bfa', '#f472b6', '#60a5fa', '#fb7185'];

  function randCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let s = '';
    for (let i = 0; i < 4; i++) s += chars[Math.floor(Math.random() * chars.length)];
    return 'MP-' + s;
  }

  function randId() {
    return 'p_' + Math.random().toString(36).slice(2, 10);
  }

  function cleanSlug(raw, fallback) {
    const s = String(raw || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40);
    return s || fallback;
  }

  function detectDefaultGameId() {
    try {
      if (!global.location) return 'local-game';
      if (global.location.protocol === 'file:') {
        const seg = (global.location.pathname || '').split('/').filter(Boolean).slice(-2, -1)[0] || 'local-game';
        return cleanSlug(seg, 'local-game');
      }
      const host = (global.location.hostname || 'web').replace(/^www\./, '');
      const seg = (global.location.pathname || '').split('/').filter(Boolean)[0] || '';
      return cleanSlug(seg ? host + '-' + seg : host, 'web-game');
    } catch {
      return 'web-game';
    }
  }

  function pickColor(seed) {
    let h = 0;
    for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
    return PALETTE[h % PALETTE.length];
  }

  function getUrlRoom() {
    try {
      const p = new URLSearchParams(global.location.search);
      return (p.get('room') || p.get('code') || '').trim().toUpperCase();
    } catch {
      return '';
    }
  }

  function setUrlRoom(code) {
    try {
      if (!global.location || global.location.protocol === 'file:') return;
      const u = new URL(global.location.href);
      if (u.searchParams.get('room') !== code) {
        u.searchParams.set('room', code);
        global.history.replaceState({}, '', u);
      }
    } catch {}
  }

  function join(roomCode, opts) {
    opts = opts || {};
    const urlRoom = getUrlRoom();
    const code = String(roomCode || urlRoom || randCode())
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9_-]/g, '')
      .slice(0, 24) || randCode();

    if (opts.syncUrl !== false) setUrlRoom(code);

    const gameId = cleanSlug(opts.game || opts.gameId || detectDefaultGameId(), 'web-game');
    const engine = cleanSlug(opts.engine || 'web', 'web');
    const myId = opts.id || randId();
    const myName = String(opts.name || ('Player-' + myId.slice(-4))).trim().slice(0, 24);
    const myColor = opts.color || pickColor(myId);
    const joinedAt = Date.now();
    const customHost = opts.wsHost
      ? String(opts.wsHost).replace(/^https?:\/\/|^wss?:\/\//i, '').replace(/\/+$/, '')
      : '';
    const apiKey = opts.apiKey ? String(opts.apiKey) : '';
    const gateBase = (
      opts.gateUrl ||
      (customHost ? 'https://' + customHost + '/functions/v1/mp-gate' : DEFAULT_GATE_URL)
    ).replace(/\/+$/, '');
    const gateHeaders = { 'Content-Type': 'application/json' };
    if (apiKey) gateHeaders.apikey = apiKey;
    const minIntervalMs = Math.max(33, Math.round(1000 / Math.min(30, Math.max(1, Number(opts.maxHz || 15)))));

    let topic = 'realtime:mp:' + gameId + ':' + code;
    let wsUrl = opts.wsUrl || (
      customHost
        ? 'wss://' + customHost + '/realtime/v1/websocket?' + (apiKey ? 'apikey=' + encodeURIComponent(apiKey) + '&' : '') + 'vsn=1.0.0'
        : DEFAULT_WS_URL + '?room=mp:' + gameId + ':' + code
    );

    const players = {};
    players[myId] = {
      id: myId,
      name: myName,
      color: myColor,
      joinedAt: joinedAt,
      isMe: true,
      state: opts.initialState ? Object.assign({}, opts.initialState) : {},
      updatedAt: joinedAt,
    };

    let sharedState = {};
    let ws = null;
    let refCounter = 1;
    let joinRef = null;
    let hbTimer = null;
    let gateHbTimer = null;
    let reconnectTimer = null;
    let closed = false;
    let connected = false;

    let lastSentAt = 0;
    let lastSentJson = '';
    let pendingStateTimer = null;

    let lastSharedAt = 0;
    let pendingSharedTimer = null;

    const playerListeners = [];
    const sharedListeners = [];
    const connectListeners = [];
    const errorListeners = [];
    const eventListeners = new Map();
    let qrWidgetEl = null;

    function emitError(message) {
      console.warn('[tunlMP]', message);
      for (const fn of errorListeners) {
        try { fn(new Error(message)); } catch {}
      }
    }

    function recomputeHost() {
      const list = Object.values(players);
      if (!list.length) return true;
      list.sort(function (a, b) {
        return (a.joinedAt || 0) - (b.joinedAt || 0) || String(a.id).localeCompare(String(b.id));
      });
      room.hostId = list[0].id;
      room.isHost = list[0].id === myId;
      return room.isHost;
    }

    function notifyPlayers() {
      recomputeHost();
      const arr = Object.values(players);
      if (qrWidgetEl) {
        const badge = qrWidgetEl.querySelector('[data-tunl-count]');
        if (badge) badge.textContent = arr.length + ' online' + (room.isHost ? ' · HOST' : '');
      }
      for (const fn of playerListeners) {
        try { fn(arr, players); } catch (e) { console.error('tunlMP onPlayers error:', e); }
      }
    }

    function sendRaw(obj) {
      if (ws && ws.readyState === 1) {
        ws.send(JSON.stringify(obj));
        return true;
      }
      return false;
    }

    function sendBroadcast(event, payload) {
      return sendRaw({
        topic: topic,
        event: 'broadcast',
        payload: { type: 'broadcast', event: event, payload: payload },
        ref: String(refCounter++),
      });
    }

    function flushMyState() {
      pendingStateTimer = null;
      const me = players[myId];
      if (!me) return;
      const payload = { id: myId, name: myName, color: myColor, joinedAt: joinedAt, state: me.state };
      const encoded = JSON.stringify(payload.state);
      if (encoded === lastSentJson && Date.now() - lastSentAt < 2500) return;
      if (sendBroadcast('__state', payload)) {
        lastSentAt = Date.now();
        lastSentJson = encoded;
      }
    }

    function flushSharedState() {
      pendingSharedTimer = null;
      if (!room.isHost) return;
      if (sendBroadcast('__shared', { from: myId, shared: sharedState })) {
        lastSharedAt = Date.now();
      }
    }

    function syncPresenceObj(presObj, isJoin) {
      if (!presObj || typeof presObj !== 'object') return;
      for (const key of Object.keys(presObj)) {
        if (key === myId) continue;
        if (isJoin) {
          const metas = presObj[key] && presObj[key].metas;
          const m = Array.isArray(metas) && metas[0] ? metas[0] : {};
          if (!players[key]) {
            players[key] = {
              id: key,
              name: m.name || ('Player-' + key.slice(-4)),
              color: m.color || pickColor(key),
              joinedAt: m.joinedAt || Date.now(),
              isMe: false,
              state: {},
              updatedAt: Date.now(),
            };
          }
        } else {
          delete players[key];
        }
      }
    }

    async function verifyWithGate() {
      if (closed || typeof global.fetch !== 'function' || opts.skipGate === true) return;
      try {
        const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = ctrl ? setTimeout(function () { ctrl.abort(); }, 3000) : null;
        const originStr = (global.location && global.location.origin && global.location.origin !== 'null')
          ? global.location.origin
          : '';
        const res = await global.fetch(gateBase + '/v1/connect', {
          method: 'POST',
          headers: gateHeaders,
          body: JSON.stringify({
            game_id: gameId,
            room_code: code,
            player_id: myId,
            engine: engine,
            origin: originStr,
          }),
          signal: ctrl ? ctrl.signal : undefined,
        });
        if (timer) clearTimeout(timer);
        if (closed) return;
        const data = await res.json().catch(function () { return {}; });
        if (res.status === 429 || data.allowed === false) {
          closed = true;
          connected = false;
          clearInterval(hbTimer);
          clearInterval(gateHbTimer);
          clearTimeout(reconnectTimer);
          if (ws) { try { ws.close(); } catch {} }
          emitError(data.error || 'Game concurrent player limit reached.');
          return;
        }
        if (res.ok && data.allowed) {
          room.plan = data.plan || 'free';
          room.maxCcu = Number(data.max_ccu || 20);
          const nextTopic = data.topic || topic;
          const nextWsUrl = data.ws_url || wsUrl;
          if (nextTopic !== topic || nextWsUrl !== wsUrl) {
            topic = nextTopic;
            wsUrl = nextWsUrl;
            clearInterval(hbTimer);
            clearInterval(gateHbTimer);
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
            if (ws) {
              const prev = ws;
              ws = null;
              prev.onclose = null;
              prev.onerror = null;
              try { prev.close(); } catch {}
            }
            connectSocket();
          }
        }
      } catch {
        // Keep active direct WebSocket connection if gate is temporarily unreachable
      }
    }

    function sendGateHeartbeat() {
      if (closed || typeof global.fetch !== 'function' || opts.skipGate === true) return;
      global.fetch(gateBase + '/v1/heartbeat', {
        method: 'POST',
        headers: gateHeaders,
        body: JSON.stringify({ game_id: gameId, room_code: code, player_id: myId, engine: engine }),
      }).catch(function () {});
    }

    function connectSocket() {
      if (closed) return;
      try {
        ws = new global.WebSocket(wsUrl);
      } catch {
        scheduleReconnect();
        return;
      }

      ws.onopen = function () {
        joinRef = String(refCounter++);
        sendRaw({
          topic: topic,
          event: 'phx_join',
          payload: {
            config: {
              broadcast: { self: false },
              presence: { key: myId },
            },
          },
          ref: joinRef,
        });
        clearInterval(hbTimer);
        hbTimer = setInterval(function () {
          sendRaw({ topic: 'phoenix', event: 'heartbeat', payload: {}, ref: String(refCounter++) });
        }, 25000);
        clearInterval(gateHbTimer);
        gateHbTimer = setInterval(sendGateHeartbeat, 45000);
      };

      ws.onmessage = function (ev) {
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }

        if (msg.event === 'phx_reply' && msg.ref === joinRef && msg.topic === topic && msg.payload && msg.payload.status === 'ok') {
          connected = true;
          sendRaw({
            topic: topic,
            event: 'presence',
            payload: {
              type: 'presence',
              event: 'track',
              payload: { id: myId, name: myName, color: myColor, joinedAt: joinedAt },
            },
            ref: String(refCounter++),
          });
          lastSentJson = '';
          flushMyState();
          sendBroadcast('__hello', { id: myId, name: myName, color: myColor, joinedAt: joinedAt });
          notifyPlayers();
          for (const fn of connectListeners) {
            try { fn({ id: myId, code: code, gameId: gameId, isHost: room.isHost }); } catch {}
          }
          return;
        }

        if (msg.event === 'presence_state') {
          syncPresenceObj(msg.payload, true);
          notifyPlayers();
          return;
        }

        if (msg.event === 'presence_diff') {
          if (msg.payload && msg.payload.joins) syncPresenceObj(msg.payload.joins, true);
          if (msg.payload && msg.payload.leaves) syncPresenceObj(msg.payload.leaves, false);
          notifyPlayers();
          return;
        }

        if (msg.event === 'broadcast' && msg.payload) {
          const evName = msg.payload.event;
          const data = msg.payload.payload;
          if (!data) return;

          if (evName === '__hello') {
            if (data.id && data.id !== myId) {
              if (!players[data.id]) {
                players[data.id] = {
                  id: data.id,
                  name: data.name || ('Player-' + data.id.slice(-4)),
                  color: data.color || pickColor(data.id),
                  joinedAt: data.joinedAt || Date.now(),
                  isMe: false,
                  state: {},
                  updatedAt: Date.now(),
                };
              }
              lastSentJson = '';
              flushMyState();
              if (room.isHost && Object.keys(sharedState).length > 0) flushSharedState();
              notifyPlayers();
            }
            return;
          }

          if (evName === '__state') {
            if (!data.id || data.id === myId) return;
            const prev = players[data.id];
            players[data.id] = {
              id: data.id,
              name: data.name || (prev && prev.name) || ('Player-' + data.id.slice(-4)),
              color: data.color || (prev && prev.color) || pickColor(data.id),
              joinedAt: data.joinedAt || (prev && prev.joinedAt) || Date.now(),
              isMe: false,
              state: data.state || {},
              updatedAt: Date.now(),
            };
            notifyPlayers();
            return;
          }

          if (evName === '__shared') {
            if (data.shared && typeof data.shared === 'object') {
              sharedState = Object.assign({}, sharedState, data.shared);
              for (const fn of sharedListeners) {
                try { fn(sharedState); } catch (e) { console.error('tunlMP onShared error:', e); }
              }
            }
            return;
          }

          const handlers = eventListeners.get(evName);
          if (handlers) {
            const fromPlayer = players[data.__from] || { id: data.__from, name: data.__fromName || 'player' };
            for (const fn of handlers) {
              try { fn(data.data, fromPlayer); } catch (e) { console.error('tunlMP onEvent error:', e); }
            }
          }
        }
      };

      ws.onclose = function () {
        connected = false;
        clearInterval(hbTimer);
        clearInterval(gateHbTimer);
        if (!closed) scheduleReconnect();
      };

      ws.onerror = function () {
        try { ws.close(); } catch {}
      };
    }

    function scheduleReconnect() {
      if (closed || reconnectTimer) return;
      reconnectTimer = setTimeout(function () {
        reconnectTimer = null;
        connectSocket();
      }, 2000);
    }

    const room = {
      id: myId,
      name: myName,
      color: myColor,
      code: code,
      gameId: gameId,
      plan: 'free',
      maxCcu: 20,
      hostId: myId,
      isHost: true,
      players: players,

      isConnected: function () { return connected; },

      getJoinUrl: function () {
        try {
          const u = new URL(global.location.href);
          u.searchParams.set('room', code);
          return u.toString();
        } catch {
          return 'https://tunl.ac/play/?room=' + encodeURIComponent(code);
        }
      },

      setState: function (patch) {
        if (!patch || typeof patch !== 'object') return;
        players[myId].state = Object.assign({}, players[myId].state, patch);
        players[myId].updatedAt = Date.now();
        const elapsed = Date.now() - lastSentAt;
        if (elapsed >= minIntervalMs) {
          flushMyState();
        } else if (!pendingStateTimer) {
          pendingStateTimer = setTimeout(flushMyState, minIntervalMs - elapsed);
        }
      },

      setShared: function (patch) {
        if (!patch || typeof patch !== 'object') return;
        sharedState = Object.assign({}, sharedState, patch);
        if (!room.isHost) return;
        const elapsed = Date.now() - lastSharedAt;
        if (elapsed >= minIntervalMs) {
          flushSharedState();
        } else if (!pendingSharedTimer) {
          pendingSharedTimer = setTimeout(flushSharedState, minIntervalMs - elapsed);
        }
      },

      getShared: function () { return sharedState; },

      emit: function (eventName, data) {
        if (!eventName || String(eventName).startsWith('__')) return false;
        return sendBroadcast(String(eventName), { __from: myId, __fromName: myName, data: data });
      },

      onPlayers: function (fn) {
        if (typeof fn === 'function') {
          playerListeners.push(fn);
          fn(Object.values(players), players);
        }
        return room;
      },

      onShared: function (fn) {
        if (typeof fn === 'function') {
          sharedListeners.push(fn);
          if (Object.keys(sharedState).length > 0) fn(sharedState);
        }
        return room;
      },

      onEvent: function (eventName, fn) {
        if (typeof fn !== 'function') return room;
        if (!eventListeners.has(eventName)) eventListeners.set(eventName, []);
        eventListeners.get(eventName).push(fn);
        return room;
      },

      onConnect: function (fn) {
        if (typeof fn === 'function') {
          connectListeners.push(fn);
          if (connected) fn({ id: myId, code: code, gameId: gameId, isHost: room.isHost });
        }
        return room;
      },

      onError: function (fn) {
        if (typeof fn === 'function') errorListeners.push(fn);
        return room;
      },

      showQR: function (widgetOpts) {
        widgetOpts = widgetOpts || {};
        if (typeof document === 'undefined') return room;
        if (qrWidgetEl) qrWidgetEl.remove();

        const pos = widgetOpts.position === 'top-left'
          ? 'top:12px;left:12px;'
          : widgetOpts.position === 'bottom-right'
            ? 'bottom:12px;right:12px;'
            : 'top:12px;right:12px;';

        const joinUrl = widgetOpts.url || room.getJoinUrl();
        const box = document.createElement('div');
        box.style.cssText =
          'position:fixed;' + pos + 'z-index:99999;background:rgba(9,9,11,0.92);' +
          'border:1px solid #27272a;border-radius:12px;padding:10px;' +
          'color:#fafafa;font-family:Inter,system-ui,sans-serif;width:154px;text-align:center;' +
          'box-shadow:0 12px 30px rgba(0,0,0,0.55);backdrop-filter:blur(10px);';

        box.innerHTML =
          '<div style="display:flex;justify-content:space-between;align-items:center;font-size:11px;font-weight:600;margin-bottom:6px;">' +
            '<span style="color:#fafafa;">tunl</span>' +
            '<span data-tunl-count style="color:#10b981;font-family:monospace;">1 online</span>' +
          '</div>' +
          '<div data-tunl-qr style="width:124px;height:124px;margin:0 auto 6px;background:#fff;border-radius:8px;padding:5px;display:flex;align-items:center;justify-content:center;color:#09090b;font-size:11px;font-family:monospace;">QR</div>' +
          '<div style="font-family:monospace;font-weight:600;font-size:13px;letter-spacing:0.06em;color:#fafafa;">' + code + '</div>' +
          '<button type="button" data-tunl-copy style="margin-top:6px;width:100%;height:26px;border-radius:6px;border:none;background:#fafafa;color:#09090b;font-weight:600;font-size:11px;cursor:pointer;">Copy link</button>';

        const qrSlot = box.querySelector('[data-tunl-qr]');
        import('https://esm.sh/qrcode@1.5.4')
          .then(function (QR) { return QR.toString(joinUrl, { type: 'svg', margin: 1 }); })
          .then(function (svg) {
            qrSlot.innerHTML = svg;
            const s = qrSlot.querySelector('svg');
            if (s) { s.style.width = '100%'; s.style.height = '100%'; }
          })
          .catch(function () { qrSlot.textContent = code; });

        box.querySelector('[data-tunl-copy]').addEventListener('click', function () {
          const btn = this;
          if (navigator.clipboard) navigator.clipboard.writeText(joinUrl);
          btn.textContent = 'Copied';
          setTimeout(function () { btn.textContent = 'Copy link'; }, 1400);
        });

        document.body.appendChild(box);
        qrWidgetEl = box;
        notifyPlayers();
        return room;
      },

      leave: function () {
        closed = true;
        clearInterval(hbTimer);
        clearInterval(gateHbTimer);
        clearTimeout(reconnectTimer);
        clearTimeout(pendingStateTimer);
        clearTimeout(pendingSharedTimer);
        if (ws) { try { ws.close(); } catch {} }
        if (qrWidgetEl) { qrWidgetEl.remove(); qrWidgetEl = null; }
      },
    };

    connectSocket();
    verifyWithGate();
    return room;
  }

  global.tunlMP = {
    join: join,
    randCode: randCode,
  };
})(typeof window !== 'undefined' ? window : globalThis);
