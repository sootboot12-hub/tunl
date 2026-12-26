# tunlMP — Wire Protocol Reference (Any Engine)

Use this protocol for Pygame, Bevy (Rust), Love2D, Raylib, Go, Swift, Kotlin, or any custom engine with HTTP + TLS WebSocket support.

## 1. Control Plane (`mp-gate`)

### Connect & Bootstrap
```http
POST https://pqrrgnvjocofeazswerw.supabase.co/functions/v1/mp-gate/v1/connect
apikey: sb_publishable_tOu0bXrFAercs9IBDlPWuQ_xqGnFw8i
Content-Type: application/json

{"game_id":"your-game-slug","room_code":"MP-LIVE","player_id":"p_123456","engine":"custom"}
```

Response (`200 OK`):
```json
{
  "allowed": true,
  "game_id": "your-game-slug",
  "room_code": "MP-LIVE",
  "topic": "realtime:mp:your-game-slug:MP-LIVE",
  "ws_url": "wss://pqrrgnvjocofeazswerw.supabase.co/realtime/v1/websocket?apikey=sb_publishable_tOu0bXrFAercs9IBDlPWuQ_xqGnFw8i&vsn=1.0.0",
  "active_ccu": 1,
  "max_ccu": 20,
  "plan": "free"
}
```
Response (`429 Too Many Requests`): `{ "allowed": false, "error": "Game '...' reached the free limit (20 concurrent players)..." }`.

### Heartbeat (every 45s while connected)
```http
POST https://pqrrgnvjocofeazswerw.supabase.co/functions/v1/mp-gate/v1/heartbeat
apikey: sb_publishable_tOu0bXrFAercs9IBDlPWuQ_xqGnFw8i
Content-Type: application/json

{"game_id":"your-game-slug","room_code":"MP-LIVE","player_id":"p_123456","engine":"custom"}
```

## 2. WebSocket Realtime Protocol

- **Default URL:** `wss://pqrrgnvjocofeazswerw.supabase.co/realtime/v1/websocket?apikey=sb_publishable_tOu0bXrFAercs9IBDlPWuQ_xqGnFw8i&vsn=1.0.0` (or the `ws_url` returned by `mp-gate`)
- **Topic format:** `realtime:mp:<game_id>:<room_code>`

### Join Room
```json
{"topic":"realtime:mp:<game_id>:<room_code>","event":"phx_join","payload":{"config":{"broadcast":{"self":false},"presence":{"key":"<my_id>"}}},"ref":"1"}
```
Wait for `{"event":"phx_reply","ref":"1","payload":{"status":"ok"}}`, then track presence:
```json
{"topic":"realtime:mp:<game_id>:<room_code>","event":"presence","payload":{"type":"presence","event":"track","payload":{"id":"<my_id>","name":"<name>","joinedAt":1700000000000}},"ref":"2"}
```

### Keepalive Heartbeat (every 25s)
```json
{"topic":"phoenix","event":"heartbeat","payload":{},"ref":"3"}
```

### Broadcast Local Player State (10–15 Hz max)
```json
{
  "topic": "realtime:mp:<game_id>:<room_code>",
  "event": "broadcast",
  "payload": {
    "type": "broadcast",
    "event": "__state",
    "payload": { "id": "<my_id>", "name": "<name>", "joinedAt": 1700000000000, "state": { "x": 120, "y": 80 } }
  },
  "ref": "4"
}
```

### Broadcast Authoritative Shared World State (host only)
```json
{
  "topic": "realtime:mp:<game_id>:<room_code>",
  "event": "broadcast",
  "payload": {
    "type": "broadcast",
    "event": "__shared",
    "payload": { "from": "<my_id>", "shared": { "bossHp": 420, "wave": 3 } }
  },
  "ref": "5"
}
```

### Broadcast Custom Gameplay Event
```json
{
  "topic": "realtime:mp:<game_id>:<room_code>",
  "event": "broadcast",
  "payload": {
    "type": "broadcast",
    "event": "shoot",
    "payload": { "__from": "<my_id>", "__fromName": "<name>", "data": { "x": 120, "y": 80, "vx": 400, "vy": 0 } }
  },
  "ref": "6"
}
```

### Deterministic Host Election
Sort all active peers by `(joinedAt ASC, id ASC)`. The first peer is the authoritative host. Re-evaluate whenever `presence_state`, `presence_diff`, `__hello`, or `__state` updates the peer map.
