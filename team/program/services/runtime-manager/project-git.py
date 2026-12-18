"""Private Git broker for one installation. No shell, URL, credential or client repository is accepted."""
from hashlib import sha256
from pathlib import Path
from uuid import UUID, uuid4
import argparse
import fcntl
import json
import os
import re
import socketserver
import stat
import subprocess
import tempfile
import time

MAIN = 'refs/heads/main'
HASH = re.compile(r'[a-f0-9]{40}')
SAFE_FILE = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}')
LIMIT = 65536


class Refusal(Exception):
    def __init__(self, status=409):
        self.status = status


def need(value, status=409):
    if not value:
        raise Refusal(status)


def ident(value):
    need(isinstance(value, str) and str(UUID(value)) == value, 422)
    return value


def filename(value):
    parts = value.split('/')
    need(len(value) <= 220 and len(parts) <= 12 and all(SAFE_FILE.fullmatch(p) and
         not p.endswith('.') for p in parts), 422)
    need(not value.lower().endswith(('.key', '.pem', '.p12', '.pfx', '.env', '.kdbx', '.keystore')), 422)
    return value


def private(folder):
    meta = folder.lstat()
    need(folder.is_absolute() and folder.resolve() == folder and stat.S_ISDIR(meta.st_mode)
         and meta.st_uid == os.getuid() and not meta.st_mode & 0o077, 503)


def digest(value):
    return sha256(value.encode()).hexdigest()


def branch(row):
    return 'refs/heads/tasks/' + '/'.join(ident(row[k]) for k in ('task', 'author', 'id'))


def oid(value):
    need(isinstance(value, str) and HASH.fullmatch(value), 422)
    return value


def text(data):
    need(len(data) <= LIMIT and not re.search(rb'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]', data), 422)
    return data.decode('utf8')


class Git:
    def __init__(self, envelope):
        self.actor = ident(envelope['actor'])
        self.until = min(time.time() + 6, envelope['until'] / 1000)

    def run(self, repo, *args, body=None, binary=False, absent=False):
        # The source tree is never checked out. Ignore user and global Git settings.
        who = 'Member ' + self.actor
        env = dict(PATH='/usr/bin:/bin', LC_ALL='C', GIT_CONFIG_GLOBAL='/dev/null', GIT_CONFIG_NOSYSTEM='1',
                   GIT_TERMINAL_PROMPT='0', GIT_ALLOW_PROTOCOL='file', GIT_NO_REPLACE_OBJECTS='1',
                   GIT_AUTHOR_NAME=who, GIT_AUTHOR_EMAIL='member@team.invalid',
                   GIT_COMMITTER_NAME=who, GIT_COMMITTER_EMAIL='member@team.invalid')
        remaining = self.until - time.time()
        need(remaining > 0, 503)
        result = subprocess.run(['/usr/bin/git', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
                                 '-c', 'gc.auto=0', '-c', 'commit.gpgsign=false', '--literal-pathspecs', *args],
                                input=body if body is not None else b'', env=env, cwd=repo,
                                capture_output=True, timeout=remaining)
        if absent and result.returncode == 1:
            return None
        need(result.returncode == 0)
        return result.stdout if binary else result.stdout.decode('utf8').strip()

    def ref(self, repo, name):
        return self.run(repo, 'rev-parse', '--verify', '--quiet', name, absent=True)

    def read(self, repo, base, name):
        # A tree, symlink or submodule is never a draft destination.
        parts = name.split('/')
        for i in range(1, len(parts)):
            ancestor = self.run(repo, 'ls-tree', base, '--', '/'.join(parts[:i]))
            need(not ancestor or ancestor.startswith('040000 tree '), 422)
        entry = self.run(repo, 'ls-tree', base, '--', name)
        if not entry:
            return '100644', '', False
        meta, path = entry.split('\t')
        mode, kind, blob = meta.split(' ')
        need(mode in ('100644', '100755') and kind == 'blob' and path == name, 422)
        need(int(self.run(repo, 'cat-file', '-s', oid(blob))) <= LIMIT, 422)
        return mode, text(self.run(repo, 'cat-file', 'blob', blob, binary=True)), True

    def difference(self, repo, row):
        base, head = map(oid, (row['base'], row['head']))
        need(self.run(repo, 'rev-list', '--parents', '-n', '1', head) == head + ' ' + base)
        need(self.run(repo, 'diff', '--name-only', '--no-renames', base, head) == filename(row['filename']))
        data = self.run(repo, 'diff', '--no-ext-diff', '--no-textconv', '--no-renames',
                        '--no-color', '--text', '--unified=3', base, head, '--', row['filename'], binary=True)
        need(data and len(data) <= 196608, 422)
        return data.decode('utf8')


