"""Offline ARM64 policy probe. Never listen or contact external addresses."""
import ctypes as c
import fcntl, os, re, resource, signal, socket, stat, subprocess, sys, tempfile, time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
BASE = ROOT / '.sandbox/browser'
LIB = c.CDLL('/usr/lib/libsandbox.dylib')
LIB.sandbox_check.argtypes = [c.c_int, c.c_char_p, c.c_int]


def require(ok, reason):
    if not ok:
        raise SystemExit(reason)


def isolate():
    for kind, limit in [(resource.RLIMIT_CORE, 0), (resource.RLIMIT_CPU, 4),
                        (resource.RLIMIT_FSIZE, 65536), (resource.RLIMIT_NOFILE, 128)]:
        hard = resource.getrlimit(kind)[1]
        cap = limit if hard == resource.RLIM_INFINITY else min(limit, hard)
        resource.setrlimit(kind, (cap, cap))
    err = c.c_char_p()
    if LIB.sandbox_init(profile.encode(), 0, c.byref(err)):
        os.write(2, err.value or b'sandbox failed')
        os._exit(125)


def verify(pid):
    for op in (b'network-inbound', b'mach-lookup', b'process-fork'):
        require(LIB.sandbox_check(pid, op, 0) == 1, op.decode())
    for path in (ROOT / 'Cargo.toml', BASE / 'home',
                 Path('/Users/fixture/Library/Application Support/Google/Chrome/Default/Cookies'),
                 Path('/Users/fixture/.9router/db.sqlite'), *controls):
        for op in (b'file-read-data', b'file-write-data'):
            rc = LIB.sandbox_check(pid, op, 1, bytes(path))
            require(rc == (0 if path in controls else 1), f'{op} {path}: {rc}')
    print('post-exec: inbound, mach, fork, outside read/write denied; four controls allowed', flush=True)


# Bound but not listening: only the allowed port should reach TCP refusal.
CLIENT = '''
if (process.arch !== 'arm64') process.exit(2);
process.kill(process.pid, 'SIGSTOP');
const net = require('node:net');
function check(port, expected) {
  return new Promise((resolve, reject) => {
    const s = net.connect({host:'127.0.0.1', port:Number(port), family:4});
    s.once('connect', () => { s.destroy(); reject(Error('unexpected listener')); });
    s.once('error', e => {
      console.log(port, e.code);
      if (e.code !== expected) reject(e); else resolve();
    });
  });
}
(async () => {
  await check(process.argv[2], 'EPERM');
  await check(process.argv[1], 'ECONNREFUSED');
})().catch(e => { console.error(e.message); process.exitCode = 1; });
'''

os.umask(0o077)
require(os.uname().machine == 'arm64' and sys.flags.isolated and len(sys.argv) == 2,
        'use arch -arm64 /usr/bin/python3 -I -B probe.py ABSOLUTE_NODE')
node = Path(sys.argv[1]).resolve(strict=True)
for path in (BASE.parent, BASE):
    require(path.resolve() == path and path.stat().st_uid == os.getuid()
            and stat.S_IMODE(path.stat().st_mode) == 0o700, 'unsafe directory')
lock = os.open(BASE, os.O_RDONLY)
fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
with tempfile.TemporaryDirectory(dir=BASE) as job, socket.socket() as target, socket.socket() as other:
    work = Path(job)
    for path in (node, work):
        require(re.fullmatch(r'[a-zA-Z0-9/._+-]+', str(path)), 'unsafe path')
    env = dict(PATH='/usr/bin:/bin', LC_ALL='C', UV_THREADPOOL_SIZE='1')
    controls = []
    for key, name in [('HOME', 'home'), ('DATA_DIR', 'data'), ('TMPDIR', 'tmp'), ('XDG_CACHE_HOME', 'cache')]:
        folder = work / name
        folder.mkdir()
        env[key] = str(folder)
        controls.append(folder / 'control')
        controls[-1].touch(mode=0o600, exist_ok=False)
    env['OPENSSL_CONF'] = str(controls[-1])
    for sock in (target, other):
        sock.bind(('127.0.0.1', 0))
    port, wrong = target.getsockname()[1], other.getsockname()[1]
    require(min(port, wrong) >= 49152 and port != wrong, 'invalid ephemeral ports')
    profile = f'''(version 1)
(deny default)
(import "dyld-support.sb")
(allow sysctl-read file-read-metadata)
(allow signal (target self))
(allow file-read* file-map-executable (subpath "/System/Library" "/usr/lib" "/private/var/db/dyld" "/System/Volumes/Preboot/Cryptexes/OS/System/Library" "/System/Volumes/Preboot/Cryptexes/OS/usr/lib") (literal "/dev/null" "/dev/random" "/dev/urandom"))
(allow file-read* process-exec* file-map-executable (literal "{node}"))
(allow file-read* file-write* (subpath "{work}"))
(deny file-read* (with errno ENOENT) (literal "/private/etc/ssl/openssl.cnf"))
(deny network* mach-lookup process-fork)
(allow network-outbound (remote tcp4 "localhost:{port}"))
'''
    print('reserved without listen: target', port, 'negative', wrong, flush=True)
    args = [str(node), '--v8-pool-size=1', '-e', CLIENT, str(port), str(wrong)]
    with subprocess.Popen(args, env=env, cwd=work, stdin=subprocess.DEVNULL,
                          start_new_session=True, preexec_fn=isolate) as proc:
        try:
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                pid, status = os.waitpid(proc.pid, os.WNOHANG | os.WUNTRACED)
                if not pid:
                    time.sleep(0.02)
                    continue
                if not os.WIFSTOPPED(status):
                    proc.returncode = os.waitstatus_to_exitcode(status)
                    sys.exit(f'blocked before stop: {proc.returncode}')
                require(os.WSTOPSIG(status) == signal.SIGSTOP, 'unexpected stop')
                verify(pid)
                os.kill(pid, signal.SIGCONT)
                try:
                    result = proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    sys.exit('blocked: loopback control timed out')
                require(result == 0, 'loopback mismatch')
                print('loopback controls only; external address and browser tree unverified')
                break
            else:
                sys.exit('missing post-exec stop')
        finally:
            if proc.poll() is None:
                proc.kill()
