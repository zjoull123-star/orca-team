#!/usr/bin/env bash
# Inputs are already obtained over an authorized channel. This never installs a host package.
set -euo pipefail
umask 077
here=$(cd -- "$(dirname -- "$0")" && pwd -P)
pins="$here/pins"
test "$(hostname -s)" = @HOST@
root=$(realpath -- "$1")
os_files=$(realpath -- "$2")
debs=$(realpath -- "$3")
engine=$(realpath -- "$4")
extra_library=$(realpath -- "$5")
[[ "$root" == @ROOT@/vm ]]
[[ -O $root && -z $(find "$root" -mindepth 1 -maxdepth 1 -print -quit) && $(id -u) -ne 0 ]]
(
    cd "$os_files"
    gpgv --keyring /usr/share/keyrings/ubuntu-cloudimage-keyring.gpg SHA256SUMS.gpg SHA256SUMS
    grep -Fx -f "$pins/ubuntu-arm64.sha256" SHA256SUMS > /dev/null
    sha256sum -c "$pins/ubuntu-arm64.sha256"
)
(cd "$debs"; sha256sum -c "$pins/qemu-debs.sha256")
(cd "$engine"; sha256sum -c "$pins/guest-engine-revised-files.sha256")
read -r expected _ < "$pins/remote-qemu-extra.sha256"
test "$expected" = "$(sha256sum "$extra_library" | cut -d' ' -f1)"
mkdir -m700 "$root/qemu" "$root/in" "$root/out"
cp --reflink=auto "$os_files/ubuntu-24.04-minimal-cloudimg-arm64.img" "$root/"
while read -r _ package; do dpkg-deb -x "$debs/$package" "$root/qemu"; done < "$pins/qemu-debs.sha256"
install -m0644 "$extra_library" "$root/qemu/usr/lib/aarch64-linux-gnu/libslirp.so.0"
cp "$pins/guest-engine-revised-files.sha256" "$root/in/SHA256SUMS"
mapfile -t files < <(cut -c67- "$pins/guest-engine-revised-files.sha256")
tar -C "$engine" -cf - "${files[@]}" -C "$root/in" SHA256SUMS | gzip > "$root/in/guest-engine.tar.gz"
PathForGuestManifest="$root/in/SHA256SUMS" python3 -B - <<'PY'
from pathlib import Path
from os import environ
Path(environ["PathForGuestManifest"]).unlink()
PY
env LD_LIBRARY_PATH="$root/qemu/usr/lib/aarch64-linux-gnu" "$root/qemu/usr/bin/qemu-system-aarch64" --version
