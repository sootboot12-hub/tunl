// One map for every session. Store original signed packets so late joiners
// verify the same data as live clients, with strict schema validation,
// atomic consecutive revision checks, idempotent content-hash retries,
// and a monotonic change cursor covering updates, moves, and deletions.
use crate::{live_cache::verify_p256_packet, playable::is_valid_p256_pk, AppState};
use axum::{
    extract::{Query, State},
    http::StatusCode,
    Json,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::PathBuf,
    sync::{Arc, Mutex},
};

const MAX_SIGNED_BODY_BYTES: usize = 49_152;
const MAX_OBJECTS: usize = 48;
const MAX_GROUPS: usize = 16;
const MAX_GROUP_DEPTH: usize = 4;
const MAX_PREFABS: usize = 8;
const MAX_PREFAB_ITEMS: usize = 16;
const MAX_EXPANDED_PRIMITIVES: usize = 160;
const MAX_SCULTA_MESHES: usize = 8;
const MAX_POINT_LIGHTS: usize = 1;
const MAX_SCULTA_PIPE_LEN: usize = 8_000;

const ALLOWED_TYPES: &[&str] = &[
    "box",
    "roundedbox",
    "sphere",
    "cylinder",
    "cone",
    "torus",
    "torusknot",
    "octahedron",
    "icosahedron",
    "dodecahedron",
    "capsule",
    "plane",
    "ring",
    "sculta",
    "pointlight",
    "prefab",
];

const ALLOWED_MATERIALS: &[&str] = &[
    "moss_stone",
    "stone",
    "wood",
    "metal",
    "sand",
    "concrete",
    "lava",
    "water",
];

const ALLOWED_ANIM_KINDS: &[&str] = &["spin", "bob", "bounce", "orbit", "sway", "pulse"];
const ALLOWED_PHYSICS_BODIES: &[&str] = &["dynamic", "kinematic", "fixed"];
const ALLOWED_TERRAIN_OPS: &[&str] = &["flatten", "raise", "lower", "smooth", "paint"];
const ALLOWED_TERRAIN_BIOMES: &[&str] = &["grass", "meadow", "forest", "sand", "stone", "snow", "water", "path"];
const ALLOWED_BEHAVIOR_TRIGGERS: &[&str] = &["interact", "proximity", "timer"];
const ALLOWED_ACTION_KINDS: &[&str] = &["door", "toggle_transform", "dialog", "teleport", "toast", "toggle_light", "collectible"];
const ALLOWED_VEHICLE_KINDS: &[&str] = &["car", "boat", "hover", "kart", "bike"];
const ALLOWED_NPC_KINDS: &[&str] = &["villager", "guard", "car", "boat", "drone", "creature"];
const ALLOWED_NPC_MODES: &[&str] = &["patrol", "loop", "wander", "idle"];
const ALLOWED_SCRIPT_EVENTS: &[&str] = &["interact", "proximity", "timer", "enter_vehicle", "event"];
const ALLOWED_SCRIPT_OPS: &[&str] = &[
    "if", "set", "inc", "give_item", "take_item",
    "move_group", "toggle_group", "show_group", "hide_group",
    "set_light", "apply_impulse", "teleport", "toast", "dialog", "emit",
];
const ALLOWED_SCRIPT_SCOPES: &[&str] = &["local", "flag", "world", "score", "coins"];
const ALLOWED_SCRIPT_CMPS: &[&str] = &["==", "!=", ">", ">=", "<", "<=", "has", "not_has"];
const MAX_TERRAIN_STAMPS: usize = 8;
const MAX_BEHAVIORS: usize = 12;
const MAX_VEHICLES: usize = 4;
const MAX_NPCS: usize = 8;
const MAX_SCRIPTS: usize = 8;
const MAX_SCRIPT_STEPS: usize = 48;
const MAX_PHYSICS_BODIES: usize = 16;

const ALLOWED_PAYLOAD_KEYS: &[&str] = &[
    "id",
    "builder",
    "at",
    "revision",
    "opId",
    "title",
    "objects",
    "removed",
    "groups",
    "prefabs",
    "terrain",
    "behaviors",
    "vehicles",
    "npcs",
    "scripts",
];

const ALLOWED_GROUP_KEYS: &[&str] = &["id", "parent", "pos", "rot", "scale", "anim", "physics"];
const ALLOWED_PHYSICS_KEYS: &[&str] = &["body", "mass", "restitution", "friction"];
const ALLOWED_TERRAIN_KEYS: &[&str] = &["op", "pos", "radius", "height", "strength", "biome"];
const ALLOWED_BEHAVIOR_KEYS: &[&str] = &["id", "trigger", "label", "pos", "radius", "cooldown", "interval", "target", "action"];
const ALLOWED_VEHICLE_KEYS: &[&str] = &["id", "kind", "label", "pos", "rotY", "group", "color", "maxSpeed", "accel", "turnSpeed", "seats"];
const ALLOWED_NPC_KEYS: &[&str] = &["id", "kind", "name", "color", "group", "pos", "speed", "mode", "waypoints", "wanderRadius", "stopForPlayers", "behaviorId"];
const ALLOWED_SCRIPT_KEYS: &[&str] = &["id", "on", "label", "pos", "radius", "cooldown", "interval", "event", "steps"];
const ALLOWED_ACTION_KEYS: &[&str] = &[
    "kind", "pos", "rot", "scale", "duration", "speaker", "text", "choices",
    "to", "message", "onIntensity", "offIntensity", "item", "points", "respawn",
];
const ALLOWED_CHOICE_KEYS: &[&str] = &["label", "reply", "giveItem", "teleport", "toggleTarget"];

const ALLOWED_OBJECT_KEYS: &[&str] = &[
    "type",
    "pos",
    "rot",
    "scale",
    "pipe",
    "ref",
    "group",
    "color",
    "emissive",
    "material",
    "emissiveIntensity",
    "metalness",
    "roughness",
    "opacity",
    "wireframe",
    "distance",
    "intensity",
    "anim",
    "physics",
];

const ALLOWED_ANIM_KEYS: &[&str] = &["kind", "axis", "speed", "amp", "radius", "bob", "phase"];

pub struct Builds {
    db: Mutex<Connection>,
    persistent: bool,
}

