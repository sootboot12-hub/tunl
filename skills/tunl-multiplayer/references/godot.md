# tunlMP — Godot 4 Integration Reference (GDScript)

Uses Godot 4's built-in `WebSocketPeer` and `HTTPRequest` — zero addons or GDExtensions required.

## Setup
1. Save as `res://autoload/TunlMP.gd`.
2. Add it to **Project → Project Settings → Autoload** as `TunlMP`.
3. Call `TunlMP.join("ROOM1", "PlayerName", "your-unique-game-slug")` from your lobby or main scene.

```gdscript
extends Node

const GATE_URL := "https://pqrrgnvjocofeazswerw.supabase.co/functions/v1/mp-gate"
const ANON_KEY := "sb_publishable_tOu0bXrFAercs9IBDlPWuQ_xqGnFw8i"
const DEFAULT_WS_URL := "wss://pqrrgnvjocofeazswerw.supabase.co/realtime/v1/websocket?apikey=sb_publishable_tOu0bXrFAercs9IBDlPWuQ_xqGnFw8i&vsn=1.0.0"

signal connected(info: Dictionary)
signal players_updated(players: Dictionary)
signal shared_updated(shared: Dictionary)
signal game_event(event_name: String, data: Variant, from_id: String)
signal connection_error(message: String)

var ws := WebSocketPeer.new()
var ws_url := DEFAULT_WS_URL
var game_id := "my-godot-game"
var room_code := "MP-LIVE"
var topic := ""
var my_id := "p_" + str(randi() % 10000000)
var my_name := "GodotPlayer"
var joined_at := 0
var is_host := true
var players := {}        # id -> { id, name, joinedAt, state }
var shared := {}

var _ref := 1
var _join_ref := ""
var _sent_join := false
var _hb_timer := 0.0
var _gate_hb_timer := 0.0
var _send_timer := 0.0
var _dirty_state := {}
var _has_dirty := false
var _http: HTTPRequest

func _ready() -> void:
	_http = HTTPRequest.new()
	add_child(_http)
	_http.request_completed.connect(_on_gate_completed)

func join(code: String, player_name: String = "GodotPlayer", slug: String = "my-godot-game") -> void:
	room_code = code.strip_edges().to_upper()
	if room_code == "":
		room_code = "MP-" + str(randi_range(1000, 9999))
	game_id = slug.strip_edges().to_lower()
	my_name = player_name
	joined_at = Time.get_ticks_msec()
	topic = "realtime:mp:" + game_id + ":" + room_code
	players.clear()
	players[my_id] = { "id": my_id, "name": my_name, "joinedAt": joined_at, "state": {} }
	_recompute_host()
	_sent_join = false

	# Open WebSocket immediately and verify with mp-gate in parallel
	ws.connect_to_url(ws_url)
	_call_gate("/v1/connect")

func set_state(state_dict: Dictionary) -> void:
	_dirty_state.merge(state_dict, true)
	players[my_id]["state"] = _dirty_state.duplicate()
	_has_dirty = true

func emit_event(event_name: String, data: Variant) -> void:
	_broadcast(event_name, { "__from": my_id, "__fromName": my_name, "data": data })

func set_shared(shared_dict: Dictionary) -> void:
	if not is_host:
		return
	shared.merge(shared_dict, true)
	_broadcast("__shared", { "from": my_id, "shared": shared })

func _process(delta: float) -> void:
	ws.poll()
	var st := ws.get_ready_state()
	if st == WebSocketPeer.STATE_OPEN:
		if not _sent_join:
			_sent_join = true
			_join_ref = str(_next_ref())
			_send_json({
				"topic": topic, "event": "phx_join",
				"payload": { "config": { "broadcast": { "self": false }, "presence": { "key": my_id } } },
				"ref": _join_ref
			})
		_hb_timer += delta
		if _hb_timer >= 25.0:
			_hb_timer = 0.0
			_send_json({ "topic": "phoenix", "event": "heartbeat", "payload": {}, "ref": str(_next_ref()) })

		_gate_hb_timer += delta
		if _gate_hb_timer >= 45.0:
			_gate_hb_timer = 0.0
			_call_gate("/v1/heartbeat")

		_send_timer += delta
		if _has_dirty and _send_timer >= 0.066: # ~15 Hz
			_send_timer = 0.0
			_has_dirty = false
			_broadcast("__state", { "id": my_id, "name": my_name, "joinedAt": joined_at, "state": _dirty_state })

		while ws.get_available_packet_count() > 0:
			var raw := ws.get_packet().get_string_from_utf8()
			var msg = JSON.parse_string(raw)
			if typeof(msg) == TYPE_DICTIONARY:
				_handle_msg(msg)

func _handle_msg(msg: Dictionary) -> void:
	var ev_type := str(msg.get("event", ""))
	if ev_type == "phx_reply" and str(msg.get("ref", "")) == _join_ref:
		var pl: Dictionary = msg.get("payload", {})
		if pl.get("status") == "ok":
			_send_json({
				"topic": topic, "event": "presence",
				"payload": { "type": "presence", "event": "track", "payload": { "id": my_id, "name": my_name, "joinedAt": joined_at } },
				"ref": str(_next_ref())
			})
			_broadcast("__hello", { "id": my_id, "name": my_name, "joinedAt": joined_at })
			connected.emit({ "id": my_id, "code": room_code, "game_id": game_id, "is_host": is_host })
		return

	if ev_type == "presence_diff":
		var leaves: Dictionary = msg.get("payload", {}).get("leaves", {})
		for k in leaves.keys():
			if k != my_id:
				players.erase(k)
		_recompute_host()
		players_updated.emit(players)
		return

	if ev_type == "broadcast":
		var p: Dictionary = msg.get("payload", {})
		var ev := str(p.get("event", ""))
		var data = p.get("payload", {})
		if ev == "__hello" and typeof(data) == TYPE_DICTIONARY:
			var pid := str(data.get("id", ""))
			if pid != "" and pid != my_id:
				if not players.has(pid):
					players[pid] = { "id": pid, "name": data.get("name", pid), "joinedAt": data.get("joinedAt", 0), "state": {} }
				_recompute_host()
				_has_dirty = true
				if is_host and shared.size() > 0:
					set_shared(shared)
				players_updated.emit(players)
		elif ev == "__state" and typeof(data) == TYPE_DICTIONARY:
			var pid := str(data.get("id", ""))
			if pid != "" and pid != my_id:
				players[pid] = data
				_recompute_host()
				players_updated.emit(players)
		elif ev == "__shared" and typeof(data) == TYPE_DICTIONARY:
			shared.merge(data.get("shared", {}), true)
			shared_updated.emit(shared)
		elif not ev.begins_with("__") and typeof(data) == TYPE_DICTIONARY:
			game_event.emit(ev, data.get("data"), str(data.get("__from", "")))

func _recompute_host() -> void:
	var list := players.values()
	list.sort_custom(func(a, b):
		var ta := int(a.get("joinedAt", 0))
		var tb := int(b.get("joinedAt", 0))
		return ta < tb if ta != tb else str(a.get("id", "")) < str(b.get("id", ""))
	)
	is_host = list.size() == 0 or str(list[0].get("id", "")) == my_id

func _call_gate(path: String) -> void:
	var headers := PackedStringArray(["apikey: " + ANON_KEY, "Content-Type: application/json"])
	var body := JSON.stringify({ "game_id": game_id, "room_code": room_code, "player_id": my_id, "engine": "godot" })
	_http.request(GATE_URL + path, headers, HTTPClient.METHOD_POST, body)

func _on_gate_completed(_result: int, response_code: int, _headers: PackedStringArray, body: PackedByteArray) -> void:
	var parsed = JSON.parse_string(body.get_string_from_utf8())
	if typeof(parsed) != TYPE_DICTIONARY:
		return
	if response_code == 429 or parsed.get("allowed") == false:
		ws.close()
		connection_error.emit(str(parsed.get("error", "Game concurrent player limit reached.")))
		return
	var next_url := str(parsed.get("ws_url", ""))
	var next_topic := str(parsed.get("topic", ""))
	if next_url != "" and (next_url != ws_url or (next_topic != "" and next_topic != topic)):
		ws_url = next_url
		if next_topic != "":
			topic = next_topic
		ws.close()
		_sent_join = false
		ws.connect_to_url(ws_url)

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

## Smooth Interpolation in Godot 4
```gdscript
# Inside your remote player node's _process(delta):
position = position.lerp(target_pos, min(1.0, delta * 14.0))
```
