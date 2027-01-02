import hashlib, json, os, re, subprocess, tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
BUILD = ROOT / '.sandbox/k03/build'
REG = BUILD / 'cargo/registry'
INDEX = 'index.crates.io-1949cf8c6b5b557f'
PINS = {'sqlx':'0.8.6','sqlx-sqlite':'0.8.6','sqlx-core':'0.8.6','sqlx-macros':'0.8.6','sqlx-macros-core':'0.8.6','tracing-subscriber':'0.3.24','bcrypt':'0.17.1','libsqlite3-sys':'0.30.1','tracing-log':'0.2.0','thread_local':'1.1.9','sharded-slab':'0.1.7','matchers':'0.2.0','nu-ansi-term':'0.50.3','flume':'0.11.1','futures-intrusive':'0.5.0','hashlink':'0.10.0','atoi':'2.0.0','sqlformat':'0.2.6','event-listener':'5.4.1','crc':'3.3.0','crc-catalog':'2.4.0','crossbeam-queue':'0.3.12','either':'1.15.0','parking':'2.2.1','concurrent-queue':'2.5.0','dotenvy':'0.15.7','heck':'0.5.0','spin':'0.9.9','blowfish':'0.9.1','unicode_categories':'0.1.1'}

# Pins from hyper 1.13.1's bundled Cargo.lock, independent of the workspace lock.
PIN_CHECKSUMS = {
    ('h2', '0.4.21'): 'b634322c4924093fe6a6e05ecbe5717cd3c6014934455f4ae8e5cf14ba3264a8',
    ('fnv', '1.0.7'): '3f9eec918d3f24069decb9af1554cad7c880e2da24a9afd88aca000531ab82c1',
}
PINS.update(PIN_CHECKSUMS.keys())

def fetch(url, limit):
    with tempfile.TemporaryDirectory(dir=BUILD/'tmp') as tmp:
        env = dict(HOME=tmp, TMPDIR=tmp, PATH='/usr/bin:/bin')
        dest = Path(tmp)/'payload'
        subprocess.run(['/usr/bin/curl','-q','-fsS','--proto','=https','--max-time','15','--max-filesize',str(limit),'-o',str(dest),url], env=env, cwd=BUILD, check=True, timeout=18)
        if dest.stat().st_size > limit:
            raise ValueError('size')
        return dest.read_bytes()

def store(path, data):
    if path.resolve()!=path or not path.is_relative_to(REG):
        raise ValueError('path')
    path.parent.mkdir(parents=True,exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent,delete=False) as tmp:
        tmp.write(data)
    os.replace(tmp.name,path)

CRATES_IO = 'registry+https://github.com/rust-lang/crates.io-index'

def locked_checksums():
    import tomllib

    lock = ROOT/'Cargo.lock'
    if lock.resolve()!=lock:
        raise ValueError('unsafe Cargo.lock path')
    try:
        stream = lock.open('rb')
    except FileNotFoundError:
        return {}
    with stream:
        packages = tomllib.load(stream)['package']
    checksums = {}
    for package in packages:
        if package.get('source')!=CRATES_IO:
            continue
        pin = package['name'], package['version']
        checksum = package.get('checksum', '')
        if pin in checksums or not re.fullmatch('[0-9a-f]{64}', checksum):
            raise ValueError(f'invalid Cargo.lock entry: {pin}')
        checksums[pin] = checksum
    return checksums

INDEX_HEADER = bytes([3,2,0,0,0])
INDEX_LIMIT = 8_000_000
CRATE_LIMIT = 16_000_000

def cached_data(path, limit):
    if path.resolve()!=path or not path.is_relative_to(REG):
        raise ValueError('unsafe cache path')
    if not path.is_file():
        raise ValueError(f'missing cache file: {path.name}')
    with path.open('rb') as stream:
        data = stream.read(limit+1)
    if len(data)>limit:
        raise ValueError(f'oversized cache file: {path.name}')
    return data