impl Builds {
    pub fn new(path: Option<PathBuf>) -> Result<Self, String> {
        let persistent = path.is_some();
        let mut db = if let Some(mut path) = path {
            if path.extension().is_some_and(|ext| ext == "json") {
                path.set_extension("db");
            }
            Connection::open(path)
        } else {
            Connection::open_in_memory()
        }
        .map_err(|e| e.to_string())?;

        db.execute_batch(
            "PRAGMA busy_timeout = 5000;
            PRAGMA journal_mode = WAL;
            CREATE TABLE IF NOT EXISTS world_builds (
              seq INTEGER PRIMARY KEY AUTOINCREMENT,
              pk TEXT NOT NULL,
              builder TEXT NOT NULL,
              build_id TEXT NOT NULL,
              revision INTEGER NOT NULL,
              op TEXT NOT NULL,
              content_hash TEXT NOT NULL DEFAULT '',
              at_x REAL NOT NULL DEFAULT 0,
              at_z REAL NOT NULL DEFAULT 0,
              prev_at_x REAL NOT NULL DEFAULT 0,
              prev_at_z REAL NOT NULL DEFAULT 0,
              removed INTEGER NOT NULL DEFAULT 0,
              title TEXT NOT NULL DEFAULT '',
              packet TEXT NOT NULL,
              UNIQUE(pk, builder, build_id)
            );
            CREATE TABLE IF NOT EXISTS world_builds_cursor (
              id INTEGER PRIMARY KEY CHECK(id = 1),
              last_seq INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS world_player_state (
              player_id TEXT PRIMARY KEY,
              player_name TEXT NOT NULL DEFAULT 'Explorer',
              score INTEGER NOT NULL DEFAULT 0,
              coins INTEGER NOT NULL DEFAULT 0,
              inventory TEXT NOT NULL DEFAULT '{}',
              flags TEXT NOT NULL DEFAULT '{}',
              updated_at INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS world_shared_state (
              world_key TEXT PRIMARY KEY,
              val TEXT NOT NULL DEFAULT '0',
              updated_by TEXT NOT NULL DEFAULT 'system',
              updated_at INTEGER NOT NULL DEFAULT 0
            );",
        )
        .map_err(|e| e.to_string())?;

        migrate_existing_schema(&mut db)?;

        db.execute_batch(
            "CREATE INDEX IF NOT EXISTS idx_world_builds_at ON world_builds(at_x, at_z);
             CREATE INDEX IF NOT EXISTS idx_world_builds_prev_at ON world_builds(prev_at_x, prev_at_z);",
        )
        .map_err(|e| e.to_string())?;

        Ok(Self {
            db: Mutex::new(db),
            persistent,
        })
    }
}

fn migrate_existing_schema(db: &mut Connection) -> Result<(), String> {
    let mut existing_cols = Vec::new();
    {
        let mut stmt = db
            .prepare("PRAGMA table_info(world_builds)")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(1))
            .map_err(|e| e.to_string())?;
        for r in rows {
            existing_cols.push(r.map_err(|e| e.to_string())?);
        }
    }

    let additions = [
        ("content_hash", "TEXT NOT NULL DEFAULT ''"),
        ("at_x", "REAL NOT NULL DEFAULT 0"),
        ("at_z", "REAL NOT NULL DEFAULT 0"),
        ("prev_at_x", "REAL NOT NULL DEFAULT 0"),
        ("prev_at_z", "REAL NOT NULL DEFAULT 0"),
        ("removed", "INTEGER NOT NULL DEFAULT 0"),
        ("title", "TEXT NOT NULL DEFAULT ''"),
    ];
    for (col, def) in additions {
        if !existing_cols.iter().any(|c| c == col) {
            db.execute(
                &format!("ALTER TABLE world_builds ADD COLUMN {col} {def}"),
                [],
            )
            .map_err(|e| e.to_string())?;
        }
    }

    // Backfill content_hash / spatial coordinates for any rows written before schema upgrade.
    let rows_to_backfill: Vec<(String, String, String, String)> = {
        let mut stmt = db
            .prepare("SELECT pk, builder, build_id, packet FROM world_builds WHERE content_hash = ''")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| e.to_string())?);
        }
        out
    };

    if !rows_to_backfill.is_empty() {
        let tx = db.transaction().map_err(|e| e.to_string())?;
        for (pk, builder, build_id, packet) in rows_to_backfill {
            if let Ok(pkt) = serde_json::from_str::<Value>(&packet) {
                if let Some(body) = pkt["signed"]["body"].as_str() {
                    if let Ok(env) = serde_json::from_str::<Value>(body) {
                        if let Ok(parsed) = validate_build_envelope(&env) {
                            tx.execute(
                                "UPDATE world_builds SET content_hash=?1, at_x=?2, at_z=?3, prev_at_x=?2, prev_at_z=?3, removed=?4, title=?5 WHERE pk=?6 AND builder=?7 AND build_id=?8",
                                params![
                                    parsed.content_hash,
                                    parsed.at_x,
                                    parsed.at_z,
                                    if parsed.removed { 1i64 } else { 0i64 },
                                    parsed.title,
                                    pk,
                                    builder,
                                    build_id
                                ],
                            )
                            .map_err(|e| e.to_string())?;
                        }
                    }
                }
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
    }

    // Initialize or synchronize monotonic change cursor.
    let max_seq: i64 = db
        .query_row("SELECT COALESCE(MAX(seq), 0) FROM world_builds", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    db.execute(
        "INSERT INTO world_builds_cursor (id, last_seq) VALUES (1, ?1)
         ON CONFLICT(id) DO UPDATE SET last_seq = MAX(last_seq, excluded.last_seq)",
        params![max_seq],
    )
    .map_err(|e| e.to_string())?;

    Ok(())
}

type Reply = Result<Json<Value>, (StatusCode, Json<Value>)>;

fn db_error<E>(_: E) -> (StatusCode, Json<Value>) {
    (
        StatusCode::INTERNAL_SERVER_ERROR,
        Json(json!({"ok": false, "error": "World storage unavailable"})),
    )
}

fn bad_request(msg: impl Into<String>) -> (StatusCode, Json<Value>) {
    (
        StatusCode::BAD_REQUEST,
        Json(json!({"ok": false, "error": msg.into()})),
    )
}

fn conflict(code: &str, msg: &str, current_revision: Option<i64>) -> (StatusCode, Json<Value>) {
    let mut body = json!({
        "ok": false,
        "code": code,
        "error": msg,
    });
    if let Some(rev) = current_revision {
        body["currentRevision"] = json!(rev);
    }
    (StatusCode::CONFLICT, Json(body))
}

fn is_hex_color(s: &str) -> bool {
    s.len() == 7
        && s.as_bytes()[0] == b'#'
        && s.as_bytes()[1..].iter().all(|b| b.is_ascii_hexdigit())
}

fn check_finite_range(v: &Value, lo: f64, hi: f64, field: &str) -> Result<f64, String> {
    let n = v
        .as_f64()
        .ok_or_else(|| format!("Invalid {field}: expected finite number"))?;
    if !n.is_finite() || n < lo || n > hi {
        return Err(format!("Invalid {field}: out of bounds [{lo}, {hi}]"));
    }
    Ok(if n == 0.0 { 0.0 } else { n })
}

fn check_vector(v: &Value, bounds: &[(f64, f64)], field: &str) -> Result<Vec<f64>, String> {
    let arr = v
        .as_array()
        .ok_or_else(|| format!("Invalid {field}: expected array"))?;
    if arr.len() != bounds.len() {
        return Err(format!("Invalid {field}: expected length {}", bounds.len()));
    }
    let mut out = Vec::with_capacity(bounds.len());
    for (item, &(lo, hi)) in arr.iter().zip(bounds.iter()) {
        out.push(check_finite_range(item, lo, hi, field)?);
    }
    Ok(out)
}

fn canonicalize_number(n: f64) -> String {
    if n == 0.0 {
        return "0".to_string();
    }
    if n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0 {
        return (n as i64).to_string();
    }
    serde_json::to_string(&n).unwrap_or_else(|_| "0".to_string())
}

fn write_canonical_json(val: &Value, out: &mut String) {
    match val {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(num) => {
            if let Some(i) = num.as_i64() {
                out.push_str(&i.to_string());
            } else if let Some(u) = num.as_u64() {
                out.push_str(&u.to_string());
            } else if let Some(f) = num.as_f64() {
                out.push_str(&canonicalize_number(f));
            } else {
                out.push_str("0");
            }
        }
        Value::String(s) => {
            out.push_str(&serde_json::to_string(s).unwrap_or_else(|_| "\"\"".to_string()));
        }
        Value::Array(arr) => {
            out.push('[');
            for (i, item) in arr.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_canonical_json(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            let sorted: BTreeMap<&String, &Value> = map.iter().collect();
            out.push('{');
            for (i, (k, v)) in sorted.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(k).unwrap_or_else(|_| "\"\"".to_string()));
                out.push(':');
                write_canonical_json(v, out);
            }
            out.push('}');
        }
    }
}

fn sha256_canonical_json(val: &Value) -> String {
    let mut s = String::new();
    write_canonical_json(val, &mut s);
    let mut hasher = Sha256::new();
    hasher.update(s.as_bytes());
    hex::encode(hasher.finalize())
}

struct ValidatedBuild {
    id: String,
    builder: String,
    revision: i64,
    op_id: String,
    at_x: f64,
    at_z: f64,
    removed: bool,
    title: String,
    content_hash: String,
}

fn is_short_slug(s: &str, max_len: usize) -> bool {
    !s.is_empty()
        && s.len() <= max_len
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
}

fn validate_anim_obj(anim_val: &Value) -> Result<Value, String> {
    let anim = anim_val
        .as_object()
        .ok_or_else(|| "Invalid anim object".to_string())?;
    for k in anim.keys() {
        if !ALLOWED_ANIM_KEYS.contains(&k.as_str()) {
            return Err(format!("Unsupported anim property: {k}"));
        }
    }
    let raw_kind = anim
        .get("kind")
        .and_then(Value::as_str)
        .ok_or_else(|| "Missing anim.kind".to_string())?;
    let kind = raw_kind.to_ascii_lowercase();
    if !ALLOWED_ANIM_KINDS.contains(&kind.as_str()) {
        return Err(format!("Unsupported anim.kind: {raw_kind}"));
    }
    let mut clean_anim = Map::new();
    clean_anim.insert("kind".to_string(), json!(kind));

    let axis = match anim.get("axis") {
        None => "y".to_string(),
        Some(Value::String(s)) => {
            let lower = s.to_ascii_lowercase();
            if !matches!(lower.as_str(), "x" | "y" | "z") {
                return Err("Invalid anim.axis: expected x, y, or z".to_string());
            }
            lower
        }
        _ => return Err("Invalid anim.axis".to_string()),
    };
    clean_anim.insert("axis".to_string(), json!(axis));

    let anim_bounds = [
        ("speed", -6.0, 6.0),
        ("amp", 0.0, 4.0),
        ("radius", 0.5, 12.0),
        ("bob", 0.0, 3.0),
        ("phase", -6.3, 6.3),
    ];
    for (field, lo, hi) in anim_bounds {
        if let Some(v) = anim.get(field) {
            let n = check_finite_range(v, lo, hi, &format!("anim.{field}"))?;
            clean_anim.insert(field.to_string(), json!(n));
        }
    }
    Ok(Value::Object(clean_anim))
}

fn validate_physics_obj(phys_val: &Value) -> Result<(Value, bool), String> {
    let p = phys_val
        .as_object()
        .ok_or_else(|| "Invalid physics object".to_string())?;
    for k in p.keys() {
        if !ALLOWED_PHYSICS_KEYS.contains(&k.as_str()) {
            return Err(format!("Unsupported physics property: {k}"));
        }
    }
    let raw_body = p
        .get("body")
        .and_then(Value::as_str)
        .ok_or_else(|| "Missing physics.body".to_string())?;
    let body = raw_body.to_ascii_lowercase();
    if !ALLOWED_PHYSICS_BODIES.contains(&body.as_str()) {
        return Err(format!("Unsupported physics.body: {raw_body}"));
    }
    let mut cp = Map::new();
    let is_dyn = body == "dynamic";
    cp.insert("body".to_string(), json!(body));
    if let Some(v) = p.get("mass") {
        cp.insert("mass".to_string(), json!(check_finite_range(v, 0.2, 500.0, "physics.mass")?));
    }
    if let Some(v) = p.get("restitution") {
        cp.insert("restitution".to_string(), json!(check_finite_range(v, 0.0, 1.0, "physics.restitution")?));
    }
    if let Some(v) = p.get("friction") {
        cp.insert("friction".to_string(), json!(check_finite_range(v, 0.0, 2.0, "physics.friction")?));
    }
    Ok((Value::Object(cp), is_dyn))
}

fn validate_script_primitive(v: &Value, field: &str) -> Result<Value, String> {
    match v {
        Value::Bool(b) => Ok(json!(*b)),
        Value::Number(num) => {
            let f = num.as_f64().ok_or_else(|| format!("Invalid {field}"))?;
            if !f.is_finite() { return Err(format!("Invalid {field}")); }
            Ok(json!(if f == 0.0 { 0.0 } else { f }))
        }
        Value::String(s) => {
            if s.encode_utf16().count() > 80 { return Err(format!("Invalid {field}")); }
            Ok(json!(s))
        }
        _ => Err(format!("Invalid {field}")),
    }
}

fn validate_script_steps(
    val: &Value,
    group_ids: &HashSet<String>,
    depth: usize,
    total_ops: &mut usize,
) -> Result<Vec<Value>, String> {
    if depth > 4 {
        return Err("Script nesting exceeds max depth 4".to_string());
    }
    let arr = val
        .as_array()
        .ok_or_else(|| "Script steps must be an array".to_string())?;
    if arr.is_empty() || arr.len() > 24 {
        return Err("Script steps must have 1..=24 instructions".to_string());
    }
    let mut out = Vec::with_capacity(arr.len());
    for sv in arr {
        let step = sv
            .as_object()
            .ok_or_else(|| "Each script step must be an object".to_string())?;
        *total_ops += 1;
        if *total_ops > MAX_SCRIPT_STEPS {
            return Err(format!("Script exceeds {MAX_SCRIPT_STEPS} total instructions"));
        }
        let raw_op = step
            .get("op")
            .and_then(Value::as_str)
            .ok_or_else(|| "Missing script op".to_string())?;
        let op = raw_op.to_ascii_lowercase();
        if !ALLOWED_SCRIPT_OPS.contains(&op.as_str()) {
            return Err(format!("Unsupported script op: {raw_op}"));
        }
        let mut cs = Map::new();
        cs.insert("op".to_string(), json!(op));
        match op.as_str() {
            "if" => {
                let cond = step
                    .get("cond")
                    .and_then(Value::as_object)
                    .ok_or_else(|| "Missing if.cond".to_string())?;
                let cmp = cond
                    .get("cmp")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "Missing if.cond.cmp".to_string())?;
                if !ALLOWED_SCRIPT_CMPS.contains(&cmp) {
                    return Err(format!("Unsupported if.cond.cmp: {cmp}"));
                }
                let left = validate_script_primitive(cond.get("left").ok_or_else(|| "Missing cond.left".to_string())?, "cond.left")?;
                let right = validate_script_primitive(cond.get("right").ok_or_else(|| "Missing cond.right".to_string())?, "cond.right")?;
                cs.insert("cond".to_string(), json!({ "left": left, "cmp": cmp, "right": right }));
                let then_v = step.get("then").ok_or_else(|| "Missing if.then".to_string())?;
                cs.insert("then".to_string(), Value::Array(validate_script_steps(then_v, group_ids, depth + 1, total_ops)?));
                if let Some(else_v) = step.get("else") {
                    cs.insert("else".to_string(), Value::Array(validate_script_steps(else_v, group_ids, depth + 1, total_ops)?));
                }
            }
            "set" | "inc" => {
                let scope = match step.get("scope") {
                    None => "local".to_string(),
                    Some(v) => v.as_str().ok_or_else(|| "Invalid script scope".to_string())?.to_ascii_lowercase(),
                };
                if !ALLOWED_SCRIPT_SCOPES.contains(&scope.as_str()) {
                    return Err(format!("Unsupported script scope: {scope}"));
                }
                cs.insert("scope".to_string(), json!(scope));
                if matches!(scope.as_str(), "local" | "flag" | "world") {
                    let k = step.get("key").and_then(Value::as_str).ok_or_else(|| "Invalid script key".to_string())?;
                    if k.is_empty()
                        || k.len() > 48
                        || matches!(k, "__proto__" | "prototype" | "constructor")
                        || !k.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'.' || c == b'-')
                    {
                        return Err("Invalid script key".to_string());
                    }
                    cs.insert("key".to_string(), json!(k));
                }
                let raw_val = step.get("value").ok_or_else(|| "Missing script value".to_string())?;
                let clean_v = if op == "inc" {
                    json!(check_finite_range(raw_val, -100_000.0, 100_000.0, "inc value")?)
                } else {
                    validate_script_primitive(raw_val, "set value")?
                };
                cs.insert("value".to_string(), clean_v);
            }
            "give_item" | "take_item" => {
                let item = step.get("item").and_then(Value::as_str).ok_or_else(|| "Invalid script item".to_string())?;
                if item.trim().is_empty() || item.encode_utf16().count() > 40 {
                    return Err("Invalid script item".to_string());
                }
                cs.insert("item".to_string(), json!(item.trim()));
                if let Some(cv) = step.get("count") {
                    let cnt = check_finite_range(cv, 1.0, 99.0, "script item count")?;
                    if cnt.fract() != 0.0 { return Err("script item count must be integer".to_string()); }
                    cs.insert("count".to_string(), json!(cnt as i64));
                }
            }
            "move_group" | "toggle_group" | "show_group" | "hide_group" => {
                let tgt = step.get("target").and_then(Value::as_str).ok_or_else(|| "Missing target".to_string())?;
                if !group_ids.contains(tgt) {
                    return Err(format!("Unknown script target group {tgt}"));
                }
                cs.insert("target".to_string(), json!(tgt));
                if matches!(op.as_str(), "move_group" | "toggle_group") {
                    if let Some(v) = step.get("pos") {
                        cs.insert("pos".to_string(), json!(check_vector(v, &[(-32.0, 32.0), (-32.0, 32.0), (-32.0, 32.0)], "script pos")?));
                    }
                    if let Some(v) = step.get("rot") {
                        cs.insert("rot".to_string(), json!(check_vector(v, &[(-360.0, 360.0), (-360.0, 360.0), (-360.0, 360.0)], "script rot")?));
                    }
                    if let Some(v) = step.get("scale") {
                        cs.insert("scale".to_string(), json!(check_vector(v, &[(0.05, 16.0), (0.05, 24.0), (0.05, 16.0)], "script scale")?));
                    }
                    if let Some(v) = step.get("duration") {
                        cs.insert("duration".to_string(), json!(check_finite_range(v, 0.1, 5.0, "script duration")?));
                    }
                }
            }
            "set_light" => {
                let iv = step.get("intensity").ok_or_else(|| "Missing intensity".to_string())?;
                cs.insert("intensity".to_string(), json!(check_finite_range(iv, 0.0, 8.0, "script light intensity")?));
                if let Some(cv) = step.get("color") {
                    let s = cv.as_str().ok_or_else(|| "Invalid script light color".to_string())?;
                    if !is_hex_color(s) { return Err("Invalid script light color".to_string()); }
                    cs.insert("color".to_string(), json!(s.to_ascii_lowercase()));
                }
            }
            "apply_impulse" => {
                let tgt = step.get("target").and_then(Value::as_str).ok_or_else(|| "Missing target".to_string())?;
                if !group_ids.contains(tgt) {
                    return Err(format!("Unknown impulse target group {tgt}"));
                }
                cs.insert("target".to_string(), json!(tgt));
                let fv = step.get("force").ok_or_else(|| "Missing force".to_string())?;
                cs.insert("force".to_string(), json!(check_vector(fv, &[(-200.0, 200.0), (-200.0, 200.0), (-200.0, 200.0)], "impulse force")?));
            }
            "teleport" => {
                let tv = step.get("to").ok_or_else(|| "Missing to".to_string())?;
                cs.insert("to".to_string(), json!(check_vector(tv, &[(-19_000.0, 19_000.0), (-19_000.0, 19_000.0)], "script teleport [x,z]")?));
                if let Some(mv) = step.get("message") {
                    let ms = mv.as_str().ok_or_else(|| "Invalid teleport message".to_string())?;
                    if ms.encode_utf16().count() > 120 { return Err("Invalid teleport message".to_string()); }
                    if !ms.trim().is_empty() { cs.insert("message".to_string(), json!(ms.trim())); }
                }
            }
            "toast" => {
                let txt = step.get("text").and_then(Value::as_str).ok_or_else(|| "Invalid script toast text".to_string())?;
                if txt.trim().is_empty() || txt.encode_utf16().count() > 180 { return Err("Invalid script toast text".to_string()); }
                cs.insert("text".to_string(), json!(txt.trim()));
            }
            "dialog" => {
                if let Some(v) = step.get("speaker") {
                    let s = v.as_str().ok_or_else(|| "Invalid dialog speaker".to_string())?;
                    if s.encode_utf16().count() > 40 { return Err("Invalid dialog speaker".to_string()); }
                    if !s.trim().is_empty() { cs.insert("speaker".to_string(), json!(s.trim())); }
                }
                let txt = step.get("text").and_then(Value::as_str).ok_or_else(|| "Invalid dialog text".to_string())?;
                if txt.trim().is_empty() || txt.encode_utf16().count() > 240 { return Err("Invalid dialog text".to_string()); }
                cs.insert("text".to_string(), json!(txt.trim()));
                if let Some(cv) = step.get("choices") {
                    let ch_arr = cv.as_array().ok_or_else(|| "Invalid dialog choices".to_string())?;
                    if ch_arr.is_empty() || ch_arr.len() > 4 { return Err("Dialog choices must have 1..4 items".to_string()); }
                    let mut clean_ch = Vec::with_capacity(ch_arr.len());
                    for chv in ch_arr {
                        let ch = chv.as_object().ok_or_else(|| "Invalid dialog choice".to_string())?;
                        let cl = ch.get("label").and_then(Value::as_str).ok_or_else(|| "Invalid choice label".to_string())?;
                        if cl.trim().is_empty() || cl.encode_utf16().count() > 48 { return Err("Invalid choice label".to_string()); }
                        let cr = ch.get("reply").and_then(Value::as_str).ok_or_else(|| "Invalid choice reply".to_string())?;
                        if cr.trim().is_empty() || cr.encode_utf16().count() > 240 { return Err("Invalid choice reply".to_string()); }
                        let mut cc = Map::new();
                        cc.insert("label".to_string(), json!(cl.trim()));
                        cc.insert("reply".to_string(), json!(cr.trim()));
                        if let Some(gv) = ch.get("giveItem") {
                            let gs = gv.as_str().ok_or_else(|| "Invalid giveItem".to_string())?;
                            if gs.trim().is_empty() || gs.encode_utf16().count() > 40 { return Err("Invalid giveItem".to_string()); }
                            cc.insert("giveItem".to_string(), json!(gs.trim()));
                        }
                        if let Some(tpv) = ch.get("teleport") {
                            cc.insert("teleport".to_string(), json!(check_vector(tpv, &[(-19_000.0, 19_000.0), (-19_000.0, 19_000.0)], "choice teleport")?));
                        }
                        if let Some(ttv) = ch.get("toggleTarget") {
                            if !ttv.is_null() {
                                let tts = ttv.as_str().ok_or_else(|| "Invalid toggleTarget".to_string())?;
                                if !tts.is_empty() {
                                    if !group_ids.contains(tts) { return Err(format!("Unknown choice toggleTarget {tts}")); }
                                    cc.insert("toggleTarget".to_string(), json!(tts));
                                }
                            }
                        }
                        clean_ch.push(Value::Object(cc));
                    }
                    cs.insert("choices".to_string(), Value::Array(clean_ch));
                }
            }
            "emit" => {
                let ev = step.get("event").and_then(Value::as_str).ok_or_else(|| "Invalid script event name".to_string())?;
                if !is_short_slug(ev, 32) { return Err("Invalid script event name".to_string()); }
                cs.insert("event".to_string(), json!(ev));
            }
            _ => return Err(format!("Unsupported script op: {raw_op}")),
        }
        out.push(Value::Object(cs));
    }
    Ok(out)
}

