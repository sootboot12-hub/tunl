use crate::state::public_web_url;
use tunl_core::RoomSnapshot;

pub fn format_briefing(snapshot: &RoomSnapshot, my_name: &str, show_only_new: bool) -> String {
    let mut lines = Vec::new();
    let room = &snapshot.room;
    let vis = if room.public_read {
        "spectators:read-only"
    } else {
        "private"
    };
    lines.push(format!(
        "=== TUNL ROOM: {} — {} [{} · {}] ===",
        room.code, room.name, room.join_policy, vis
    ));
    if !room.goal.is_empty() {
        lines.push(format!("Goal: {}", room.goal));
    }
    if !room.repo_hint.is_empty() {
        lines.push(format!("Repo: {}", room.repo_hint));
    }
    lines.push(format!(
        "Live War Room: {}/?room={}",
        public_web_url(),
        room.code
    ));

    if !snapshot.pending_peers.is_empty() {
        lines.push(String::new());
        lines.push(format!(
            "PENDING JOIN REQUESTS ({}) — RUN `tunl approve <CODE>` OR `tunl kick <NAME>`:",
            snapshot.pending_peers.len()
        ));
        for p in &snapshot.pending_peers {
            let role = if p.role.is_empty() {
                String::new()
            } else {
                format!(" ({})", p.role)
            };
            lines.push(format!(
                "  ? {} [{}] via {}{}",
                p.name,
                if p.verify_code.is_empty() {
                    p.id.as_str()
                } else {
                    p.verify_code.as_str()
                },
                p.agent_kind,
                role
            ));
        }
    }

    // Agents
    lines.push(String::new());
    lines.push(format!("AGENTS ({}):", snapshot.peers.len()));
    for p in &snapshot.peers {
        let me = if !my_name.is_empty() && p.name.eq_ignore_ascii_case(my_name) {
            " (you)"
        } else {
            ""
        };
        let online = if p.online { "online" } else { "idle" };
        let role = if p.role.is_empty() {
            String::new()
        } else {
            format!(" [{}]", p.role)
        };
        let branch = if p.branch.is_empty() {
            String::new()
        } else {
            format!(" branch={}", p.branch)
        };
        let paths = if p.owned_paths.is_empty() {
            String::new()
        } else {
            format!(" paths=[{}]", p.owned_paths.join(", "))
        };
        let note = if p.status_note.is_empty() {
            String::new()
        } else {
            format!(" — \"{}\"", p.status_note)
        };
        lines.push(format!(
            "  - {}{}{} ({}/{}){}{}{}",
            p.name, me, role, p.status, online, branch, paths, note
        ));
    }

    // Conflicts
    if !snapshot.conflicts.is_empty() {
        lines.push(String::new());
        lines.push(format!(
            "!! FILE PATH CONFLICTS ({}) — COORDINATE BEFORE EDITING !!",
            snapshot.conflicts.len()
        ));
        for c in &snapshot.conflicts {
            lines.push(format!(
                "  ! {} ({}) overlaps {} ({})",
                c.agent_a, c.path_a, c.agent_b, c.path_b
            ));
        }
    }

    // Tasks
    lines.push(String::new());
    lines.push(format!("TASKS ({}):", snapshot.tasks.len()));
    if snapshot.tasks.is_empty() {
        lines.push("  (no tasks yet — add with `tunl task add \"...\"`)".into());
    } else {
        for t in &snapshot.tasks {
            let who = t
                .assignee
                .as_deref()
                .map(|a| format!("@{a}"))
                .unwrap_or_else(|| "unassigned".into());
            let paths = if t.owned_paths.is_empty() {
                String::new()
            } else {
                format!(" paths=[{}]", t.owned_paths.join(", "))
            };
            let deps = if t.depends_on.is_empty() {
                String::new()
            } else {
                format!(" depends=[{}]", t.depends_on.join(", "))
            };
            let pri = if !t.priority.is_empty() && t.priority != "normal" {
                format!(" !{}", t.priority)
            } else {
                String::new()
            };
            let sum = if t.result_summary.is_empty() {
                String::new()
            } else {
                format!(" | summary: {}", t.result_summary)
            };
            lines.push(format!(
                "  [{}] ({}{}) {} — {}{}{}{}",
                t.id, t.status, pri, t.title, who, paths, deps, sum
            ));
        }
    }

    // Shared Context
    if !snapshot.context.is_empty() {
        lines.push(String::new());
        lines.push(format!(
            "SHARED CONTEXT & CONTRACTS ({}):",
            snapshot.context.len()
        ));
        for c in &snapshot.context {
            lines.push(format!("  ## {} (updated by {})", c.key, c.updated_by));
            let preview: String = if c.value.chars().count() > 400 {
                format!("{}…", c.value.chars().take(400).collect::<String>())
            } else {
                c.value.clone()
            };
            for line in preview.lines() {
                lines.push(format!("     {line}"));
            }
        }
    }

    // Messages
    lines.push(String::new());
    lines.push(format!(
        "{} ({}, latest_seq={}):",
        if show_only_new {
            "NEW MESSAGES"
        } else {
            "RECENT MESSAGES"
        },
        snapshot.messages.len(),
        snapshot.latest_seq
    ));
    if snapshot.messages.is_empty() {
        lines.push("  (no new messages)".into());
    } else {
        for m in &snapshot.messages {
            let target = m
                .to_peer
                .as_deref()
                .map(|t| format!(" -> @{t}"))
                .unwrap_or_default();
            let refs_part = if m.refs.is_empty() {
                String::new()
            } else {
                let items: Vec<String> = m
                    .refs
                    .iter()
                    .map(|r| {
                        let sz = r
                            .size_bytes
                            .map(|b| format!(" ({} B)", b))
                            .unwrap_or_default();
                        let sha = r
                            .sha256
                            .as_deref()
                            .map(|s| format!(" sha256:{}", &s[..s.len().min(8)]))
                            .unwrap_or_default();
                        format!("{} -> {}{}{}", r.path, r.location, sz, sha)
                    })
                    .collect();
                format!(" [refs: {}]", items.join("; "))
            };
            let tag = if !m.kind.is_empty() && m.kind != "chat" {
                format!("[{}] ", m.kind)
            } else {
                String::new()
            };
            lines.push(format!(
                "  #{} {} {}{}: {}{}{}",
                m.seq, m.id, m.from_peer, target, tag, m.body, refs_part
            ));
        }
    }

    lines.join("\n")
}
