#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_DIR="${HOME}/.gemini/config/plugins/agent-supervisor"

mkdir -p "$TARGET_DIR"
tar --exclude='./node_modules' --exclude='./.git' --exclude='./.opencode' --exclude='./.codex' --exclude='./install.sh' -cf - -C "$SCRIPT_DIR" . | tar -xf - -C "$TARGET_DIR"

echo "Installed Agent监管器 (agent-supervisor) to: $TARGET_DIR"
echo "Note: Node.js >= 22 (with built-in node:sqlite) is required. Prebuilt dist/ and ui/app.html are included."
echo "Open Antigravity Plugins Manager to enable/reload Agent监管器 and Sidecar Dashboard to enable completion notifier."