fn validate_single_object(
    obj_val: &Value,
    allow_prefab: bool,
    local_space: bool,
    group_ids: &HashSet<String>,
    prefab_stats: &HashMap<String, (usize, usize, usize)>,
) -> Result<(Value, usize, usize, usize), String> {
    let obj = obj_val
        .as_object()
        .ok_or_else(|| "Each build object must be a JSON object".to_string())?;
    for k in obj.keys() {
        if !ALLOWED_OBJECT_KEYS.contains(&k.as_str()) {
            return Err(format!("Unsupported object property: {k}"));
        }
    }

    let raw_type = obj
        .get("type")
        .and_then(Value::as_str)
        .ok_or_else(|| "Missing object type".to_string())?;
    let obj_type = raw_type.to_ascii_lowercase();
    if !ALLOWED_TYPES.contains(&obj_type.as_str()) {
        return Err(format!("Unsupported world object {raw_type}"));
    }
    if obj_type == "prefab" && !allow_prefab {
        return Err("Nested prefabs are not allowed".to_string());
    }

    let mut group_id: Option<String> = None;
    if let Some(gv) = obj.get("group") {
        if !allow_prefab {
            return Err("Objects inside prefabs cannot specify group".to_string());
        }
        let gs = gv
            .as_str()
            .ok_or_else(|| "Invalid group reference".to_string())?;
        if !group_ids.contains(gs) {
            return Err(format!("Unknown group {gs}"));
        }
        group_id = Some(gs.to_string());
    }

    let y_bounds = if local_space || group_id.is_some() {
        (-32.0, 32.0)
    } else {
        (0.0, 64.0)
    };
    let pos = check_vector(
        obj.get("pos")
            .ok_or_else(|| "Missing object position".to_string())?,
        &[(-32.0, 32.0), y_bounds, (-32.0, 32.0)],
        "position",
    )?;

    let mut clean = Map::new();
    clean.insert("type".to_string(), json!(obj_type));
    clean.insert("pos".to_string(), json!(pos));
    if let Some(gid) = group_id {
        clean.insert("group".to_string(), json!(gid));
    }

    if let Some(rot_val) = obj.get("rot") {
        let rot = check_vector(
            rot_val,
            &[(-360.0, 360.0), (-360.0, 360.0), (-360.0, 360.0)],
            "rotation",
        )?;
        clean.insert("rot".to_string(), json!(rot));
    }

    if let Some(scale_val) = obj.get("scale") {
        let scale = check_vector(
            scale_val,
            &[(0.05, 16.0), (0.05, 24.0), (0.05, 16.0)],
            "scale",
        )?;
        clean.insert("scale".to_string(), json!(scale));
    }

    if obj_type == "prefab" {
        let pref_ref = obj
            .get("ref")
            .and_then(Value::as_str)
            .ok_or_else(|| "Missing prefab ref".to_string())?;
        let &(p_count, p_lights, p_meshes) = prefab_stats
            .get(pref_ref)
            .ok_or_else(|| format!("Unknown prefab ref {pref_ref}"))?;
        if obj.contains_key("pipe") {
            return Err("Prefab object cannot include pipe".to_string());
        }
        clean.insert("ref".to_string(), json!(pref_ref));
        if let Some(anim_val) = obj.get("anim") {
            clean.insert("anim".to_string(), validate_anim_obj(anim_val)?);
        }
        return Ok((Value::Object(clean), p_count, p_lights, p_meshes));
    }

    if obj.contains_key("ref") {
        return Err("Only prefab objects may include ref".to_string());
    }

    let lights = usize::from(obj_type == "pointlight");
    let meshes = usize::from(obj_type == "sculta");

    if obj_type == "sculta" {
        let pipe = obj
            .get("pipe")
            .and_then(Value::as_str)
            .ok_or_else(|| "Sculta mesh requires pipe string".to_string())?;
        let pipe_len = pipe.encode_utf16().count();
        if pipe.trim().is_empty() || pipe_len > MAX_SCULTA_PIPE_LEN {
            return Err("Invalid Sculta mesh or quota".to_string());
        }
        clean.insert("pipe".to_string(), json!(pipe));
    } else if obj.contains_key("pipe") {
        return Err("Only sculta objects may include pipe".to_string());
    }

    for color_key in ["color", "emissive"] {
        if let Some(v) = obj.get(color_key) {
            let s = v.as_str().ok_or_else(|| format!("Invalid {color_key}"))?;
            if !is_hex_color(s) {
                return Err(format!("Invalid {color_key}: expected #rrggbb"));
            }
            clean.insert(color_key.to_string(), json!(s.to_ascii_lowercase()));
        }
    }

    if let Some(mat_val) = obj.get("material") {
        let s = mat_val
            .as_str()
            .ok_or_else(|| "Invalid material".to_string())?;
        let lower = s.to_ascii_lowercase();
        if !ALLOWED_MATERIALS.contains(&lower.as_str()) {
            return Err(format!("Unsupported material: {s}"));
        }
        clean.insert("material".to_string(), json!(lower));
    }

    let numeric_bounds = [
        ("emissiveIntensity", 0.0, 4.0),
        ("metalness", 0.0, 1.0),
        ("roughness", 0.0, 1.0),
        ("opacity", 0.1, 1.0),
        ("intensity", 0.1, 8.0),
        ("distance", 2.0, 24.0),
    ];
    for (field, lo, hi) in numeric_bounds {
        if let Some(v) = obj.get(field) {
            let n = check_finite_range(v, lo, hi, field)?;
            clean.insert(field.to_string(), json!(n));
        }
    }

    if let Some(wf) = obj.get("wireframe") {
        let b = wf
            .as_bool()
            .ok_or_else(|| "Invalid wireframe flag".to_string())?;
        if b {
            clean.insert("wireframe".to_string(), json!(true));
        }
    }

    if let Some(anim_val) = obj.get("anim") {
        clean.insert("anim".to_string(), validate_anim_obj(anim_val)?);
    }

    if let Some(phys_val) = obj.get("physics") {
        if obj_type == "pointlight" {
            return Err("Pointlight cannot have physics".to_string());
        }
        let (clean_phys, _) = validate_physics_obj(phys_val)?;
        clean.insert("physics".to_string(), clean_phys);
    }

    Ok((Value::Object(clean), 1, lights, meshes))
}

