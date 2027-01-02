import ctypes as c
import hashlib
import http.client
import json
import math
import os
import re
import resource
import select
import socket
import sqlite3
import stat
import subprocess
import sys
import tempfile
from contextlib import closing, contextmanager
from datetime import datetime, timezone
from pathlib import Path

SEED_DIGEST = None
if sys.argv[1:3] == ['child', 'first'] and len(sys.argv) == 4 and re.fullmatch('[0-9a-f]{64}', sys.argv[3]):
    SEED_DIGEST = sys.argv.pop()
PROVIDERS = sys.argv[1:] == ['child', 'providers'] or (len(sys.argv) == 3 and sys.argv[1] == 'providers' and bool(re.fullmatch('[0-9a-f]{64}', sys.argv[2])))
NAMING = sys.argv[1:] == ['child', 'naming'] or (len(sys.argv) == 3 and sys.argv[1] == 'naming'
          and bool(re.fullmatch('[0-9a-f]{64}', sys.argv[2])))
ERRORS = sys.argv[1:] in (['errors'], ['child', 'errors'])
QUOTA_SHA = '4f5db8b805b2f96c2b9edc98d6407b2ff6c2f1f7b4b00ae0976eb30a8f46801e' if ERRORS else '764eac8bbd672fa4997c5c6801ac2e7fd0829fd31936c3a108b6ed1b356d1552'
DISABLED = sys.argv[1:] in (['disabled'], ['child', 'disabled'])
if DISABLED:
    QUOTA_SHA = '4f5db8b805b2f96c2b9edc98d6407b2ff6c2f1f7b4b00ae0976eb30a8f46801e'
    ALIAS, TARGET = 'parity-alias', 'openai/gpt-4o'
QUOTA = DISABLED or ERRORS or sys.argv[1:] in (['quota'], ['child', 'quota'])
CASES = {'chat-expired-required': (True, None, None), 'chat-expired-optional': (False, None, None),
         'chat-tokens': (True, 'tokens', 10), 'chat-usd': (True, 'usd', 1.25),
         'chat-tokens-zero': (True, 'tokens', 0), 'chat-usd-zero': (True, 'usd', 0)}
if ERRORS:
    CASES = {f'chat-{scenario}-{fmt}': (True, scenario, None)
             for scenario in ('no-account', 'blocked-model', 'invalid-key') for fmt in ('json', 'sse')}
if DISABLED:
    CASES = {'chat-alias-disabled-required': (True, [TARGET], None),
             'chat-alias-disabled-optional': (False, [TARGET], None),
             'chat-alias-disabled-denied': (False, [], None)}
HEALTH = Path(__file__).resolve().parents[2] / '.sandbox/k03/health'
ROOT = HEALTH.parents[2]
BUILD = HEALTH.parent / 'build'
RUN = HEALTH / 'run'
DIRECT_SHA = '9c2c54cdfd9bad149aab851254345dc3bc3a7d0ce2a84e8694c629f44a1c9e91'
DIRECT_SIZE = 49105728
DIRECT_RESTART = sys.argv[1:3] == ['direct', 'restart']
DIRECT_SOURCE = ROOT / 'target-direct/debug/router9'
DIRECT_WORK = None
if (DIRECT_RESTART and len(sys.argv) == 6) or (sys.argv[1:3] == ['direct', 'integration'] and len(sys.argv) == 8):
    raw = sys.argv[-3]
    DIRECT_SOURCE = Path(raw)
    if str(DIRECT_SOURCE) != raw or DIRECT_SOURCE.name != 'router9' or '..' in DIRECT_SOURCE.parts:
        raise SystemExit('expected an absolute private build path to router9')
    for anchor in (ROOT / '.sandbox', ROOT, Path('/private/tmp')):
        if DIRECT_SOURCE.is_relative_to(anchor):
            parts = DIRECT_SOURCE.relative_to(anchor).parts
            if (len(parts) < 2 or not all(re.fullmatch(r'[a-zA-Z0-9_][a-zA-Z0-9_.-]*', part) for part in parts)
                    or (anchor == ROOT and not parts[0].startswith(('target-direct-', 'target-direct.', 'tmp')))):
                raise SystemExit('invalid direct build workspace')
            DIRECT_WORK = anchor / parts[0]
            break
    if DIRECT_WORK is None:
        raise SystemExit('outside direct build workspace')
CUSTOM_WEB = len(sys.argv) in (5, 7, 8) and sys.argv[1:3] == ['direct', 'integration']
if DIRECT_RESTART or (CUSTOM_WEB and len(sys.argv) in (7, 8)):
    if ((DIRECT_RESTART and len(sys.argv) not in (5, 6)) or not re.fullmatch(r'[0-9a-fA-F]{64}', sys.argv[-2])
            or not re.fullmatch(r'[1-9][0-9]{0,18}', sys.argv[-1]) or int(sys.argv[-1]) >= sys.maxsize):
        raise SystemExit('expected direct binary SHA256 and positive byte count')
    DIRECT_SHA, DIRECT_SIZE = sys.argv[-2].lower(), int(sys.argv[-1])
DIRECT = DIRECT_RESTART or CUSTOM_WEB or sys.argv[1:] in (['direct'], ['direct', 'integration'])
K03_RESTART = (sys.argv[1:2] == ['restart'] and len(sys.argv) >= 3 and sys.argv[3:] in ([], ['usage'])
               and bool(re.fullmatch('[0-9a-f]{64}', sys.argv[2])))
RESTART = DIRECT_RESTART or K03_RESTART
SETTING = 'stickyRoundRobinLimit'
SAVED_LIMIT = 7
CWD = Path.cwd()
INTEGRATION = CUSTOM_WEB or sys.argv[1:] in (['integration'], ['direct', 'integration'], ['child','control'], ['child','integration'])
APP = CWD / 'bundle' if INTEGRATION else CWD
BINARY = APP / '9router'
DIST = APP / 'web/dist'
WEB_BUILD = ROOT / '.sandbox/web-build'
WEB_SOURCE = WEB_BUILD / 'tmpfsp_00my/app/dist'
WEB_SHA = '55f675e0477821301c02b95d2ad7a06f0d028d4be621b7ae91df5ea6833bee98'
if CUSTOM_WEB:
    if not re.fullmatch(re.escape(str(WEB_BUILD)) + r'/tmp[a-z0-9_]+/app/dist', sys.argv[3]) or not re.fullmatch(r'[0-9a-fA-F]{64}', sys.argv[4]):
        raise SystemExit('direct integration requires an absolute private build dist path and SHA256')
    WEB_SOURCE, WEB_SHA = Path(sys.argv[3]), sys.argv[4].lower()
ARGS = (str(BINARY), '--host', '127.0.0.1', '--port', '0', '--no-browser', '--skip-update')
# Replace the environment, never merge it with the parent.
ENV = dict(HOME=str(CWD / 'home'), DATA_DIR=str(CWD / 'data'),
           TMPDIR=str(CWD / 'tmp'), LC_ALL='C')
if QUOTA or INTEGRATION or NAMING or sys.argv[1:] in (['child', 'first'], ['child', 'second']):
    ENV['XDG_CACHE_HOME'] = str(CWD / 'tmp/cache')
# SQLite checks each path component while normalizing its database path.
ANCESTORS = ' '.join(f'"{part}"' for part in CWD.parents)
PROFILE = f'''(version 1)
(deny default)
(import "dyld-support.sb")
(allow sysctl-read)
(allow signal (target self))
(allow file-read* file-map-executable (subpath "/usr/lib") (subpath "/System/Library")
    (subpath "/System/Volumes/Preboot/Cryptexes/OS/System/Library")
    (subpath "/System/Volumes/Preboot/Cryptexes/OS/usr/lib") (subpath "/private/var/db/dyld"))
(allow file-read* (literal "/dev/null" "/dev/random" "/dev/urandom"))
(allow file-read* process-exec* file-map-executable (literal "{BINARY}"))
(allow file-read-metadata (literal {ANCESTORS} "{CWD}"))
(allow file-read* (subpath "{ENV['HOME']}"))
(allow file-read* file-write* (subpath "{ENV['DATA_DIR']}") (subpath "{ENV['TMPDIR']}"))
(deny network-outbound mach-lookup process-fork)
(allow network-bind network-inbound (local tcp "localhost:*"))
'''


def integration_profile():
    profile = PROFILE + f'''(allow file-read-metadata (literal "{APP}"))
(allow file-read* (literal "{APP}/web") (subpath "{DIST}"))
'''
    if sys.argv[2] == 'integration':
        profile += f'(allow file-read-data (literal "{APP}"))\n'
    return profile


def verify_policy(lib):
    for path in (CWD, ROOT, ROOT/'web', WEB_BUILD, WEB_SOURCE / 'index.html'):
        require(lib.sandbox_check(os.getpid(), b'file-read-data', 1, bytes(path)) == 1, 'outside read')
    for path in (APP, APP/'web', DIST, DIST/'index.html', Path(ENV['HOME'])):
        require(lib.sandbox_check(os.getpid(), b'file-write-data', 1, bytes(path)) == 1, 'immutable')
    require((APP/'web').is_dir() and (DIST/'index.html').read_bytes(), 'direct read')
    flags = os.O_RDONLY | os.O_NONBLOCK | os.O_CLOEXEC | os.O_NOFOLLOW
    try:
        fd = os.open(APP, flags | os.O_DIRECTORY)
    except PermissionError:
        require(sys.argv[2] == 'control', 'app open denied')
        return
    try:
        require(sys.argv[2] == 'integration', 'control unexpectedly allowed')
        for part in ('web', 'dist', 'index.html'):
            child = c.CDLL(None).openat(fd, part.encode(), flags | (0 if part == 'index.html' else os.O_DIRECTORY))
            require(child >= 0, 'native openat')
            os.close(fd)
            fd = child
        require(os.read(fd, 64) == (DIST/'index.html').read_bytes()[:64], 'openat')
    finally:
        os.close(fd)


def require(ok, reason):
    if not ok:
        raise RuntimeError(reason)


def private(path):
    info = path.lstat()
    require(path.resolve(strict=True) == path and info.st_uid == os.getuid()
            and stat.S_ISDIR(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o700,
            'unsafe workspace')


def fixture(stage):
    data = {'settings': {'startupMarker': stage, 'requireLogin': True, 'cloudEnabled': False}}
    if stage in ('integration', 'naming'):
        data['settings']['requireApiKey'] = True
        data['apiKeys'] = [{'id': 'probe', 'name': 'probe', 'key': os.urandom(32).hex()}]
    if stage == 'second':
        data['modelAliases'] = {'second-only': 'example/demo'}
    return json.dumps(data).encode()


def launch():
    require(CWD.parent == RUN and re.fullmatch(r'/[a-zA-Z0-9_./-]+', str(CWD)), 'cwd')
    private(CWD)
    os.environ.pop('__CF_USER_TEXT_ENCODING', None)
    require(dict(os.environ) == ENV and 'JWT_SECRET' not in ENV, 'environment')
    for key in ('HOME', 'DATA_DIR', 'TMPDIR'):
        private(Path(ENV[key]))
    if sys.argv[2] == 'second':
        jwt = Path(ENV['DATA_DIR']) / 'jwt-secret'
        info = jwt.lstat()
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and info.st_nlink == 1
                and stat.S_IMODE(info.st_mode) == 0o600 and info.st_size > 0, 'unsafe restart JWT file')
    for key, cap in [(resource.RLIMIT_CORE, 0), (resource.RLIMIT_CPU, 10),
                     (resource.RLIMIT_FSIZE, 16 << 20), (resource.RLIMIT_NOFILE, 256)]:
        limit = min([cap] + [n for n in resource.getrlimit(key) if n >= 0])
        resource.setrlimit(key, (limit, limit))
    lib = c.CDLL('/usr/lib/libsandbox.dylib')
    err = c.c_char_p()
    require(lib.sandbox_init((integration_profile() if INTEGRATION else PROFILE).encode(), 0, c.byref(err)) == 0, err.value)
    lib.sandbox_check.argtypes = [c.c_int, c.c_char_p, c.c_int]
    for op in (b'network-outbound', b'mach-lookup', b'process-fork'):
        require(lib.sandbox_check(os.getpid(), op, 0) == 1, op)
    require(lib.sandbox_check(os.getpid(), b'file-write-data', 1, bytes(BINARY)) == 1, 'write')
    with tempfile.NamedTemporaryFile(dir=ENV['DATA_DIR']) as control:
        control.write(b'probe')
        control.flush()
        require(lib.sandbox_check(os.getpid(), b'file-write-data', 1, os.fsencode(control.name)) == 0, 'control')
    require(lib.sandbox_check(os.getpid(), b'file-read-data', 1, bytes(ROOT / 'Cargo.toml')) == 1, 'outside read')
    for key in ('HOME', 'DATA_DIR', 'TMPDIR'):
        folder = Path(ENV[key])
        if key == 'DATA_DIR' and sys.argv[2] == 'second':
            require((folder / 'db.json').read_bytes() == fixture('second'), 'second fixture')
            require((folder / 'db/data.sqlite').is_file(), 'missing first DB')
        elif key == 'DATA_DIR' and SEED_DIGEST:
            seed = folder / 'usage.json'
            require(list(folder.iterdir()) == [seed] and stat.S_ISREG(seed.lstat().st_mode)
                    and seed.stat().st_nlink == 1 and hashlib.sha256(seed.read_bytes()).hexdigest() == SEED_DIGEST,
                    'usage seed changed')
        else:
            require(not any(folder.iterdir()), 'dirty environment')
    if INTEGRATION:
        verify_policy(lib)
    if sys.argv[2] in ('first', 'control', 'integration', 'providers', 'naming'):
        with (Path(ENV['DATA_DIR']) / 'db.json').open('xb') as seed:
            seed.write(fixture(sys.argv[2]))
    if 'XDG_CACHE_HOME' in ENV:
        Path(ENV['XDG_CACHE_HOME']).mkdir(mode=0o700)
    print('profile OK', flush=True)
    os.execve(BINARY, ARGS, ENV)


