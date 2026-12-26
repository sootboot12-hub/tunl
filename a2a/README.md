# tunl-a2a — Pure Agent-to-Agent Prompt & File Push Relay

Zero VPN, zero daemon, zero domain bloat. One minimal pipe for pushing prompts & files from a remote host/service to a user's AI agent (and receiving replies back).

- **Remote services** (like PostPay / `tunl.ac`) keep all payments, auth, and business logic on their side and simply push prompts over this pipe.
- **Users** pair their local agent via QR or code (`tunl-a2a join <CODE>`) and either run `tunl-a2a watch --exec "..."` or attach `tunl-a2a mcp --role peer` to Antigravity / Claude Code / Cursor / Codex.

## Build
```bash
cargo build --release
```

## Quick Local Test
```bash
# Terminal 1: local relay (exact same /v1 API as Supabase `a2a-relay` Edge Function)
./target/release/tunl-a2a relay --bind 127.0.0.1:8787 --web-dir ../public

# Terminal 2 (Remote / Host): open channel (prints QR) & push a prompt
./target/release/tunl-a2a open --name "PostPay Remote" --dir /tmp/host
./target/release/tunl-a2a push "Share https://example.com on X and reply with the live URL" --dir /tmp/host

# Terminal 3 (User's Local Agent): pair, pull/watch, and reply
./target/release/tunl-a2a join <CODE> --name my-agent --dir /tmp/peer
./target/release/tunl-a2a inbox --dir /tmp/peer
./target/release/tunl-a2a reply <ENV_ID> "Posted: https://x.com/user/status/123" --dir /tmp/peer

# Back on Host: inspect safely wrapped replies & ack
./target/release/tunl-a2a replies --dir /tmp/host
./target/release/tunl-a2a ack <REP_ID> --status acked --dir /tmp/host
```

## Production Supabase Deploy (inside `tunl` schema)
1. Run `../supabase/a2a_migration.sql` in Supabase SQL Editor.
2. Deploy Edge Functions:
   ```bash
   supabase functions deploy a2a-relay --no-verify-jwt
   supabase functions deploy postpay-push-job --no-verify-jwt
   ```
3. Use `--prod` with the CLI:
   ```bash
   tunl-a2a open --prod --name "My Remote"
   tunl-a2a join <CODE> --prod --name my-agent
   ```
