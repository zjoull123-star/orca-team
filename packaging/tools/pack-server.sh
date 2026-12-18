#!/usr/bin/env bash
set -euo pipefail
suite=$(realpath -- "$1")
source "$suite/tools/build-env.sh"
cd "$suite/replayed/orca"
test -f out/orcad-template/orcad-template.json
test ! -e out/team-server
umask 022
# Source checkout permissions vary with the build user's umask. The distributable
# payload must also be readable inside a root-owned image by the runtime user.
chmod 644 LICENSE
find out/orcad-template -type d -exec chmod 755 {} +
find out/orcad-template -type f -perm /111 -exec chmod 755 {} +
find out/orcad-template -type f ! -perm /111 -exec chmod 644 {} +
SOURCE_DATE_EPOCH="$(cat "$suite/inputs/SOURCE-DATE-EPOCH.txt")" \
  node config/scripts/orcad-distribution/server-artifact/pack-orcad-server-artifact.mjs \
  --template out/orcad-template --target linux-arm64-glibc --expected-runtime node --out-dir out/team-server