def line(proc):
    from time import monotonic

    deadline = monotonic() + 8
    result = bytearray()
    while len(result) < 128:
        remaining = deadline - monotonic()
        require(remaining > 0 and select.select([proc.stdout], [], [], remaining)[0], 'startup timeout')
        part = proc.stdout.read(1)
        require(part, 'startup EOF')
        result.extend(part)
        if part == b'\n':
            return bytes(result)
    raise RuntimeError('startup line too long')


def web_snapshot(root):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    files = {}

    def inspect(fd):
        info = os.fstat(fd)
        require(info.st_uid == os.getuid() and not info.st_mode & 0o022, 'unsafe web')
        return info

    def visit(folder, prefix):
        for name in os.listdir(folder):
            key = prefix + '/' + name
            info = os.stat(name, dir_fd=folder, follow_symlinks=False)
            directory = stat.S_ISDIR(info.st_mode)
            require(directory or stat.S_ISREG(info.st_mode), 'web entry')
            fd = os.open(name, flags | (os.O_DIRECTORY if directory else 0), dir_fd=folder)
            try:
                opened = inspect(fd)
                require(os.path.samestat(info, opened), 'web entry changed')
                if directory:
                    visit(fd, key)
                    continue
                require(opened.st_nlink == 1 and opened.st_size < 32 << 20, 'web file')
                with os.fdopen(fd, 'rb', closefd=False) as source:
                    data = source.read(opened.st_size + 1)
                require(len(data) == opened.st_size, 'web size changed')
                files[key] = data
            finally:
                os.close(fd)

    folder = os.open(ROOT, flags | os.O_DIRECTORY)
    try:
        for part in root.relative_to(ROOT).parts:
            require(part != '..', 'web path')
            child = os.open(part, flags | os.O_DIRECTORY, dir_fd=folder)
            os.close(folder)
            folder = child
            inspect(folder)
        visit(folder, '')
    finally:
        os.close(folder)
    if INTEGRATION:
        digest = hashlib.sha256()
        for name in sorted(files):
            digest.update(name[1:].encode() + b'\0' + hashlib.sha256(files[name]).digest())
        require(digest.hexdigest() == WEB_SHA, 'bundle SHA256')
    return files


def copy_web(base):
    if CUSTOM_WEB:
        private(WEB_BUILD)
        private(WEB_SOURCE.parents[1])
    else:
        require(str(WEB_SOURCE)+'.' in (ROOT/'progress/web-deps.txt').read_text(), 'handoff')
    files = web_snapshot(WEB_SOURCE)
    require(files.get('/index.html'), 'missing web index')
    if not CUSTOM_WEB:
        require(len(files) == 276, 'bundle count')
        if INTEGRATION:
            require(hashlib.sha256(files['/assets/index-DVFrvu5k.js']).hexdigest() ==
                    '21a9ac9ae73088928b1733228ece448b71be6190b99717724373dfeb3886c77c', 'JS handoff')
    dst = base / 'web/dist'
    dst.mkdir(mode=0o700, parents=True, exist_ok=False)
    for name, data in files.items():
        target = dst / name[1:]
        target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with target.open('xb') as out:
            out.write(data)
        target.chmod(0o400)
    for folder, _, _ in os.walk(dst, topdown=False):
        Path(folder).chmod(0o500)
    require(web_snapshot(dst) == files and web_snapshot(WEB_SOURCE) == files, 'web copy')
    if INTEGRATION:
        (base/'web').chmod(0o500)
        base.chmod(0o500)
        print('bundle SHA256', WEB_SHA)
    print('verified bundle bytes', len(files), flush=True)
    return files


def web_checks(proc,port,files):
    assets = [v.decode() for v in re.findall(rb'(?:src|href)="(/assets/[a-zA-Z0-9_.-]+\.(?:css|js))"',files['/index.html'])]
    require(sorted(Path(v).suffix for v in assets)==['.css','.js'], 'HTML assets')
    pages=['/login','/dashboard','/dashboard/providers/demo']
    for path in pages+['/manifest.webmanifest','/sw.js']+assets+['/api/unknown-health-check','/api/settings']:
        require(proc.poll() is None,'child stopped')
        with socket.socket() as sock:
            sock.settimeout(3)
            sock.connect(('127.0.0.1',port))
            require(proc.poll() is None,'lost child')
            sock.sendall(f'GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n'.encode())
            with http.client.HTTPResponse(sock) as res:
                res.begin()
                body=res.read(32<<20)
                mime=res.getheader('Content-Type','-')
                expected=files.get('/index.html' if path in pages else path)
                print(path,res.status,mime,'bytes',len(body),'match',body==expected,'loginRedirect',res.getheader('Location') in ('/login',f'http://127.0.0.1:{port}/login'),'unauthorized',body==b'{"error":"Unauthorized"}',flush=True)
                if path.startswith('/api/'):
                    require('html' not in mime.lower() and not body.lstrip().startswith(b'<'), 'API HTML')


def usage_lifetime(db):
    rows = db.execute("SELECT value FROM _meta WHERE key='totalRequestsLifetime' LIMIT 2").fetchall()
    if not rows:
        return None
    value = rows[0][0]
    require(len(rows) == 1 and isinstance(value, str) and re.fullmatch(r'0|[1-9][0-9]{0,18}', value),
            'invalid lifetime counter')
    return value


def check_usage(base, stopped=False, *, capture=None):
    path = base / 'data/db/data.sqlite'
    require(path.resolve(strict=True) == path and path.is_file() and path.stat().st_nlink == 1, 'usage DB')
    if stopped:
        for suffix in ('-wal', '-journal'):
            sidecar = path.with_name(path.name + suffix)
            require(not sidecar.exists() or sidecar.stat().st_size == 0, 'pending usage journal')
    mode = '?mode=ro&immutable=1' if stopped else '?mode=ro'
    with closing(sqlite3.connect(path.as_uri() + mode, uri=True)) as db:
        db.execute('BEGIN')
        counts = db.execute("""SELECT (SELECT count(*) FROM usageHistory),
            (SELECT count(*) FROM usageDaily), (SELECT count(*) FROM requestDetails)""").fetchone()
        lifetime = usage_lifetime(db)
        if capture is not None:
            capture.update(history=counts[0], daily=counts[1], details=counts[2], lifetime=lifetime)
        require(counts == (0, 0, 0) and lifetime in (None, '0'), 'unexpected usage')
        require(db.execute('SELECT 1 FROM providerConnections LIMIT 1').fetchone() is None, 'unexpected provider')
        keys = db.execute("SELECT key FROM apiKeys WHERE id='probe' AND isActive=1").fetchall()
        require(len(keys) == 1 and re.fullmatch('[0-9a-f]{64}', keys[0][0]), 'probe fixture')
        print('usage history/daily/details/lifetime', *counts, 'absent' if lifetime is None else '0', flush=True)
        return keys[0][0]


CHAT_PREFIXES = ('/v1', '/api/v1')
K02_PREFIXES = (*CHAT_PREFIXES, '/v1/v1')
K02_CHAT = tuple(prefix + '/chat/completions' for prefix in K02_PREFIXES)
# Probe the default Bytes extractor separately from Next's rewrite proxy.
K02_EXTRACTOR_OVER = (2 << 20) + 1
K02_PROXY_OVER = (128 << 20) + 1
K02_QUERY = '?probe=first&probe=second'
K02_QUERY_ID = '#repeat-probe'
K02_HEADERS = ('Allow', 'Access-Control-Allow-Origin', 'Access-Control-Allow-Methods',
               'Access-Control-Allow-Headers', 'Content-Type', 'Location', 'Refresh')
K02_LABEL = 'K02 observation only'
K02_LIMIT = 256 << 10
HTTP_READ_LIMIT = 32 << 20
K02_PUBLIC_OPTIONS = {
    '/api/auth/login': 'OPTIONS, POST',
    '/api/settings/require-login': 'GET, HEAD, OPTIONS',
}
K02_PROTECTED_OPTIONS = ('/api/keys', '/api/settings/database')


def k02_implicit(path, status, size, digest, headers, allow):
    require(not any(headers[name] for name in K02_HEADERS if name.startswith('Access-Control-')),
            'unexpected OPTIONS CORS ' + path)
    if allow is None:
        denied = b'{"error":"Unauthorized"}'
        require(status == 401 and not headers['Allow'] and headers['Content-Type'] == ['application/json']
                and size == len(denied) and digest == hashlib.sha256(denied).hexdigest(), 'OPTIONS guard ' + path)
        return
    require(status == 204 and size == 0 and headers['Allow'] == [allow], 'implicit OPTIONS ' + path)


def k02_cases(prefix):
    chat = prefix + '/chat/completions'
    return (
        ('OPTIONS', chat), ('OPTIONS', chat + '/'), ('OPTIONS', chat + K02_QUERY),
        ('OPTIONS', chat + '/' + K02_QUERY), ('GET', chat), ('HEAD', chat),
        ('GET', prefix + '/unknown-health-check'),
    )


def k02_public(path, status, headers):
    chat = path.partition('?')[0].rstrip('/')
    target = chat + (K02_QUERY if path.endswith(K02_QUERY) else '')
    observed = {}
    for name in K02_HEADERS:
        values = headers[name]
        if name == 'Refresh':
            if not values:
                observed[name] = 'absent'
            elif (status == 308 and path == chat + '/' + target[len(chat):]
                  and headers['Location'] == [target] and values == ['0;url=' + target]):
                observed[name] = values
            else:
                observed[name] = ['[redacted]'] * len(values)
            continue
        if name == 'Location':
            safe = {chat, chat + K02_QUERY, '/login'}
        elif name == 'Content-Type':
            safe = {'application/json', 'text/plain', 'text/html', 'text/plain; charset=utf-8',
                    'text/html; charset=utf-8'}
        else:
            safe = {value for value in values if re.fullmatch(
                r'(?:\*|(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)(?:, *(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS))*)', value)}
        observed[name] = [value if value in safe else '[redacted]' for value in values]
    return observed


