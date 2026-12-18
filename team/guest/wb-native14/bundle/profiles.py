from pathlib import Path
import json,hashlib
raw=Path('default.json').read_bytes()
assert hashlib.sha256(raw).hexdigest()=='3320527d4568265ac97a077609b1bfd4cfd0d789eeb9239b7e094b1526675406'
s=json.loads(raw)
assert s['defaultAction']=='SCMP_ACT_ERRNO'
# Nested rootless bwrap needs its own user and mount namespaces on arm64.
s['syscalls'].extend([dict(names=['clone'],action='SCMP_ACT_ALLOW',args=[dict(index=0,value=0x10020000,valueTwo=0x10020000,op='SCMP_CMP_MASKED_EQ')]),dict(names=['mount','umount2','pivot_root'],action='SCMP_ACT_ALLOW')])
s["syscalls"].append(dict(names=["unshare"],action="SCMP_ACT_ALLOW",args=[dict(index=0,value=0x10000000,op="SCMP_CMP_EQ")]))
Path('probe/team.json').write_text(json.dumps(s))
src=Path('template.go').read_text()
deny=src[src.index('  deny @{PROC}'):src.index('  # Host (privileged)')].replace('@{PROC}','/proc')
mount="""  mount options=(rw,silent,rslave) -> /,
  mount options in (bind,rbind,rw,ro,nosuid,nodev,noexec,remount,silent,strictatime,relatime),
  mount fstype=(tmpfs,proc,devpts),
  mount options=(rw,silent,rprivate) -> /oldroot/,
  pivot_root,
"""
Path('probe/team.profile').write_text('''# Moby profiles (Apache-2.0) with scoped nested sandbox mounts.
abi <abi/4.0>,
profile team-codex14 flags=(attach_disconnected,mediate_deleted) {
  network unix,
  network inet,
  network inet6,
  network netlink,
  userns,
  capability,
  file,
  umount,
  signal (receive) peer=unconfined,
  signal (receive) peer=runc,
  signal (receive) peer=dockerd,
  signal (send,receive) peer=team-codex14,
  ptrace (trace,tracedby,read,readby) peer=team-codex14,
'''+deny.replace('  deny mount,',mount)+'}\n')
