"""Read-only verification of dedicated, fixed-size ext4 workbench volumes."""
from contextlib import ExitStack, contextmanager
from dataclasses import dataclass
import json
from hashlib import sha256
import os
from pathlib import Path
import re
import stat

MIB = 1024 * 1024
FORMAT = "orca-team-workbench-storage-v1"
MODE = "fixed-ext4-loop"


class StorageError(ValueError):
    """A fixed, operator-facing reason. Never contains host paths or volume IDs."""


def need(condition, reason):
    if not condition:
        raise StorageError(reason)


def binding_key(row):
    parts = [row[k] for k in ("org", "space", "actor")]
    if row.get("private_generation") is True:
        parts.append(row["generation"])
    return sha256(":".join(parts).encode()).hexdigest()


def check_image(info, size):
    need(stat.S_ISREG(info.st_mode) and owned(info) and
         stat.S_IMODE(info.st_mode)==0o600 and info.st_nlink==1,
         "storage-image-owner-mode-or-links-mismatch")
    need(info.st_size==size,"storage-image-length-mismatch")
    need(info.st_blocks*512>=size,"storage-image-reservation-unconfirmed")


def owned(info):
    return (info.st_uid,info.st_gid)==(os.getuid(),os.getgid())


def private_directory(info):
    need(stat.S_ISDIR(info.st_mode) and owned(info) and stat.S_IMODE(info.st_mode)==0o700,
         "storage-directory-owner-group-or-mode-mismatch")


def mount_id(fd):
    entry=Path(f"/proc/self/fdinfo/{fd}").read_text()
    match=re.search(r"^mnt_id:\s*(\d+)$",entry,re.M)
    need(match is not None,"storage-mount-identity-unavailable")
    return int(match[1])


@contextmanager
def open_storage(path, *, root_fd=None, is_directory=False, require_private=True):
    """Open each path segment without following links. Cold paths stay on the opened mount."""
    path=Path(path)
    flags=os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    need(not (".." in path.parts) and path.is_absolute()==(root_fd is None),"noncanonical-storage-path")
    parts=path.parts[1:] if root_fd is None else path.parts
    need(parts,"noncanonical-storage-path")
    with ExitStack() as stack:
        parent=os.open("/",flags | os.O_DIRECTORY) if root_fd is None else os.dup(root_fd)
        stack.callback(os.close,parent)
        cold_mount=mount_id(parent) if root_fd is not None else None
        for index,part in enumerate(parts):
            directory=is_directory or index<len(parts)-1
            try:
                fd=os.open(part,flags | (os.O_DIRECTORY if directory else 0),dir_fd=parent)
            except OSError as error:
                raise StorageError("storage-path-not-openable") from error
            stack.callback(os.close,fd)
            if cold_mount is not None:
                need(mount_id(fd)==cold_mount,"nested-managed-storage-mount")
                if directory and require_private:
                    private_directory(os.fstat(fd))
            parent=fd
        yield parent


def read_private_json(fd, *, expected=None):
    info=os.fstat(fd)
    need(stat.S_ISREG(info.st_mode) and owned(info) and stat.S_IMODE(info.st_mode)==0o600
         and info.st_nlink==1 and info.st_size<=4096,"invalid-private-storage-config")
    with os.fdopen(os.dup(fd),"rb") as stream:
        try:
            raw = stream.read(4097)
            need(len(raw) == info.st_size, "private-storage-record-size-changed")
            if expected is not None:
                need(sha256(raw).hexdigest() == expected, "managed-storage-original-record-differs")
            return json.loads(raw)
        except (UnicodeError,json.JSONDecodeError) as error:
            raise StorageError("invalid-private-storage-config") from error


def private_json(path):
    with open_storage(path) as fd:
        return read_private_json(fd)


@dataclass(frozen=True)
class Policy:
    mount_root: Path
    work_bytes: int
    state_bytes: int

    def contract(self):
        return {"format": FORMAT, "mode": MODE, "workBytes": self.work_bytes, "stateBytes": self.state_bytes}