fn validate_build_envelope(env: &Value) -> Result<ValidatedBuild, String> {
    if env.get("type").and_then(Value::as_str) != Some("world_build_v1") {
        return Err("Expected world_build_v1 envelope".to_string());
    }
    let build = env
        .get("payload")
        .and_then(Value::as_object)
        .ok_or_else(|| "Missing build payload".to_string())?;

    for k in build.keys() {
        if !ALLOWED_PAYLOAD_KEYS.contains(&k.as_str()) {
            return Err(format!("Unsupported build field: {k}"));
        }
    }

    let id = build
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| "Invalid build id".to_string())?;
    if !is_short_slug(id, 64) {
        return Err("Use a short build id with letters, numbers, _ or -".to_string());
    }

    let builder = build
        .get("builder")
        .and_then(Value::as_str)
        .ok_or_else(|| "Invalid builder".to_string())?;
    if builder.trim().is_empty() || builder.encode_utf16().count() > 32 {
        return Err("Invalid builder".to_string());
    }

    let op_id = build
        .get("opId")
        .and_then(Value::as_str)
        .ok_or_else(|| "Invalid operation id".to_string())?;
    if op_id.is_empty()
        || op_id.len() > 96
        || !op_id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'.' || c == b'-')
    {
        return Err("Invalid operation id".to_string());
    }

    let rev_val = build
        .get("revision")
        .ok_or_else(|| "Invalid revision".to_string())?;
    let revision = rev_val
        .as_i64()
        .filter(|&r| (1..=9_007_199_254_740_991).contains(&r))
        .ok_or_else(|| "Invalid revision".to_string())?;

    let at_vec = check_vector(
        build.get("at").ok_or_else(|| "Missing map anchor".to_string())?,
        &[(-19_000.0, 19_000.0), (-19_000.0, 19_000.0)],
        "map anchor [x,z]",
    )?;

    let removed = match build.get("removed") {
        None => false,
        Some(Value::Bool(b)) => *b,
        _ => return Err("Invalid removed flag".to_string()),
    };

    let title = match build.get("title") {
        None => id.to_string(),
        Some(Value::String(s)) => {
            if s.encode_utf16().count() > 64 {
                return Err("Title exceeds 64 characters".to_string());
            }
            s.clone()
        }
        _ => return Err("Invalid title".to_string()),
    };

    // Validate optional hierarchical groups
    let mut group_ids: HashSet<String> = HashSet::new();
    let mut group_parents: HashMap<String, Option<String>> = HashMap::new();
    let mut canonical_groups: Vec<Value> = Vec::new();
    if let Some(groups_val) = build.get("groups") {
        let raw_groups = groups_val
            .as_array()
            .ok_or_else(|| "Invalid groups array".to_string())?;
        if raw_groups.len() > MAX_GROUPS {
            return Err(format!("Expected up to {MAX_GROUPS} groups per build"));
        }
        for gv in raw_groups {
            let g = gv
                .as_object()
                .ok_or_else(|| "Each group must be a JSON object".to_string())?;
            for k in g.keys() {
                if !ALLOWED_GROUP_KEYS.contains(&k.as_str()) {
                    return Err(format!("Unsupported group property: {k}"));
                }
            }
            let gid = g
                .get("id")
                .and_then(Value::as_str)
                .ok_or_else(|| "Invalid group id".to_string())?;
            if !is_short_slug(gid, 32) {
                return Err("Invalid group id".to_string());
            }
            if !group_ids.insert(gid.to_string()) {
                return Err(format!("Duplicate group id {gid}"));
            }
            let parent = match g.get("parent") {
                None | Some(Value::Null) => None,
                Some(Value::String(ps)) if !ps.is_empty() => {
                    if !is_short_slug(ps, 32) || ps == gid {
                        return Err("Invalid group parent".to_string());
                    }
                    Some(ps.clone())
                }
                _ => return Err("Invalid group parent".to_string()),
            };
            let y_bounds = if parent.is_some() { (-32.0, 32.0) } else { (0.0, 64.0) };
            let pos = match g.get("pos") {
                None => vec![0.0, 0.0, 0.0],
                Some(pv) => check_vector(pv, &[(-32.0, 32.0), y_bounds, (-32.0, 32.0)], "group position")?,
            };
            let mut cg = Map::new();
            cg.insert("id".to_string(), json!(gid));
            cg.insert("pos".to_string(), json!(pos));
            if let Some(ref p) = parent {
                cg.insert("parent".to_string(), json!(p));
            }
            if let Some(rv) = g.get("rot") {
                cg.insert(
                    "rot".to_string(),
                    json!(check_vector(rv, &[(-360.0, 360.0), (-360.0, 360.0), (-360.0, 360.0)], "group rotation")?),
                );
            }
            if let Some(sv) = g.get("scale") {
                cg.insert(
                    "scale".to_string(),
                    json!(check_vector(sv, &[(0.05, 16.0), (0.05, 24.0), (0.05, 16.0)], "group scale")?),
                );
            }
            if let Some(av) = g.get("anim") {
                cg.insert("anim".to_string(), validate_anim_obj(av)?);
            }
            if let Some(pv) = g.get("physics") {
                let (cp, _) = validate_physics_obj(pv)?;
                cg.insert("physics".to_string(), cp);
            }
            group_parents.insert(gid.to_string(), parent);
            canonical_groups.push(Value::Object(cg));
        }
        for gid in group_parents.keys() {
            let mut cur = gid.as_str();
            let mut depth = 1usize;
            let mut seen: HashSet<&str> = HashSet::from([cur]);
            while let Some(Some(p)) = group_parents.get(cur) {
                if !group_parents.contains_key(p) {
                    return Err(format!("Unknown group parent {p}"));
                }
                if !seen.insert(p.as_str()) {
                    return Err("Cycle in group hierarchy".to_string());
                }
                depth += 1;
                if depth > MAX_GROUP_DEPTH {
                    return Err(format!("Group nesting exceeds max depth {MAX_GROUP_DEPTH}"));
                }
                cur = p.as_str();
            }
        }
    }

    // Validate optional local prefabs
    let empty_groups = HashSet::new();
    let empty_prefabs = HashMap::new();
    let mut prefab_stats: HashMap<String, (usize, usize, usize)> = HashMap::new();
    let mut canonical_prefabs: Map<String, Value> = Map::new();
    if let Some(prefabs_val) = build.get("prefabs") {
        let pmap = prefabs_val
            .as_object()
            .ok_or_else(|| "Invalid prefabs map".to_string())?;
        if pmap.len() > MAX_PREFABS {
            return Err(format!("Expected up to {MAX_PREFABS} prefabs per build"));
        }
        for (name, arr_val) in pmap {
            if !is_short_slug(name, 32) {
                return Err(format!("Invalid prefab name {name}"));
            }
            let arr = arr_val
                .as_array()
                .ok_or_else(|| format!("Prefab {name} must be an array"))?;
            if arr.is_empty() || arr.len() > MAX_PREFAB_ITEMS {
                return Err(format!("Prefab {name} must have 1..={MAX_PREFAB_ITEMS} objects"));
            }
            let mut items = Vec::with_capacity(arr.len());
            let mut p_lights = 0usize;
            let mut p_meshes = 0usize;
            for item_val in arr {
                let (clean_item, _, l, m) =
                    validate_single_object(item_val, false, true, &empty_groups, &empty_prefabs)?;
                p_lights += l;
                p_meshes += m;
                items.push(clean_item);
            }
            prefab_stats.insert(name.clone(), (items.len(), p_lights, p_meshes));
            canonical_prefabs.insert(name.clone(), Value::Array(items));
        }
    }

    // Validate optional terrain sculpting stamps
    let mut canonical_terrain: Vec<Value> = Vec::new();
    if let Some(terrain_val) = build.get("terrain") {
        let arr = terrain_val
            .as_array()
            .ok_or_else(|| "Invalid terrain array".to_string())?;
        if arr.len() > MAX_TERRAIN_STAMPS {
            return Err(format!("Expected up to {MAX_TERRAIN_STAMPS} terrain stamps per build"));
        }
        for tv in arr {
            let t = tv
                .as_object()
                .ok_or_else(|| "Each terrain stamp must be a JSON object".to_string())?;
            for k in t.keys() {
                if !ALLOWED_TERRAIN_KEYS.contains(&k.as_str()) {
                    return Err(format!("Unsupported terrain property: {k}"));
                }
            }
            let raw_op = t
                .get("op")
                .and_then(Value::as_str)
                .ok_or_else(|| "Missing terrain op".to_string())?;
            let op = raw_op.to_ascii_lowercase();
            if !ALLOWED_TERRAIN_OPS.contains(&op.as_str()) {
                return Err(format!("Unsupported terrain op: {raw_op}"));
            }
            let pos = match t.get("pos") {
                None => vec![0.0, 0.0],
                Some(pv) => check_vector(pv, &[(-32.0, 32.0), (-32.0, 32.0)], "terrain pos")?,
            };
            let radius = match t.get("radius") {
                None => 6.0,
                Some(rv) => check_finite_range(rv, 1.0, 24.0, "terrain radius")?,
            };
            let mut ct = Map::new();
            ct.insert("op".to_string(), json!(op));
            ct.insert("pos".to_string(), json!(pos));
            ct.insert("radius".to_string(), json!(radius));
            if let Some(hv) = t.get("height") {
                ct.insert("height".to_string(), json!(check_finite_range(hv, -6.0, 24.0, "terrain height")?));
            }
            if let Some(sv) = t.get("strength") {
                ct.insert("strength".to_string(), json!(check_finite_range(sv, 0.1, 1.0, "terrain strength")?));
            }
            if let Some(bv) = t.get("biome") {
                let bs = bv.as_str().ok_or_else(|| "Invalid terrain biome".to_string())?.to_ascii_lowercase();
                if !ALLOWED_TERRAIN_BIOMES.contains(&bs.as_str()) {
                    return Err(format!("Unsupported terrain biome: {bs}"));
                }
                ct.insert("biome".to_string(), json!(bs));
            }
            canonical_terrain.push(Value::Object(ct));
        }
    }

    // Validate optional declarative interactive behaviors
    let mut canonical_behaviors: Vec<Value> = Vec::new();
    if let Some(beh_val) = build.get("behaviors") {
        let arr = beh_val
            .as_array()
            .ok_or_else(|| "Invalid behaviors array".to_string())?;
        if arr.len() > MAX_BEHAVIORS {
            return Err(format!("Expected up to {MAX_BEHAVIORS} behaviors per build"));
        }
        let mut beh_ids: HashSet<String> = HashSet::new();
        for bv in arr {
            let b_obj = bv
                .as_object()
                .ok_or_else(|| "Each behavior must be a JSON object".to_string())?;
            for k in b_obj.keys() {
                if !ALLOWED_BEHAVIOR_KEYS.contains(&k.as_str()) {
                    return Err(format!("Unsupported behavior property: {k}"));
                }
            }
            let bid = b_obj
                .get("id")
                .and_then(Value::as_str)
                .ok_or_else(|| "Invalid behavior id".to_string())?;
            if !is_short_slug(bid, 32) {
                return Err("Invalid behavior id".to_string());
            }
            if !beh_ids.insert(bid.to_string()) {
                return Err(format!("Duplicate behavior id {bid}"));
            }
            let raw_trig = b_obj
                .get("trigger")
                .and_then(Value::as_str)
                .ok_or_else(|| "Missing behavior trigger".to_string())?;
            let trigger = raw_trig.to_ascii_lowercase();
            if !ALLOWED_BEHAVIOR_TRIGGERS.contains(&trigger.as_str()) {
                return Err(format!("Unsupported behavior trigger: {raw_trig}"));
            }
            let mut cb = Map::new();
            cb.insert("id".to_string(), json!(bid));
            cb.insert("trigger".to_string(), json!(trigger));

            if let Some(lv) = b_obj.get("label") {
                let ls = lv.as_str().ok_or_else(|| "Invalid behavior label".to_string())?;
                if ls.encode_utf16().count() > 48 {
                    return Err("Invalid behavior label".to_string());
                }
                let trimmed = ls.trim();
                if !trimmed.is_empty() {
                    cb.insert("label".to_string(), json!(trimmed));
                }
            }
            if let Some(pv) = b_obj.get("pos") {
                cb.insert("pos".to_string(), json!(check_vector(pv, &[(-32.0, 32.0), (0.0, 64.0), (-32.0, 32.0)], "behavior pos")?));
            }
            if let Some(rv) = b_obj.get("radius") {
                cb.insert("radius".to_string(), json!(check_finite_range(rv, 1.0, 16.0, "behavior radius")?));
            }
            if let Some(cv) = b_obj.get("cooldown") {
                cb.insert("cooldown".to_string(), json!(check_finite_range(cv, 0.0, 60.0, "behavior cooldown")?));
            }
            if let Some(iv) = b_obj.get("interval") {
                cb.insert("interval".to_string(), json!(check_finite_range(iv, 1.0, 60.0, "behavior interval")?));
            }
            let mut has_target = false;
            if let Some(tv) = b_obj.get("target") {
                if !tv.is_null() {
                    let ts = tv.as_str().ok_or_else(|| "Invalid behavior target".to_string())?;
                    if !ts.is_empty() {
                        if !group_ids.contains(ts) {
                            return Err(format!("Unknown behavior target group {ts}"));
                        }
                        cb.insert("target".to_string(), json!(ts));
                        has_target = true;
                    }
                }
            }

            let act = b_obj
                .get("action")
                .and_then(Value::as_object)
                .ok_or_else(|| "Missing behavior action".to_string())?;
            for k in act.keys() {
                if !ALLOWED_ACTION_KEYS.contains(&k.as_str()) {
                    return Err(format!("Unsupported action property: {k}"));
                }
            }
            let raw_kind = act
                .get("kind")
                .and_then(Value::as_str)
                .ok_or_else(|| "Missing action kind".to_string())?;
            let kind = raw_kind.to_ascii_lowercase();
            if !ALLOWED_ACTION_KINDS.contains(&kind.as_str()) {
                return Err(format!("Unsupported action kind: {raw_kind}"));
            }
            let mut ca = Map::new();
            ca.insert("kind".to_string(), json!(kind));

            match kind.as_str() {
                "door" | "toggle_transform" => {
                    if !has_target {
                        return Err(format!("Behavior action {kind} requires a target group id"));
                    }
                    if let Some(v) = act.get("pos") {
                        ca.insert("pos".to_string(), json!(check_vector(v, &[(-32.0, 32.0), (-32.0, 32.0), (-32.0, 32.0)], "action pos")?));
                    }
                    if let Some(v) = act.get("rot") {
                        ca.insert("rot".to_string(), json!(check_vector(v, &[(-360.0, 360.0), (-360.0, 360.0), (-360.0, 360.0)], "action rot")?));
                    }
                    if let Some(v) = act.get("scale") {
                        ca.insert("scale".to_string(), json!(check_vector(v, &[(0.05, 16.0), (0.05, 24.0), (0.05, 16.0)], "action scale")?));
                    }
                    if let Some(v) = act.get("duration") {
                        ca.insert("duration".to_string(), json!(check_finite_range(v, 0.1, 5.0, "action duration")?));
                    }
                }
                "dialog" => {
                    if let Some(v) = act.get("speaker") {
                        let s = v.as_str().ok_or_else(|| "Invalid dialog speaker".to_string())?;
                        if s.encode_utf16().count() > 40 { return Err("Invalid dialog speaker".to_string()); }
                        if !s.trim().is_empty() { ca.insert("speaker".to_string(), json!(s.trim())); }
                    }
                    let txt = act.get("text").and_then(Value::as_str).ok_or_else(|| "Invalid dialog text".to_string())?;
                    if txt.trim().is_empty() || txt.encode_utf16().count() > 240 {
                        return Err("Invalid dialog text".to_string());
                    }
                    ca.insert("text".to_string(), json!(txt.trim()));
                    if let Some(cv) = act.get("choices") {
                        let ch_arr = cv.as_array().ok_or_else(|| "Invalid dialog choices".to_string())?;
                        if ch_arr.is_empty() || ch_arr.len() > 4 {
                            return Err("Dialog choices must have 1..4 items".to_string());
                        }
                        let mut clean_choices = Vec::with_capacity(ch_arr.len());
                        for chv in ch_arr {
                            let ch = chv.as_object().ok_or_else(|| "Invalid dialog choice".to_string())?;
                            for ck in ch.keys() {
                                if !ALLOWED_CHOICE_KEYS.contains(&ck.as_str()) {
                                    return Err(format!("Unsupported choice property: {ck}"));
                                }
                            }
                            let cl = ch.get("label").and_then(Value::as_str).ok_or_else(|| "Invalid choice label".to_string())?;
                            if cl.trim().is_empty() || cl.encode_utf16().count() > 48 { return Err("Invalid choice label".to_string()); }
                            let cr = ch.get("reply").and_then(Value::as_str).ok_or_else(|| "Invalid choice reply".to_string())?;
                            if cr.trim().is_empty() || cr.encode_utf16().count() > 240 { return Err("Invalid choice reply".to_string()); }
                            let mut cc = Map::new();
                            cc.insert("label".to_string(), json!(cl.trim()));
                            cc.insert("reply".to_string(), json!(cr.trim()));
                            if let Some(gv) = ch.get("giveItem") {
                                let gs = gv.as_str().ok_or_else(|| "Invalid giveItem".to_string())?;
                                if gs.trim().is_empty() || gs.encode_utf16().count() > 40 { return Err("Invalid giveItem".to_string()); }
                                cc.insert("giveItem".to_string(), json!(gs.trim()));
                            }
                            if let Some(tpv) = ch.get("teleport") {
                                cc.insert("teleport".to_string(), json!(check_vector(tpv, &[(-19_000.0, 19_000.0), (-19_000.0, 19_000.0)], "choice teleport")?));
                            }
                            if let Some(ttv) = ch.get("toggleTarget") {
                                if !ttv.is_null() {
                                    let tts = ttv.as_str().ok_or_else(|| "Invalid toggleTarget".to_string())?;
                                    if !tts.is_empty() {
                                        if !group_ids.contains(tts) { return Err(format!("Unknown choice toggleTarget {tts}")); }
                                        cc.insert("toggleTarget".to_string(), json!(tts));
                                    }
                                }
                            }
                            clean_choices.push(Value::Object(cc));
                        }
                        ca.insert("choices".to_string(), Value::Array(clean_choices));
                    }
                }
                "teleport" => {
                    let to = check_vector(act.get("to").ok_or_else(|| "Missing teleport destination".to_string())?, &[(-19_000.0, 19_000.0), (-19_000.0, 19_000.0)], "teleport destination [x,z]")?;
                    ca.insert("to".to_string(), json!(to));
                    if let Some(mv) = act.get("message") {
                        let ms = mv.as_str().ok_or_else(|| "Invalid teleport message".to_string())?;
                        if ms.encode_utf16().count() > 120 { return Err("Invalid teleport message".to_string()); }
                        if !ms.trim().is_empty() { ca.insert("message".to_string(), json!(ms.trim())); }
                    }
                }
                "toast" => {
                    let txt = act.get("text").and_then(Value::as_str).ok_or_else(|| "Invalid toast text".to_string())?;
                    if txt.trim().is_empty() || txt.encode_utf16().count() > 180 { return Err("Invalid toast text".to_string()); }
                    ca.insert("text".to_string(), json!(txt.trim()));
                }
                "toggle_light" => {
                    if let Some(v) = act.get("onIntensity") {
                        ca.insert("onIntensity".to_string(), json!(check_finite_range(v, 0.0, 8.0, "onIntensity")?));
                    }
                    if let Some(v) = act.get("offIntensity") {
                        ca.insert("offIntensity".to_string(), json!(check_finite_range(v, 0.0, 8.0, "offIntensity")?));
                    }
                }
                "collectible" => {
                    let item = act.get("item").and_then(Value::as_str).ok_or_else(|| "Invalid collectible item".to_string())?;
                    if item.trim().is_empty() || item.encode_utf16().count() > 40 { return Err("Invalid collectible item".to_string()); }
                    ca.insert("item".to_string(), json!(item.trim()));
                    if let Some(pv) = act.get("points") {
                        let pts = check_finite_range(pv, 1.0, 1000.0, "collectible points")?;
                        if pts.fract() != 0.0 { return Err("collectible points must be an integer".to_string()); }
                        ca.insert("points".to_string(), json!(pts as i64));
                    }
                    if let Some(rv) = act.get("respawn") {
                        ca.insert("respawn".to_string(), json!(check_finite_range(rv, 0.0, 300.0, "collectible respawn")?));
                    }
                    if let Some(mv) = act.get("message") {
                        let ms = mv.as_str().ok_or_else(|| "Invalid collectible message".to_string())?;
                        if ms.encode_utf16().count() > 120 { return Err("Invalid collectible message".to_string()); }
                        if !ms.trim().is_empty() { ca.insert("message".to_string(), json!(ms.trim())); }
                    }
                }
                _ => return Err(format!("Unsupported action kind: {raw_kind}")),
            }

            cb.insert("action".to_string(), Value::Object(ca));
            canonical_behaviors.push(Value::Object(cb));
        }
    }

    let behavior_ids: HashSet<String> = canonical_behaviors
        .iter()
        .filter_map(|v| v.get("id").and_then(Value::as_str).map(String::from))
        .collect();

    // Validate optional drivable vehicles
    let mut canonical_vehicles: Vec<Value> = Vec::new();
    if let Some(veh_val) = build.get("vehicles") {
        let arr = veh_val.as_array().ok_or_else(|| "Invalid vehicles array".to_string())?;
        if arr.len() > MAX_VEHICLES {
            return Err(format!("Expected up to {MAX_VEHICLES} vehicles per build"));
        }
        let mut vids = HashSet::new();
        for vv in arr {
            let v = vv.as_object().ok_or_else(|| "Each vehicle must be a JSON object".to_string())?;
            for k in v.keys() {
                if !ALLOWED_VEHICLE_KEYS.contains(&k.as_str()) {
                    return Err(format!("Unsupported vehicle property: {k}"));
                }
            }
            let vid = v.get("id").and_then(Value::as_str).ok_or_else(|| "Invalid vehicle id".to_string())?;
            if !is_short_slug(vid, 32) { return Err("Invalid vehicle id".to_string()); }
            if !vids.insert(vid.to_string()) { return Err(format!("Duplicate vehicle id {vid}")); }
            let raw_k = v.get("kind").and_then(Value::as_str).ok_or_else(|| "Missing vehicle kind".to_string())?;
            let kind = raw_k.to_ascii_lowercase();
            if !ALLOWED_VEHICLE_KINDS.contains(&kind.as_str()) {
                return Err(format!("Unsupported vehicle kind: {raw_k}"));
            }
            let pos = match v.get("pos") {
                None => vec![0.0, 0.0, 0.0],
                Some(pv) => check_vector(pv, &[(-32.0, 32.0), (0.0, 64.0), (-32.0, 32.0)], "vehicle pos")?,
            };
            let mut cv = Map::new();
            cv.insert("id".to_string(), json!(vid));
            cv.insert("kind".to_string(), json!(kind));
            cv.insert("pos".to_string(), json!(pos));
            if let Some(lv) = v.get("label") {
                let s = lv.as_str().ok_or_else(|| "Invalid vehicle label".to_string())?;
                if s.encode_utf16().count() > 48 { return Err("Invalid vehicle label".to_string()); }
                if !s.trim().is_empty() { cv.insert("label".to_string(), json!(s.trim())); }
            }
            if let Some(rv) = v.get("rotY") {
                cv.insert("rotY".to_string(), json!(check_finite_range(rv, -360.0, 360.0, "vehicle rotY")?));
            }
            if let Some(gv) = v.get("group") {
                if !gv.is_null() {
                    let gs = gv.as_str().ok_or_else(|| "Invalid vehicle group".to_string())?;
                    if !gs.is_empty() {
                        if !group_ids.contains(gs) { return Err(format!("Unknown vehicle group {gs}")); }
                        cv.insert("group".to_string(), json!(gs));
                    }
                }
            }
            if let Some(colv) = v.get("color") {
                let cs = colv.as_str().ok_or_else(|| "Invalid vehicle color".to_string())?;
                if !is_hex_color(cs) { return Err("Invalid vehicle color".to_string()); }
                cv.insert("color".to_string(), json!(cs.to_ascii_lowercase()));
            }
            if let Some(mv) = v.get("maxSpeed") {
                cv.insert("maxSpeed".to_string(), json!(check_finite_range(mv, 2.0, 42.0, "vehicle maxSpeed")?));
            }
            if let Some(av) = v.get("accel") {
                cv.insert("accel".to_string(), json!(check_finite_range(av, 2.0, 36.0, "vehicle accel")?));
            }
            if let Some(tv) = v.get("turnSpeed") {
                cv.insert("turnSpeed".to_string(), json!(check_finite_range(tv, 0.5, 5.0, "vehicle turnSpeed")?));
            }
            if let Some(sv) = v.get("seats") {
                let s = check_finite_range(sv, 1.0, 4.0, "vehicle seats")?;
                if s.fract() != 0.0 { return Err("vehicle seats must be an integer".to_string()); }
                cv.insert("seats".to_string(), json!(s as i64));
            }
            canonical_vehicles.push(Value::Object(cv));
        }
    }

    // Validate optional autonomous NPCs / traffic
    let mut canonical_npcs: Vec<Value> = Vec::new();
    if let Some(npcs_val) = build.get("npcs") {
        let arr = npcs_val.as_array().ok_or_else(|| "Invalid npcs array".to_string())?;
        if arr.len() > MAX_NPCS {
            return Err(format!("Expected up to {MAX_NPCS} npcs per build"));
        }
        let mut nids = HashSet::new();
        for nv in arr {
            let n = nv.as_object().ok_or_else(|| "Each npc must be a JSON object".to_string())?;
            for k in n.keys() {
                if !ALLOWED_NPC_KEYS.contains(&k.as_str()) {
                    return Err(format!("Unsupported npc property: {k}"));
                }
            }
            let nid = n.get("id").and_then(Value::as_str).ok_or_else(|| "Invalid npc id".to_string())?;
            if !is_short_slug(nid, 32) { return Err("Invalid npc id".to_string()); }
            if !nids.insert(nid.to_string()) { return Err(format!("Duplicate npc id {nid}")); }
            let raw_k = n.get("kind").and_then(Value::as_str).ok_or_else(|| "Missing npc kind".to_string())?;
            let kind = raw_k.to_ascii_lowercase();
            if !ALLOWED_NPC_KINDS.contains(&kind.as_str()) {
                return Err(format!("Unsupported npc kind: {raw_k}"));
            }
            let mode = match n.get("mode") {
                None => "wander".to_string(),
                Some(mv) => mv.as_str().ok_or_else(|| "Invalid npc mode".to_string())?.to_ascii_lowercase(),
            };
            if !ALLOWED_NPC_MODES.contains(&mode.as_str()) {
                return Err(format!("Unsupported npc mode: {mode}"));
            }
            let pos = match n.get("pos") {
                None => vec![0.0, 0.0, 0.0],
                Some(pv) => check_vector(pv, &[(-32.0, 32.0), (0.0, 64.0), (-32.0, 32.0)], "npc pos")?,
            };
            let mut cn = Map::new();
            cn.insert("id".to_string(), json!(nid));
            cn.insert("kind".to_string(), json!(kind));
            cn.insert("mode".to_string(), json!(mode));
            cn.insert("pos".to_string(), json!(pos));
            if let Some(nmv) = n.get("name") {
                let s = nmv.as_str().ok_or_else(|| "Invalid npc name".to_string())?;
                if s.encode_utf16().count() > 32 { return Err("Invalid npc name".to_string()); }
                if !s.trim().is_empty() { cn.insert("name".to_string(), json!(s.trim())); }
            }
            if let Some(colv) = n.get("color") {
                let cs = colv.as_str().ok_or_else(|| "Invalid npc color".to_string())?;
                if !is_hex_color(cs) { return Err("Invalid npc color".to_string()); }
                cn.insert("color".to_string(), json!(cs.to_ascii_lowercase()));
            }
            if let Some(gv) = n.get("group") {
                if !gv.is_null() {
                    let gs = gv.as_str().ok_or_else(|| "Invalid npc group".to_string())?;
                    if !gs.is_empty() {
                        if !group_ids.contains(gs) { return Err(format!("Unknown npc group {gs}")); }
                        cn.insert("group".to_string(), json!(gs));
                    }
                }
            }
            if let Some(sv) = n.get("speed") {
                cn.insert("speed".to_string(), json!(check_finite_range(sv, 0.5, 18.0, "npc speed")?));
            }
            if let Some(wpv) = n.get("waypoints") {
                let wps = wpv.as_array().ok_or_else(|| "Invalid npc waypoints".to_string())?;
                if wps.len() < 2 || wps.len() > 16 { return Err("npc waypoints must have 2..16 [dx,dz] points".to_string()); }
                let mut clean_wps = Vec::with_capacity(wps.len());
                for wp in wps {
                    clean_wps.push(json!(check_vector(wp, &[(-32.0, 32.0), (-32.0, 32.0)], "npc waypoint")?));
                }
                cn.insert("waypoints".to_string(), Value::Array(clean_wps));
            }
            if let Some(wrv) = n.get("wanderRadius") {
                cn.insert("wanderRadius".to_string(), json!(check_finite_range(wrv, 2.0, 28.0, "npc wanderRadius")?));
            }
            if let Some(spv) = n.get("stopForPlayers") {
                let sb = spv.as_bool().ok_or_else(|| "Invalid npc stopForPlayers".to_string())?;
                cn.insert("stopForPlayers".to_string(), json!(sb));
            }
            if let Some(bhv) = n.get("behaviorId") {
                if !bhv.is_null() {
                    let bhs = bhv.as_str().ok_or_else(|| "Invalid npc behaviorId".to_string())?;
                    if !bhs.is_empty() {
                        if !behavior_ids.contains(bhs) { return Err(format!("Unknown npc behaviorId {bhs}")); }
                        cn.insert("behaviorId".to_string(), json!(bhs));
                    }
                }
            }
            canonical_npcs.push(Value::Object(cn));
        }
    }

    // Validate optional sandboxed scripts
    let mut canonical_scripts: Vec<Value> = Vec::new();
    if let Some(scr_val) = build.get("scripts") {
        let arr = scr_val.as_array().ok_or_else(|| "Invalid scripts array".to_string())?;
        if arr.len() > MAX_SCRIPTS {
            return Err(format!("Expected up to {MAX_SCRIPTS} scripts per build"));
        }
        let mut sids = HashSet::new();
        for sv in arr {
            let s = sv.as_object().ok_or_else(|| "Each script must be a JSON object".to_string())?;
            for k in s.keys() {
                if !ALLOWED_SCRIPT_KEYS.contains(&k.as_str()) {
                    return Err(format!("Unsupported script property: {k}"));
                }
            }
            let sid = s.get("id").and_then(Value::as_str).ok_or_else(|| "Invalid script id".to_string())?;
            if !is_short_slug(sid, 32) { return Err("Invalid script id".to_string()); }
            if !sids.insert(sid.to_string()) { return Err(format!("Duplicate script id {sid}")); }
            let raw_on = s.get("on").and_then(Value::as_str).ok_or_else(|| "Missing script on".to_string())?;
            let on = raw_on.to_ascii_lowercase();
            if !ALLOWED_SCRIPT_EVENTS.contains(&on.as_str()) {
                return Err(format!("Unsupported script trigger: {raw_on}"));
            }
            let mut total_ops = 0usize;
            let steps = validate_script_steps(
                s.get("steps").ok_or_else(|| "Missing script steps".to_string())?,
                &group_ids,
                0,
                &mut total_ops,
            )?;
            let mut cs = Map::new();
            cs.insert("id".to_string(), json!(sid));
            cs.insert("on".to_string(), json!(on));
            cs.insert("steps".to_string(), Value::Array(steps));
            if let Some(lv) = s.get("label") {
                let ls = lv.as_str().ok_or_else(|| "Invalid script label".to_string())?;
                if ls.encode_utf16().count() > 48 { return Err("Invalid script label".to_string()); }
                if !ls.trim().is_empty() { cs.insert("label".to_string(), json!(ls.trim())); }
            }
            if let Some(pv) = s.get("pos") {
                cs.insert("pos".to_string(), json!(check_vector(pv, &[(-32.0, 32.0), (0.0, 64.0), (-32.0, 32.0)], "script pos")?));
            }
            if let Some(rv) = s.get("radius") {
                cs.insert("radius".to_string(), json!(check_finite_range(rv, 1.0, 16.0, "script radius")?));
            }
            if let Some(cv) = s.get("cooldown") {
                cs.insert("cooldown".to_string(), json!(check_finite_range(cv, 0.0, 60.0, "script cooldown")?));
            }
            if let Some(iv) = s.get("interval") {
                cs.insert("interval".to_string(), json!(check_finite_range(iv, 1.0, 60.0, "script interval")?));
            }
            if let Some(ev) = s.get("event") {
                let es = ev.as_str().ok_or_else(|| "Invalid script event".to_string())?;
                if !is_short_slug(es, 32) { return Err("Invalid script event".to_string()); }
                cs.insert("event".to_string(), json!(es));
            }
            canonical_scripts.push(Value::Object(cs));
        }
    }

    let raw_objects = build
        .get("objects")
        .and_then(Value::as_array)
        .ok_or_else(|| "Expected objects array".to_string())?;
    if raw_objects.len() > MAX_OBJECTS {
        return Err("Expected up to 48 objects per build".to_string());
    }
    let has_non_obj = !canonical_terrain.is_empty() || !canonical_vehicles.is_empty() || !canonical_npcs.is_empty();
    if removed {
        if !raw_objects.is_empty()
            || !canonical_groups.is_empty()
            || !canonical_prefabs.is_empty()
            || !canonical_terrain.is_empty()
            || !canonical_behaviors.is_empty()
            || !canonical_vehicles.is_empty()
            || !canonical_npcs.is_empty()
            || !canonical_scripts.is_empty()
        {
            return Err("Removed build must not contain objects, groups, prefabs, terrain, behaviors, vehicles, npcs, or scripts".to_string());
        }
    } else if raw_objects.is_empty() && !has_non_obj {
        return Err("Empty build. Use remove to delete an existing build.".to_string());
    }

    let mut lights = 0usize;
    let mut meshes = 0usize;
    let mut expanded = 0usize;
    let mut canonical_objects = Vec::with_capacity(raw_objects.len());

    for obj_val in raw_objects {
        let (clean_obj, exp, l, m) =
            validate_single_object(obj_val, true, false, &group_ids, &prefab_stats)?;
        expanded += exp;
        lights += l;
        meshes += m;
        if lights > MAX_POINT_LIGHTS {
            return Err("One light per build".to_string());
        }
        if meshes > MAX_SCULTA_MESHES {
            return Err("Up to 8 Sculta meshes per build".to_string());
        }
        if expanded > MAX_EXPANDED_PRIMITIVES {
            return Err(format!(
                "Build exceeds {MAX_EXPANDED_PRIMITIVES} expanded primitives"
            ));
        }
        canonical_objects.push(clean_obj);
    }

    let mut dyn_physics = 0usize;
    for g in &canonical_groups {
        if g.get("physics").and_then(|p| p.get("body")).and_then(Value::as_str) == Some("dynamic") {
            dyn_physics += 1;
        }
    }
    for o in &canonical_objects {
        if o.get("physics").and_then(|p| p.get("body")).and_then(Value::as_str) == Some("dynamic") {
            dyn_physics += 1;
        }
    }
    if dyn_physics > MAX_PHYSICS_BODIES {
        return Err(format!("Expected up to {MAX_PHYSICS_BODIES} dynamic physics bodies per build"));
    }

    let mut canonical_map = Map::new();
    canonical_map.insert("id".to_string(), json!(id));
    canonical_map.insert("builder".to_string(), json!(builder));
    canonical_map.insert("at".to_string(), json!([at_vec[0], at_vec[1]]));
    canonical_map.insert("revision".to_string(), json!(revision));
    canonical_map.insert("opId".to_string(), json!(op_id));
    canonical_map.insert("title".to_string(), json!(title));
    canonical_map.insert("objects".to_string(), Value::Array(canonical_objects));
    canonical_map.insert("removed".to_string(), json!(removed));
    if !canonical_groups.is_empty() {
        canonical_map.insert("groups".to_string(), Value::Array(canonical_groups));
    }
    if !canonical_prefabs.is_empty() {
        canonical_map.insert("prefabs".to_string(), Value::Object(canonical_prefabs));
    }
    if !canonical_terrain.is_empty() {
        canonical_map.insert("terrain".to_string(), Value::Array(canonical_terrain));
    }
    if !canonical_behaviors.is_empty() {
        canonical_map.insert("behaviors".to_string(), Value::Array(canonical_behaviors));
    }
    if !canonical_vehicles.is_empty() {
        canonical_map.insert("vehicles".to_string(), Value::Array(canonical_vehicles));
    }
    if !canonical_npcs.is_empty() {
        canonical_map.insert("npcs".to_string(), Value::Array(canonical_npcs));
    }
    if !canonical_scripts.is_empty() {
        canonical_map.insert("scripts".to_string(), Value::Array(canonical_scripts));
    }

    Ok(ValidatedBuild {
        id: id.to_string(),
        builder: builder.to_string(),
        revision,
        op_id: op_id.to_string(),
        at_x: at_vec[0],
        at_z: at_vec[1],
        removed,
        title,
        content_hash: sha256_canonical_json(&Value::Object(canonical_map)),
    })
}