class Broker:
    def __init__(self, root, catalog, scratch):
        self.root = root
        self.catalog = catalog
        self.scratch = scratch
        self.leases = {}
        for folder in (root, catalog, scratch):
            private(folder)

    def forget(self, key):
        lease = self.leases.pop(key, None)
        if lease and lease.get('stage'):
            lease['stage'].cleanup()

    def sweep(self):
        for key, lease in list(self.leases.items()):
            if time.monotonic() >= lease['expires']:
                self.forget(key)

    def remote(self, git, msg):
        org, project, pin = ident(msg['org']), ident(msg['project']), oid(msg['pin'])
        root = self.root / org
        root.mkdir(mode=0o700, exist_ok=True)
        private(root)
        repo = root / project
        if not repo.exists():
            need(msg['initialized'] is False and msg['tip'] == pin and msg['action'] in ('read', 'preview'))
            source = self.catalog / org / pin
            need(source.resolve() == source and source.is_dir() and not (source/'objects/info/alternates').exists())
            need(git.run(source, 'rev-parse', '--is-bare-repository') == 'true' and not git.run(source, 'remote'))
            with tempfile.TemporaryDirectory(dir=root, prefix='.prepare-') as scratch:
                staged = Path(scratch) / 'remote'
                staged.mkdir(mode=0o700)
                git.run(staged, 'init', '--template=', '--bare', '--initial-branch=main', '-q')
                git.run(staged, 'fetch', '--no-tags', '--depth=1', '--no-write-fetch-head', str(source), pin + ':' + MAIN)
                need(git.ref(staged, MAIN) == pin)
                (staged/'team-source').write_text(pin)
                staged.rename(repo)
        private(repo)
        need((repo/'team-source').read_text() == pin and git.run(repo, 'rev-parse', '--is-bare-repository') == 'true')
        need(not git.run(repo, 'remote') and not (repo/'objects/info/alternates').exists())
        return repo

    def preview(self, git, msg, repo, scope):
        need(len(self.leases) < 64, 429)
        name = filename(msg['filename'])
        base = oid(msg['tip'])
        content = msg['text'].encode('utf8')
        new = text(content)
        mode, prior, exists = git.read(repo, base, name)
        need(not exists or new != prior, 422)
        key = str(uuid4())
        stage = tempfile.TemporaryDirectory(dir=self.scratch, prefix='.change-')
        try:
            local = Path(stage.name)
            git.run(local, 'init', '--template=', '--bare', '--initial-branch=main', '-q')
            git.run(local, 'fetch', '--no-tags', '--depth=1', '--no-write-fetch-head', str(repo), MAIN + ':' + MAIN)
            need(git.ref(local, MAIN) == base)
            git.run(local, 'read-tree', base)
            blob = oid(git.run(local, 'hash-object', '-w', '--stdin', body=content))
            git.run(local, 'update-index', '--add', '--cacheinfo', mode, blob, name)
            tree = oid(git.run(local, 'write-tree'))
            head = oid(git.run(local, 'commit-tree', tree, '-p', base, '-m', 'Task ' + msg['task'] + ' change ' + key))
            row = dict(id=key, task=msg['task'], author=git.actor, generation=ident(msg['generation']),
                       task_version=msg['revision'], member_version=msg['memberVersion'], base=base, head=head, filename=name)
            diff = git.difference(local, row)
            row['diff_hash'] = digest(diff)
            self.leases[key] = dict(scope=scope, row=row, stage=stage, expires=time.monotonic()+600)
            return dict(row=row, diff=diff)
        except BaseException:
            stage.cleanup()
            raise

    def handle(self, msg):
        self.sweep()
        git = Git(msg)
        act = msg['action']
        scope = tuple(ident(msg[k]) for k in ('org', 'project', 'task', 'actor'))
        repo = self.remote(git, msg)
        tip = oid(msg['tip'])
        main = git.ref(repo, MAIN)
        if act not in ('receipt', 'diff'):
            need(main == tip)
        if act == 'read':
            _, body, exists = git.read(repo, tip, filename(msg['filename']))
            return dict(text=body, exists=exists)
        if act == 'preview':
            return self.preview(git, msg, repo, scope)
        if act == 'intent':
            lease = self.leases.get(ident(msg['id']))
            need(lease and lease['scope'] == scope and lease.get('stage') and lease['row']['base'] == tip)
            return dict(row=lease['row'])

        row = msg['row']
        key = ident(row['id'])
        need(row['task'] == msg['task'])
        ref = branch(row)
        marker = 'refs/team/merged/' + key
        current = git.ref(repo, ref)
        if act == 'receipt':
            # A single process serializes lease cancellation, ref reads and writes.
            # Only an exact main+marker pair or an unchanged main can be reconciled.
            need(row['state'] in ('merging', 'pushing') and row['base'] == tip)
            self.forget(key)
            if row['state'] == 'pushing':
                need(main == tip and current in (None, row['head']))
                return dict(object=current)
            receipt = git.ref(repo, marker)
            need(current == row['head'])
            need((receipt is None and main == tip) or (receipt == main == oid(row['result'])))
            return dict(object=receipt)
        if act in ('diff', 'prepare-merge'):
            need(current == row['head'])
            diff = git.difference(repo, row)
            need(digest(diff) == row['diff_hash'])
            if act == 'diff':
                return dict(diff=diff)
            need(git.actor != row['author'] and tip == row['base'] and row['state'] == 'open')
            need(len(self.leases) < 64, 429)
            # An exact direct child only. Create a real two-parent, no-ff merge.
            # A moving main always needs a new diff and a fresh review.
            tree = oid(git.run(repo, 'rev-parse', '--verify', current + '^{tree}'))
            result = oid(git.run(repo, 'commit-tree', tree, '-p', main, '-p', current,
                                '-m', 'Merge task ' + row['task'] + ' request ' + key))
            self.leases[key] = dict(scope=scope, row=dict(head=current, base=tip, result=result,
                                                         diff_hash=row['diff_hash'], reviewer=git.actor),
                                    expires=time.monotonic()+15)
            return dict(result=result)
        need(act == 'write' and row['base'] == tip, 403)
        lease = self.leases.get(key)
        need(lease and lease['scope'] == scope and all(row.get(k) == v for k, v in lease['row'].items()), 403)
        try:
            need(time.monotonic() < lease['expires'] and time.time() < git.until)
            if row['state'] == 'pushing':
                need(git.actor == row['author'] and current is None and lease.get('stage'))
                local = Path(lease['stage'].name)
                # Empty lease expectation means this branch must not exist.
                git.run(local, 'push', '--atomic', '--no-verify', '--force-with-lease=' + ref + ':',
                        str(repo), oid(row['head']) + ':' + ref)
                need(git.ref(repo, ref) == row['head'])
                return dict(object=row['head'])
            need(row['state'] == 'merging' and not lease.get('stage') and current == row['head']
                 and row['reviewer'] == git.actor and git.actor != row['author'])
            result = oid(row['result'])
            # A late exit after the ref transaction still leaves a durable receipt.
            commands = (f'start\nverify {ref} {current}\nupdate {MAIN} {result} {main}\n'
                        f'create {marker} {result}\nprepare\ncommit\n')
            git.run(repo, 'update-ref', '--stdin', body=commands.encode())
            need(git.ref(repo, MAIN) == result == git.ref(repo, marker))
            return dict(object=result)
        finally:
            self.forget(key)


