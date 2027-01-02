try:
    import signal

    INTERRUPT_EXIT = 130

    if __name__ == '__main__':
        def stop_startup(signum, frame):
            raise SystemExit(INTERRUPT_EXIT)

        signal.signal(signal.SIGINT, stop_startup)
except KeyboardInterrupt:
    raise SystemExit(130) from None

import time

from contextlib import closing
import ctypes as c
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import resource
import sqlite3
import stat
import subprocess
import sys
import tempfile

ROOT = Path(__file__).absolute().parents[2] / '.sandbox/k03/test'
DIRS = dict(HOME='home', DATA_DIR='data', TMPDIR='tmp', XDG_CACHE_HOME='cache',
            CARGO_HOME='cargo', CARGO_TARGET_DIR='target', XDG_CONFIG_HOME='home/config')
LIMITS = {resource.RLIMIT_CORE: 0, resource.RLIMIT_CPU: 3, resource.RLIMIT_NOFILE: 64,
          resource.RLIMIT_FSIZE: 1048576}


def check(ok, label):
    if not ok:
        raise RuntimeError(label)


def private(path, mode):
    info = path.lstat()
    check(os.path.abspath(path) == str(path) and info.st_uid == os.getuid()
          and stat.S_IMODE(info.st_mode) == mode and
          (stat.S_ISDIR(info.st_mode) if mode == 0o700 else
           stat.S_ISREG(info.st_mode) and info.st_nlink == 1), path.name)


def environment(base):
    return dict(PATH='/usr/bin:/bin', LC_ALL='C', CARGO_NET_OFFLINE='true',
                **{k: str(base / v) for k, v in DIRS.items()})


# Mirror schema.rs and migrate.rs here: the sandbox denies project file reads.
STAMP = '2025-01-01T00:00:00Z'
LIFETIME = 'totalRequestsLifetime'


def local_instant(stamp):
    instant = datetime.fromisoformat(stamp.removesuffix('Z') + '+00:00' if stamp.endswith('Z') else stamp)
    check(instant.tzinfo is not None, 'usage timestamp timezone')
    return instant.astimezone()


def daily_fixture(stamp, requests, prompt, completion, cost):
    counts = dict(requests=requests, promptTokens=prompt, completionTokens=completion,
                  cachedTokens=0, cost=cost)
    model = dict(counts, rawModel='model', provider='synthetic')
    day = dict(counts, byProvider={'synthetic': counts}, byModel={'model|synthetic': model},
               byAccount={'c1': model},
               byApiKey={'synthetic-only|model|synthetic': dict(model, apiKey='synthetic-only')},
               byEndpoint={'/fixture|model|synthetic': dict(model, endpoint='/fixture')})
    return local_instant(stamp).date().isoformat(), json.dumps(day, separators=(',', ':'), sort_keys=True)


