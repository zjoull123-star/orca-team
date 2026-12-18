#!/usr/bin/env bash
set -euo pipefail
suite=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
export PATH="$suite/state/bin:$suite/state/cargo/bin:/usr/bin:/bin"
export XDG_CACHE_HOME="$suite/state/cache" XDG_CONFIG_HOME="$suite/state/config" XDG_DATA_HOME="$suite/state/data"
export CARGO_HOME="$suite/state/cargo" RUSTUP_HOME="$suite/state/rustup" PNPM_HOME="$suite/state/pnpm-home"
export npm_config_userconfig=/dev/null npm_config_globalconfig=/dev/null npm_config_registry=https://registry.npmjs.org/
export ORCA_NODE_RUNTIME_CACHE_DIR="$suite/state/node-runtime-cache"
export CI=true LC_ALL=C.UTF-8 TZ=UTC
export ORCA_PNPM_GLOBAL_VIRTUAL_STORE=0 PYTHONDONTWRITEBYTECODE=1
export CARGO_TERM_COLOR=never
