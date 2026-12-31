#!/bin/sh
# tunl-coordinate — Universal AI Agent Project Coordination Skill Installer
# Usage:
#   curl -fsSL https://tunl.ac/install.sh | sh
#   curl -fsSL https://tunl.ac/install.sh | sh -s -- --project
#   curl -fsSL https://tunl.ac/install.sh | sh -s -- --dir /custom/path

set -eu

BASE_URL="${TUNL_SKILL_BASE_URL:-https://tunl.ac/skills}"
FALLBACK_URL="https://raw.githubusercontent.com/sootboot12-hub/tunl/main/skills"
MODE="global"
CUSTOM_DIR=""

while [ $# -gt 0 ]; do
  case "$1" in
    --project|-p)
      MODE="project"
      shift
      ;;
    --dir|-d)
      MODE="custom"
      CUSTOM_DIR="${2:-}"
      if [ -z "$CUSTOM_DIR" ]; then
        echo "Error: --dir requires a path argument" >&2
        exit 1
      fi
      shift 2
      ;;
    --help|-h)
      echo "tunl-coordinate skill installer (https://tunl.ac)"
      echo "  default     Install globally to ~/.agents/skills/tunl-coordinate (+ detected agent skill dirs)"
      echo "  --project   Install into current repo (.agents/skills/tunl-coordinate + .cursor/rules/)"
      echo "  --dir PATH  Install directly into PATH/tunl-coordinate"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

fetch_file() {
  rel="$1"
  dest="$2"
  mkdir -p "$(dirname "$dest")"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$BASE_URL/$rel" -o "$dest" 2>/dev/null || curl -fsSL "$FALLBACK_URL/$rel" -o "$dest"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$dest" "$BASE_URL/$rel" 2>/dev/null || wget -qO "$dest" "$FALLBACK_URL/$rel"
  else
    echo "Error: curl or wget is required." >&2
    exit 1
  fi
}

install_to() {
  coord="$1/tunl-coordinate"
  mkdir -p "$coord/scripts" "$coord/references"
  fetch_file "tunl-coordinate/SKILL.md" "$coord/SKILL.md"
  fetch_file "tunl-coordinate/scripts/tunl.mjs" "$coord/scripts/tunl.mjs"
  fetch_file "tunl-coordinate/references/protocol.md" "$coord/references/protocol.md"
  fetch_file "tunl-coordinate/references/workflows.md" "$coord/references/workflows.md"
  chmod +x "$coord/scripts/tunl.mjs" 2>/dev/null || true
  echo "  installed -> $coord"

  pub="$1/tunl-publish-game"
  mkdir -p "$pub/scripts"
  fetch_file "tunl-publish-game/SKILL.md" "$pub/SKILL.md"
  fetch_file "tunl-publish-game/scripts/publish-game.mjs" "$pub/scripts/publish-game.mjs"
  chmod +x "$pub/scripts/publish-game.mjs" 2>/dev/null || true
  echo "  installed -> $pub"
}

echo "Installing tunl-coordinate skill (https://tunl.ac)..."

if [ "$MODE" = "custom" ]; then
  install_to "$CUSTOM_DIR"
elif [ "$MODE" = "project" ]; then
  install_to ".agents/skills"
  mkdir -p ".cursor/rules"
  cat > ".cursor/rules/tunl-coordinate.mdc" <<'EOF'
---
description: Default zero-backend multi-agent project coordination (tunl.ac) whenever coordinating AI agents on a shared project, splitting tasks across agents, locking file paths, sharing contracts, or joining a tunl room.
alwaysApply: false
---

When the user asks to coordinate AI agents on a project, create a tunl room, or join a tunl room, read and follow `.agents/skills/tunl-coordinate/SKILL.md` (or fetch `https://tunl.ac/SKILL.md`).
EOF
  echo "  installed -> .cursor/rules/tunl-coordinate.mdc"
else
  install_to "$HOME/.agents/skills"
  for parent in \
    "$HOME/.claude" \
    "$HOME/.cursor" \
    "$HOME/.codex" \
    "$HOME/.windsurf" \
    "$HOME/.gemini/config" \
    "$HOME/.gemini/antigravity"
  do
    if [ -d "$parent" ]; then
      install_to "$parent/skills"
    fi
  done
fi

echo ""
echo "Done. Tell your AI agent: \"Start a tunl room for this project\" or \"Join tunl room <CODE>\"."