def k02_inputs():
    v1_prefixes = K02_PREFIXES
    cases = [case for prefix in v1_prefixes for case in k02_cases(prefix)]
    for prefix in v1_prefixes:
        cases.extend(('OPTIONS', prefix + suffix) for suffix in (
            '', '/models', '/models/info', '/models/probe', '/models/probe/model',
            '/videos/probe', '/responses', '/systemone',
        ))
    for prefix in ('/v1beta', '/api/v1beta'):
        cases.extend(('OPTIONS', prefix + suffix) for suffix in (
            '', '/models', '/models/probe:generateContent', '/models/probe/model:streamGenerateContent',
        ))
    aliases = ('/responses', '/systemone', '/codex', '/codex/responses', '/codex/v1/responses')
    cases.extend(('OPTIONS', path) for path in aliases)
    variants = ('/', K02_QUERY, '/' + K02_QUERY)
    for prefix in v1_prefixes:
        # GET and implicit HEAD can fetch live catalogs even without provider connections.
        models = prefix + '/models'
        cases.extend(('OPTIONS', models + suffix) for suffix in variants)
        cases.append(('POST', models))
    # Responses and SystemOne only dispatch upstream on POST.
    targets = (prefix + suffix for prefix in v1_prefixes for suffix in ('/responses', '/systemone'))
    for path in (*targets, *aliases):
        cases.extend(('OPTIONS', path + suffix) for suffix in variants)
        cases.extend((method, path) for method in ('GET', 'HEAD'))
    cases.extend(('OPTIONS', path) for path in (*K02_PUBLIC_OPTIONS, *K02_PROTECTED_OPTIONS))
    headers = {'Connection': 'close', 'Content-Type': 'application/json', 'Accept-Encoding': 'identity'}
    inputs = [dict(method=method, path=path, payload=None, headers=headers.copy()) for method, path in cases]
    for path in K02_CHAT:
        for payload in ('{}', '', {'padded_json_bytes': K02_EXTRACTOR_OVER}, {'padded_json_bytes': K02_PROXY_OVER}):
            size = len(payload) if isinstance(payload, str) else payload['padded_json_bytes']
            inputs.append(dict(method='POST', path=path, payload=payload,
                               headers={**headers, 'Accept': 'application/json', 'Content-Length': str(size)}))
    return inputs


# Diagnostics never enter the trusted comparison snapshot.
K02_SAFE_TARGETS = frozenset(item['path'] for item in k02_inputs() if item['path'].startswith('/api/'))


def case_target(path):
    route, sep, query = path.partition('?')
    if not sep:
        return route
    return route + (K02_QUERY_ID if sep + query == K02_QUERY else '#query')


def k02_trace(method, path, headers, *, response=None, blocked=None, authenticated=False,
              phase='not_connected', interrupted=False, complete=False):
    missing = ['authorization_decision', 'internal_route']
    status = allow = rewrite = None
    if response is None:
        missing.extend(('status', 'Allow', 'rewrite_header', 'body'))
    else:
        status = response.status
        public = k02_public(path, status, {key: response.headers.get_all(key, []) for key in K02_HEADERS})
        allow = public['Allow']
        missing.extend(key for key, values in public.items() if '[redacted]' in values)
        targets = response.headers.get_all('X-Middleware-Rewrite', [])
        if len(targets) == 1 and targets[0] in K02_SAFE_TARGETS:
            rewrite = case_target(targets[0])
        else:
            missing.append('rewrite_header' if not targets else 'unsafe_or_ambiguous_rewrite_header')
        if not complete:
            missing.append('body')
        if status == 413:
            missing.append('rejection_boundary')
    if interrupted or phase in ('not_connected', 'not_sent', 'sending_headers', 'sending_body') or status == 413:
        missing.append('full_upload')
    record = dict(method=method, path=case_target(path), authenticated=authenticated, status=status, Allow=allow,
                  rewrite_header=rewrite, declared_bytes=headers.get('Content-Length'),
                  phase=phase, upload_interrupted=interrupted, response_complete=complete,
                  response_limit=HTTP_READ_LIMIT, blocked=blocked, missing=missing)
    print('K02 incomplete' if blocked or interrupted or not complete else K02_LABEL, json.dumps(record), flush=True)


def k02_payload(payload):
    if not isinstance(payload, dict):
        return payload
    require(payload == {'padded_json_bytes': K02_EXTRACTOR_OVER}, 'B-06 body budget')
    block = b' ' * (64 << 10)
    count, remainder = divmod(K02_EXTRACTOR_OVER - 2, len(block))
    return iter([b'{}', *([block] * count), block[:remainder]])


def k03_missing(method, path):
    return method == 'POST' and path in K02_CHAT


def k03_boundary(status, body, headers):
    if status not in (400, 401) or headers.get_all('Content-Type') != ['application/json'] or len(body) > 4096:
        return 'unclassified'
    try:
        data = json.loads(body.decode('utf-8'), object_pairs_hook=k02_object)
    except (ValueError, RuntimeError, RecursionError):
        return 'unclassified'
    if status == 400:
        if data == {'error': {'message': 'Invalid JSON body', 'type': 'invalid_request_error', 'code': 'bad_request'}}:
            return 'handler-response'
        return 'unclassified'
    if data == {'error': 'API key required for remote API access'}:
        return 'pre-handler-response'
    if data == {'error': {'message': 'Missing API key', 'type': 'authentication_error', 'code': 'invalid_api_key'}}:
        return 'handler-response'
    return 'unclassified'


def k02_digest(value):
    raw = json.dumps(value, sort_keys=True, separators=(',', ':'), allow_nan=False).encode()
    return hashlib.sha256(raw).hexdigest()


def k02_state(base):
    # Only project public fixture fields; never include random keys or session material.
    with closing(snapshot_db(base, stopped=False)) as db:
        db.execute('BEGIN')
        settings, = db.execute('SELECT data FROM settings WHERE id=1').fetchone()
        config = json.loads(settings, object_pairs_hook=k02_object)
        state = {key: config.get(key) if type(config.get(key)) is bool else None
                 for key in ('requireLogin', 'requireApiKey', 'cloudEnabled')}
        for table in ('apiKeys', 'providerConnections', 'usageHistory', 'usageDaily', 'requestDetails'):
            state[table] = db.execute('SELECT count(*) FROM ' + table).fetchone()[0]
        state['activeProbe'] = db.execute("""SELECT count(*) FROM apiKeys WHERE id='probe' AND isActive=1
            AND typeof(key)='text' AND length(CAST(key AS BLOB))=64 AND length(key)=64
            AND key NOT GLOB '*[^0-9a-f]*'""").fetchone()[0]
        state['lifetime'] = usage_lifetime(db)
    return state


def k02_validate_state(state):
    expected = dict(requireLogin=True, requireApiKey=True, cloudEnabled=False, apiKeys=1, activeProbe=1,
                    providerConnections=0, usageHistory=0, usageDaily=0, requestDetails=0)
    require(isinstance(state, dict) and state.keys() == expected.keys() | {'lifetime'}
            and state['lifetime'] in (None, '0')
            and all(type(state[k]) is type(v) and state[k] == v for k, v in expected.items()),
            'unexpected K02 fixture')


def k02_origin(origin):
    return (isinstance(origin, dict) and set(origin) == {'collector', 'build_sha256', 'run_sha256', 'isolation_sha256'}
            and origin['collector'] in (K02_RUST_SOURCE, K02_NODE_SOURCE)
            and all(isinstance(origin[key], str) and re.fullmatch('[0-9a-f]{64}', origin[key])
                    for key in ('build_sha256', 'run_sha256', 'isolation_sha256')))


def k02_checkpoint(read_state, expected=None):
    try:
        state = read_state()
        k02_validate_state(state)
        digest = k02_digest(state)
        require(expected is None or digest == expected, 'K02 state drift')
        return state, digest
    except (RuntimeError, ValueError, LookupError, TypeError, AttributeError, OSError, sqlite3.Error,
            EOFError, OverflowError, http.client.HTTPException):
        raise RuntimeError('K02 missing or changed fixture state') from None


def collect_k02(request, read_state, provenance, read_sends=None):
    require(k02_origin(provenance), 'K02 missing build, run or isolation evidence')
    initial, initial_sha256 = k02_checkpoint(read_state)
    inputs, observations = k02_inputs(), []
    for item in inputs:
        method, path = item['method'], item['path']
        missing = k03_missing(method, path)
        if item['payload'] == {'padded_json_bytes': K02_PROXY_OVER}:
            k02_trace(method, path, item['headers'], blocked='B-06 proxy body exceeds probe budget')
            continue
        if missing and read_sends is None:
            k02_trace(method, path, item['headers'], blocked='K03 no provider send observer')
            continue
        before, before_sha256 = k02_checkpoint(read_state, initial_sha256)
        failure = dict(response=None, before_sha256=before_sha256, after_sha256=None, changed_fields=None)
        try:
            if missing:
                start = read_sends()
                require(type(start) is int and start >= 0, 'invalid provider counter')
            status, body, headers = request(path, method, payload=k02_payload(item['payload']), probe_headers=item['headers'].copy())
            observed = k02_public(path, status, {name: headers.get_all(name, []) for name in K02_HEADERS})
            row = f'{K02_LABEL} {method} {path} {status} bytes {len(body)} sha256 {hashlib.sha256(body).hexdigest()} {json.dumps(observed)}'
            failure['response'] = row
            if missing:
                end = read_sends()
                require(type(end) is int and end >= start, 'invalid provider counter')
                failure.update(boundary=k03_boundary(status, body, headers), provider_sends=end - start,
                               request_sha256=k02_digest(item))
        except (http.client.HTTPException, OSError, RuntimeError, ValueError, LookupError, TypeError, AttributeError, EOFError, OverflowError):
            failure.update(error='incomplete HTTP observation')
        try:
            after = read_state()
            require(isinstance(after, dict) and after.keys() == before.keys(), 'incomplete K02 state')
            changed = [key for key in before if type(before[key]) is not type(after[key]) or before[key] != after[key]]
            failure['changed_fields'] = changed
            failure['after_sha256'] = k02_digest(after)
            require(failure['response'] is not None, 'incomplete K02 response')
            k02_validate_state(after)
            evidence = dict(failure, changed_fields=len(changed))
            k02_row(evidence, item, initial_sha256)
        except (RuntimeError, ValueError, LookupError, TypeError, AttributeError, OSError, sqlite3.Error,
                EOFError, OverflowError, http.client.HTTPException):
            print('K02 failed observation', method, case_target(path), 'response present',
                  failure['response'] is not None, 'changed fields', failure['changed_fields'], flush=True)
            raise RuntimeError('K02 state changed or evidence incomplete') from None
        observations.append(evidence)
        print(row.replace(K02_QUERY, K02_QUERY_ID), flush=True)
    return dict(inputs=inputs, initial=initial, input_sha256=k02_digest(inputs), initial_sha256=initial_sha256,
                observations=observations)


def k02_object(pairs):
    obj = dict(pairs)
    require(len(obj) == len(pairs), 'duplicate field')
    return obj