TABLES = {
    '_meta': ('key TEXT PRIMARY KEY, value TEXT NOT NULL', ('schemaVersion', '1')),
    'settings': ('id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL', (1, '{}')),
    'providerConnections': (
        'id TEXT PRIMARY KEY, provider TEXT NOT NULL, authType TEXT NOT NULL, name TEXT, '
        'email TEXT, priority INTEGER, isActive INTEGER DEFAULT 1, data TEXT NOT NULL, '
        'createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL',
        ('c1', 'synthetic', 'none', 'fixture', None, 1, 1, '{}', STAMP, STAMP)),
    'providerNodes': (
        'id TEXT PRIMARY KEY, type TEXT, name TEXT, data TEXT NOT NULL, '
        'createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL',
        ('n1', 'synthetic', 'fixture', '{}', STAMP, STAMP)),
    'proxyPools': (
        'id TEXT PRIMARY KEY, isActive INTEGER DEFAULT 1, testStatus TEXT, data TEXT NOT NULL, '
        'createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL',
        ('p1', 0, None, '{}', STAMP, STAMP)),
    'apiKeys': (
        'id TEXT PRIMARY KEY, key TEXT UNIQUE NOT NULL, name TEXT, machineId TEXT, '
        'isActive INTEGER DEFAULT 1, createdAt TEXT NOT NULL, accessRestricted INTEGER DEFAULT 0, '
        'accessAllow TEXT, note TEXT, limitType TEXT, limitValue REAL, limitReset TEXT, expiresAt TEXT',
        ('a1', 'synthetic-only', 'fixture', None, 0, STAMP, 1, '[]', None, 'tokens', 25.0, None, STAMP)),
    'combos': (
        'id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, kind TEXT, models TEXT NOT NULL, '
        'createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL',
        ('b1', 'fixture', None, '["synthetic/model"]', STAMP, STAMP)),
    'kv': ('scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (scope,key)',
           ('fixture', 'marker', 'true')),
    'thinkingCache': (
        'key TEXT PRIMARY KEY, kind TEXT NOT NULL, expiresAt INTEGER NOT NULL, '
        'sizeBytes INTEGER NOT NULL, payload TEXT NOT NULL', ('t1', 'fixture', 1893456000000, 2, '{}')),
    'usageHistory': (
        'id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL, provider TEXT, model TEXT, '
        'connectionId TEXT, apiKey TEXT, endpoint TEXT, promptTokens INTEGER DEFAULT 0, '
        'completionTokens INTEGER DEFAULT 0, cost REAL DEFAULT 0, status TEXT, tokens TEXT, meta TEXT',
        (7, STAMP, 'synthetic', 'model', 'c1', 'synthetic-only', '/fixture', 3, 2, 0.125, 'ok',
         '{"completion_tokens":2,"prompt_tokens":3}', '{}')),
    'usageDaily': ('dateKey TEXT PRIMARY KEY, data TEXT NOT NULL', daily_fixture(STAMP, 1, 3, 2, 0.125)),
    'requestDetails': (
        'id TEXT PRIMARY KEY, timestamp TEXT NOT NULL, provider TEXT, model TEXT, '
        'connectionId TEXT, status TEXT, data TEXT NOT NULL',
        ('r1', STAMP, 'synthetic', 'model', 'c1', 'ok', '{"fixture":true}')),
}
INDEXES = {
    'idx_pc_provider': 'providerConnections(provider)',
    'idx_pc_provider_active': 'providerConnections(provider, isActive)',
    'idx_pc_priority': 'providerConnections(provider, priority)',
    'idx_pn_type': 'providerNodes(type)',
    'idx_pp_active': 'proxyPools(isActive)',
    'idx_pp_status': 'proxyPools(testStatus)',
    'idx_ak_key': 'apiKeys(key)',
    'idx_combo_name': 'combos(name)',
    'idx_kv_scope': 'kv(scope)',
    'idx_thinking_expiry': 'thinkingCache(expiresAt, sizeBytes)',
    'idx_uh_ts': 'usageHistory(timestamp DESC)',
    'idx_uh_provider': 'usageHistory(provider)',
    'idx_uh_model': 'usageHistory(model)',
    'idx_uh_conn': 'usageHistory(connectionId)',
    'idx_uh_key_ts': 'usageHistory(apiKey, timestamp)',
    'idx_rd_ts': 'requestDetails(timestamp DESC)',
    'idx_rd_provider': 'requestDetails(provider)',
    'idx_rd_model': 'requestDetails(model)',
    'idx_rd_conn': 'requestDetails(connectionId)',
}


