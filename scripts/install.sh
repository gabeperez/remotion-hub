#!/usr/bin/env bash
# Easy macOS installer for re.motion (remotion-hub).
# Works for any macOS username and install folder; safe to re-run.
#
# Usage:
#   bash scripts/install.sh              # install & start on http://127.0.0.1:4480
#   bash scripts/install.sh --dry-run    # show what would happen without changing anything
#   bash scripts/install.sh --with-proof # also install LanguageTool (local spelling/grammar)
#   bash scripts/install.sh --uninstall  # stop & remove background service (keeps your videos)
set -euo pipefail

DRY=0
WITH_PROOF=0
UNINSTALL=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY=1 ;;
    --with-proof) WITH_PROOF=1 ;;
    --uninstall) UNINSTALL=1 ;;
    *) echo "Unknown option: $arg"; exit 1 ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HUB_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
UID_NUM="$(id -u)"

# Keep an existing com.gabe.remotion-hub service if present; otherwise use com.remotion-hub.
if [ -f "$HOME/Library/LaunchAgents/com.gabe.remotion-hub.plist" ]; then
  LABEL="com.gabe.remotion-hub"
else
  LABEL="com.remotion-hub"
fi
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

say() { printf '\n==> %s\n' "$1"; }
run() {
  if [ "$DRY" -eq 1 ]; then
    printf '[dry-run] %s\n' "$*"
  else
    "$@"
  fi
}

if [ "$UNINSTALL" -eq 1 ]; then
  say "Stopping re.motion background service ($LABEL)"
  run launchctl bootout "gui/$UID_NUM/$LABEL" 2>/dev/null || true
  run rm -f "$PLIST"
  echo "Done. Your Remotion video folders and files were not touched."
  exit 0
fi

if [ "$(uname -s)" != "Darwin" ]; then
  echo "re.motion currently targets macOS (uses launchd, Finder, and sips)."
  echo "You can still run the server directly with: bun run \"$HUB_DIR/server.ts\""
  exit 1
fi

export PATH="$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

say "1/5 Checking required tools (Homebrew, Bun, Node.js, ffmpeg)"
if ! command -v brew >/dev/null 2>&1; then
  echo "Homebrew is not installed. Installing Homebrew (may ask for your Mac password)..."
  run /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
  [ -x /opt/homebrew/bin/brew ] && eval "$(/opt/homebrew/bin/brew shellenv)"
  [ -x /usr/local/bin/brew ] && eval "$(/usr/local/bin/brew shellenv)"
else
  echo "  ok: Homebrew ($(command -v brew))"
fi

if ! command -v bun >/dev/null 2>&1; then
  echo "Installing Bun..."
  run bash -c "curl -fsSL https://bun.sh/install | bash"
  export PATH="$HOME/.bun/bin:$PATH"
else
  echo "  ok: Bun ($(bun --version))"
fi

if ! command -v node >/dev/null 2>&1; then
  echo "Installing Node.js via Homebrew..."
  run brew install node
else
  echo "  ok: Node.js ($(node -v))"
fi

if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "Installing ffmpeg via Homebrew..."
  run brew install ffmpeg
else
  echo "  ok: ffmpeg"
fi

if [ "$WITH_PROOF" -eq 1 ]; then
  if ! command -v languagetool-server >/dev/null 2>&1; then
    echo "Installing LanguageTool for local proofreading..."
    run brew install languagetool
  else
    echo "  ok: LanguageTool"
  fi
fi

say "2/5 Installing re.motion dependencies in $HUB_DIR"
run mkdir -p "$HUB_DIR/.data" "$HOME/code"
if [ "$DRY" -eq 1 ]; then
  printf '[dry-run] (cd "%s" && bun install)\n' "$HUB_DIR"
else
  (cd "$HUB_DIR" && bun install)
fi

say "3/5 Finding your Remotion projects"
if [ "$DRY" -eq 1 ]; then
  echo "[dry-run] ask where your projects are (or search your home folder) and save it in $HUB_DIR/projects.json"