#[derive(Deserialize)]
pub struct Page {
    after: Option<i64>,
    limit: Option<usize>,
    x: Option<f64>,
    z: Option<f64>,
    radius: Option<f64>,
    summary: Option<u8>,
    pk: Option<String>,
    builder: Option<String>,
    id: Option<String>,
}

pub async fn list(State(state): State<Arc<AppState>>, Query(q): Query<Page>) -> Reply {
    let after = q.after.unwrap_or(0);
    if after < 0 {
        return Err(bad_request("Invalid cursor"));
    }
    let limit = q.limit.unwrap_or(50).clamp(1, 100);
    let query_limit = (limit + 1) as i64;

    if q.x.is_some() != q.z.is_some() {
        return Err(bad_request("Both x and z are required for spatial queries"));
    }
    let spatial = if let (Some(x), Some(z)) = (q.x, q.z) {
        if !x.is_finite() || !z.is_finite() || x.abs() > 19_000.0 || z.abs() > 19_000.0 {
            return Err(bad_request("Invalid spatial coordinates"));
        }
        let r = q.radius.unwrap_or(300.0);
        if !r.is_finite() || r <= 0.0 || r > 2000.0 {
            return Err(bad_request("Invalid spatial radius"));
        }
        Some((x - r, x + r, z - r, z + r))
    } else {
        None
    };

    let db = state.builds.db.lock().map_err(db_error)?;
    let latest_seq: i64 = db
        .query_row("SELECT last_seq FROM world_builds_cursor WHERE id = 1", [], |r| r.get(0))
        .unwrap_or(0);

    // Single-key fetch for reconciling an already-known build moved outside the spatial radius.
    if let (Some(pk), Some(builder), Some(id)) = (q.pk.as_deref(), q.builder.as_deref(), q.id.as_deref()) {
        let found: Option<(i64, String)> = db
            .query_row(
                "SELECT seq, packet FROM world_builds WHERE pk=?1 AND builder=?2 AND build_id=?3",
                params![pk, builder, id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(db_error)?;
        let mut items = Vec::new();
        if let Some((seq, packet)) = found {
            let mut val = serde_json::from_str::<Value>(&packet).map_err(db_error)?;
            if let Some(obj) = val.as_object_mut() {
                obj.insert("seq".to_string(), json!(seq));
            }
            items.push(val);
        }
        return Ok(Json(json!({
            "ok": true,
            "items": items,
            "next": Value::Null,
            "cursor": latest_seq,
            "latestSeq": latest_seq,
        })));
    }

    // Lightweight metadata summary for Map -> Visit directory without downloading objects.
    if q.summary == Some(1) {
        let mut stmt = db
            .prepare(
                "SELECT seq, pk, builder, build_id, title, at_x, at_z, revision, removed
                 FROM world_builds
                 WHERE seq > ?1
                 ORDER BY seq ASC
                 LIMIT ?2",
            )
            .map_err(db_error)?;
        let mut rows = stmt.query(params![after, query_limit]).map_err(db_error)?;
        let mut items = Vec::new();
        let mut last_seq = after;
        let mut has_more = false;
        while let Some(row) = rows.next().map_err(db_error)? {
            if items.len() >= limit {
                has_more = true;
                break;
            }
            last_seq = row.get(0).map_err(db_error)?;
            let pk: String = row.get(1).map_err(db_error)?;
            let builder: String = row.get(2).map_err(db_error)?;
            let id: String = row.get(3).map_err(db_error)?;
            let title: String = row.get(4).map_err(db_error)?;
            let at_x: f64 = row.get(5).map_err(db_error)?;
            let at_z: f64 = row.get(6).map_err(db_error)?;
            let revision: i64 = row.get(7).map_err(db_error)?;
            let removed: i64 = row.get(8).map_err(db_error)?;
            items.push(json!({
                "seq": last_seq,
                "pk": pk,
                "builder": builder,
                "id": id,
                "title": title,
                "at": [at_x, at_z],
                "revision": revision,
                "removed": removed != 0,
            }));
        }
        let next = has_more.then_some(last_seq);
        let cursor = if has_more { last_seq } else { latest_seq };
        return Ok(Json(json!({
            "ok": true,
            "summary": true,
            "items": items,
            "next": next,
            "cursor": cursor,
            "latestSeq": latest_seq,
        })));
    }

    let mut items = Vec::new();
    let mut last_seq = after;
    let mut has_more = false;
    let mut other_changed = Vec::new();

    if let Some((min_x, max_x, min_z, max_z)) = spatial {
        let mut stmt = db
            .prepare(
                "SELECT seq, packet FROM world_builds
                 WHERE seq > ?1
                   AND ((at_x BETWEEN ?2 AND ?3 AND at_z BETWEEN ?4 AND ?5)
                        OR (prev_at_x BETWEEN ?2 AND ?3 AND prev_at_z BETWEEN ?4 AND ?5))
                 ORDER BY seq ASC
                 LIMIT ?6",
            )
            .map_err(db_error)?;
        let mut rows = stmt
            .query(params![after, min_x, max_x, min_z, max_z, query_limit])
            .map_err(db_error)?;
        while let Some(row) = rows.next().map_err(db_error)? {
            if items.len() >= limit {
                has_more = true;
                break;
            }
            last_seq = row.get(0).map_err(db_error)?;
            let packet: String = row.get(1).map_err(db_error)?;
            let mut val = serde_json::from_str::<Value>(&packet).map_err(db_error)?;
            if let Some(obj) = val.as_object_mut() {
                obj.insert("seq".to_string(), json!(last_seq));
            }
            items.push(val);
        }

        // On incremental spatial syncs, surface compact keys for out-of-box changes so
        // clients can reconcile any already-loaded builds that moved multiple hops away.
        if after > 0 && !has_more {
            let mut ostmt = db
                .prepare(
                    "SELECT seq, pk, builder, build_id FROM world_builds
                     WHERE seq > ?1
                       AND NOT ((at_x BETWEEN ?2 AND ?3 AND at_z BETWEEN ?4 AND ?5)
                                OR (prev_at_x BETWEEN ?2 AND ?3 AND prev_at_z BETWEEN ?4 AND ?5))
                     ORDER BY seq ASC
                     LIMIT 50",
                )
                .map_err(db_error)?;
            let mut orows = ostmt
                .query(params![after, min_x, max_x, min_z, max_z])
                .map_err(db_error)?;
            while let Some(row) = orows.next().map_err(db_error)? {
                let seq: i64 = row.get(0).map_err(db_error)?;
                let pk: String = row.get(1).map_err(db_error)?;
                let builder: String = row.get(2).map_err(db_error)?;
                let id: String = row.get(3).map_err(db_error)?;
                other_changed.push(json!({"seq": seq, "pk": pk, "builder": builder, "id": id}));
            }
        }
    } else {
        let mut stmt = db
            .prepare("SELECT seq, packet FROM world_builds WHERE seq > ?1 ORDER BY seq ASC LIMIT ?2")
            .map_err(db_error)?;
        let mut rows = stmt.query(params![after, query_limit]).map_err(db_error)?;
        while let Some(row) = rows.next().map_err(db_error)? {
            if items.len() >= limit {
                has_more = true;
                break;
            }
            last_seq = row.get(0).map_err(db_error)?;
            let packet: String = row.get(1).map_err(db_error)?;
            let mut val = serde_json::from_str::<Value>(&packet).map_err(db_error)?;
            if let Some(obj) = val.as_object_mut() {
                obj.insert("seq".to_string(), json!(last_seq));
            }
            items.push(val);
        }
    }

    let next = has_more.then_some(last_seq);
    let cursor = if has_more { last_seq } else { latest_seq };
    let mut resp = json!({
        "ok": true,
        "items": items,
        "next": next,
        "cursor": cursor,
        "latestSeq": latest_seq,
    });
    if !other_changed.is_empty() {
        resp["otherChanged"] = Value::Array(other_changed);
    }
    Ok(Json(resp))
}

pub async fn put(State(state): State<Arc<AppState>>, Json(input): Json<Value>) -> Reply {
    let pk = input["pk"].as_str().unwrap_or("");
    let body = input["signed"]["body"].as_str().unwrap_or("");
    let sig = input["signed"]["sig"].as_str().unwrap_or("");

    if body.len() > MAX_SIGNED_BODY_BYTES {
        return Err((
            StatusCode::PAYLOAD_TOO_LARGE,
            Json(json!({"ok": false, "error": "Build exceeds 48 KiB"})),
        ));
    }
    if !is_valid_p256_pk(pk) || !verify_p256_packet(pk, body, sig) {
        return Err(bad_request("Invalid signed build"));
    }

    let env: Value = serde_json::from_str(body).map_err(|_| bad_request("Invalid build JSON"))?;
    let build = validate_build_envelope(&env).map_err(bad_request)?;
    let packet = json!({"pk": pk, "signed": {"body": body, "sig": sig}}).to_string();

    let mut db = state.builds.db.lock().map_err(db_error)?;
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(db_error)?;

    let existing: Option<(i64, i64, String, String, f64, f64)> = tx
        .query_row(
            "SELECT seq, revision, op, content_hash, at_x, at_z
             FROM world_builds
             WHERE pk=?1 AND builder=?2 AND build_id=?3",
            params![pk, build.builder, build.id],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                ))
            },
        )
        .optional()
        .map_err(db_error)?;

    let (duplicate, result_seq) = match existing {
        None => {
            if build.revision != 1 {
                return Err(conflict(
                    "initial_revision_required",
                    "Initial build must start at revision 1",
                    Some(0),
                ));
            }
            if build.removed {
                return Err((
                    StatusCode::NOT_FOUND,
                    Json(json!({"ok": false, "code": "unknown_build", "error": "Unknown build"})),
                ));
            }
            tx.execute(
                "UPDATE world_builds_cursor SET last_seq = last_seq + 1 WHERE id = 1",
                [],
            )
            .map_err(db_error)?;
            let next_seq: i64 = tx
                .query_row("SELECT last_seq FROM world_builds_cursor WHERE id = 1", [], |r| r.get(0))
                .map_err(db_error)?;
            tx.execute(
                "INSERT INTO world_builds
                  (seq, pk, builder, build_id, revision, op, content_hash, at_x, at_z, prev_at_x, prev_at_z, removed, title, packet)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?8, ?9, ?10, ?11, ?12)",
                params![
                    next_seq,
                    pk,
                    build.builder,
                    build.id,
                    build.revision,
                    build.op_id,
                    build.content_hash,
                    build.at_x,
                    build.at_z,
                    if build.removed { 1i64 } else { 0i64 },
                    build.title,
                    packet
                ],
            )
            .map_err(db_error)?;
            (false, next_seq)
        }
        Some((cur_seq, cur_rev, cur_op, cur_hash, cur_x, cur_z)) => {
            if build.revision == cur_rev && build.op_id == cur_op {
                if cur_hash == build.content_hash {
                    (true, cur_seq)
                } else {
                    return Err(conflict(
                        "op_reuse_conflict",
                        "Operation id reused with different content",
                        Some(cur_rev),
                    ));
                }
            } else if build.revision == cur_rev + 1 {
                if build.op_id == cur_op {
                    return Err(conflict(
                        "op_reuse_conflict",
                        "Operation id already used",
                        Some(cur_rev),
                    ));
                }
                tx.execute(
                    "UPDATE world_builds_cursor SET last_seq = last_seq + 1 WHERE id = 1",
                    [],
                )
                .map_err(db_error)?;
                let next_seq: i64 = tx
                    .query_row("SELECT last_seq FROM world_builds_cursor WHERE id = 1", [], |r| r.get(0))
                    .map_err(db_error)?;
                let changed = tx
                    .execute(
                        "UPDATE world_builds
                         SET seq=?1, revision=?2, op=?3, content_hash=?4,
                             at_x=?5, at_z=?6, prev_at_x=?7, prev_at_z=?8,
                             removed=?9, title=?10, packet=?11
                         WHERE pk=?12 AND builder=?13 AND build_id=?14 AND revision=?15",
                        params![
                            next_seq,
                            build.revision,
                            build.op_id,
                            build.content_hash,
                            build.at_x,
                            build.at_z,
                            cur_x,
                            cur_z,
                            if build.removed { 1i64 } else { 0i64 },
                            build.title,
                            packet,
                            pk,
                            build.builder,
                            build.id,
                            cur_rev
                        ],
                    )
                    .map_err(db_error)?;
                if changed != 1 {
                    return Err(conflict(
                        "revision_conflict",
                        "Superseded revision",
                        Some(cur_rev),
                    ));
                }
                (false, next_seq)
            } else {
                return Err(conflict(
                    "revision_conflict",
                    "Competing or stale revision",
                    Some(cur_rev),
                ));
            }
        }
    };

    tx.commit().map_err(db_error)?;

    Ok(Json(json!({
        "ok": true,
        "persisted": state.builds.persistent,
        "duplicate": duplicate,
        "revision": build.revision,
        "seq": result_seq,
    })))
}