def backup_drill(*, usage, midnight=False):
    folder = Path.cwd() / ('data/k18-usage' if usage else 'data/k18')
    if midnight:
        check(usage, 'midnight requires usage')
        folder = folder.with_name('k18-midnight')
    folder.mkdir(mode=0o700)
    private(folder, 0o700)
    source = folder / 'source.sqlite'
    first = folder / 'snapshot.sqlite'
    final = folder / 'final.sqlite'
    for path in (source, first, final):
        path.touch(mode=0o600, exist_ok=False)
        private(path, 0o600)

    deleted_id = TABLES['usageHistory'][1][0] + 1
    table_sql = {name: f'CREATE TABLE "{name}" ({columns})' for name, (columns, _) in TABLES.items()}
    index_sql = {name: f'CREATE INDEX "{name}" ON {target}' for name, target in INDEXES.items()}
    marker = 'kv'

    fixtures = {name: [row] for name, (_, row) in TABLES.items()}
    fixtures['_meta'].extend([('backupSchemaVersion', '3'), (LIFETIME, '1')])
    fixtures[marker] = []
    fixtures['sqlite_sequence'] = [('usageHistory', deleted_id)]
    row = TABLES[marker][1]
    if usage:
        start = local_instant(STAMP)
        if midnight:
            # Resolve the next local midnight independently of the starting offset.
            next_day = start.date() + timedelta(days=1)
            end = datetime.combine(next_day, datetime.min.time()).astimezone()
        else:
            end = start + timedelta(minutes=1)
        stamp = end.astimezone(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')
        history = (deleted_id + 1, stamp, 'synthetic', 'model', 'c1',
                   'synthetic-only', '/fixture', 5, 4, 0.25, 'ok',
                   '{"completion_tokens":4,"prompt_tokens":5}', '{}')
        if midnight:
            day = daily_fixture(stamp, 1, 5, 4, 0.25)
            check(day[0] == next_day.isoformat(), 'next local day')
            check(local_instant(stamp).time() == datetime.min.time(), 'exact local midnight')
            previous = end.astimezone(timezone.utc) - timedelta(milliseconds=1)
            check(previous.astimezone().date() == start.date(), 'local day boundary')
            before = previous.isoformat(timespec='milliseconds').replace('+00:00', 'Z')
            fixtures['usageHistory'][0] = (fixtures['usageHistory'][0][0], before,
                                           *fixtures['usageHistory'][0][2:])
        else:
            day = daily_fixture(stamp, 2, 8, 6, 0.375)
            check(day[0] == start.date().isoformat(), 'same local day')
        allowed = {
            ('usageHistory', history[:1]): (None, history),
            ('usageDaily', day[:1]): (None if midnight else TABLES['usageDaily'][1], day),
            ('_meta', (LIFETIME,)): ((LIFETIME, '1'), (LIFETIME, '2')),
            ('sqlite_sequence', ('usageHistory',)): (('usageHistory', deleted_id),
                                                     ('usageHistory', history[0])),
        }
    else:
        allowed = {(marker, row[:2]): (None, row)}

    def write_day(con, record):
        if midnight:
            con.execute('INSERT INTO usageDaily VALUES (?,?)', record)
        else:
            date, data = record
            check(con.execute('UPDATE usageDaily SET data=? WHERE dateKey=?', (data, date)).rowcount == 1,
                  'usage daily update')

    def insert_fixture(con, table):
        rows = fixtures[table]
        placeholders = ', '.join('?' for _ in rows[0])
        con.executemany(f'INSERT INTO "{table}" VALUES ({placeholders})', rows)

    def keyed(table, rows):
        # All primary keys lead their row; kv uses both scope and key.
        width = 2 if table == marker else 1
        result = {}
        for row in rows:
            key = row[:width]
            check(None not in key and key not in result, 'invalid key: ' + table)
            result[key] = row
        return result

    def verified_rows(con):
        check(con.execute('PRAGMA integrity_check').fetchall() == [('ok',)], 'integrity')
        tables = dict(con.execute("SELECT name, sql FROM sqlite_master WHERE type='table'"))
        check(len(TABLES) == 12 and set(tables) == set(TABLES) | {'sqlite_sequence'}, 'table set')
        check(all(tables[name] == sql for name, sql in table_sql.items()), 'table definitions')
        indexes = con.execute("SELECT name, sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL")
        check(dict(indexes) == index_sql, 'index definitions')
        return {table: keyed(table, con.execute(f'SELECT * FROM "{table}"')) for table in fixtures}

    def capture(live, path):
        with closing(sqlite3.connect(str(path))) as copy:
            live.backup(copy)
            check(copy.execute('PRAGMA journal_mode=DELETE').fetchone() == ('delete',), 'standalone')
        private(path, 0o600)

    def read_snapshot(path):
        private(path, 0o600)
        with closing(sqlite3.connect(f'file:{path}?mode=ro&immutable=1', uri=True)) as restored:
            return verified_rows(restored)

    initial = {table: keyed(table, rows) for table, rows in fixtures.items()}
    expected = {table: rows.copy() for table, rows in initial.items()}
    for (table, key), (old, new) in allowed.items():
        check(initial[table].get(key) == old, 'fixture baseline')
        expected[table][key] = new
    with closing(sqlite3.connect(str(source), isolation_level=None)) as live:
        check(live.execute('PRAGMA journal_mode=WAL').fetchone() == ('wal',), 'backup wal')
        check(live.execute('PRAGMA wal_autocheckpoint=0').fetchone() == (0,), 'checkpoint')
        # Keep both synthetic transactions in WAL until the snapshots are complete.
        live.execute('BEGIN')
        for table, statement in table_sql.items():
            live.execute(statement)
            if table != marker:
                insert_fixture(live, table)
        # Leave the sequence ahead of MAX(id) to detect a counter rebuilt from surviving rows.
        inserted = live.execute('INSERT INTO usageHistory(timestamp) VALUES (?)', (STAMP,))
        check(inserted.lastrowid == deleted_id, 'usage generated id')
        check(live.execute('DELETE FROM usageHistory WHERE id = ?', (deleted_id,)).rowcount == 1,
              'usage delete')
        for statement in index_sql.values():
            live.execute(statement)
        live.execute('COMMIT')
        wal = folder / 'source.sqlite-wal'
        private(wal, 0o600)
        private(folder / 'source.sqlite-shm', 0o600)
        check(wal.stat().st_size > 32, 'wal frames')
        capture(live, first)
        original = first.read_bytes()
        check(read_snapshot(first) == initial, 'initial fixtures')
        live.execute('BEGIN IMMEDIATE')
        if usage:
            inserted = live.execute('INSERT INTO usageHistory VALUES (NULL,?,?,?,?,?,?,?,?,?,?,?,?)',
                                    history[1:])
            check(inserted.lastrowid == history[0], 'usage sequence advance')
            write_day(live, day)
            live.execute('UPDATE _meta SET value=CAST(value AS INTEGER)+1 WHERE key=?', (LIFETIME,))
        else:
            live.execute('INSERT INTO kv VALUES (?,?,?)', row)
        live.execute('COMMIT')
        check(verified_rows(live) == expected, 'live fixtures')
        capture(live, final)

    final_bytes = final.read_bytes()
    primary = None
    stage = 'verify snapshot delta'
    try:
        before = read_snapshot(first)
        after = read_snapshot(final)
        check(first.read_bytes() == original, 'initial snapshot changed')
        changes = {}
        check(before == initial, 'initial snapshot fixtures')
        for table in fixtures:
            old, new = before[table], after[table]
            for key in old.keys() | new.keys():
                if old.get(key) != new.get(key):
                    changes[table, key] = (old.get(key), new.get(key))
        check(changes == allowed, 'unexpected final transaction delta')
        # SQLite maintains the sequence implicitly, outside total_changes.
        write_count = sum(table != 'sqlite_sequence' for table, key in changes)
        check(after == expected, 'final fixtures')
        class RecoveryConflict(Exception):
            pass

        class InterruptedRecovery(Exception):
            pass

        def apply_delta(con, *, interrupt=False):
            with con:
                con.execute('BEGIN IMMEDIATE')
                current = verified_rows(con)
                if current == after:
                    return
                if current != before:
                    raise RecoveryConflict('divergent recovery state')
                if usage:
                    addition = changes['usageHistory', history[:1]][1]
                    con.execute('INSERT INTO usageHistory VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)', addition)
                    write_day(con, changes['usageDaily', day[:1]][1])
                    key, value = changes['_meta', (LIFETIME,)][1]
                    con.execute('UPDATE _meta SET value=? WHERE key=?', (value, key))
                else:
                    con.execute('INSERT INTO kv VALUES (?,?,?)', changes[marker, row[:2]][1])
                check(verified_rows(con) == after, 'recovery transaction')
                if interrupt:
                    check(con.in_transaction, 'premature recovery commit')
                    raise InterruptedRecovery('before commit')

        stage = 'restore baseline'
        recovery = folder / 'recovery.sqlite'
        started = time.monotonic_ns()
        with recovery.open('xb') as target:
            target.write(original)
        check(read_snapshot(recovery) == before, 'recovery baseline')
        baseline_verified = time.monotonic_ns()

        stage = 'interrupted recovery rollback'
        private(recovery, 0o600)
        with closing(sqlite3.connect(f'file:{recovery}?mode=rw', uri=True)) as dest:
            try:
                apply_delta(dest, interrupt=True)
            except InterruptedRecovery:
                check(not dest.in_transaction and dest.total_changes == write_count and
                      verified_rows(dest) == before, 'recovery rollback')
            else:
                raise RuntimeError('missing recovery interruption')
        check(read_snapshot(recovery) == before, 'reopened rollback')
        rollback_verified = time.monotonic_ns()

        for writes in (write_count, 0):
            stage = 'apply recovery' if writes else 'replay recovery'
            private(recovery, 0o600)
            with closing(sqlite3.connect(f'file:{recovery}?mode=rw', uri=True)) as dest:
                apply_delta(dest)
                check(dest.total_changes == writes, 'recovery write count')
            check(read_snapshot(recovery) == after, 'reopened recovery')
            if writes:
                recovered = time.monotonic_ns()
                case = 'midnight' if midnight else 'usage' if usage else 'kv'
                print(f'synthetic SQLite recovery {case}: baseline_ns={baseline_verified - started} '
                      f'interrupted_rollback_ns={rollback_verified - baseline_verified} '
                      f'retry_ns={recovered - rollback_verified} '
                      f'through_first_verified_reopen_ns={recovered - started}', flush=True)

        stage = 'reject recovery conflict'
        with closing(sqlite3.connect(':memory:')) as conflict:
            with closing(sqlite3.connect(f'file:{first}?mode=ro&immutable=1', uri=True)) as baseline:
                baseline.backup(conflict)
            with conflict:
                if usage:
                    conflict.execute('UPDATE sqlite_sequence SET seq=seq+1 WHERE name=?', ('usageHistory',))
                else:
                    conflict.execute('INSERT INTO kv VALUES (?, ?, ?)', (*row[:2], 'false'))
            divergent = verified_rows(conflict)
            writes = conflict.total_changes
            try:
                apply_delta(conflict)
            except RecoveryConflict:
                check(not conflict.in_transaction and conflict.total_changes == writes and
                      verified_rows(conflict) == divergent, 'conflict changed destination')
            else:
                raise RuntimeError('recovery conflict accepted')
    except BaseException as exc:
        primary = exc
        if not isinstance(exc, Exception):
            raise
        raise ProbeFailure(failure(stage, exc)) from exc
    finally:
        failures = []
        for label, path, contents in (('initial', first, original), ('final', final, final_bytes)):
            try:
                private(path, 0o600)
                check(path.read_bytes() == contents, 'snapshot changed')
            except Exception as exc:
                failures.append(failure(f'verify {label} snapshot unchanged', exc))
        if failures:
            message = '; '.join(failures)
            if primary is None:
                raise ProbeFailure(message)
            print(message, file=sys.stderr)


class ProbeFailure(Exception):
    pass


def failure(stage, exc):
    categories = ((sqlite3.Error, 'SQLite error'), (OSError, 'filesystem or OS error'),
                  (RuntimeError, 'check failed'), (subprocess.TimeoutExpired, 'timeout'),
                  (subprocess.CalledProcessError, 'child failed'))
    category = next((label for kind, label in categories if isinstance(exc, kind)), 'unexpected error')
    return f'{stage}: {category}'


def probe():
    base = Path.cwd()
    expected = environment(base)
    check(set(os.environ) - expected.keys() <= {'__CF_USER_TEXT_ENCODING'}, 'extra env')
    os.environ.pop('__CF_USER_TEXT_ENCODING', None)
    check(base.parent == ROOT / 'run' and dict(os.environ) == environment(base), 'environment')
    for path in [base, *[base / d for d in DIRS.values()]]:
        private(path, 0o700)
    for key, limit in LIMITS.items():
        limit = min([limit] + [n for n in resource.getrlimit(key) if n >= 0])
        print('rlimit', key, limit, flush=True)
        resource.setrlimit(key, (limit, limit))
        check(resource.getrlimit(key) == (limit, limit), 'limit')
    print('env+limits OK', flush=True)
    data = base / 'data'
    db = data / 'sample.sqlite'
    lib = c.CDLL('/usr/lib/libsandbox.dylib')
    lib.sandbox_check.argtypes = [c.c_int, c.c_char_p, c.c_int]
    err = c.c_char_p()
    check(re.fullmatch(r'/[a-zA-Z0-9_./-]+', str(base)), 'path')
    profile = f'(version 1)(deny default)(deny network*)(allow file-read* file-write* (subpath "{data}")(subpath "{base}/tmp"))'
    check(lib.sandbox_init(profile.encode(), 0, c.byref(err)) == 0, err.value)
    for op in (b'network-inbound', b'network-outbound', b'process-fork', b'mach-lookup'):
        check(lib.sandbox_check(os.getpid(), op, 0) == 1, op)
    for path in (Path(__file__), base / 'home/sample'):
        for op in (b'file-write-data', b'file-read-data'):
            check(lib.sandbox_check(os.getpid(), op, 1, os.fsencode(path)) == 1, op)
    print('network+fork+mach denied; outside policy deny', flush=True)
    check(not any(data.iterdir()), 'fresh data directory')
    db.touch(mode=0o600, exist_ok=False)
    private(db, 0o600)
    backup_drill(usage=False)
    backup_drill(usage=True)
    backup_drill(usage=True, midnight=True)
    print('synthetic WAL backup: 12 tables OK', flush=True)
    con = sqlite3.connect(str(db), isolation_level=None)
    try:
        con.execute('PRAGMA temp_store=MEMORY')
        check(con.execute('PRAGMA database_list').fetchone()[2] == str(db), 'db')
        con.execute('PRAGMA journal_mode=DELETE')
        con.execute('BEGIN')
        con.execute('CREATE TABLE sample(n INTEGER)')
        private(Path(str(db) + '-journal'), 0o600)
        con.execute('COMMIT')
        check(con.execute('PRAGMA journal_mode=WAL').fetchone() == ('wal',), 'wal')
        for op in (b'file-write-data', b'file-read-data'):
            check(lib.sandbox_check(os.getpid(), op, 1, os.fsencode(db)) == 0, 'positive control')
        con.execute('INSERT INTO sample VALUES (42)')
        check(con.execute('SELECT n FROM sample').fetchone() == (42,), 'read')
        for suffix in ('', '-wal', '-shm'):
            private(Path(str(db) + suffix), 0o600)
    finally:
        con.close()
    rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    check(0 < rss <= 128 << 20, 'rss')
    print('peak rss', rss)
    print('sqlite', sqlite3.sqlite_version, 'roundtrip journal wal shm OK', flush=True)


CHILD = sys.argv[1:] == ['child']
CHILD_TIMEOUT = 8
INTERRUPTED = False
SAFE_ERROR = re.compile(
    rb'(sandbox probe|verify snapshot delta|restore baseline|interrupted recovery rollback|'
    rb'apply recovery|replay recovery|reject recovery conflict|verify (initial|final) snapshot unchanged)'
    rb': (SQLite error|filesystem or OS error|check failed|timeout|child failed|unexpected error)')


def interrupt(signum, frame):
    global INTERRUPTED
    INTERRUPTED = True


def check_interrupt():
    if INTERRUPTED:
        raise KeyboardInterrupt


def run_child(base):
    check_interrupt()
    with subprocess.Popen([sys.executable, '-IB', str(Path(__file__).absolute()), 'child'],
                          env=environment(base), cwd=base, stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE, close_fds=True) as child:
        try:
            deadline = time.monotonic() + CHILD_TIMEOUT
            while True:
                check_interrupt()
                try:
                    output, errors = child.communicate(timeout=min(0.1, deadline - time.monotonic()))
                    break
                except subprocess.TimeoutExpired:
                    if time.monotonic() >= deadline:
                        raise
        finally:
            if child.poll() is None:
                child.kill()
            child.wait()
    check_interrupt()
    if child.returncode in (-signal.SIGINT, INTERRUPT_EXIT):
        raise KeyboardInterrupt
    if child.returncode:
        messages = [part.decode('ascii') for line in errors.splitlines()
                    for part in line.split(b'; ') if SAFE_ERROR.fullmatch(part)]
        if messages:
            raise ProbeFailure('; '.join(messages))
        raise subprocess.CalledProcessError(child.returncode, child.args)
    return output


def main():
    os.umask(0o077)
    if CHILD:
        probe()
        return
    check(not sys.argv[1:] and sys.platform == 'darwin', 'usage')
    check(ROOT.resolve(strict=True) == ROOT, 'root')
    private(ROOT, 0o700)
    private(ROOT / 'run', 0o700)
    with tempfile.TemporaryDirectory(dir=ROOT / 'run') as folder:
        base = Path(folder)
        for name in DIRS.values():
            (base / name).mkdir(mode=0o700)
        (base / 'home/sample').write_bytes(b'fixture')
        output = run_child(base)
    # Commit after cleanup: later Ctrl+C must not change a published result.
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    check_interrupt()
    sys.stdout.buffer.write(output)
    sys.stdout.buffer.flush()


if __name__ == '__main__':
    try:
        if not CHILD:
            # Defer interrupts across process creation, reaping and directory cleanup.
            signal.signal(signal.SIGINT, interrupt)
        main()
    except KeyboardInterrupt:
        INTERRUPTED = True
    except ProbeFailure as exc:
        sys.exit(str(exc))
    except Exception as exc:
        stage = 'sandbox probe' if CHILD else 'launch or clean up probe'
        sys.exit(failure(stage, exc))
    finally:
        if INTERRUPTED:
            print('sandbox probe: interrupted', file=sys.stderr)
            sys.exit(INTERRUPT_EXIT)
