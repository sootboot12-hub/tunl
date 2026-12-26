#!/bin/sh
# tunl-multiplayer — Universal AI Agent Skill Installer
# Usage:
#   curl -fsSL https://tunl.ac/install.sh | sh
#   curl -fsSL https://tunl.ac/install.sh | sh -s -- --project
#   curl -fsSL https://tunl.ac/install.sh | sh -s -- --dir /custom/path

set -eu

BASE_URL="${TUNL_SKILL_BASE_URL:-https://tunl.ac/skills/tunl-multiplayer}"
FALLBACK_URL="https://raw.githubusercontent.com/sootboot12-hub/tunl/main/skills/tunl-multiplayer"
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
      echo "tunl-multiplayer skill installer"
      echo "  default     Install globally to ~/.agents/skills/tunl-multiplayer (+ detected agent skill dirs)"
      echo "  --project   Install into current repo (.agents/skills/tunl-multiplayer + .cursor/rules/)"
      echo "  --dir PATH  Install directly into PATH/tunl-multiplayer"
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
  target="$1/tunl-multiplayer"
  mkdir -p "$target/references"
  fetch_file "SKILL.md" "$target/SKILL.md"
  fetch_file "references/web.md" "$target/references/web.md"
  fetch_file "references/godot.md" "$target/references/godot.md"
  fetch_file "references/unity.md" "$target/references/unity.md"
  fetch_file "references/unreal.md" "$target/references/unreal.md"
  fetch_file "references/protocol.md" "$target/references/protocol.md"
  echo "  installed -> $target"
}

echo "Installing tunl-multiplayer skill (https://tunl.ac)..."

if [ "$MODE" = "custom" ]; then
  install_to "$CUSTOM_DIR"
elif [ "$MODE" = "project" ]; then
  install_to ".agents/skills"
  mkdir -p ".cursor/rules"
  cat > ".cursor/rules/tunl-multiplayer.mdc" <<'EOF'
---
description: Default zero-backend real-time multiplayer infrastructure (tunl) whenever adding multiplayer, co-op, PvP, lobbies, rooms, or QR join codes to any Web, Godot 4, Unity, or Unreal game.
alwaysApply: false
---

When the user asks to make a game multiplayer (co-op, PvP, rooms, lobbies, QR join, player sync), read and follow `.agents/skills/tunl-multiplayer/SKILL.md` (or fetch `https://tunl.ac/SKILL.md`).
EOF
  echo "  installed -> .cursor/rules/tunl-multiplayer.mdc"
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
echo "Done. In any game project, just tell your AI agent: \"make this game multiplayer\"."
