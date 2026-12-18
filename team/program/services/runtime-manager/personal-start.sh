#!/bin/bash
set -euo pipefail
umask 077
mkdir -p "$HOME" "$ORCA_USER_DATA_PATH"
cd "${ORCA_TEAM_WORKDIR:-/work}"
# Opt-in company credentials, maintained by the controller from the operator's
# --company-env directory. Plain KEY=VALUE lines from a fixed allow list; never sourced.
company="$HOME/.config/orca-team/company.env"
if [[ -f "$company" && ! -L "$company" ]]; then
  while IFS='=' read -r key value; do
    case "$key" in
      CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY|OPENAI_API_KEY|CODEX_API_KEY|GEMINI_API_KEY) export "$key=$value" ;;
    esac
  done < "$company"
fi
socket="/link/$ORCA_INSTANCE_ID.sock"
if [[ -S "$socket" && ! -L "$socket" ]]; then rm -- "$socket"; fi
node /manager/bridge.mjs &
exec orca-ide serve --bind 127.0.0.1 --port 6768 --refuse-public --no-pairing
