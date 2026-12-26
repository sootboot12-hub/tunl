# tunlMP — Turn Any Game Into Multiplayer (Web, Godot, Unity, Unreal)

You have been asked to make a game multiplayer using **tunl** (`https://tunl.ac`).
Zero backend server, zero signup, zero API keys to configure. All engines below share the **exact same wire protocol**, so desktop engines and browser/phone players can even cross-play in the same room!

Pick the section matching the project's engine:
- [1. Web / Browser Games (HTML5, Three.js, Phaser, React, Lovable, Bolt)](#1-web--browser-games)
- [2. Godot 4 (GDScript — Built-in `WebSocketPeer`)](#2-godot-4-gdscript)
- [3. Unity (C# — Built-in `ClientWebSocket`)](#3-unity-c)
- [4. Unreal Engine 5 (C++ — Built-in `IWebSocket`)](#4-unreal-engine-5-c)
- [5. Wire Protocol (Any Other Engine: Pygame, Bevy, Love2D, etc.)](#5-wire-protocol-any-engine)

---

## 1. Web / Browser Games

Add the 1-line zero-dependency SDK before your game script:
```html
<script src="https://tunl.ac/mp.js"></script>
```

Connect and sync in 5 lines:
```js
// Pass a unique `game` slug so your game's rooms never collide with other games.
// Auto-reads ?room= from URL, or creates a new room code & updates the URL.
const room = tunlMP.join(null, { game: "my-game-slug", name: "Player", maxHz: 15 });

// Optional: show live corner QR + online player counter so chat can scan & join
room.showQR({ position: "top-right" });

let remotePlayers = [];
room.onPlayers((list) => {
  remotePlayers = list.filter((p) => !p.isMe);
});

room.onEvent("shoot", (data, from) => {
  spawnBullet(data.x, data.y, data.vx, data.vy, from.color);
});

room.onShared((world) => {
  if (world.boss) Object.assign(boss, world.boss);
});

// Inside your game loop (auto-throttled to maxHz and deduped):
room.setState({ x: Math.round(player.x), y: Math.round(player.y), hp: player.hp });

// Only the elected host updates shared world state (boss, enemies, score):
if (room.isHost) {
  room.setShared({ boss: { x: Math.round(boss.x), y: Math.round(boss.y), hp: boss.hp } });
}

// Instant events (shots, hits, emotes, chat):
room.emit("shoot", { x: player.x, y: player.y, vx: 300, vy: 0 });
```

---

## 2. Godot 4 (GDScript)

Uses Godot 4's built-in `WebSocketPeer` (zero addons). Attach as an Autoload `TunlMP.gd`:

```gdscript
extends Node

const WS_URL := "wss://pqrrgnvjocofeazswerw.supabase.co/realtime/v1/websocket?apikey=sb_publishable_tOu0bXrFAercs9IBDlPWuQ_xqGnFw8i&vsn=1.0.0"

signal players_updated(players: Dictionary)
signal shared_updated(shared: Dictionary)
signal game_event(event_name: String, data: Variant, from_id: String)

var ws := WebSocketPeer.new()
var room_code := "MP-LIVE"
var game_id := "my-godot-game"
var topic := ""
var my_id := "p_" + str(randi() % 1000000)
var my_name := "GodotPlayer"
var players := {}        # id -> { name, state, updated_at }
var shared := {}
var _ref := 1
var _joined := false
var _hb_timer := 0.0
var _send_timer := 0.0
var _dirty_state := {}
var _has_dirty := false

func join(code: String, player_name: String = "GodotPlayer", slug: String = "my-godot-game") -> void:
	room_code = code.to_upper()
	game_id = slug.to_lower()
	my_name = player_name
	topic = "realtime:mp:" + game_id + ":" + room_code
	_joined = false
	ws.connect_to_url(WS_URL)

func set_state(state_dict: Dictionary) -> void:
	_dirty_state.merge(state_dict, true)
	_has_dirty = true

func emit_event(event_name: String, data: Variant) -> void:
	_broadcast(event_name, { "__from": my_id, "__fromName": my_name, "data": data })

func set_shared(shared_dict: Dictionary) -> void:
	shared.merge(shared_dict, true)
	_broadcast("__shared", { "from": my_id, "shared": shared })

func _process(delta: float) -> void:
	ws.poll()
	var st := ws.get_ready_state()
	if st == WebSocketPeer.STATE_OPEN:
		if not _joined:
			_joined = true
			_send_json({
				"topic": topic, "event": "phx_join",
				"payload": { "config": { "broadcast": { "self": false }, "presence": { "key": my_id } } },
				"ref": str(_next_ref())
			})
		_hb_timer += delta
		if _hb_timer >= 25.0:
			_hb_timer = 0.0
			_send_json({ "topic": "phoenix", "event": "heartbeat", "payload": {}, "ref": str(_next_ref()) })

		_send_timer += delta
		if _has_dirty and _send_timer >= 0.066: # ~15 Hz throttle
			_send_timer = 0.0
			_has_dirty = false
			_broadcast("__state", { "id": my_id, "name": my_name, "state": _dirty_state })

		while ws.get_available_packet_count() > 0:
			var raw := ws.get_packet().get_string_from_utf8()
			var msg = JSON.parse_string(raw)
			if typeof(msg) == TYPE_DICTIONARY:
				_handle_msg(msg)

func _handle_msg(msg: Dictionary) -> void:
	if msg.get("event") == "broadcast":
		var p: Dictionary = msg.get("payload", {})
		var ev := str(p.get("event", ""))
		var data = p.get("payload", {})
		if ev == "__state" and typeof(data) == TYPE_DICTIONARY:
			var pid := str(data.get("id", ""))
			if pid != "" and pid != my_id:
				players[pid] = data
				players_updated.emit(players)
		elif ev == "__shared" and typeof(data) == TYPE_DICTIONARY:
			shared.merge(data.get("shared", {}), true)
			shared_updated.emit(shared)
		elif not ev.begins_with("__") and typeof(data) == TYPE_DICTIONARY:
			game_event.emit(ev, data.get("data"), str(data.get("__from", "")))

func _broadcast(ev_name: String, payload: Dictionary) -> void:
	_send_json({
		"topic": topic, "event": "broadcast",
		"payload": { "type": "broadcast", "event": ev_name, "payload": payload },
		"ref": str(_next_ref())
	})

func _send_json(obj: Dictionary) -> void:
	if ws.get_ready_state() == WebSocketPeer.STATE_OPEN:
		ws.send_text(JSON.stringify(obj))

func _next_ref() -> int:
	_ref += 1
	return _ref
```

---

## 3. Unity (C#)

Uses built-in `System.Net.WebSockets.ClientWebSocket` (zero external packages). Drop `TunlMP.cs` onto a GameObject:

```csharp
using System;
using System.Collections.Concurrent;
using System.Net.WebSockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using UnityEngine;

public class TunlMP : MonoBehaviour
{
    private const string WsUrl =
        "wss://pqrrgnvjocofeazswerw.supabase.co/realtime/v1/websocket?apikey=sb_publishable_tOu0bXrFAercs9IBDlPWuQ_xqGnFw8i&vsn=1.0.0";

    public string gameId = "my-unity-game";
    public string roomCode = "MP-LIVE";
    public string playerName = "UnityPlayer";
    public string myId;

    public event Action<string> OnRawBroadcastJson;

    private ClientWebSocket _ws;
    private CancellationTokenSource _cts;
    private readonly ConcurrentQueue<string> _incoming = new ConcurrentQueue<string>();
    private int _ref = 1;
    private float _hbTimer = 0f;
    private float _sendTimer = 0f;
    private string _pendingStateJson = null;

    private string Topic => $"realtime:mp:{gameId.ToLowerInvariant()}:{roomCode.ToUpperInvariant()}";

    async void Start()
    {
        myId = "p_" + Guid.NewGuid().ToString("N").Substring(0, 8);
        await ConnectAsync();
    }

    public async Task ConnectAsync()
    {
        _cts = new CancellationTokenSource();
        _ws = new ClientWebSocket();
        await _ws.ConnectAsync(new Uri(WsUrl), _cts.Token);

        await SendRawAsync(
            $"{{\"topic\":\"{Topic}\",\"event\":\"phx_join\",\"payload\":{{\"config\":{{\"broadcast\":{{\"self\":false}},\"presence\":{{\"key\":\"{myId}\"}}}}}},\"ref\":\"{_ref++}\"}}"
        );
        _ = ReceiveLoopAsync();
    }

    /// Pass JSON object for your player state, e.g. "{\"x\":1.2,\"y\":3.4,\"z\":0}"
    public void SetStateJson(string stateJson) => _pendingStateJson = stateJson;

    public void EmitJson(string eventName, string dataJson)
    {
        var msg = $"{{\"topic\":\"{Topic}\",\"event\":\"broadcast\",\"payload\":{{\"type\":\"broadcast\",\"event\":\"{eventName}\",\"payload\":{{\"__from\":\"{myId}\",\"__fromName\":\"{playerName}\",\"data\":{dataJson}}}}},\"ref\":\"{_ref++}\"}}";
        _ = SendRawAsync(msg);
    }

    void Update()
    {
        while (_incoming.TryDequeue(out var raw))
        {
            if (raw.Contains("\"event\":\"broadcast\""))
                OnRawBroadcastJson?.Invoke(raw);
        }

        if (_ws == null || _ws.State != WebSocketState.Open) return;

        _hbTimer += Time.deltaTime;
        if (_hbTimer >= 25f)
        {
            _hbTimer = 0f;
            _ = SendRawAsync($"{{\"topic\":\"phoenix\",\"event\":\"heartbeat\",\"payload\":{{}},\"ref\":\"{_ref++}\"}}");
        }

        _sendTimer += Time.deltaTime;
        if (_pendingStateJson != null && _sendTimer >= 0.066f) // ~15 Hz throttle
        {
            _sendTimer = 0f;
            var st = _pendingStateJson;
            _pendingStateJson = null;
            var msg = $"{{\"topic\":\"{Topic}\",\"event\":\"broadcast\",\"payload\":{{\"type\":\"broadcast\",\"event\":\"__state\",\"payload\":{{\"id\":\"{myId}\",\"name\":\"{playerName}\",\"state\":{st}}}}},\"ref\":\"{_ref++}\"}}";
            _ = SendRawAsync(msg);
        }
    }

    private async Task ReceiveLoopAsync()
    {
        var buf = new byte[16384];
        while (_ws != null && _ws.State == WebSocketState.Open && !_cts.IsCancellationRequested)
        {
            var res = await _ws.ReceiveAsync(new ArraySegment<byte>(buf), _cts.Token);
            if (res.MessageType == WebSocketMessageType.Close) break;
            _incoming.Enqueue(Encoding.UTF8.GetString(buf, 0, res.Count));
        }
    }

    private async Task SendRawAsync(string json)
    {
        if (_ws == null || _ws.State != WebSocketState.Open) return;
        var bytes = Encoding.UTF8.GetBytes(json);
        await _ws.SendAsync(new ArraySegment<byte>(bytes), WebSocketMessageType.Text, true, _cts.Token);
    }

    void OnDestroy()
    {
        _cts?.Cancel();
        _ws?.Dispose();
    }
}
```

---

## 4. Unreal Engine 5 (C++)

1. Add `"WebSockets"` and `"Json"` to `PublicDependencyModuleNames` in your `<Project>.Build.cs`.
2. Connect using built-in `FWebSocketsModule`:

```cpp
#include "WebSocketsModule.h"
#include "IWebSocket.h"

// Connect to game "my-ue-game", room "MP-LIVE"
FString Url = TEXT("wss://pqrrgnvjocofeazswerw.supabase.co/realtime/v1/websocket?apikey=sb_publishable_tOu0bXrFAercs9IBDlPWuQ_xqGnFw8i&vsn=1.0.0");
FString Topic = TEXT("realtime:mp:my-ue-game:MP-LIVE");
FString MyId = FString::Printf(TEXT("p_%d"), FMath::RandRange(100000, 999999));

TSharedPtr<IWebSocket> Socket = FWebSocketsModule::Get().CreateWebSocket(Url);

Socket->OnConnected().AddLambda([Socket, Topic, MyId]() {
    FString Join = FString::Printf(
        TEXT("{\"topic\":\"%s\",\"event\":\"phx_join\",\"payload\":{\"config\":{\"broadcast\":{\"self\":false},\"presence\":{\"key\":\"%s\"}}},\"ref\":\"1\"}"),
        *Topic, *MyId);
    Socket->Send(Join);
});

Socket->OnMessage().AddLambda([](const FString& Message) {
    // Parse JSON with FJsonSerializer:
    // If event == "broadcast":
    //   payload.event == "__state"  -> update remote actor at payload.payload.state.{x,y,z}
    //   payload.event == "__shared" -> update shared game state
    //   other event                 -> handle custom game event
});

Socket->Connect();

// Throttle state broadcasts to ~15 Hz (every 0.066s) and send phoenix heartbeat every 25s:
// {"topic":"phoenix","event":"heartbeat","payload":{},"ref":"2"}
// {"topic":"realtime:mp:my-ue-game:MP-LIVE","event":"broadcast","payload":{"type":"broadcast","event":"__state","payload":{"id":"p_123","name":"UE5","state":{"x":100,"y":200,"z":50}}},"ref":"3"}
```

---

## 5. Wire Protocol (Any Engine)

- **Control Plane Bootstrap (optional, recommended for native builds so relay upgrades happen automatically):**
  `POST https://pqrrgnvjocofeazswerw.supabase.co/functions/v1/mp-gate/v1/connect`
  Header: `apikey: sb_publishable_tOu0bXrFAercs9IBDlPWuQ_xqGnFw8i`
  Body: `{"game_id":"my-game","room_code":"MP-LIVE","player_id":"p_123","engine":"godot"}`
  Returns `{ "allowed": true, "topic": "realtime:mp:my-game:MP-LIVE", "ws_url": "wss://..." }`.
- **Direct WebSocket URL:**
  `wss://pqrrgnvjocofeazswerw.supabase.co/realtime/v1/websocket?apikey=sb_publishable_tOu0bXrFAercs9IBDlPWuQ_xqGnFw8i&vsn=1.0.0`
- **Topic:** `realtime:mp:<GAME_ID>:<ROOM_CODE>` (e.g. `realtime:mp:my-game:XQC-42`)
- **Join:** `{"topic":"realtime:mp:<GAME_ID>:<ROOM_CODE>","event":"phx_join","payload":{"config":{"broadcast":{"self":false},"presence":{"key":"<MY_ID>"}}},"ref":"1"}`
- **Heartbeat (every 25s):** `{"topic":"phoenix","event":"heartbeat","payload":{},"ref":"2"}`
- **Broadcast Player State (~15 Hz max):**
  `{"topic":"realtime:mp:<GAME_ID>:<ROOM_CODE>","event":"broadcast","payload":{"type":"broadcast","event":"__state","payload":{"id":"<MY_ID>","name":"<NAME>","state":{"x":100,"y":200}}},"ref":"3"}`
- **Broadcast Custom Event:**
  `{"topic":"realtime:mp:<GAME_ID>:<ROOM_CODE>","event":"broadcast","payload":{"type":"broadcast","event":"shoot","payload":{"__from":"<MY_ID>","__fromName":"<NAME>","data":{"vx":400}}},"ref":"4"}`

### Best Practices (All Engines)
1. **Throttle state sends to 10–15 Hz** and skip unchanged packets; lerp remote players smoothly every frame.
2. **Keep packets tiny** (round positions to integers or 1 decimal place).
3. **Host-authoritative shared state** (`__shared`) for bosses, timers, pickups, and scores so every player stays in sync.