def clean_path(path):
    return path.is_absolute() and path == path.resolve() and not re.search(r"[\s,:\\]", str(path))


def load_policy(filename, native):
    anchor = native / "control/workbench-storage.json"
    if filename is None:
        need(not os.path.lexists(anchor), "managed-storage-config-required")
        return None
    try:
        row = private_json(filename)
        need(isinstance(row, dict) and set(row) == {"format", "mountRoot", "workMiB", "stateMiB"}
             and row["format"] == FORMAT and isinstance(row["mountRoot"], str)
             and all(type(row[field]) is int and 16 <= row[field] <= 1048576 for field in ("workMiB","stateMiB")),
             "invalid-storage-config")
        root = Path(row["mountRoot"])
        installed = native.parents[3]
        need(clean_path(root) and installed not in (root,*root.parents) and root not in installed.parents,
             "storage-mount-root-must-be-external")
        with open_storage(root,is_directory=True) as fd:
            private_directory(os.fstat(fd))
        policy = Policy(root, row["workMiB"] * MIB, row["stateMiB"] * MIB)
        if os.path.lexists(anchor):
            need(private_json(anchor) == policy.contract(), "managed-storage-policy-changed")
        workbench_root=native/"volumes"
        if workbench_root.exists():
            for owner in workbench_root.iterdir():
                need(not owner.is_symlink() and owner.is_dir() and not os.path.lexists(owner/"work"),
                     "existing-unmanaged-volume-requires-independent-migration")
                state=owner/"state"
                if os.path.lexists(state):
                    need(not state.is_symlink() and state.is_dir() and all(
                        child.is_file() and not child.is_symlink() and child.suffix==".ext4"
                        for child in state.iterdir()), "existing-unmanaged-volume-requires-independent-migration")
        return policy
    except StorageError:
        raise
    except (OSError, ValueError, TypeError) as error:
        raise StorageError("storage-config-or-root-unavailable") from error


def unescape(value):
    return re.sub(r"\\([0-7]{3})", lambda match: chr(int(match[1],8)), value)


def mounts():
    for line in Path("/proc/self/mountinfo").read_text().splitlines():
        first,last=line.split(" - ",1)
        mount_id,_,dev,root,target,options,*_=first.split()
        fs,_,super_options=last.split()
        yield (int(mount_id),dev,unescape(root),Path(unescape(target)),set(options.split(",")),fs,
               set(super_options.split(",")))


@dataclass(frozen=True)
class Volume:
    image: Path
    target: Path
    size: int

    def read(self):
        """Bind to the fd's real mount, its backing file and kernel capacity."""
        need(clean_path(self.image) and clean_path(self.target), "noncanonical-storage-path")
        try:
            with ExitStack() as stack:
                image_fd=stack.enter_context(open_storage(self.image))
                check_image(os.fstat(image_fd),self.size)
                fd=stack.enter_context(open_storage(self.target,is_directory=True))
                target=os.fstat(fd)
                private_directory(target)
                dev=f"{os.major(target.st_dev)}:{os.minor(target.st_dev)}"
                mid=mount_id(fd)
                table=list(mounts())
                matches=[row for row in table if row[1]==dev]
                need(len(matches)==1 and matches[0][:4]==(mid,dev,"/",self.target),
                     "storage-volume-not-an-exclusive-mount")
                need(not any(row[3].is_relative_to(self.target) and row[3]!=self.target for row in table),
                     "storage-volume-has-nested-mount")
                _,_,_,_,flags,fs,superflags=matches[0]
                need(fs=="ext4" and {"rw","nosuid","nodev"}<=flags and "rw" in superflags
                     and dev.startswith("7:"), "storage-mount-not-restricted-ext4-loop")
                block=Path("/sys/dev/block")/dev
                loop=block/"loop"
                need(unescape((loop/"backing_file").read_text().rstrip("\n"))==str(self.image) and
                     (loop/"offset").read_text().strip()=="0" and (loop/"sizelimit").read_text().strip()=="0"
                     and int((block/"size").read_text())*512==self.size,
                     "storage-loop-backing-or-size-mismatch")
                capacity=os.fstatvfs(fd)
                allocated=capacity.f_blocks*capacity.f_frsize
                need(0<allocated<=self.size and capacity.f_fsid and target.st_ino==2,
                     "storage-capacity-or-root-mismatch")
                return {"configuredBytes":self.size,"filesystemBytes":allocated,"filesystemId":capacity.f_fsid}
        except StorageError:
            raise
        except (OSError,ValueError,TypeError,IndexError) as error:
            raise StorageError("storage-image-or-mount-unavailable") from error


