#!/usr/bin/env bash
# Share re.motion with your other devices (phone, iPad) over Tailscale.
# Private to your tailnet: nothing is public on the internet. Safe to re-run.
set -euo pipefail
TS=/Applications/Tailscale.app/Contents/MacOS/Tailscale
export TERM=${TERM:-xterm}  # the app binary is only a CLI when TERM is set
state=$("$TS" status --json 2>/dev/null | python3 -c "import json,sys; print(json.load(sys.stdin).get('BackendState',''))" || true)
if [ "$state" != "Running" ]; then
  echo "Tailscale isn't signed in on this Mac (state: ${state:-unknown})."
  echo "Click the Tailscale icon in the menu bar → Log in, then run this again."
  exit 1
fi
# Port 8443 leaves the plain https address (443) free for anything else you serve.
PORT=8443
if "$TS" serve --bg --https=$PORT http://127.0.0.1:4480 2>/tmp/ts-serve.err; then
  scheme=https
else
  cat /tmp/ts-serve.err
  echo
  echo "HTTPS isn't enabled for your tailnet yet (the link above turns it on)."
  echo "Falling back to plain HTTP inside the tailnet (still encrypted by Tailscale)."
  PORT=8080
  "$TS" serve --bg --http=$PORT http://127.0.0.1:4480
  scheme=http
fi
# Port 80 as a raw TCP forward (not --http): Tailscale's web handler only answers
# its own names and 404s anything else, while the hub itself knows re.motion (split
# DNS → dns.ts) and this Mac's short tailnet name.
"$TS" serve --http=80 off >/dev/null 2>&1 || true
"$TS" serve --bg --tcp=80 tcp://127.0.0.1:4480 >/dev/null
host=$("$TS" status --json | python3 -c "import json,sys; print(json.load(sys.stdin)['Self']['DNSName'].rstrip('.'))")
echo
echo "✓ re.motion on your tailnet: ${scheme}://${host}:${PORT}/"
"$TS" serve status
