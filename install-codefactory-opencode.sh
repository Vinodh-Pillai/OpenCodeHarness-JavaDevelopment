#!/usr/bin/env bash
set -euo pipefail

PROJECT_ROOT="${1:?Usage: ./install-codefactory-opencode.sh /path/to/project [additional_project...]}"
shift || true

STAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP_ROOT="$HOME/opencode-codefactory-backups/$STAMP"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
mkdir -p "$BACKUP_ROOT"

backup_copy() {
  local src="$1"
  local dst="$2"
  local name="$3"
  if [ -e "$dst" ]; then
    cp -a "$dst" "$BACKUP_ROOT/${name//\//_}"
  fi
  mkdir -p "$dst"
  cp -a "$src"/. "$dst"/
}

echo "Backing up to $BACKUP_ROOT"
backup_copy "$SCRIPT_DIR/global/.config/opencode" "$HOME/.config/opencode" "global-opencode"

for p in "$PROJECT_ROOT" "$@"; do
  p="$(cd "$p" && pwd)"
  echo "Installing project config into $p"
  for item in AGENTS.md opencode.json opencode.jsonc .opencode .agent-runtime; do
    if [ -e "$p/$item" ]; then cp -a "$p/$item" "$BACKUP_ROOT/${p//\//_}-$item"; fi
    cp -a "$SCRIPT_DIR/project/$item" "$p/$item"
  done
  if [ -e "$p/codefactory-platform" ]; then cp -a "$p/codefactory-platform" "$BACKUP_ROOT/${p//\//_}-codefactory-platform"; fi
  cp -a "$SCRIPT_DIR/codefactory-platform" "$p/codefactory-platform"
done

echo "Done. Backup created at $BACKUP_ROOT"
echo "Runtime defaults are hardcoded for local dev: http://127.0.0.1:8080 and PostgreSQL 127.0.0.1:55432/codefactory."
echo "Restart OpenCode after installation so global agent, tool, and runtime defaults reload."