def volumes(policy,native,key,generation):
    owner=native/"volumes"/key
    base=policy.mount_root/key
    return (Volume(owner/"work.ext4",base/"work",policy.work_bytes),
            Volume(owner/"state"/(generation+".ext4"),base/"state"/generation,policy.state_bytes))


NATIVE="workspace/state/native"
ANCHOR=f"{NATIVE}/control/workbench-storage.json"
VOLUMES=f"{NATIVE}/volumes"
SCOPE=r"[0-9a-f]{64}"
GENERATION=r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"


def state_receipt(name):
    return re.fullmatch(rf"{NATIVE}/registry/{GENERATION}/state-storage\.json",name) is not None


def cold_layout(files):
    """Classify reserved storage entries from the approved metadata before reading bytes."""
    entries={name:entry for name,entry in files.items() if name==VOLUMES or name.startswith(VOLUMES+"/")}
    receipts={name:entry for name,entry in files.items() if state_receipt(name)}
    if ANCHOR not in files:
        need(not receipts,"managed-storage-policy-missing")
        for name in entries:
            relative=name.removeprefix(VOLUMES+"/")
            # User data below an old work/state directory is not a storage slot.
            if re.match(rf"{SCOPE}/(?:work/|state/{GENERATION}/)",relative):
                continue
            need(not name.endswith((".ext4","/work-storage.json")),"managed-storage-policy-missing")
            need(name==VOLUMES or re.fullmatch(
                rf"{SCOPE}(?:/project-source|/work(?:/.*)?|/state(?:/{GENERATION}(?:/.*)?)?)?",relative),
                "unknown-workbench-storage-entry")
        return None
    need(files[ANCHOR][:2]==["f",0o600],"invalid-managed-storage-receipt")
    roles={}
    for name,entry in receipts.items():
        need(entry[:2]==["f",0o600],"invalid-managed-storage-receipt")
        roles[name]="receipt"
    for name,entry in entries.items():
        relative=name.removeprefix(VOLUMES+"/")
        if name==VOLUMES or re.fullmatch(rf"{SCOPE}(?:/state)?",relative):
            need(entry==["d",0o700],"invalid-managed-storage-directory")
            roles[name]="directory"
        elif re.fullmatch(rf"{SCOPE}/(?:project-source|work-storage\.json)",relative):
            need(entry[:2]==["f",0o600],"invalid-managed-storage-receipt")
            roles[name]="receipt"
        else:
            work=re.fullmatch(rf"{SCOPE}/work\.ext4",relative)
            state=re.fullmatch(rf"{SCOPE}/state/{GENERATION}\.ext4",relative)
            need(work or state,"unknown-managed-storage-entry")
            need(entry[:2]==["f",0o600],"invalid-managed-storage-image")
            roles[name]="workBytes" if work else "stateBytes"
    return roles


def managed_cold_path(name):
    return name==ANCHOR or name.startswith(VOLUMES+"/") or state_receipt(name)


def check_receipt(info):
    need(stat.S_ISREG(info.st_mode) and owned(info) and stat.S_IMODE(info.st_mode)==0o600
         and info.st_nlink==1,"invalid-managed-storage-receipt")