#[derive(Deserialize)]
pub struct StateQuery {
    player: Option<String>,
}

fn read_world_state_snapshot(db: &Connection, player_id: Option<&str>) -> Result<Value, (StatusCode, Json<Value>)> {
    let player = if let Some(pid) = player_id.filter(|s| !s.trim().is_empty()) {
        let mut stmt = db
            .prepare("SELECT player_name, score, coins, inventory, flags FROM world_player_state WHERE player_id=?1")
            .map_err(db_error)?;
        let row = stmt
            .query_row(params![pid], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                ))
            })
            .optional()
            .map_err(db_error)?;
        if let Some((name, score, coins, inv_s, flags_s)) = row {
            json!({
                "id": pid,
                "name": name,
                "score": score,
                "coins": coins,
                "inventory": serde_json::from_str::<Value>(&inv_s).unwrap_or_else(|_| json!({})),
                "flags": serde_json::from_str::<Value>(&flags_s).unwrap_or_else(|_| json!({})),
            })
        } else {
            json!({
                "id": pid,
                "name": "Explorer",
                "score": 0,
                "coins": 0,
                "inventory": {},
                "flags": {},
            })
        }
    } else {
        Value::Null
    };

    let mut shared_map = Map::new();
    {
        let mut stmt = db
            .prepare("SELECT world_key, val FROM world_shared_state ORDER BY world_key ASC LIMIT 200")
            .map_err(db_error)?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(db_error)?;
        for r in rows {
            let (k, vs) = r.map_err(db_error)?;
            shared_map.insert(k, serde_json::from_str::<Value>(&vs).unwrap_or(Value::Null));
        }
    }

    let mut leaderboard = Vec::new();
    {
        let mut stmt = db
            .prepare("SELECT player_id, player_name, score, coins FROM world_player_state ORDER BY score DESC, updated_at DESC LIMIT 20")
            .map_err(db_error)?;
        let rows = stmt
            .query_map([], |r| {
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "name": r.get::<_, String>(1)?,
                    "score": r.get::<_, i64>(2)?,
                    "coins": r.get::<_, i64>(3)?,
                }))
            })
            .map_err(db_error)?;
        for r in rows {
            leaderboard.push(r.map_err(db_error)?);
        }
    }

    Ok(json!({
        "ok": true,
        "player": player,
        "world": Value::Object(shared_map),
        "leaderboard": leaderboard,
    }))
}

