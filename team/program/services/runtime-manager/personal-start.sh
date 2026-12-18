#!/bin/bash
set -euo pipefail
umask 077
mkdir -p "$HOME" "$ORCA_USER_DATA_PATH"
cd "${ORCA_TEAM_WORKDIR:-/work}"
# Company subscriptions. Native Claude, Codex and agy talk to a loopback relay
# that forwards to the host's per-member socket; the host adds the account the
# company admin console selects. Only placeholder tokens exist in here.
node /server/bin/provider.mjs &
company=http://127.0.0.1:6790
# Outbound HTTP(S) through the host's member egress proxy (public destinations
# only, see platform/site/egress-proxy.yaml). Loopback stays direct, so the
# company relay above, the Qwen relay and the native runtime never use it.
# Members without egress have no network, so the setting is inert for them.
egress_proxy="${ORCA_TEAM_EGRESS_PROXY-http://172.30.250.1:3128}"
if [[ -n "$egress_proxy" ]]; then
  export HTTP_PROXY="$egress_proxy" HTTPS_PROXY="$egress_proxy" http_proxy="$egress_proxy" https_proxy="$egress_proxy"
  export NO_PROXY=127.0.0.1,localhost,::1 no_proxy=127.0.0.1,localhost,::1
fi
export ANTHROPIC_BASE_URL="$company/anthropic" ANTHROPIC_AUTH_TOKEN=orca-company-placeholder
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_AUTOUPDATER=1
export CLOUD_CODE_URL="$company/google" AICODE_ENDPOINT_URL="$company/aicode" AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1
agy="$HOME/.gemini/antigravity-cli"
mkdir -p "$agy"
rm -f -- "$agy/antigravity-oauth-token-unified" "$agy/antigravity-oauth-token-unified-session"
printf '%s' '{"token":{"access_token":"orca-company-placeholder","token_type":"Bearer","refresh_token":"orca-company-placeholder","expiry":"2099-01-01T00:00:00Z"},"auth_method":"consumer","unified":true,"id_token_email":"company@orca-team.invalid"}' > "$agy/antigravity-oauth-token-unified"
: > "$agy/antigravity-oauth-token-unified-session"
socket="/link/$ORCA_INSTANCE_ID.sock"
if [[ -S "$socket" && ! -L "$socket" ]]; then rm -- "$socket"; fi
node /manager/bridge.mjs &
exec orca-ide serve --bind 127.0.0.1 --port 6768 --refuse-public --no-pairing