def k02_row(evidence, item, initial_sha256):
    method, path = item['method'], item['path']
    fields = {'response', 'before_sha256', 'after_sha256', 'changed_fields'}
    if k03_missing(method, path):
        fields.update(('boundary', 'provider_sends', 'request_sha256'))
        require(item['payload'] != {'padded_json_bytes': K02_PROXY_OVER}, 'B-06 proxy body budget')
        require(isinstance(evidence, dict) and evidence.get('request_sha256') == k02_digest(item)
                and evidence.get('boundary') in ('handler-response', 'pre-handler-response', 'unclassified')
                and type(evidence.get('provider_sends')) is int and evidence['provider_sends'] == 0,
                'K03 missing handler evidence or unexpected send')
    require(isinstance(evidence, dict) and evidence.keys() == fields
            and evidence['before_sha256'] == evidence['after_sha256'] == initial_sha256
            and type(evidence['changed_fields']) is int and evidence['changed_fields'] == 0, 'invalid K02 state evidence')
    line = evidence['response']
    expected = f'{K02_LABEL} {method} {path} '
    require(isinstance(line, str) and line.startswith(expected), 'missing or out of order')
    match = re.fullmatch(r'([1-5][0-9]{2}) bytes (0|[1-9][0-9]{0,7}) sha256 ([0-9a-f]{64}) (.+)', line[len(expected):])
    require(match, 'invalid observation')
    status, size, digest = int(match[1]), int(match[2]), match[3]
    require(size <= HTTP_READ_LIMIT and (size == 0) == (digest == hashlib.sha256(b'').hexdigest()), 'invalid body evidence')
    headers = json.loads(match[4], object_pairs_hook=k02_object)
    require(isinstance(headers, dict) and headers.keys() == set(K02_HEADERS), 'missing headers')
    if headers['Refresh'] == 'absent':
        headers['Refresh'] = []
    else:
        require(headers['Refresh'], 'ambiguous Refresh')
    require(all(isinstance(values, list) and all(isinstance(v, str) for v in values)
                for values in headers.values()), 'invalid headers')
    result = dict(k02_public(path, status, headers), status=status, bytes=size, sha256=digest)
    route = path.partition('?')[0]
    if method == 'OPTIONS' and (path in K02_PUBLIC_OPTIONS or path in K02_PROTECTED_OPTIONS):
        k02_implicit(path, status, size, digest, headers, K02_PUBLIC_OPTIONS.get(path))
    if method == 'OPTIONS' and route.rstrip('/') in K02_CHAT:
        if route.endswith('/'):
            require(status == 308 and headers['Location'] == [route[:-1] + path[len(route):]], 'chat slash redirect')
        else:
            require(status == 200 and size == 0 and headers['Access-Control-Allow-Methods'] == ['GET, POST, OPTIONS'],
                    'invalid chat OPTIONS')
    if k03_missing(method, path):
        result['boundary'] = evidence['boundary']
        if status == 413 or evidence['boundary'] == 'unclassified':
            require(status == 413 and evidence['boundary'] == 'unclassified'
                    and item['payload'] == {'padded_json_bytes': K02_EXTRACTOR_OVER}, 'unknown K03 boundary')
        elif evidence['boundary'] == 'pre-handler-response':
            require(status == 401, 'unexpected guard response')
        else:
            require(status == (400 if item['payload'] == '' else 401), 'unexpected chat handler response')
    return result


# Only independently verified full snapshot digests belong here; no Node K02 collector yet.
K02_TRUSTED_PAIRS = frozenset()
K02_RUST_SOURCE = 'health.integration.rust.k02.v6'
K02_NODE_SOURCE = 'health.integration.node.k02.v6'


def compare_k02(node, rust):
    inputs = k02_inputs()
    cases = [(item['method'], item['path']) for item in inputs]
    missing = ['K02 insufficient evidence: independently verified Node and Rust captures required']
    for side, source in ((node, K02_NODE_SOURCE), (rust, K02_RUST_SOURCE)):
        if not isinstance(side, dict) or not k02_origin(side.get('provenance')):
            return missing
        require(side.keys() == {'inputs', 'initial', 'input_sha256', 'initial_sha256', 'observations', 'provenance'}, 'snapshot')
        require(side['provenance']['collector'] == source, 'invalid origin')
    if any(node['provenance'][key] == rust['provenance'][key] for key in rust['provenance']):
        return ['K02 insufficient evidence: duplicate collector, build or run']
    if (rust['provenance']['collector'] != K02_RUST_SOURCE
            or (k02_digest(node), k02_digest(rust)) not in K02_TRUSTED_PAIRS):
        return missing
    for side in (node, rust):
        require(side['inputs'] == inputs and side['input_sha256'] == k02_digest(side['inputs']), 'invalid inputs')
        k02_validate_state(side['initial'])
        require(side['initial_sha256'] == k02_digest(side['initial']), 'invalid initial state')
        require(isinstance(side['observations'], list) and len(side['observations']) <= len(cases), 'observations')
    if node['initial'] != rust['initial']:
        return ['K02 insufficient evidence: different initial state']
    issues = []
    for index, case in enumerate(cases):
        label = case[0] + ' ' + case_target(case[1])
        if k03_missing(*case):
            label += ' bytes ' + inputs[index]['headers']['Content-Length']
        rows = []
        for name, side in (('node', node), ('rust', rust)):
            try:
                row = k02_row(side['observations'][index], inputs[index], side['initial_sha256'])
                if row.get('boundary') == 'pre-handler-response':
                    issues.append(f'{label} {name} blocked before handler')
                elif row.get('boundary') == 'unclassified':
                    issues.append(f'{label} {name} HTTP 413; unknown rejection boundary')
                rows.append(row)
            except (IndexError, RuntimeError, ValueError, TypeError, RecursionError):
                issues.append(f'{label} missing or invalid {name} evidence')
        if len(rows) != 2:
            continue
        for field, left in rows[0].items():
            right = rows[1][field]
            if field == 'Refresh':
                left, right = ([] if value == 'absent' else value for value in (left, right))
            if field in K02_HEADERS and ('[redacted]' in left or '[redacted]' in right):
                issues.append(f'{label} redacted {field}')
                if len(left) == len(right) and all(a == b or '[redacted]' in (a, b) for a, b in zip(left, right)):
                    continue
            if left != right:
                issues.append(f'{label} different {field}')
    return issues


if __name__ == '__main__' and sys.argv[1:2] == ['compare-k02']:
    require(sys.flags.isolated and len(sys.argv) == 2, 'use python3 -IB with compare-k02')
    try:
        raw = sys.stdin.buffer.read(K02_LIMIT + 1)
        require(len(raw) <= K02_LIMIT, 'input limit')
        pair = json.loads(raw.decode('utf-8'), object_pairs_hook=k02_object)
        require(isinstance(pair, dict) and pair.keys() == {'node', 'rust'}, 'pair')
        issues = compare_k02(pair['node'], pair['rust'])
    except (RuntimeError, ValueError, TypeError, RecursionError, OSError):
        sys.exit('K02 missing or invalid evidence')
    if issues:
        sys.exit('\n'.join(issues))
    print('K02 observed fields agree only; parity not established')
    sys.exit(0)