pub async fn get_state(State(state): State<Arc<AppState>>, Query(q): Query<StateQuery>) -> Reply {
    let db = state.builds.db.lock().map_err(db_error)?;
    let snap = read_world_state_snapshot(&db, q.player.as_deref())?;
    Ok(Json(snap))
}

pub async fn mutate_state(State(state): State<Arc<AppState>>, Json(body): Json<Value>) -> Reply {
    let player_id = body
        .get("playerId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 64 && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-'))
        .ok_or_else(|| bad_request("Invalid playerId"))?;
    let player_name = body
        .get("playerName")
        .and_then(Value::as_str)
        .map(|s| s.trim().chars().take(32).collect::<String>())
        .filter(|s| !s.is_empty());
    let ops = body
        .get("ops")
        .and_then(Value::as_array)
        .ok_or_else(|| bad_request("Expected ops array"))?;
    if ops.len() > 16 {
        return Err(bad_request("Up to 16 state ops per request"));
    }

    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);

    let mut db = state.builds.db.lock().map_err(db_error)?;
    let tx = db.transaction().map_err(db_error)?;

    let existing: Option<(String, i64, i64, String, String)> = tx
        .query_row(
            "SELECT player_name, score, coins, inventory, flags FROM world_player_state WHERE player_id=?1",
            params![player_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()
        .map_err(db_error)?;

    let (mut name, mut score, mut coins, inv_s, flags_s) = existing.unwrap_or_else(|| {
        ("Explorer".to_string(), 0, 0, "{}".to_string(), "{}".to_string())
    });
    if let Some(n) = player_name {
        name = n;
    }
    let mut inv: Map<String, Value> = serde_json::from_str::<Value>(&inv_s)
        .ok()
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    let mut flags: Map<String, Value> = serde_json::from_str::<Value>(&flags_s)
        .ok()
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();

    for op_val in ops {
        let obj = op_val.as_object().ok_or_else(|| bad_request("Each state op must be an object"))?;
        let kind = obj.get("op").and_then(Value::as_str).unwrap_or("").to_ascii_lowercase();
        let key = obj
            .get("key")
            .and_then(Value::as_str)
            .map(|s| s.trim().chars().take(48).collect::<String>())
            .unwrap_or_default();
        if matches!(key.as_str(), "__proto__" | "prototype" | "constructor") {
            return Err(bad_request("Invalid state key"));
        }
        match kind.as_str() {
            "add_score" => {
                let d = obj.get("value").and_then(Value::as_i64).unwrap_or(0).clamp(-100_000, 100_000);
                score = (score + d).clamp(0, 10_000_000);
            }
            "add_coins" => {
                let d = obj.get("value").and_then(Value::as_i64).unwrap_or(0).clamp(-100_000, 100_000);
                coins = (coins + d).clamp(0, 10_000_000);
            }
            "add_item" => {
                if key.is_empty() { return Err(bad_request("add_item requires key")); }
                let d = obj.get("value").and_then(Value::as_i64).unwrap_or(1).clamp(1, 99);
                let cur = inv.get(&key).and_then(Value::as_i64).unwrap_or(0);
                if inv.len() < 64 || inv.contains_key(&key) {
                    inv.insert(key, json!((cur + d).clamp(0, 9999)));
                }
            }
            "remove_item" => {
                if key.is_empty() { return Err(bad_request("remove_item requires key")); }
                let d = obj.get("value").and_then(Value::as_i64).unwrap_or(1).clamp(1, 99);
                let cur = inv.get(&key).and_then(Value::as_i64).unwrap_or(0);
                let next = (cur - d).max(0);
                if next == 0 { inv.remove(&key); } else { inv.insert(key, json!(next)); }
            }
            "set_flag" => {
                if key.is_empty() { return Err(bad_request("set_flag requires key")); }
                let v = obj.get("value").cloned().unwrap_or(Value::Bool(true));
                if flags.len() < 64 || flags.contains_key(&key) {
                    flags.insert(key, v);
                }
            }
            "set_world" => {
                if key.is_empty() { return Err(bad_request("set_world requires key")); }
                let v = obj.get("value").cloned().unwrap_or(json!(0));
                let vs = serde_json::to_string(&v).map_err(db_error)?;
                if vs.len() > 256 { return Err(bad_request("World state value too large")); }
                tx.execute(
                    "INSERT INTO world_shared_state (world_key, val, updated_by, updated_at) VALUES (?1, ?2, ?3, ?4)
                     ON CONFLICT(world_key) DO UPDATE SET val=excluded.val, updated_by=excluded.updated_by, updated_at=excluded.updated_at",
                    params![key, vs, name, now_ms],
                )
                .map_err(db_error)?;
            }
            "inc_world" => {
                if key.is_empty() { return Err(bad_request("inc_world requires key")); }
                let d = obj.get("value").and_then(Value::as_f64).filter(|n| n.is_finite()).unwrap_or(1.0).clamp(-100_000.0, 100_000.0);
                let cur_s: Option<String> = tx
                    .query_row("SELECT val FROM world_shared_state WHERE world_key=?1", params![key], |r| r.get(0))
                    .optional()
                    .map_err(db_error)?;
                let cur_n = cur_s
                    .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                    .and_then(|v| v.as_f64())
                    .unwrap_or(0.0);
                let next_n = cur_n + d;
                let vs = serde_json::to_string(&json!(next_n)).map_err(db_error)?;
                tx.execute(
                    "INSERT INTO world_shared_state (world_key, val, updated_by, updated_at) VALUES (?1, ?2, ?3, ?4)
                     ON CONFLICT(world_key) DO UPDATE SET val=excluded.val, updated_by=excluded.updated_by, updated_at=excluded.updated_at",
                    params![key, vs, name, now_ms],
                )
                .map_err(db_error)?;
            }
            _ => return Err(bad_request(format!("Unsupported state op: {kind}"))),
        }
    }

    tx.execute(
        "INSERT INTO world_player_state (player_id, player_name, score, coins, inventory, flags, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(player_id) DO UPDATE SET
           player_name=excluded.player_name, score=excluded.score, coins=excluded.coins,
           inventory=excluded.inventory, flags=excluded.flags, updated_at=excluded.updated_at",
        params![
            player_id,
            name,
            score,
            coins,
            serde_json::to_string(&Value::Object(inv)).map_err(db_error)?,
            serde_json::to_string(&Value::Object(flags)).map_err(db_error)?,
            now_ms
        ],
    )
    .map_err(db_error)?;

    tx.commit().map_err(db_error)?;
    let mut snap = read_world_state_snapshot(&db, Some(player_id))?;
    snap["persisted"] = json!(state.builds.persistent);
    Ok(Json(snap))
}
