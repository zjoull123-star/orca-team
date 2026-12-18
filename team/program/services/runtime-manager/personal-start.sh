#!/bin/bash
set -euo pipefail
umask 077
mkdir -p "$HOME" "$ORCA_USER_DATA_PATH"
cd "${ORCA_TEAM_WORKDIR:-/work}"
socket="/link/$ORCA_INSTANCE_ID.sock"
if [[ -S "$socket" && ! -L "$socket" ]]; then rm -- "$socket"; fi
node /manager/bridge.mjs &
exec orca-ide serve --bind 127.0.0.1 --port 6768 --refuse-public --no-pairing