def cached_rows(path):
    # Cargo sparse cache: header, validator, then NUL-separated version/JSON pairs.
    data = cached_data(path, INDEX_LIMIT*2)
    validator, *fields = data[len(INDEX_HEADER):].split(b'\0')
    if not data.startswith(INDEX_HEADER) or not validator or len(fields)%2!=1 or fields[-1]:
        raise ValueError('invalid cached index')
    for i in range(0,len(fields)-1,2):
        yield fields[i], fields[i+1]

def sync(name,version,locked,*,offline=False):
    pinned = PIN_CHECKSUMS.get((name, version))
    if pinned is not None:
        if locked is not None and locked != pinned:
            raise ValueError('Cargo.lock checksum differs from pin')
        locked = pinned
    crate = name.lower()
    if len(crate) in (1, 2):
        key = f'{len(crate)}/{crate}'
    elif len(crate)==3:
        key = f'3/{crate[0]}/{crate}'
    else:
        key = f'{crate[:2]}/{crate[2:4]}/{crate}'
    index = REG/'index'/INDEX/'.cache'/key
    filename=f'{name}-{version}.crate'
    path=REG/'cache'/INDEX/filename
    if offline:
        data = cached_data(path, CRATE_LIMIT)
        rows = cached_rows(index)
    else:
        rows = ((None,row) for row in fetch('https://index.crates.io/'+key, INDEX_LIMIT).splitlines())
        buf = bytearray(INDEX_HEADER+b'etag: "offline"'+bytes(1))
    expected = None
    for label,row in rows:
        rec=json.loads(row)
        if not isinstance(rec,dict) or rec.get('name')!=name or not isinstance(rec.get('vers'),str) or not re.fullmatch('[0-9a-zA-Z.+-]+',rec['vers']):
            raise ValueError('invalid index')
        if offline:
            if label!=rec['vers'].encode():
                raise ValueError('cached index version mismatch')
        else:
            buf.extend(rec['vers'].encode()+bytes(1)+row+bytes(1))
        if rec['vers']==version:
            if rec.get('yanked') is not False or expected is not None:
                raise ValueError('pin yanked or duplicated')
            expected=rec.get('cksum')
            if not isinstance(expected,str) or not re.fullmatch('[0-9a-f]{64}', expected) or (locked is not None and expected!=locked):
                raise ValueError('invalid index checksum or Cargo.lock mismatch')
    if not expected:
        raise ValueError('pin missing')
    if not offline:
        if path.resolve()!=path or not path.is_relative_to(REG):
            raise ValueError('path')
        data=path.read_bytes() if path.exists() else fetch(f'https://static.crates.io/crates/{name}/{filename}',CRATE_LIMIT)
    if hashlib.sha256(data).hexdigest()!=expected:
        raise ValueError('checksum')
    if not offline:
        store(index,buf)
        if not path.exists():
            store(path,data)
    print(filename,expected,flush=True)

if __name__=='__main__':
    import argparse

    parser = argparse.ArgumentParser(description='Cache selected pinned crates only.', allow_abbrev=False)
    parser.add_argument('--offline', action='store_true', help='Verify cached crates and sparse index without downloads or writes.')
    parser.add_argument('packages', nargs='+', choices=tuple(PINS), metavar='PACKAGE')
    args = parser.parse_args()
    selected = dict.fromkeys(args.packages)
    os.umask(0o077)
    if BUILD.resolve()!=BUILD or (BUILD/'tmp').resolve()!=BUILD/'tmp':
        raise SystemExit('unsafe staging')
    try:
        checksums = locked_checksums()
    except ImportError:
        raise SystemExit('Python 3.11+ required for tomllib')
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as err:
        raise SystemExit(f'Cargo.lock: {err}')
    failed=0
    for name in selected:
        version = PINS[name]
        try:
            sync(name,version,checksums.get((name,version)),offline=args.offline)
        except (ValueError,OSError,RuntimeError,subprocess.SubprocessError) as err:
            print(name,version,'FAILED',err,flush=True)
            failed+=1
            if not args.offline and failed>=3:
                break
    raise SystemExit(bool(failed))
