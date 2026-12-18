#!/bin/bash
set -euo pipefail
umask 077
test "$(hostname -s)" = team681f-private
test "$(id -u)" = 0
test "$(id -u ubuntu)" = 1000
root=/srv/orca-team
input=/mnt/team-input
output=/mnt/team-public
approved=b37bb49cac3f7f06b414b5a7bce144b2e4bc51fb5052e50b034dbd5717f3c73d
image=sha256:ce30cd8f88074ec753440085bb0465a14867c9ffd9b1922a8e59e7c315dd40b7
pg=sha256:2108dbb856c681dee6811a0bba8d92fad8a84225f447599118e8275547fb32a3
release=d38c453d09ed142a0479c6161c12f877d4be9c1c9eed78656751f02b88fa53b3
step=inputs
trap 'printf "%s\n" "$step" > "$output/guest-bootstrap-failed"' ERR
cd "$input"
sha256sum --check --strict --status INPUTS.sha256
printf '%s  approved.json\n' "$approved" | sha256sum --check --strict --status
test ! -e "$root"
install -d -m0755 "$root" "$root/release" "$root/release/candidate" "$root/release/candidate/images"
install -d -o ubuntu -g ubuntu -m0700 "$root/state" "$root/input-tls"
install -d -m0700 "$root/docker"
install -d -m0755 /opt/team-ops /opt/team-guest/engine /usr/local/lib/team-guest
getent group docker >/dev/null || groupadd --system docker
usermod -aG docker ubuntu
systemctl mask --now ssh.service ssh.socket >/dev/null 2>&1
systemctl mask systemd-networkd-wait-online.service >/dev/null 2>&1
step=engine
tar -xzf guest-engine.tar.gz -C /opt/team-guest/engine
(cd /opt/team-guest/engine; sha256sum --check --strict --status SHA256SUMS)
for path in /opt/team-guest/engine/bin/*; do install -m0755 "$path" /usr/bin/; done
install -m0644 /opt/team-guest/engine/lib/* /usr/local/lib/team-guest/
printf '/usr/local/lib/team-guest\n' > /etc/ld.so.conf.d/team-guest.conf
ldconfig
cat > /etc/team-dockerd.json <<'JSON'
{}
JSON
cat > /etc/systemd/system/team-docker.service <<'UNIT'
[Unit]
Description=Orca Team independent guest Docker
After=local-fs.target
[Service]
Type=notify
ExecStart=/usr/bin/dockerd --config-file /etc/team-dockerd.json --host unix:///var/run/docker.sock --data-root /srv/orca-team/docker --exec-root /run/team-docker --pidfile /run/team-dockerd.pid --bridge=none --iptables=false --ip6tables=false --ip-forward=false --ip-masq=false --userland-proxy=false --group=docker --init-path=/usr/bin/docker-init --storage-driver=overlay2
TimeoutStopSec=90
[Install]
WantedBy=multi-user.target
UNIT
cat > /opt/team-ops/guest-link <<'SCRIPT'
#!/bin/bash
set -euo pipefail
iface=
for mac in /sys/class/net/*/address; do
    [[ $(cat "$mac") == 52:54:00:4f:52:43 ]] || continue
    test -z "$iface"
    iface=$(basename "$(dirname "$mac")")
done
test -n "$iface"
test "$(find /sys/class/net -mindepth 1 -maxdepth 1 -printf '%f\n' | wc -l)" = 2
printf '1\n' > "/proc/sys/net/ipv6/conf/$iface/disable_ipv6"
ip address add 10.0.2.15/24 dev "$iface"
ip link set dev "$iface" up
test -z "$(ip route show default)"
test -z "$(ip -6 route show default)"
SCRIPT
chmod 0755 /opt/team-ops/guest-link
cat > /etc/systemd/system/team-link.service <<'UNIT'
[Unit]
Description=Orca Team loopback forwarding guest endpoint
[Service]
Type=oneshot
ExecStart=/opt/team-ops/guest-link
RemainAfterExit=yes
[Install]
WantedBy=multi-user.target
UNIT
for path in control.py portal.py relay.py; do install -m0644 "$path" /opt/team-ops/; done
cat > /etc/systemd/system/team-control.service <<'UNIT'
[Unit]
Description=Orca Team private first-install control
After=team-docker.service team-link.service
Requires=team-docker.service team-link.service
[Service]
ExecStart=/usr/bin/python3 -EsB /opt/team-ops/control.py
LimitCORE=0
Restart=on-failure
RestartSec=2
[Install]
WantedBy=multi-user.target
UNIT
cat > /etc/systemd/system/team-portal.service <<'UNIT'
[Unit]
Description=Orca Team managed first-use portal
After=team-docker.service team-link.service
Requires=team-docker.service team-link.service
[Service]
User=ubuntu
Group=ubuntu
SupplementaryGroups=docker
RuntimeDirectory=orca-team-portal
RuntimeDirectoryMode=0755
UMask=0077
LimitCORE=0
ExecStart=/usr/bin/python3 -EsB /opt/team-ops/portal.py
KillMode=mixed
TimeoutStopSec=120
UNIT
systemctl daemon-reload
systemctl enable --now team-docker.service team-link.service
step=image-load
dock() { /usr/bin/docker --host unix:///var/run/docker.sock "$@"; }
test -z "$(dock image ls -aq)"
test -z "$(dock ps -aq)"
test -z "$(dock volume ls -q)"
dock image load --input "$input/images.tar.gz" >/dev/null
for ref in "$image" "$pg"; do
    test "$(dock image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}}' "$ref")" = "$ref linux/arm64"
done
step=program
ctr=$(dock create --pull=never --network=none --read-only "$image" /bin/false)
dock cp "$ctr:/release" "$root/release/candidate/program"
dock rm "$ctr" >/dev/null
printf '%s  %s\n' "$release" "$root/release/candidate/program/SHA256.json" | sha256sum --check --strict --status
chown -R ubuntu:ubuntu "$root/release/candidate/program"
chmod 0755 "$root/release/candidate/program"
install -m0755 team-release "$root/release/"
install -m0644 approved.json "$root/release/"
install -m0644 images.json "$root/release/candidate/images/"
step=tls
tls="$root/input-tls"
openssl req -x509 -nodes -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -days 365 \
    -subj '/CN=portal.team.test' -addext 'subjectAltName=DNS:portal.team.test,DNS:*.team.test' \
    -keyout "$tls/key.pem" -out "$tls/certificate.pem" >/dev/null 2>&1
chown ubuntu:ubuntu "$tls/"{key,certificate}.pem
chmod 0600 "$tls/"{key,certificate}.pem
install -m0600 "$tls/certificate.pem" "$output/portal-public.pem"
step=control
test -z "$(dock ps -aq)"
test -z "$(dock volume ls -q)"
systemctl enable --now team-control.service
printf 'prepared\n' > "$output/guest-bootstrap-ready"
