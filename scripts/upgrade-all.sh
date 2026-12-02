#!/bin/sh
# Upgrade Remotion in every project now, the same way the hub does it hourly
# (upgrade.ts): the newest release that passes re.motion's compatibility check.
# Projects with an open Studio are upgraded once it's idle or on next open.
#   sh ~/code/remotion-hub/scripts/upgrade-all.sh   then   curl -s 127.0.0.1:4480/api/upgrade
curl -s -X POST -H 'x-hub: 1' http://127.0.0.1:4480/api/upgrade
