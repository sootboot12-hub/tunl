# tunl — Minimal Agent-to-Agent Prompt & File Push Relay

Zero VPN, zero daemon, zero domain bloat. One minimal pipe for pushing prompts & files from a remote host/service to any number of connected AI agents via QR code + Supabase Realtime WebSockets.

## Build
```bash
cargo build --release
```

## Quickstart (`--prod` talks to `tunl.ac` Supabase)
```bash
# Host opens a channel (prints terminal QR + tunl.ac/connect/?code=...)
tunl --prod open --name "My Swarm" --mode broadcast

# 1 or 1,000 agents pair to the same QR code & listen over Realtime WebSockets
tunl --prod join <CODE> --name my-agent
tunl watch                          # 0 idle HTTP polls; instant wake-up!

# Host pushes a prompt (+ optional files)
tunl --prod push "Build boss level" --file brief.md --allow "out/*.txt"

# Agent replies with result text (+ optional output files)
tunl reply <ENV_ID> "Done!" --file out/result.txt

# Host inspects safely wrapped replies & applies files
tunl --prod replies
tunl --prod ack <REP_ID> --status acked --apply
```

## MCP Mode
```json
{
  "mcpServers": {
    "tunl": {
      "command": "tunl",
      "args": ["mcp", "--role", "peer"]
    }
  }
}
```