def cold_check(root_fd, files):
    roles=cold_layout(files)
    if roles is None:
        return {}
    with open_storage(ANCHOR,root_fd=root_fd) as fd:
        policy=read_private_json(fd)
    need(isinstance(policy,dict) and set(policy)=={"format","mode","workBytes","stateBytes"}
         and policy["format"]==FORMAT and policy["mode"]==MODE
         and all(type(policy[key]) is int and 16*MIB<=policy[key]<=1048576*MIB and policy[key]%MIB==0
                 for key in ("workBytes","stateBytes")), "invalid-managed-storage-receipt")
    sizes={}
    for name,role in roles.items():
        with open_storage(name,root_fd=root_fd,is_directory=role=="directory") as fd:
            info=os.fstat(fd)
            if role=="receipt":
                check_receipt(info)
            elif role!="directory":
                sizes[name]=policy[role]
                need(files[name][2]==sizes[name],"storage-image-length-mismatch")
                check_image(info,sizes[name])
    return sizes


def cold_ready(volume, files):
    """Verify the cold layout and refuse any active loop under this volume."""
    with open_storage(volume,is_directory=True) as root_fd:
        sizes=cold_check(root_fd,files)
    if sizes:
        require_detached(volume)


def require_detached(volume):
    try:
        for device in Path("/sys/block").iterdir():
            if not re.fullmatch(r"loop[0-9]+",device.name):
                continue
            try:
                backing=(device/"loop/backing_file").read_text().rstrip("\n")
            except FileNotFoundError:
                continue
            need(not Path(unescape(backing)).is_relative_to(volume),"detach-workbench-storage-before-seal")
    except OSError as error:
        raise StorageError("managed-storage-detachment-unconfirmed") from error


def sealed_storage_record(root_fd, files, name):
    need(name in files and files[name][:2] == ["f",0o600], "managed-storage-original-record-unbound")
    expected = files[name][3]
    need(isinstance(expected,str) and re.fullmatch(SCOPE,expected), "managed-storage-original-record-unbound")
    try:
        with open_storage(name,root_fd=root_fd) as fd:
            return read_private_json(fd,expected=expected)
    except StorageError as error:
        if isinstance(error.__cause__,FileNotFoundError):
            raise StorageError("managed-storage-original-record-missing") from None
        raise


def restored_storage_layout(root_fd, files):
    """Derive expected mounts and original enrollment from a pinned sealed index."""
    roles = cold_layout(files)
    if roles is None:
        return []
    sealed_storage_record(root_fd,files,ANCHOR)
    receipts = {name for name in roles if state_receipt(name) or name.endswith("/work-storage.json")}
    original = {name:sealed_storage_record(root_fd,files,name) for name in sorted(receipts)}
    sizes = cold_check(root_fd,files)
    layout = []
    matched = set()
    ids = set()
    for name,size in sizes.items():
        owner, *parts = name.removeprefix(VOLUMES+"/").split("/")
        if parts == ["work.ext4"]:
            relative_mount = Path(owner)/"work"
            receipt = f"{VOLUMES}/{owner}/work-storage.json"
        else:
            generation = Path(parts[-1]).stem
            record = f"{NATIVE}/registry/{generation}"
            binding = sealed_storage_record(root_fd,files,record+"/binding")
            key = binding_key(binding)
            need(binding["generation"]==generation and key==owner,"storage-generation-mismatch")
            relative_mount = Path(owner)/"state"/generation
            receipt = record+"/state-storage.json"
            if receipt in original:
                need(f"{VOLUMES}/{owner}/work-storage.json" in original,
                     "managed-storage-original-receipt-pair-incomplete")
        enrolled = original.get(receipt)
        if receipt in original:
            need(receipt not in matched and isinstance(enrolled,dict)
                 and set(enrolled) == {"configuredBytes","filesystemBytes","filesystemId"}
                 and type(enrolled["configuredBytes"]) is int and enrolled["configuredBytes"]==size
                 and type(enrolled["filesystemBytes"]) is int and 0<enrolled["filesystemBytes"]<=size
                 and type(enrolled["filesystemId"]) is int and enrolled["filesystemId"]!=0,
                 "invalid-managed-storage-receipt")
            need(enrolled["filesystemId"] not in ids,"work-and-state-storage-must-be-distinct")
            ids.add(enrolled["filesystemId"])
            matched.add(receipt)
        layout.append((name,size,relative_mount,receipt,enrolled))
    need(matched==receipts,"managed-storage-original-receipt-without-image")
    return layout