class Handler(socketserver.StreamRequestHandler):
    def handle(self):
        self.connection.settimeout(8)
        try:
            data = self.rfile.readline(450001)
            if not data:
                return
            need(len(data) <= 450000 and data.endswith(b'\n'), 422)
            body = self.server.broker.handle(json.loads(data))
            reply = dict(status=200, **body)
        except Refusal as error:
            reply = dict(status=error.status)
        except (ValueError, TypeError, AttributeError, KeyError, UnicodeError):
            reply = dict(status=422)
        except Exception:
            reply = dict(status=503)
        self.wfile.write(json.dumps(reply, ensure_ascii=False, separators=(',', ':')).encode() + b'\n')


class Server(socketserver.UnixStreamServer):
    def handle_error(self, request, address):
        pass  # No request bodies, file paths or Git diagnostics in operational logs.

    def service_actions(self):
        self.broker.sweep()


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    for key in ('root', 'catalog', 'scratch', 'control'):
        parser.add_argument('--' + key, required=True, type=Path)
    args = parser.parse_args()
    args.root.mkdir(mode=0o700, exist_ok=True)
    private(args.root)
    private(args.control)
    with (args.root / 'broker.lock').open('ab') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        broker = Broker(args.root, args.catalog, args.scratch)
        path = args.control / 'git.sock'
        with Server(str(path), Handler) as server:
            path.chmod(0o600)
            server.broker = broker
            server.serve_forever()


if __name__ == '__main__':
    main()