else
  # Where are the user's Remotion projects? re.motion lists every Remotion project
  # directly inside a watched folder, so we need the folders that CONTAIN projects.
  # Sources, in order: REMOTION_PROJECTS (colon-separated), an answer typed at the
  # prompt, or a search of the home folder when nobody is at the keyboard.
  FOUND=""
  NL=$'\n'
  add_path() { FOUND="${FOUND}${FOUND:+$NL}$1"; }
  is_remotion() { [ -f "$1/package.json" ] && grep -q '"remotion"[[:space:]]*:' "$1/package.json" 2>/dev/null; }
  search_home() {
    echo "  searching your home folder for Remotion projects (reads package.json files only)..." >&2
    find "$HOME" -maxdepth 4 \( -name node_modules -o -name Library -o -name '.?*' -o -name Pictures -o -name Music -o -name Applications \) -prune \
      -o -name package.json -type f -print 2>/dev/null | while IFS= read -r f; do
        case "$f" in "$HUB_DIR"/*) continue ;; esac
        grep -q '"remotion"[[:space:]]*:' "$f" 2>/dev/null && dirname "$f"
      done
  }

  ANSWER="${REMOTION_PROJECTS:-}"
  if [ -z "$ANSWER" ] && [ ! -f "$HUB_DIR/projects.json" ] && { exec 3</dev/tty; } 2>/dev/null; then
    echo ""
    echo "Where do you keep your Remotion projects?"
    echo "Drag that folder into this window and press Return, or just press Return to search for them."
    printf "> "
    IFS= read -r -t 120 ANSWER <&3 || ANSWER=""
    exec 3<&-
    # Finder drags paste "My\ Folder " or quoted paths: unescape and trim.
    ANSWER="$(printf '%s' "$ANSWER" | sed -e 's/\\ / /g' -e "s/^[\"']//" -e "s/[\"'][[:space:]]*$//" -e 's/[[:space:]]*$//')"
  fi

  PROJECT_DIRS=""
  if [ -n "$ANSWER" ]; then
    IFS=':' read -r -a PARTS <<<"$ANSWER"
    for d in "${PARTS[@]}"; do
      d="${d/#\~/$HOME}"
      [ -d "$d" ] || { echo "  skipped (not a folder): $d"; continue; }
      if is_remotion "$d"; then
        PROJECT_DIRS="${PROJECT_DIRS}${PROJECT_DIRS:+$NL}$d"
      else
        add_path "$(cd "$d" && pwd)"
      fi
    done
  elif [ ! -f "$HUB_DIR/projects.json" ]; then
    PROJECT_DIRS="$(search_home)"
  fi
  # A single project folder is listed as-is; its parent is also watched so new
  # projects next to it show up too.
  while IFS= read -r d; do
    [ -n "$d" ] && add_path "$(dirname "$d")"
  done <<<"$PROJECT_DIRS"

  # + New creates projects in ~/code, so that folder is always watched.
  add_path "$HOME/code"

  # Merge into projects.json (create it on first install; never remove anything).
  printf '%s\n' "$FOUND" | sort -u | bun -e '
    const fs = require("fs");
    const file = process.argv[1], home = process.env.HOME;
    const tilde = (p) => (p === home ? "~" : p.startsWith(home + "/") ? "~" + p.slice(home.length) : p);
    let cfg = { roots: [], extraPaths: [], projects: {} };
    try { cfg = { ...cfg, ...JSON.parse(fs.readFileSync(file, "utf8")) }; } catch {}
    const add = fs.readFileSync(0, "utf8").split("\n").filter(Boolean).map(tilde);
    const before = new Set(cfg.roots);
    cfg.roots = [...new Set([...cfg.roots, ...add])];
    fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n");
    for (const r of cfg.roots) console.log("  watching " + r + (before.has(r) ? "" : " (new)"));
  ' "$HUB_DIR/projects.json"

fi

say "4/5 Setting up background service ($LABEL)"
BUN_BIN="$(command -v bun || echo "$HOME/.bun/bin/bun")"
run mkdir -p "$HOME/Library/LaunchAgents"
if [ "$DRY" -eq 1 ]; then
  echo "[dry-run] write $PLIST using bun=$BUN_BIN dir=$HUB_DIR"
else
  cat > "$PLIST" <<XML
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${LABEL}</string>
    <key>ProgramArguments</key>
    <array>
        <string>${BUN_BIN}</string>
        <string>run</string>
        <string>${HUB_DIR}/server.ts</string>
    </array>
    <key>WorkingDirectory</key>
    <string>${HUB_DIR}</string>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>AbandonProcessGroup</key>
    <true/>
    <key>StandardOutPath</key>
    <string>${HUB_DIR}/.data/hub.log</string>
    <key>StandardErrorPath</key>
    <string>${HUB_DIR}/.data/hub.log</string>
</dict>
</plist>
XML
  launchctl bootout "gui/$UID_NUM/$LABEL" 2>/dev/null || true
  launchctl bootstrap "gui/$UID_NUM" "$PLIST"
  launchctl kickstart -k "gui/$UID_NUM/$LABEL"
fi

say "5/5 Verifying re.motion is live"
if [ "$DRY" -eq 0 ]; then
  ok=0
  for _ in $(seq 1 20); do
    if curl -fsS http://127.0.0.1:4480/api/projects >/dev/null 2>&1; then
      ok=1
      break
    fi
    sleep 0.5
  done
  if [ "$ok" -eq 1 ]; then
    echo "  re.motion is running at http://127.0.0.1:4480"
    open "http://127.0.0.1:4480" 2>/dev/null || true
  else
    echo "  re.motion started, but did not respond within 10s. Check $HUB_DIR/.data/hub.log"
    exit 1
  fi
else
  echo "[dry-run] complete. No files were changed."
fi

cat <<EOF

All set!
  Open in your browser: http://127.0.0.1:4480
  Optional extras:
    - Pretty http://re.motion/ URL: brew install caddy && sudo bash "$HUB_DIR/scripts/setup-domain.sh"
    - Local spell/grammar check:     brew install languagetool
    - Use from your phone:           install Tailscale, sign in, then run: bash "$HUB_DIR/scripts/setup-tailscale.sh"
EOF