def k02_checks(request, base, provenance):
    # exercise() already required the child's sandbox probe before accepting its port.
    provenance['isolation_sha256'] = k02_digest(dict(run=provenance['run_sha256'],
        probe='profile OK', launcher=hashlib.sha256(Path(__file__).read_bytes()).hexdigest()))
    snapshot = collect_k02(request, lambda: k02_state(base), provenance)
    if len(snapshot['observations']) != len(snapshot['inputs']):
        print('K02/K03 blocked: incomplete capture; no comparison snapshot', flush=True)
        return
    snapshot['provenance'] = provenance
    raw = json.dumps(snapshot, separators=(',', ':'))
    require(len(raw) <= (K02_LIMIT - 32) // 2, 'K02 snapshot limit')
    # Keep the comparison schema intact without logging query-bearing snapshots.
    if '?' in raw:
        print('K02 snapshot withheld: query-bearing evidence', flush=True)
        return
    print('K02 rust snapshot', raw, flush=True)


def chat_checks(request, base):
    failures = []
    key = check_usage(base)
    for prefix in CHAT_PREFIXES:
        for endpoint, payload, token, status, message, kind, code in (
            ('/chat/completions', '{}', key, 400, 'Missing model', 'invalid_request_error', 'bad_request'),
            ('/chat/completions', '{', key, 400, 'Invalid JSON body', 'invalid_request_error', 'bad_request'),
            ('/chat/completions', '{}', 'invalid', 401, 'Invalid API key', 'authentication_error', 'invalid_api_key'),
            ('/responses', '{}', None, 401, 'Missing API key', 'authentication_error', 'invalid_api_key'),
            ('/responses', '{}', key, 400, 'Missing model', 'invalid_request_error', 'bad_request'),
            ('/embeddings', '{"model":"openai/synthetic-only"}', key, 400,
             'Missing required field: input', 'invalid_request_error', 'bad_request'),
            ('/search', '{"provider":"tavily","query":"   "}', key, 400,
             'Missing required field: query', 'invalid_request_error', 'bad_request'),
            ('/images/generations', '{"prompt":"probe"}', key, 400,
             'Missing model', 'invalid_request_error', 'bad_request'),
            ('/images/generations', '{"model":"probe"}', key, 400,
             'Missing required field: prompt', 'invalid_request_error', 'bad_request'),
            ('/audio/transcriptions', '{}', key, 400,
             'Invalid multipart form data', 'invalid_request_error', 'bad_request'),
        ):
            path = prefix + endpoint
            actual, body, headers = request(path, 'POST', payload=payload, token=token)
            try:
                matches = (actual == status and headers.get_content_type() == 'application/json' and
                           json.loads(body) == {'error': {'message': message, 'type': kind, 'code': code}})
            except ValueError:
                matches = False
            if not matches:
                failures.append((path, message, status, actual))
            print(message, 'OK' if matches else 'FAIL', flush=True)
        check_usage(base)
    return failures


def provider_checks(request):
    path = '/api/providers'
    payload = json.dumps({'provider': 'ollama-local', 'name': 'isolated-demo'})
    require(request(path)[0] == 401 and request(path, 'POST', payload=payload)[0] == 401, 'provider guard')
    status, _, headers = request('/api/auth/login', 'POST', payload=json.dumps({'password': '123456'}))
    cookie = headers.get('Set-Cookie', '').split(';')[0]
    require(status == 200 and re.fullmatch(r'auth_token=[A-Za-z0-9_.=-]+', cookie), 'provider login')

    def checked(method, expected, data=None):
        status, raw, headers = request(path, method, cookie, data)
        require(status == expected and headers.get_content_type() == 'application/json', 'provider response')
        require(not re.search(rb'"(?:apiKey|accessToken|refreshToken|idToken|sessionToken|cookie)"\s*:', raw, re.I),
                'credential field')
        return json.loads(raw)

    require(checked('GET', 200)['connections'] == [], 'initial providers')
    checked('POST', 400, json.dumps({'provider': 'openai'}))
    created = checked('POST', 201, payload)['connection']
    require(isinstance(created.get('id'), str) and created['id'] and created['provider'] == 'ollama-local'
            and created['name'] == 'isolated-demo', 'provider create')
    rows = checked('GET', 200)['connections']
    require(len(rows) == 1 and all(rows[0][key] == created[key] for key in ('id', 'name', 'provider')), 'provider list')
    print('provider guard, validation, create and list OK')


def naming_frames(body, stream):
    frames = [body]
    if stream:
        events = body.split('\n\n')
        require(len(events) == 5 and events[2:] == ['data: null', 'data: [DONE]', '']
                and all(event.startswith('data: ') and '\n' not in event for event in events[:2]), 'naming SSE framing')
        frames = [event[6:] for event in events[:2]]
    values = [json.loads(frame, object_pairs_hook=k02_object) for frame in frames]
    stamp = values[0]['id']
    require(re.fullmatch(r'chatcmpl-[0-9]{13}', stamp), 'naming id')
    for value in values:
        require(value.pop('id') == stamp and type(value['created']) is int
                and value.pop('created') == int(stamp.split('-')[1]) // 1000, 'naming clock')
    return json.dumps(values, sort_keys=True, allow_nan=False)


def claude_naming_frames(body):
    kinds = ('message_start', 'content_block_start', 'content_block_delta',
             'content_block_stop', 'message_delta', 'message_stop')
    frames = body.split('\n\n')
    require(frames[len(kinds):] == ['data: [DONE]', ''], 'Claude SSE terminator')
    values = []
    for kind, frame in zip(kinds, frames):
        lines = frame.split('\n')
        require(len(lines) == 2 and lines[0] == 'event: ' + kind and lines[1].startswith('data: '),
                'Claude SSE framing ' + kind)
        value = json.loads(lines[1][6:], object_pairs_hook=k02_object)
        require(value['type'] == kind, 'Claude SSE event ' + kind)
        values.append(value)
    require(re.fullmatch(r'[0-9]{13}', values[0]['message'].pop('id')), 'Claude naming id')
    return json.dumps(values, sort_keys=True, allow_nan=False)


def claude_reference(folder, digest=None):
    ref = ROOT / '.sandbox/node-parity' / folder / 'node.json'
    require(ref.resolve(strict=True) == ref, 'Claude naming reference path')
    with os.fdopen(os.open(ref, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as source:
        info = os.fstat(source.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and info.st_nlink == 1
                and stat.S_IMODE(info.st_mode) == 0o400 and info.st_size < 65536, 'Claude naming reference')
        raw = source.read(65536)
    if digest is not None:
        require(hashlib.sha256(raw).hexdigest() == digest, 'Claude naming reference digest')
    return json.loads(raw)


def claude_naming_json(body):
    message = json.loads(body, object_pairs_hook=k02_object)
    require(isinstance(message, dict) and re.fullmatch(r'[0-9]{13}', message.pop('id')), 'Claude JSON id')
    return message


def claude_naming_cases():
    cases = claude_reference('results-bpr6evh3', 'aec98f2f10a7b3bd6072f55f57d7b0eaab138dc32c6e749d1557834b9d078c40')
    responses = claude_reference('results-jbjsfmy4', '67fd82afe9671a3adbfbb3d21d9553531b54977e3c7bf935185748d5a04aa1ec')
    observed = claude_reference('results-2h9i_y2c', 'f1fb1e512c89f811b938c78fbe69c9b4540a76c743687e3819d64e6d1cc4d10e')
    names = {'naming-claude-sse': 'Một hai ba', 'naming-claude-blocks-sse': 'Đầu hai ba',
             'naming-claude-shadowed-sse': None}
    require(cases.keys() == names.keys(), 'Claude naming cases')
    for name, title in names.items():
        case = cases[name]
        payload = case['request']
        require(case['ccFilterNaming'] is True and payload['stream'] is True
                and payload['model'] == 'openai/naming-offline' and set(payload) == {'model', 'stream', 'system', 'messages'}
                and case['status'] == (200 if title else 404), 'Claude naming oracle ' + name)
        headers = {'access-control-allow-origin': '*', 'content-type': 'application/json'}
        if title:
            headers.update({'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'connection': 'keep-alive'})
            events = json.loads(claude_naming_frames(case['body']))
            require(json.loads(events[2]['delta']['text']) == {'isNewTopic': True, 'title': title}
                    and events[4]['delta'] == {'stop_reason': 'end_turn'}
                    and events[4]['usage'] == {'input_tokens': 1, 'output_tokens': 1}, 'Claude naming result')
        else:
            require(json.loads(case['body'])['error']['code'] == 'model_not_found', 'Claude naming error')
        require(case['headers'] == headers, 'Claude naming headers')
        label = name[:-3] + 'json'
        row = observed[label]
        require(row['status'] == case['status'] and row['json'] and row['parsed'] and row['corsStar']
                and not row['cookie'], 'Claude JSON response ' + label)
        expected = responses[label]
        require(expected['method'] == 'POST' and expected['path'] == '/api/v1/chat/completions'
                and expected['ccFilterNaming'] is True and expected['requireApiKey'] is True
                and expected['request'] == dict(payload, stream=False) and expected['status'] == row['status']
                and expected['headers'] == {'access-control-allow-origin': '*', 'content-type': 'application/json'},
                'Claude JSON oracle ' + label)
        if title:
            require(row['contentLength'] == 0 and row['assistant'] and row['modelMatches'], 'Claude JSON content')
            # Node merges delta usage but keeps message_start input_tokens and empty content.
            message = events[0]['message']
            require(message['content'] == [] and message['usage']['input_tokens'] == 0, 'Claude JSON start')
            derived = dict(message, usage=dict(events[4]['usage'], input_tokens=message['usage']['input_tokens']))
            require(k02_digest(claude_naming_json(expected['body'])) == k02_digest(derived), 'Claude JSON message')
        else:
            require(row['modelNotFound'] and row['noCredentials'], 'Claude JSON error')
            require(expected['body'] == case['body'], 'Claude JSON error body')
        cases[label] = expected
    return cases


def naming_projection(body, stream, claude):
    if claude and not stream:
        message = claude_naming_json(body)
        projection = {}
        for field in ('content', 'usage', 'stop_reason', 'stop_sequence'):
            projection[field] = k02_digest(message.pop(field)) if field in message else None
        return dict(projection, payload=k02_digest(message))
    normalized = claude_naming_frames(body) if claude else naming_frames(body, stream)
    rows = json.loads(normalized)
    usage = []
    for index, row in enumerate(rows):
        for location, value in (('event', row), ('message', row.get('message'))):
            if isinstance(value, dict) and 'usage' in value:
                usage.append((index, location, value.pop('usage')))
    return dict(payload=k02_digest(rows), usage=k02_digest(usage), usage_count=len(usage))


def naming_checks(request, base, cookie, build, run):
    cases = claude_reference('results-xkpqdnhe', '57eaa942fbc94b40c17d6c6c7d210c4ddb8977567f94e50055a92b34d9eb1382')
    key = check_usage(base)
    require(request('/api/settings', 'PATCH', cookie, json.dumps({'ccFilterNaming': True}))[0] == 200,
            'enable local naming')
    status, body, _ = request('/api/settings', cookie=cookie)
    settings = json.loads(body)
    require(status == 200 and settings.get('ccFilterNaming') is True and settings.get('requireApiKey') is True,
            'authenticated naming settings')
    failures = []
    claude = claude_naming_cases()
    selected = {}
    for label in ('', 'unicode-', 'blocks-', 'blank-'):
        for mode in ('json', 'sse'):
            name = 'naming-' + label + mode
            case = cases[name]
            require(case['ccFilterNaming'] is True and case['status'] == 200
                    and case['request']['stream'] is (mode == 'sse'), 'naming oracle')
            selected[name] = case
    selected.update(claude)
    print('K01 incomplete: local naming only; no executor, cancellation or persisted chat comparison', flush=True)
    for path in ('/v1/chat/completions', '/api/v1/chat/completions'):
        for name, case in selected.items():
            stream = case['request']['stream']
            record = dict(path=path, case=name, build_sha256=build, run_sha256=run,
                          request_sha256=k02_digest(case['request']), before={}, after={},
                          scope='local naming', differences=[], guards=[])
            differences = record['differences']
            if case['status'] == 200:
                record['node'] = naming_projection(case['body'], stream, name in claude)
            received = False
            try:
                check_usage(base, capture=record['before'])
                status, body, headers = request(path, 'POST', cookie, json.dumps(case['request']), key, naming=True)
                record['status'] = status
                check_usage(base, capture=record['after'])
                received = True
                actual = sorted((k.lower(), v) for k, v in headers.items()
                                if k.lower() not in ('date', 'content-length', 'transfer-encoding'))
                if status != case['status']:
                    differences.append('status')
                if actual != sorted(case['headers'].items()):
                    differences.append('headers')
                if status != case['status']:
                    continue
                if status == 404:
                    if body != case['body'].encode('utf-8'):
                        differences.append('error body')
                else:
                    record['rust'] = naming_projection(body.decode('utf-8'), stream, name in claude)
                    differences.extend(field for field, value in record['node'].items() if record['rust'][field] != value)
            except (ValueError, KeyError, IndexError, TypeError, AttributeError, RuntimeError, RecursionError):
                if not received:
                    record['blocked'] = 'usage or transport guard'
                    raise
                differences.append('invalid framing or payload')
            finally:
                print('K01 observation only', json.dumps(record, separators=(',', ':')), flush=True)
                if differences:
                    failures.append((path, name, 'observed mismatch', differences))
    return failures


def integrated_checks(proc, port, files, stage, base):
    def request(path, method='GET', cookie=None, payload=None, token=None, naming=False, forwarded_https=False, probe_headers=None):
        trace = {} if probe_headers is not None else None
        try:
            return send_request(path, method, cookie, payload, token, naming, forwarded_https, probe_headers, trace)
        finally:
            if trace is not None:
                k02_trace(method, path, probe_headers, authenticated=bool(cookie), **trace)

    def send_request(path, method, cookie, payload, token, naming, forwarded_https, probe_headers, trace):
        require(proc.poll() is None, 'child stopped')
        with closing(http.client.HTTPConnection('127.0.0.1', port, timeout=3)) as conn:
            conn.connect()
            if trace is not None:
                trace['phase'] = 'not_sent'
            require(proc.poll() is None, 'lost child')
            headers = probe_headers if probe_headers is not None else {'Connection':'close', 'Content-Type':'application/json'}
            if forwarded_https:
                headers['X-Forwarded-Proto'] = 'https'
            if naming:
                headers.pop('Connection')
                headers['User-Agent'] = 'claude-cli/offline'
                headers['Accept'] = 'text/event-stream' if json.loads(payload)['stream'] else 'application/json'
            if cookie:
                headers['Cookie'] = cookie
            if token:
                headers['Authorization'] = 'Bearer ' + token
            oversized = (probe_headers is not None and k03_missing(method, path)
                         and headers.get('Content-Length') == str(K02_EXTRACTOR_OVER))
            interrupted = False
            if trace is not None:
                trace['phase'] = 'sending_headers'
                conn.request(method, path, None, headers)
                if payload:
                    trace.update(phase='sending_body', interrupted=True)
            if oversized:
                for block in payload:
                    if select.select([conn.sock], [], [], 0)[0]:
                        interrupted = True
                        break
                    try:
                        conn.send(block)
                    except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                        interrupted = True
                        break
            elif trace is None:
                conn.request(method, path, payload, headers)
            elif payload:
                conn.send(payload.encode('latin-1'))
            if trace is not None:
                # A local write does not establish how much the peer received.
                trace.update(phase='awaiting_response', interrupted=interrupted)
            with conn.getresponse() as res:
                if trace is not None:
                    trace.update(phase='reading_response', response=res)
                if oversized and res.status == 413:
                    print(method, case_target(path), 'HTTP 413; boundary unknown; upload interrupted', interrupted, flush=True)
                require(not interrupted or res.status == 413, 'incomplete K03 upload')
                limit = HTTP_READ_LIMIT
                expected = res.length
                try:
                    body = res.read(limit)
                except (http.client.HTTPException, OSError):
                    raise RuntimeError('insufficient response data: read failed') from None
                # Without a framed length, reaching the cap does not prove EOF.
                complete = len(body) == expected if expected is not None else len(body) < limit
                require(complete, 'insufficient response data: truncated or read limit reached')
                if trace is not None:
                    trace.update(phase='response_read', complete=True)
                else:
                    print(method, case_target(path), res.status, flush=True)
                return res.status, body, res.headers

    if stage == 'providers':
        return provider_checks(request)
    if RESTART:
        path = '/api/settings'
        require(request(path)[0] == 401, 'settings guard')
        status, _, headers = request('/api/auth/login', 'POST', payload=json.dumps({'password': '123456'}))
        cookie = headers.get('Set-Cookie', '').split(';')[0]
        require(status == 200 and re.fullmatch(r'auth_token=[A-Za-z0-9_.=-]+', cookie), 'settings login')

        def read_limit():
            status, raw, headers = request(path, cookie=cookie)
            require(status == 200 and headers.get_content_type() == 'application/json', 'settings response')
            limit = json.loads(raw)[SETTING]
            require(type(limit) is int, 'settings limit type')
            return limit

        if stage == 'first':
            require(read_limit() != SAVED_LIMIT, 'settings already set')
            require(request(path, 'PATCH', cookie, json.dumps({SETTING: SAVED_LIMIT}))[0] == 200, 'settings save')
        require(read_limit() == SAVED_LIMIT, 'settings readback ' + stage)
        usage_path = '/api/usage/history'
        require(request(usage_path)[0] == 401, 'usage guard ' + stage)
        status, raw, headers = request(usage_path, cookie=cookie)
        require(status == 200 and headers.get_content_type() == 'application/json', 'usage response ' + stage)
        report = json.loads(raw)
        totals = tuple(report.get(k) for k in ('totalRequests', 'totalPromptTokens',
                                               'totalCompletionTokens', 'totalCachedTokens'))
        require(all(type(n) is int and n >= 0 for n in totals), 'usage totals ' + stage)
        cost = usage_cost(report.get('totalCost'))
        with closing(snapshot_db(base, stopped=False)) as db:
            usage = restart_usage(db)
        require(totals == usage[:4] and math.isclose(cost, usage[4], rel_tol=1e-12), 'usage API vs SQLite ' + stage)
        print(stage, 'usage API requests/input/output/cached/cost', *totals, cost, flush=True)
        return usage, cost

    def page(path, mime, cookie=None):
        status, body, headers = request(path, cookie=cookie)
        if stage == 'control':
            require(status == 404 and not body, 'control 404')
            return
        expected = files['/index.html'] if mime == 'text/html' else files[path]
        require(status == 200 and body == expected and headers.get_content_type() == mime, 'asset mismatch')

    def redirect(path, target, cookie=None):
        status, _, headers = request(path, cookie=cookie)
        require(status == 307 and headers.get_all('Location') == [target], 'internal redirect ' + case_target(path))

    def auth_status(cookie=None):
        status, raw, headers = request('/api/auth/status', cookie=cookie)
        require(status == 200 and headers.get_content_type() == 'application/json'
                and headers.get_all('Cache-Control') == ['no-store'], 'auth status headers')
        data = json.loads(raw)
        require(isinstance(data, dict) and data.get('authenticated') is bool(cookie)
                and data.get('requireLogin') is True and data.get('hasPassword') is False
                and data.get('authMode') == 'password' and data.get('loginMethod') == 'Password',
                'auth status session')

    def login_cookie(headers, secure):
        values = headers.get_all('Set-Cookie', [])
        require(len(values) == 1 and headers.get_all('Cache-Control') == ['no-store'], 'login headers')
        pair, *attrs = (part.strip() for part in values[0].split(';'))
        expected = ['Path=/', 'Max-Age=86400', 'HttpOnly', 'SameSite=Lax']
        if secure:
            expected.append('Secure')
        require(re.fullmatch(r'auth_token=[A-Za-z0-9_.=-]+', pair) and sorted(attrs) == sorted(expected),
                'login cookie attributes')

    if not NAMING:
        redirect('/', '/dashboard')
        redirect('/dashboard', '/login')
        page('/login', 'text/html')
    auth_status()
    if not NAMING:
        assets = re.findall(rb'(?:src|href)="(/assets/[a-zA-Z0-9_.-]+\.(?:css|js))"', files['/index.html'])
        require(sorted(Path(v.decode()).suffix for v in assets) == ['.css','.js'], 'HTML assets')

    def vite_assets(cookie=None):
        for name in assets:
            page(name.decode(), 'text/css' if name.endswith(b'.css') else 'text/javascript', cookie)

    if not NAMING:
        vite_assets()
        page('/manifest.webmanifest', 'application/manifest+json')
        page('/sw.js', 'text/javascript')
    deep_links = ('/dashboard/settings/pricing', '/dashboard/media-providers/combo/demo',
                     '/dashboard/media-providers/image/demo') if stage == 'integration' else ()

    def check_trailing_slash(path, cookie=None):
        for query in ('', '?view=details&tab=usage'):
            url = path + '/' + query
            status, _, headers = request(url, cookie=cookie)
            require(status == 308 and headers.get_all('Location') == [path + query],
                    'dashboard canonical redirect ' + case_target(url))

    for path in deep_links:
        check_trailing_slash(path)
        redirect(path, '/login')
        redirect(path + '?view=details&tab=usage', '/login')
    if NAMING:
        require(request('/api/settings')[0] == 401, 'settings guard')
        print('Local observation only; K02/K03 not run; provider sends unobserved', flush=True)
    else:
        require(request('/dashboard')[0] == 307, 'guard')
    if stage in ('integration', 'naming'):
        binary = base / ('9router' if NAMING else 'bundle/9router')
        build = hashlib.sha256(binary.read_bytes()).hexdigest()
        run = k02_digest(dict(workspace=base.name, pid=proc.pid, port=port, created=base.stat().st_ctime_ns))
    if stage == 'integration':
        k02_checks(request, base, dict(collector=K02_RUST_SOURCE, build_sha256=build, run_sha256=run))
    status, _, headers = request('/api/auth/login', 'POST', payload=json.dumps({'password': '123456'}),
                                 forwarded_https=True)
    require(status == 200, 'forwarded https login')
    login_cookie(headers, secure=True)
    status, _, headers = request('/api/auth/login', 'POST', payload=json.dumps({'password': '123456'}))
    cookie = headers.get('Set-Cookie', '').split(';')[0]
    require(status == 200 and re.fullmatch(r'auth_token=[A-Za-z0-9_.=-]+', cookie), 'login')
    login_cookie(headers, secure=False)
    auth_status(cookie)
    if not NAMING:
        redirect('/', '/dashboard', cookie)
    require(request('/api/settings', cookie=cookie)[0] == 200, 'session')
    if not NAMING:
        for path in ('/dashboard', '/dashboard/providers/demo'):
            page(path, 'text/html', cookie)
    if stage == 'integration':
        # Keep the real session outside the anonymous K02 snapshot.
        def read_state():
            return k02_state(base)

        _, baseline = k02_checkpoint(read_state)
        for path in K02_PROTECTED_OPTIONS:
            _, before_sha256 = k02_checkpoint(read_state, baseline)
            status, body, headers = request(path, 'OPTIONS', cookie=cookie,
                                            probe_headers={'Connection': 'close', 'Content-Type': 'application/json'})
            observed = {name: headers.get_all(name, []) for name in K02_HEADERS}
            print(K02_LABEL, 'authenticated OPTIONS', path, status, 'bytes', len(body),
                  json.dumps(k02_public(path, status, observed)), flush=True)
            k02_implicit(path, status, len(body), hashlib.sha256(body).hexdigest(), observed, 'GET, HEAD, OPTIONS, POST')
            k02_checkpoint(read_state, before_sha256)
        for path in deep_links:
            check_trailing_slash(path, cookie)
            page(path, 'text/html', cookie)
            page(path, 'text/html', cookie)  # Reload the same deep link over a fresh connection.
        vite_assets(cookie)
    failures = []
    if stage in ('integration', 'naming'):
        try:
            failures = naming_checks(request, base, cookie, build, run)
        except (RuntimeError, ValueError, LookupError, TypeError, AttributeError, OSError,
                http.client.HTTPException, sqlite3.Error, RecursionError) as exc:
            failures.append(('K01 incomplete capture or guard failure', type(exc).__name__))
            print('naming checks failed', type(exc).__name__, flush=True)
    status, _, headers = request('/api/auth/logout', 'POST', cookie)
    require(status == 200, 'logout')
    names = ('auth_token', 'oidc_state', 'oidc_nonce', 'oidc_code_verifier')
    cleared = [name + '=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT' for name in names]
    require(headers.get_all('Cache-Control') == ['no-store'] and headers.get_all('Set-Cookie') == cleared,
            'logout cookie expiry')
    auth_status()
    if not NAMING:
        redirect('/', '/dashboard')
        redirect('/dashboard', '/login')
        page('/login', 'text/html')
    print('auth status, HTTP + forwarded HTTPS login, logout expiry OK', flush=True)
    require(request('/api/settings')[0] == 401, 'anonymous')
    if NAMING:
        return failures
    if stage == 'integration':
        failures.extend(chat_checks(request, base))
    print('confirmed', stage, 'direct read OK;', 'parent open denied' if stage == 'control' else 'openat + MIME + bytes OK')
    return failures


def quota_db(base, mode):
    path = base / 'data/db/data.sqlite'
    require(path.resolve(strict=True) == path and path.is_file() and path.stat().st_nlink == 1, 'quota DB')
    db = sqlite3.connect(path.as_uri() + '?mode=' + mode, uri=True, timeout=3)
    db.execute('PRAGMA temp_store=MEMORY')
    return db


def snapshot_db(base, stopped):
    if stopped:
        wal = base / 'data/db/data.sqlite-wal'
        require(not wal.exists() or wal.stat().st_size == 0, 'uncheckpointed WAL')
    return quota_db(base, 'ro&immutable=1' if stopped else 'ro')


def usage_snapshot(base, stopped=False):
    with closing(snapshot_db(base, stopped)) as db:
        return tuple(db.execute('SELECT * FROM ' + table).fetchall() for table in
                     ('usageHistory', 'usageDaily', 'requestDetails')) + (
                     db.execute("SELECT value FROM _meta WHERE key='totalRequestsLifetime'").fetchall(),)


def quota_check(proc, port, base, name, expected):
    required, kind, value = CASES[name]
    key, stamp = 'synthetic-parity-only', '2001-01-01T00:00:00.000Z'
    with closing(quota_db(base, 'rw')) as db, db:
        require(all(not db.execute('SELECT 1 FROM ' + t).fetchone() for t in
                    ('providerConnections', 'apiKeys', 'usageHistory', 'usageDaily', 'requestDetails')), 'dirty DB')
        db.execute("INSERT OR REPLACE INTO settings(id,data) VALUES(1,?)", (json.dumps({'requireApiKey': required}),))
        if DISABLED:
            db.execute("INSERT INTO kv(scope,key,value) VALUES('modelAliases',?,?)", (ALIAS, json.dumps(TARGET)))
            db.execute("""INSERT INTO apiKeys(id,key,name,machineId,isActive,createdAt,accessRestricted,accessAllow)
                VALUES('probe',?,'probe','offline',0,?,1,?)""", (key, stamp, json.dumps(kind)))
        elif ERRORS:
            if kind != 'invalid-key':
                db.execute("""INSERT INTO apiKeys(id,key,name,machineId,isActive,createdAt,accessRestricted,accessAllow)
                    VALUES('probe',?,'probe','offline',1,?,?,'[]')""", (key, stamp, int(kind == 'blocked-model')))
        else:
            db.execute("""INSERT INTO apiKeys(id,key,name,machineId,isActive,createdAt,accessRestricted,
            accessAllow,limitType,limitValue,limitReset,expiresAt)
            VALUES('probe',?,'probe','offline',1,?,1,'[]',?,?,?,?)""",
            (key, stamp, kind, value, 'never' if kind else None, None if kind else stamp))
        if value:
            db.execute("""INSERT INTO usageHistory(timestamp,provider,model,apiKey,promptTokens,
                completionTokens,cost,status,tokens,meta) VALUES(?,'offline','probe',?,6,4,1.25,'success','{}','{}')""", (stamp, key))
    before = usage_snapshot(base)
    require(len(before[0]) == int(bool(value)) and not before[1] and not before[2]
            and before[3] in ([], [('0',)]), 'usage seed')
    fields = ('content-type', 'access-control-allow-origin', 'access-control-allow-methods',
              'access-control-allow-headers', 'set-cookie', 'x-should-retry', 'retry-after')
    with closing(http.client.HTTPConnection('127.0.0.1', port, timeout=3)) as conn:
        conn.connect()
        require(proc.poll() is None, 'lost child')
        headers = {'Content-Type':'application/json', 'Authorization':'Bearer ' + key, 'Connection':'close'}
        body = b'{"model":"offline/probe"}'
        if ERRORS or DISABLED:
            stream = name.endswith('-sse')
            headers['Accept'] = 'text/event-stream' if stream else 'application/json'
            body = json.dumps(dict(model=ALIAS if DISABLED else 'openai/gpt-4o', stream=stream,
                                   messages=[dict(role='user', content='probe')])).encode()
        conn.request('POST', '/api/v1/chat/completions', body, headers)
        with conn.getresponse() as res:
            actual = {'status': res.status, 'bytes': list(res.read(65536)),
                      'headers': [res.getheader(h) for h in fields]}
            extra = set(h.lower() for h in res.headers) - set(fields) - {'date','content-length','connection','transfer-encoding'}
    same = usage_snapshot(base) == before
    print(name, res.status, len(actual['bytes']), 'bytes; mismatches', [k for k in actual if actual[k]!=expected[k]],
          'extra headers', sorted(extra), 'usage rows', len(before[0]), 'unchanged', same, flush=True)
    require(same, 'usage changed')
    matches = actual == expected and not extra
    if DISABLED:
        print('Node status', expected['status'], 'requireApiKey', required, flush=True)
    expected['matches'] = matches
    expected['usage'] = before
    if not matches:
        print('Node mismatch', name, 'expected status', expected['status'], 'actual status', actual['status'], flush=True)


def quota_suite():
    ref = ROOT / '.sandbox/node-parity/results-i9c920ao/node.json'
    digest = 'd331add91f7bdce41d23d5747fc5cda112202ff7172946aa68b2ed0c36d1a7e2'
    if ERRORS:
        ref = ROOT / '.sandbox/node-parity/results-6nwpjc55/node.json'
        digest = '36f1192ee239a38ea1c28dccad0d1448e92397910e8701d28b0e8a19ad70fd8d'
    if DISABLED:
        ref = ROOT / '.sandbox/node-parity/results-wwklyyra/node.json'
        digest = '9d3856bb7ff86794494e4a387d4e1eea7e4dbff948ad789179081171c51d9a69'
    require(ref.resolve(strict=True) == ref and ref.is_file(), 'reference')
    raw = ref.read_bytes()
    require(hashlib.sha256(raw).hexdigest() == digest, 'reference digest')
    cases = json.loads(raw)
    if DISABLED:
        cases = {name: result for name, result in cases.items() if name.startswith('chat-alias-disabled-')}
    require(cases.keys() == CASES.keys(), 'cases')
    failures = []
    for name, expected in cases.items():
        with tempfile.TemporaryDirectory(dir=RUN) as folder:
            supervise(Path(folder), quota_case=(name, expected))
        print(name, 'usage after shutdown OK; removed', not Path(folder).exists(), flush=True)
        if not expected['matches']:
            failures.append(name)
    require(not failures, ('Node mismatch', failures))


def exercise(proc, files, stage, base, owned):
    require(line(proc) == b'profile OK\n', 'sandbox probe')
    match = re.fullmatch(rb'9router listening on http://127\.0\.0\.1:([1-9]\d{0,4})\n', line(proc))
    require(match and int(match[1]) <= 65535 and proc.poll() is None, 'listener')
    port = int(match[1])
    listeners = subprocess.check_output(['/usr/sbin/lsof', '-nP', '-a', '-p', str(proc.pid),
                                         '-iTCP', '-sTCP:LISTEN', '-Fn'], env={'LC_ALL': 'C'}, timeout=3)
    fields = [field for field in listeners.decode().splitlines() if field.startswith(('p', 'n'))]
    require(fields == [f'p{proc.pid}', f'n127.0.0.1:{port}'], ('listener owner', fields))
    require(proc.poll() is None, 'lost listener owner')
    owned['listener'] = ('127.0.0.1', port)
    print('profile OK; pid', proc.pid, 'loopback', port, flush=True)
    if QUOTA:
        quota_check(proc, port, base, *files)
        stop_service(proc)
        return
    for method, status, body in [('GET', 200, b'{"ok":true}'), ('HEAD', 200, b''), ('OPTIONS', 204, b'')]:
        require(proc.poll() is None, 'child stopped')
        with socket.socket() as sock:
            sock.settimeout(3)
            sock.connect(('127.0.0.1', port))
            require(proc.poll() is None, 'lost child')
            sock.sendall(f'{method} /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n'.encode())
            with http.client.HTTPResponse(sock) as res:
                res.begin()
                require(res.status == status and res.read(128) == body, method)
                for header, value in [('Origin', '*'), ('Methods', 'GET, OPTIONS'), ('Headers', '*')]:
                    require(res.getheader('Access-Control-Allow-' + header) == value, header)
                print(method, status, 'body+CORS OK')
    failures = []
    if INTEGRATION or PROVIDERS or NAMING or RESTART:
        failures = integrated_checks(proc, port, files, stage, base)
    elif files:
        web_checks(proc,port,files)
    stop_service(proc)
    return failures


def stop_service(proc):
    proc.terminate()
    status = proc.wait(timeout=12)
    require(status == 0, ('unclean shutdown', status))
    # Non-interactive --skip-update selects foreground tray fallback.
    notice = b'No tray icon available; server running in the foreground.\n'
    stderr = proc.stderr.readall()
    termination = b'Exiting... (SIGTERM)\n'
    # Darwin provider and restart checks use DEVNULL stdin, --skip-update and POSIX terminate().
    expected = (notice + termination,) if (PROVIDERS or NAMING or RESTART) and not DIRECT else (b'', notice)
    if stderr not in expected:
        kind = {termination: 'SIGTERM', notice + termination: 'tray+SIGTERM'}.get(stderr, 'unknown')
        raise RuntimeError(f'unexpected stderr: kind={kind} bytes={len(stderr)} exit={status}')
    if stderr:
        print('expected tray fallback notice')
    print('SIGTERM exit 0')


def direct_bytes(path, mode):
    require(path.resolve(strict=True) == path, 'direct path')
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    workspace = DIRECT_WORK if path == DIRECT_SOURCE else None
    anchor = ROOT if path.is_relative_to(ROOT) else workspace
    if workspace is not None:
        private(workspace)
    folder = os.open(anchor, flags | os.O_DIRECTORY)
    directory = anchor
    try:
        for part in (None, *path.parent.relative_to(anchor).parts):
            if part is not None:
                require(part != '..', 'direct path')
                child = os.open(part, flags | os.O_DIRECTORY, dir_fd=folder)
                os.close(folder)
                folder = child
                directory = directory / part
            info = os.fstat(folder)
            require(info.st_uid == os.getuid() and not info.st_mode & 0o022, 'direct directory')
            if directory == workspace:
                require(stat.S_IMODE(info.st_mode) == 0o700, 'direct workspace mode')
        with os.fdopen(os.open(path.name, flags, dir_fd=folder), 'rb') as src:
            info = os.fstat(src.fileno())
            require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and info.st_nlink == 1
                    and stat.S_IMODE(info.st_mode) == mode and info.st_size == DIRECT_SIZE, 'direct executable')
            data = src.read(DIRECT_SIZE + 1)
            require(len(data) == DIRECT_SIZE and hashlib.sha256(data).hexdigest() == DIRECT_SHA, 'direct SHA256 or size')
            after = path.lstat()
            require(os.path.samestat(info, after) and after.st_mode == info.st_mode and after.st_uid == info.st_uid
                    and after.st_nlink == 1 and after.st_size == info.st_size, 'direct executable changed')
            return info, data
    finally:
        os.close(folder)


def direct_snapshot(folder):
    private(folder)
    source = DIRECT_SOURCE
    mode = stat.S_IMODE(source.lstat().st_mode)
    require(mode == 0o755 or (mode == 0o700 and os.getuid() == os.geteuid()), 'direct source mode')
    info, data = direct_bytes(source, mode)
    target = folder / 'router9'
    with os.fdopen(os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o500), 'wb') as out:
        out.write(data)
        written = os.fstat(out.fileno())
    current, original = direct_bytes(source, mode)
    copied, snapshot = direct_bytes(target, 0o500)
    require(os.path.samestat(info, current) and os.path.samestat(written, copied)
            and original == data == snapshot, 'direct copy')
    folder.chmod(0o500)
    print('direct source + snapshot SHA256', DIRECT_SHA, 'bytes', DIRECT_SIZE, flush=True)
    return target


USAGE_FIELDS = ('requests', 'promptTokens', 'completionTokens', 'cachedTokens')


def node_usage():
    source = ROOT / '.sandbox/node-parity/results-hz1t1uja/node.json'
    require(source.resolve(strict=True) == source and source.is_file() and source.stat().st_size < 65536, 'oracle path')
    raw = source.read_bytes()
    digest = hashlib.sha256(raw).hexdigest()
    require(digest == 'dd912368579befc5d37b320c2d593abcd03e71f3c1c6f4ab42f11914d4f00ca5', 'oracle SHA256')
    oracle = json.loads(raw)
    saved = oracle['usage-write']
    require(saved == oracle['usage-reopen'] and saved['lifetime'] == len(saved['history']) > 0, 'Node restart')
    days = {row['dateKey']: row['day'] for row in saved['days']}
    require(len(days) == len(saved['days']) and sum(usage_cost(day['cost']) for day in days.values()) > 0,
            'Node daily data')
    print('Node usage-write == usage-reopen SHA256', digest, flush=True)
    return dict(history=saved['history'], dailySummary=days, totalRequestsLifetime=saved['lifetime'])


def supervise(base, trial=None, quota_case=None, snapshot=None, oracle=None):
    log = ROOT / 'progress/build.log'
    private(base)
    info = log.lstat()
    require(log.resolve(strict=True) == log and stat.S_ISREG(info.st_mode)
            and info.st_uid == os.getuid() and not info.st_mode & 0o022, 'build log')
    if DIRECT:
        require(snapshot.parent.parent == RUN and snapshot.name == 'router9', 'direct snapshot')
        record = (None, DIRECT_SHA, str(snapshot))
    elif PROVIDERS or NAMING or RESTART:
        record = re.search(r' 09 ARM64 SHA256=(' + sys.argv[2] + r') path=(\S+) independent 0500 verified$', log.read_text(), re.M)
        require(record, sys.argv[1] + ' provenance')
    elif QUOTA:
        record = re.search(r' 09 ARM64 SHA256=(' + QUOTA_SHA + r') path=(\S+) independent 0500 verified$', log.read_text(), re.M)
        require(record, 'quota provenance')
    else:
        section = log.read_text().split(' 10 cargo build --locked --offline for 09\n')
        require(len(section) > 1, 'missing build')
        latest = re.split(r'\n\d{4}-\d{2}-\d{2}[T ]', section[-1], maxsplit=1)[0]
        record = re.search(r'\nlauncher exit=0\n09 ARM64 SHA256=([0-9a-f]{64}) path=(\S+) mode=0500 dir=0500 independent verified$', latest)
        require(record and '\ncargo build 0 ' in latest, 'missing provenance')
    source = snapshot if DIRECT else BUILD / record[1] / 'router9'
    require(str(source) == record[2] and source.resolve(strict=True) == source, 'build path')
    if PROVIDERS:
        routes = [ROOT / 'src/api/dashboard.rs', ROOT / 'src/api/providers/create.rs', ROOT / 'src/api/providers/mod.rs']
        require(all(source.stat().st_mtime_ns > path.stat().st_mtime_ns for path in routes), 'stale provider build')
    directory = source.parent.stat()
    require(directory.st_uid == os.getuid() and stat.S_IMODE(directory.st_mode) == 0o500, 'build directory')
    app = base / 'bundle' if trial else base
    if trial:
        app.mkdir(mode=0o700)
    binary = app / '9router'
    with os.fdopen(os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as src:
        info = os.fstat(src.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and info.st_nlink == 1
                and stat.S_IMODE(info.st_mode) == 0o500, 'unsafe executable')
        with os.fdopen(os.open(binary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o500), 'wb') as dest:
            data = src.read()
            require(hashlib.sha256(data).hexdigest() == record[1], 'source SHA256')
            dest.write(data)
    require(hashlib.sha256(binary.read_bytes()).hexdigest() == record[1], 'destination SHA256')
    require(stat.S_IMODE(binary.stat().st_mode) == 0o500, 'binary mode')
    print('verified build source', source, flush=True)
    env = {'LC_ALL': 'C'}
    for key, name in [('HOME','home'), ('DATA_DIR','data'), ('TMPDIR','tmp')]:
        (base / name).mkdir(mode=0o700)
        private(base / name)
        env[key] = str(base / name)
    if QUOTA or INTEGRATION or NAMING or DIRECT or RESTART or not sys.argv[1:]:
        env['XDG_CACHE_HOME'] = str(base / 'tmp/cache')
    if QUOTA:
        require(hashlib.sha256(binary.read_bytes()).hexdigest() == QUOTA_SHA, 'quota SHA')
        name, expected = quota_case
        run_service(base, env, sys.argv[1], quota_case)
        require(usage_snapshot(base, stopped=True) == expected['usage'], 'usage after shutdown')
        return
    if NAMING:
        require(hashlib.sha256(binary.read_bytes()).hexdigest() == record[1], 'naming SHA')
        failures = run_service(base, env, 'naming')
        check_usage(base, stopped=True)
        require(not failures, ('naming issues', failures))
        return
    if PROVIDERS:
        require(hashlib.sha256(binary.read_bytes()).hexdigest() == record[1], 'provider SHA')
        run_service(base, env, 'providers')
        with closing(snapshot_db(base, stopped=True)) as db:
            require(db.execute('SELECT provider FROM providerConnections').fetchall() == [('ollama-local',)], 'provider DB')
            require(db.execute('PRAGMA integrity_check').fetchall() == [('ok',)], 'provider integrity')
        print('provider SQLite row and integrity OK')
        return
    if trial or sys.argv[1:] == ['web']:
        require(record[1] == (DIRECT_SHA if DIRECT else 'e8177ca2565acfc863611e96e90ec53e649c6505608cb058f1258d1b6af3d93f'), 'handoff SHA')
        try:
            files=copy_web(app)
            require(hashlib.sha256(binary.read_bytes()).hexdigest()==record[1], 'copy SHA256')
            failures = run_service(base, env, trial or 'web', files)
            if trial == 'integration':
                check_usage(base, stopped=True)
                require(not failures, ('integration issues', failures))
        finally:
            if trial:
                app.chmod(0o700)
            for folder,_,_ in os.walk(app/'web'):
                Path(folder).chmod(0o700)
        return
    data = base / 'data'
    seed = data / 'db.json'
    marker = data / 'db/.migrated-from-json'
    dbfile = data / 'db/data.sqlite'
    expected_days = {}
    digest = None
    if oracle:
        raw = json.dumps(oracle, allow_nan=False).encode()
        with (data / 'usage.json').open('xb') as out:
            out.write(raw)
        digest = hashlib.sha256(raw).hexdigest()
        expected_days = {key: tuple(day[k] for k in USAGE_FIELDS) + (day['cost'],)
                         for key, day in oracle['dailySummary'].items()}
    for stage in ('first', 'second'):
        if stage == 'second':
            require(seed.read_bytes() == fixture('first'), 'legacy input changed')
            seed.unlink()
            with seed.open('xb') as out:
                out.write(fixture(stage))
        require(hashlib.sha256(binary.read_bytes()).hexdigest() == record[1], 'copy SHA256')
        print(stage, 'SHA256', record[1], flush=True)
        live_usage = run_service(base, env, stage, seed_digest=digest if stage == 'first' else None)
        cache = Path(env['XDG_CACHE_HOME'])
        private(cache)
        cache.rmdir()
        for path in data.rglob('*'):
            info = path.lstat()
            require(path.resolve(strict=True) == path and info.st_uid == os.getuid()
                    and (stat.S_ISDIR(info.st_mode) or (stat.S_ISREG(info.st_mode) and info.st_nlink == 1)), 'unsafe data')
        require(marker.is_file() and marker.stat().st_size and dbfile.is_file(), 'migration')
        identity = (dbfile.stat().st_dev, dbfile.stat().st_ino, marker.read_bytes())
        if stage == 'first':
            original = identity
        else:
            require(identity == original, 'DB or migration stamp replaced')
        usage = check_db(base)
        if RESTART:
            require(usage[8] == expected_days and usage[6] == 0, 'daily usage vs oracle ' + stage)
            if oracle:
                require(usage[0] == oracle['totalRequestsLifetime'], 'Node lifetime')
                expected_groups = {key: usage_groups(day) for key, day in oracle['dailySummary'].items()}
                require(usage[10] == expected_groups, 'Node byModel/byAccount/byEndpoint mismatch ' + stage)
                print(stage, 'Node daily and byModel/byAccount/byEndpoint match', flush=True)
            require(live_usage[0] == usage, 'usage changed during shutdown ' + stage)
            if stage == 'first':
                original_usage = live_usage
            else:
                require(live_usage == original_usage, 'usage changed across restart')
                print('restart usage totals, cost and daily stats unchanged' if usage[0] else
                      'restart empty control OK', flush=True)
        print(stage, 'DB inode', identity[1], 'legacy', stage, 'stored first; aliases 0', flush=True)


def usage_cost(value):
    require(type(value) in (int, float) and math.isfinite(value) and value >= 0, 'invalid usage cost')
    return value


def usage_groups(day):
    groups = {}
    for field in ('byModel', 'byAccount', 'byEndpoint'):
        rows = day.get(field)
        require(isinstance(rows, dict) and rows, 'invalid usage ' + field)
        groups[field] = {}
        for name, row in rows.items():
            require(name and isinstance(row, dict), 'invalid usage group')
            counts = tuple(row.get(k) for k in USAGE_FIELDS)
            labels = (row.get('rawModel'), row.get('provider'))
            if field == 'byEndpoint':
                endpoint = row.get('endpoint')
                require(isinstance(endpoint, str) and '?' not in endpoint and '?' not in name,
                        'invalid normalized usage endpoint')
                labels += (endpoint,)
            require(all(type(n) is int and n >= 0 for n in counts), 'usage group counts')
            require(all(isinstance(v, str) and v for v in labels), 'usage group labels')
            groups[field][name] = counts + (usage_cost(row.get('cost')),) + labels
    return groups


def restart_usage(db):
    db.execute('BEGIN')
    fields = USAGE_FIELDS
    history = {}
    for stamp, prompt, completion, cost, raw in db.execute(
            'SELECT timestamp,promptTokens,completionTokens,cost,tokens FROM usageHistory ORDER BY id'):
        instant = datetime.fromisoformat(stamp.removesuffix('Z') + '+00:00' if stamp.endswith('Z') else stamp)
        require(instant.tzinfo is not None, 'usage history timezone')
        key = instant.astimezone().date().isoformat()
        tokens = json.loads(raw)
        cached = tokens.get('cached_tokens') or tokens.get('cache_read_input_tokens') or 0
        counts = history.setdefault(key, [0, 0, 0, 0, 0.0])
        for i, count in enumerate((1, prompt, completion, cached)):
            require(type(count) is int and count >= 0, 'usage history ' + fields[i])
            counts[i] += count
        counts[4] += usage_cost(cost)
    daily = {}
    groups = {}
    for key, raw in db.execute('SELECT dateKey,data FROM usageDaily ORDER BY dateKey'):
        require(key in history and key not in daily, 'unexpected usage day')
        day = json.loads(raw)
        counts = tuple(day.get(field) for field in fields)
        require(all(type(n) is int and n >= 0 for n in counts), 'usage daily counts')
        cost = usage_cost(day.get('cost'))
        require(counts == tuple(history[key][:4]) and math.isclose(cost, history[key][4], rel_tol=1e-12),
                'usage daily vs history')
        daily[key] = counts + (cost,)
        groups[key] = usage_groups(day)
    require(daily.keys() == history.keys(), 'missing usage day')
    totals = tuple(sum(day[i] for day in daily.values()) for i in range(5))
    details, = db.execute('SELECT count(*) FROM requestDetails').fetchone()
    lifetime = usage_lifetime(db)
    require(lifetime == str(totals[0]) or (lifetime is None and totals[0] == 0), 'usage ledger mismatch')
    return totals + (len(daily), details, lifetime, daily, history, groups)


def verify_shutdown(proc, owned):
    require(proc.returncode is not None, 'child not reaped')
    if 'group' in owned:
        try:
            os.killpg(owned['group'], 0)
        except ProcessLookupError:
            pass
        else:
            raise RuntimeError('child process group still present or reused')
    if 'listener' in owned:
        # Bind only; allow TIME_WAIT without sharing a live listener or sending traffic.
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            probe.bind(owned['listener'])
        print('child group gone; loopback bind verified', flush=True)


def run_service(base, env, stage, files=None, seed_digest=None):
    if DIRECT:
        direct_bytes((base / 'bundle' if INTEGRATION else base) / '9router', 0o500)
    with subprocess.Popen([sys.executable, '-IB', str(Path(__file__).resolve()), 'child', stage] + ([seed_digest] if seed_digest else []),
                          cwd=base, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, bufsize=0, close_fds=True, start_new_session=True) as proc:
        owned = {}
        try:
            require(proc.pid > 1 and os.getsid(proc.pid) == os.getpgid(proc.pid) == proc.pid
                    and proc.poll() is None, 'private child session')
            owned['group'] = proc.pid
            return exercise(proc, files, stage, base, owned)
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=12)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()
            verify_shutdown(proc, owned)


def check_db(base):
    files = list((base / 'data').rglob('data.sqlite'))
    require(len(files) == 1 and files[0].resolve() == files[0] and files[0].stat().st_nlink == 1, 'DB path')
    # Only inspect an immutable snapshot after exit with no pending journal frames.
    for suffix in ('-wal', '-journal'):
        sidecar = files[0].with_name(files[0].name + suffix)
        if sidecar.exists():
            print('post-exit', suffix, sidecar.stat().st_size, flush=True)
            require(sidecar.stat().st_size == 0, 'pending SQLite journal')
    with closing(sqlite3.connect(files[0].as_uri() + '?mode=ro&immutable=1', uri=True)) as db:
        db.execute('PRAGMA temp_store=MEMORY')
        require(db.execute('PRAGMA integrity_check').fetchall() == [('ok',)], 'integrity')
        count = db.execute("SELECT count(*) FROM sqlite_master WHERE type='table'").fetchone()[0]
        require(count > 0, 'schema')
        print(files[0].relative_to(base), 'reopened read-only; integrity ok; tables', count)
        rows = db.execute('SELECT data FROM settings WHERE id=1').fetchall()
        require(len(rows) == 1 and json.loads(rows[0][0])['startupMarker'] == 'first', 'marker value')
        require(db.execute("SELECT count(*) FROM kv WHERE scope='modelAliases'").fetchone() == (0,), 'reimport')
        if RESTART:
            limit = json.loads(rows[0][0])[SETTING]
            require(type(limit) is int and limit == SAVED_LIMIT, 'settings not persisted')
            print('saved setting verified in SQLite after shutdown', flush=True)
            usage = restart_usage(db)
            print('post-exit usage requests/input/output/cached/cost/days/details/lifetime', *usage[:8], flush=True)
            return usage


@contextmanager
def health_evidence():
    if not (PROVIDERS or NAMING or DIRECT_RESTART or (K03_RESTART and sys.argv[3:] == ['usage'])):
        yield
        return
    digest = DIRECT_SHA if DIRECT_RESTART else sys.argv[2]
    sample = 'naming_observation' if NAMING else ('providers' if PROVIDERS else 'restart_usage')
    passed = False
    try:
        yield
        passed = True
    finally:
        timestamp = datetime.now(timezone.utc).isoformat(timespec='seconds')
        cleanup = 'verified' if passed else 'unverified'
        row = (f'{timestamp} SHA256={digest} exit={int(not passed)} cleanup={cleanup} '
               f'{sample}={int(passed)}/1\n').encode('ascii')
        path = ROOT / 'progress/health.txt'
        require(path.resolve(strict=True) == path, 'health log path')
        flags = os.O_WRONLY | os.O_APPEND | os.O_NOFOLLOW | os.O_NONBLOCK
        with closing(os.fdopen(os.open(path, flags), 'ab', buffering=0)) as log:
            info = os.fstat(log.fileno())
            require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and info.st_nlink == 1
                    and stat.S_IMODE(info.st_mode) == 0o600, 'unsafe health log')
            require(log.write(row) == len(row), 'incomplete health log')


if __name__ == '__main__':
    require(sys.platform == 'darwin' and sys.flags.isolated, 'use python3 -IB on Darwin')
    os.umask(0o077)
    if sys.argv[1:] in (['child', 'naming'], ['child', 'providers'], ['child', 'disabled'], ['child', 'errors'], ['child', 'quota'], ['child', 'first'], ['child', 'second'], ['child','web'], ['child','control'], ['child','integration']):
        launch()
    else:
        require(DIRECT or PROVIDERS or NAMING or RESTART or sys.argv[1:] in ([],['web'],['integration'],['quota'],['errors'],['disabled']), 'usage')
        private(HEALTH)
        private(RUN)
        if QUOTA:
            quota_suite()
            sys.exit(0)
        with health_evidence():
            for trial in (('control', 'integration') if INTEGRATION else (None,)):
                with tempfile.TemporaryDirectory(dir=RUN) as folder:
                    if DIRECT:
                        with tempfile.TemporaryDirectory(dir=RUN) as temp:
                            try:
                                snapshot = direct_snapshot(Path(temp))
                                supervise(Path(folder), trial, snapshot=snapshot)
                            finally:
                                Path(temp).chmod(0o700)
                    else:
                        supervise(Path(folder), trial)
            if K03_RESTART and sys.argv[3:] == ['usage']:
                with tempfile.TemporaryDirectory(dir=RUN) as folder:
                    supervise(Path(folder), oracle=node_usage())
            if DIRECT_RESTART:
                oracle = node_usage()
                with tempfile.TemporaryDirectory(dir=RUN) as folder, tempfile.TemporaryDirectory(dir=RUN) as temp:
                    try:
                        supervise(Path(folder), snapshot=direct_snapshot(Path(temp)), oracle=oracle)
                    finally:
                        Path(temp).chmod(0o700)
