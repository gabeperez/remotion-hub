#!/usr/bin/env bash
# One-time: point http://re.motion at the hub (127.0.0.1:4480) through Caddy on
# port 80 (adds a site to Homebrew's Caddyfile, keeping any sites already there).
# Safe to re-run.
# Usage: sudo bash ~/code/remotion-hub/scripts/setup-domain.sh
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "Run with sudo."; exit 1; }

HOSTS=/etc/hosts
# Homebrew lives in /opt/homebrew on Apple Silicon and /usr/local on Intel Macs.
if [ -x /opt/homebrew/bin/caddy ]; then BREW=/opt/homebrew
elif [ -x /usr/local/bin/caddy ]; then BREW=/usr/local
else echo "Caddy isn't installed. Run: brew install caddy && brew services start caddy"; exit 1
fi
CADDYFILE="$BREW/etc/Caddyfile"

if ! grep -qE '^\s*127\.0\.0\.1\s+re\.motion(\s|$)' "$HOSTS"; then
  cp "$HOSTS" "$HOSTS.bak-remotion-hub"
  echo "127.0.0.1 re.motion" >> "$HOSTS"
  echo "✓ added re.motion to $HOSTS (backup: $HOSTS.bak-remotion-hub)"
else
  echo "· $HOSTS already has re.motion"
fi

mkdir -p "$(dirname "$CADDYFILE")"
touch "$CADDYFILE"
if ! grep -q 'http://re.motion' "$CADDYFILE"; then
  cp "$CADDYFILE" "$CADDYFILE.bak-remotion-hub"
  printf '\nhttp://re.motion {\n    reverse_proxy 127.0.0.1:4480\n}\n' >> "$CADDYFILE"
  echo "✓ added re.motion to $CADDYFILE (backup: $CADDYFILE.bak-remotion-hub)"
else
  echo "· $CADDYFILE already has re.motion"
fi

"$BREW/bin/caddy" validate --config "$CADDYFILE" --adapter caddyfile >/dev/null
"$BREW/bin/caddy" reload --config "$CADDYFILE" --adapter caddyfile
dscacheutil -flushcache; killall -HUP mDNSResponder 2>/dev/null || true
echo "✓ Caddy reloaded. Open http://re.motion/"