def verify_restored_mounts(installed, files):
    """Verify the sealed images and records before opening an offline recovery."""
    if ANCHOR not in files:
        return
    root = installed/"volumes"
    with open_storage(root,is_directory=True) as volume_fd:
        layout = restored_storage_layout(volume_fd,files)
        policy = load_policy(installed/"config/workbench-storage.json",root/NATIVE)
        observed_ids = set()
        for name,size,relative_mount,receipt,enrolled in layout:
            observed = Volume(root/name,policy.mount_root/relative_mount,size).read()
            need(observed["filesystemId"] not in observed_ids,"work-and-state-storage-must-be-distinct")
            observed_ids.add(observed["filesystemId"])
            if enrolled is not None:
                need(enrolled==observed,"managed-storage-identity-changed")
            elif os.path.lexists(root/receipt):
                with open_storage(receipt,root_fd=volume_fd) as fd:
                    need(read_private_json(fd)==observed,"managed-storage-identity-changed")


def status(installed,generation,*,plan=False):
    import hashlib
    import uuid
    need(str(uuid.UUID(generation))==generation and clean_path(installed), "invalid-storage-inspection-target")
    native=installed/"volumes/workspace/state/native"
    config=installed/"config/workbench-storage.json"
    policy=load_policy(config if os.path.lexists(config) else None,native)
    need(policy is not None,"managed-storage-config-required")
    declaration=private_json(native/"registry"/generation/"binding")
    need(declaration["generation"]==generation, "storage-generation-mismatch")
    key=binding_key(declaration)
    owner=native/"volumes"/key
    need(not os.path.lexists(owner/"work") and not os.path.lexists(owner/"state"/generation),
         "existing-unmanaged-volume-requires-independent-migration")
    result={"status":"verified","mode":MODE}
    selected=volumes(policy,native,key,generation)
    if plan:
        return {"status":"preparation-plan","mode":MODE,"uid":os.getuid(),"gid":os.getgid(),
                **{role:{"image":str(volume.image),"mount":str(volume.target),"configuredBytes":volume.size}
                   for role,volume in zip(("work","state"),selected)}}
    receipt=(owner/"work-storage.json",native/"registry"/generation/"state-storage.json")
    observations=[volume.read() for volume in selected]
    need(observations[0]["filesystemId"]!=observations[1]["filesystemId"],
         "work-and-state-storage-must-be-distinct")
    for role,observed,path in zip(("work","state"),observations,receipt):
        if os.path.lexists(path):
            need(private_json(path)==observed,"managed-storage-identity-changed")
        else:
            result["status"]="ready-for-enrollment"
        result[role]={k:v for k,v in observed.items() if k!="filesystemId"}
    return result


if __name__ == "__main__":
    import argparse
    parser=argparse.ArgumentParser(description="Inspect workbench disk ceilings without writing or mounting anything.")
    parser.add_argument("installed",type=Path)
    parser.add_argument("generation")
    parser.add_argument("--plan",action="store_true",help="show exact private paths and byte ceilings without creating them")
    args=parser.parse_args()
    try:
        print(json.dumps(status(args.installed,args.generation,plan=args.plan),sort_keys=True))
    except StorageError as error:
        parser.exit(1,f"Workbench storage blocked. {error}\n")
    except (TypeError,ValueError,KeyError,OSError):
        parser.exit(1,"Workbench storage blocked. Invalid or incomplete installation metadata.\n")
