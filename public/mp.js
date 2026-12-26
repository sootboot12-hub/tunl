// tunlMP — Zero-Dependency 1-Line Multiplayer SDK for Vibecoded Games (https://tunl.ac/mp.js)
// Works in any HTML5 Canvas, Three.js, Phaser, React, Lovable, Bolt, or local file:// game.
// Powered by Supabase Realtime Broadcast + Presence WebSockets (auto-throttled, auto-reconnect).

(function (global) {
  'use strict';

  const DEFAULT_WS_HOST = 'pqrrgnvjocofeazswerw.supabase.co';
  const DEFAULT_API_KEY = 'sb_publishable_tOu0bXrFAercs9IBDlPWuQ_xqGnFw8i';
  const PALETTE = ['#a3ff12', '#22d3ee', '#f472b6', '#fbbf24', '#a78bfa', '#34d399', '#fb7185', '#60a5fa'];

  function randCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let s = '';
    for (let i = 0; i < 4; i++) s += chars[Math.floor(Math.random() * chars.length)];
    return 'MP-' + s;
  }

  function randId() {
    return 'p_' + Math.random().toString(36).slice(2, 10);
  }

  function pickColor(seed) {
    let h = 0;
    for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
    return PALETTE[h % PALETTE.length];
  }

  function getUrlRoom() {
    try {
      const p = new URLSearchParams(global.location.search);
      const r = (p.get('room') || p.get('code') || '').trim().toUpperCase();
      return r || '';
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

    const myId = opts.id || randId();
    const myName = String(opts.name || ('Player-' + myId.slice(-4))).trim().slice(0, 24);
    const myColor = opts.color || pickColor(myId);
    const joinedAt = Date.now();
    const wsHost = opts.wsHost || DEFAULT_WS_HOST;
    const apiKey = opts.apiKey || DEFAULT_API_KEY;
    const minIntervalMs = Math.max(33, Math.round(1000 / Math.min(30, Math.max(1, Number(opts.maxHz || 15)))));

    const topic = 'realtime:mp:' + code;
    const wsUrl = 'wss://' + wsHost + '/realtime/v1/websocket?apikey=' + encodeURIComponent(apiKey) + '&vsn=1.0.0';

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
    let reconnectTimer = null;
    let closed = false;
    let connected = false;

    // Throttle buffer for setState()
    let lastSentAt = 0;
    let lastSentJson = '';
    let pendingStateTimer = null;

    // Throttle buffer for setShared()
    let lastSharedAt = 0;
    let pendingSharedTimer = null;

    const playerListeners = [];
    const sharedListeners = [];
    const connectListeners = [];
    const eventListeners = new Map();
    let qrWidgetEl = null;

    function recomputeHost() {
      const list = Object.values(players);
      if (!list.length) return true;
      list.sort(function (a, b) {
        return (a.joinedAt || 0) - (b.joinedAt || 0) || String(a.id).localeCompare(String(b.id));
      });
      const hostId = list[0].id;
      room.hostId = hostId;
      room.isHost = hostId === myId;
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
        payload: {
          type: 'broadcast',
          event: event,
          payload: payload,
        },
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

    function connectSocket() {
      if (closed) return;
      try {
        ws = new global.WebSocket(wsUrl);
      } catch (e) {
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
      };

      ws.onmessage = function (ev) {
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }

        if (msg.event === 'phx_reply' && msg.ref === joinRef && msg.topic === topic && msg.payload && msg.payload.status === 'ok') {
          connected = true;
          // Track our presence so everyone sees join/leave automatically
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
          // Broadcast our initial state right away & ask host for current shared state
          lastSentJson = '';
          flushMyState();
          sendBroadcast('__hello', { id: myId, name: myName, color: myColor, joinedAt: joinedAt });
          notifyPlayers();
          for (const fn of connectListeners) {
            try { fn({ id: myId, code: code, isHost: room.isHost }); } catch {}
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
              // Reply with our current state (and shared world state if host) so newcomer syncs instantly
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

          // Custom game event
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
          if (connected) fn({ id: myId, code: code, isHost: room.isHost });
        }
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
          'position:fixed;' + pos + 'z-index:99999;background:rgba(9,11,10,0.92);' +
          'border:1px solid rgba(163,255,18,0.45);border-radius:14px;padding:10px;' +
          'color:#f3f7f4;font-family:system-ui,sans-serif;width:158px;text-align:center;' +
          'box-shadow:0 12px 30px rgba(0,0,0,0.5);backdrop-filter:blur(10px);';

        box.innerHTML =
          '<div style="display:flex;justify-content:space-between;align-items:center;font-size:11px;font-weight:800;margin-bottom:6px;">' +
            '<span style="color:#a3ff12;">⚡ tunl</span>' +
            '<span data-tunl-count style="color:#22d3ee;">1 online</span>' +
          '</div>' +
          '<div data-tunl-qr style="width:128px;height:128px;margin:0 auto 6px;background:#fff;border-radius:10px;padding:5px;display:flex;align-items:center;justify-content:center;color:#000;font-size:11px;font-family:monospace;">QR</div>' +
          '<div style="font-family:monospace;font-weight:800;font-size:14px;letter-spacing:0.06em;color:#a3ff12;">' + code + '</div>' +
          '<button type="button" data-tunl-copy style="margin-top:6px;width:100%;padding:5px 8px;border-radius:8px;border:none;background:#a3ff12;color:#080a09;font-weight:800;font-size:11px;cursor:pointer;">Copy Join Link</button>';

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
          btn.textContent = 'Copied!';
          setTimeout(function () { btn.textContent = 'Copy Join Link'; }, 1400);
        });

        document.body.appendChild(box);
        qrWidgetEl = box;
        notifyPlayers();
        return room;
      },

      leave: function () {
        closed = true;
        clearInterval(hbTimer);
        clearTimeout(reconnectTimer);
        clearTimeout(pendingStateTimer);
        clearTimeout(pendingSharedTimer);
        if (ws) { try { ws.close(); } catch {} }
        if (qrWidgetEl) { qrWidgetEl.remove(); qrWidgetEl = null; }
      },
    };

    connectSocket();
    return room;
  }

  global.tunlMP = {
    join: join,
    randCode: randCode,
  };
})(typeof window !== 'undefined' ? window : globalThis);
