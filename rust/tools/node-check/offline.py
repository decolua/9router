import shutil, time, ctypes as c, os, resource, subprocess, signal, tempfile, sys, stat, fcntl
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
import json, base64, hashlib, tarfile, re
B=ROOT/'.sandbox/node-parity'
K=ROOT/'.baseline/K00'
listing='--list-k01' in sys.argv[1:]
if listing:
    if sys.argv[1]!='--list-k01' or len(sys.argv)>3:
        sys.exit('usage: offline.py --list-k01 [--chat-mode]')
    selected=sys.argv[2] if len(sys.argv)==3 else '--chat'
    def blocked(*_):
        print('K01 blocked: inventory unavailable',file=sys.stderr)
    sys.excepthook=blocked
elif os.uname().machine!='arm64':
    os.execv('/usr/bin/arch',['arch','-arm64','/usr/bin/python3','-I',str(Path(__file__).resolve()),*sys.argv[1:]])
os.umask(0o077)
if B.parent.resolve()!=B.parent: sys.exit('unsafe sandbox')
if not listing: B.mkdir(exist_ok=True)
for p in (B.parent,B):
    if p.resolve()!=p or p.stat().st_uid!=os.getuid() or stat.S_IMODE(p.stat().st_mode)!=0o700:
        sys.exit('unsafe directory' if listing else 'unsafe directory '+str(p))
lock=os.open(B,os.O_RDONLY)
fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
def migration_snapshots():
    # Observation only: an isolated external runner must seed, migrate and stop each writer.
    import sqlite3, hmac, select
    from contextlib import closing, ExitStack
    if not hasattr(sqlite3.Connection,'deserialize') or sqlite3.sqlite_version_info<(3,37,0):
        sys.exit('K11 requires SQLite >=3.37 and Python sqlite3.deserialize')
    tables={
        '_meta':'key value', 'settings':'id data',
        'providerConnections':'id provider authType name email priority isActive data createdAt updatedAt',
        'providerNodes':'id type name data createdAt updatedAt',
        'proxyPools':'id isActive testStatus data createdAt updatedAt',
        'apiKeys':'id key name machineId isActive createdAt accessRestricted accessAllow note limitType limitValue limitReset expiresAt',
        'combos':'id name kind models createdAt updatedAt', 'kv':'scope key value',
        'thinkingCache':'key kind expiresAt sizeBytes payload',
        'usageHistory':'id timestamp provider model connectionId apiKey endpoint promptTokens completionTokens cost status tokens meta',
        'usageDaily':'dateKey data', 'requestDetails':'id timestamp provider model connectionId status data',
    }
    legacy=('db.json','usage.json','disabledModels.json','request-details.json')
    secret=os.urandom(32)
    deadline=time.monotonic()+120
    def require(ok,reason):
        if not ok: sys.exit('K11 blocked: '+reason)
    def tag(value):
        raw=json.dumps(value,sort_keys=True,allow_nan=False,separators=(',',':')).encode()
        return hmac.digest(secret,raw,'sha256')
    def step(expected):
        print('K11 waiting for',expected,flush=True)
        for byte in (expected+'\n').encode():
            remaining=deadline-time.monotonic()
            require(remaining>0 and select.select([sys.stdin],[],[],remaining)[0]
                    and os.read(sys.stdin.fileno(),1)==bytes([byte]),'missing stage')
    print('K11 isolated copies only; insufficient evidence for source permissions',flush=True)
    import errno
    acl_reason='insufficient evidence for isolated directory ACL traversal'
    require(sys.platform=='darwin',acl_reason)
    libc=c.CDLL(None,use_errno=True)
    require(hasattr(libc,'acl_get_fd') and hasattr(libc,'acl_free'),acl_reason)
    libc.acl_get_fd.argtypes=[c.c_int]
    libc.acl_get_fd.restype=c.c_void_p
    libc.acl_free.argtypes=[c.c_void_p]
    def private_barrier(fd):
        # Do not resolve principals or infer traversal rights from an extended ACL.
        c.set_errno(0)
        acl=libc.acl_get_fd(fd)
        if acl is not None:
            libc.acl_free(acl)
            sys.exit('K11 blocked: '+acl_reason)
        require(c.get_errno()==errno.ENOENT,acl_reason)
    directories={}
    def check_directory(fd):
        info=os.fstat(fd)
        if fd==lock: private_barrier(fd)
        require(info.st_uid==os.geteuid() and info.st_mode&stat.S_IXUSR and not info.st_mode&0o022,
                'unsafe directory owner, traversal or write permissions')
        if fd==lock:
            require(stat.S_IMODE(info.st_mode)==0o700 and os.path.samestat(info,B.lstat()),'unsafe sandbox')
            return
        parent,name=directories[fd]
        check_directory(parent)
        require(os.path.samestat(info,os.stat(name,dir_fd=parent,follow_symlinks=False)),'directory replaced')
        # The private run root blocks traversal even when a nested db directory is 0755.
        if name!='db': require(stat.S_IMODE(info.st_mode)==0o700,'unsafe isolation directory')
    def directory(parent,name):
        check_directory(parent)
        fd=os.open(name,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=parent)
        stack.callback(os.close,fd)
        directories[fd]=(parent,name)
        check_directory(fd)
        return fd
    pinned={}
    def check_input(info,limit):
        require(stat.S_ISREG(info.st_mode) and info.st_uid==os.geteuid() and info.st_nlink==1
                and info.st_mode&stat.S_IRUSR and not info.st_mode&0o022 and 0<info.st_size<=limit,'unsafe input')
    def read(parent,name,limit,owner=None):
        check_directory(parent)
        before=os.stat(name,dir_fd=parent,follow_symlinks=False)
        check_input(before,limit)
        fd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=parent)
        with os.fdopen(fd,'rb') as f:
            info=os.fstat(fd)
            check_input(info,limit)
            require(os.path.samestat(before,info) and before.st_ctime_ns==info.st_ctime_ns,'input replaced')
            check_directory(parent)
            raw=f.read(limit+1)
            after=os.fstat(fd)
            require(len(raw)==info.st_size and after.st_ctime_ns==info.st_ctime_ns
                    and os.path.samestat(info,os.stat(name,dir_fd=parent,follow_symlinks=False)),'input changed')
            if owner is not None:
                # Keep the original inode alive through both stops, even after unlink.
                if owner not in pinned:
                    require(all(not os.path.samestat(info,os.fstat(other)) for other in pinned.values()),
                            'shared database')
                    pinned[owner]=os.dup(fd)
                    stack.callback(os.close,pinned[owner])
                require(os.path.samestat(info,os.fstat(pinned[owner])),'database replaced')
            return raw,(info.st_dev,info.st_ino)
    def check_paths():
        for side,parent in parents.items():
            require(os.path.samestat(os.fstat(parent),os.stat(side,dir_fd=base,follow_symlinks=False)),
                    'data directory replaced')
            if parent in pinned:
                folder=directory(parent,'db')
                info=os.stat('data.sqlite',dir_fd=folder,follow_symlinks=False)
                require(info.st_nlink==1 and os.path.samestat(info,os.fstat(pinned[parent])),
                        'database moved')
    def seed(parent):
        return {name:read(parent,name,1048576)[0] for name in legacy if name in os.listdir(parent)}
    def unique_object(pairs):
        result=dict(pairs)
        require(len(result)==len(pairs),'ambiguous JSON')
        return result
    from collections import Counter
    from datetime import datetime
    def instant(value):
        if not isinstance(value,str): return None
        parts=re.fullmatch(r'(\d{4}-\d\d-\d\d[Tt ]\d\d:\d\d:\d\d)(?:\.(\d+))?([Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)',value,re.ASCII)
        if not parts: return None
        seconds,fraction,zone=parts.groups()
        try:
            whole=datetime.fromisoformat(seconds+('+00:00' if zone in ('Z','z') else zone))
        except ValueError:
            return None
        # Compare aware whole seconds and exact decimal digits, never rounded microseconds.
        return whole,(fraction or '').rstrip('0')
    def time_tags(record):
        result={}
        for field in ('timestamp','createdAt','updatedAt','expiresAt'):
            if field not in record: continue
            value=record[field]
            parsed=instant(value)
            normalized=None
            if parsed is not None:
                whole,fraction=parsed
                utc=whole.replace(tzinfo=None)-datetime.min-whole.utcoffset()
                normalized=tag([utc.days,utc.seconds,fraction])
            result[field]=(tag(value),normalized)
        return result
    def diagnose(left,right,label):
        for key in left.keys() & right.keys():
            for field,(raw,when) in left[key].items():
                other_raw,other_when=right[key][field]
                if raw==other_raw or when is None or other_when is None: continue
                reason='same instant, different representation' if when==other_when else 'different instant'
                require(False,label+' '+field+': '+reason)
    def usage_time(record):
        return tag({k:v for k,v in record.items() if k!='timestamp'}),time_tags(record)
    def history(source):
        entries=json.loads(source.decode('utf-8'),object_pairs_hook=unique_object)['history']
        require(isinstance(entries,list) and 0<len(entries)<=50000,'missing or unsupported history')
        order=[]
        times=[]
        for entry in entries:
            stamp=entry['timestamp']
            require(isinstance(stamp,str) and stamp.strip(),'missing usage timestamp')
            record={'timestamp':stamp}
            for key in ('provider','model','connectionId','apiKey','endpoint','status'):
                value=entry.get(key)
                require(value is None or isinstance(value,str),'unsupported usage field')
                record[key]=value or ('ok' if key=='status' else None)
            tokens=entry.get('tokens')
            if tokens is None: tokens={}
            require(isinstance(tokens,dict),'unsupported usage tokens')
            for key in ('prompt_tokens','input_tokens','completion_tokens','output_tokens'):
                value=tokens.get(key)
                require(value is None or (type(value) is int and abs(value)<2**53),'unsupported token count')
            cost=entry.get('cost')
            require(cost is None or (type(cost) in (float,int) and abs(cost)<2**53),'unsupported usage cost')
            record.update(promptTokens=tokens.get('prompt_tokens') or tokens.get('input_tokens') or 0,
                          completionTokens=tokens.get('completion_tokens') or tokens.get('output_tokens') or 0,
                          cost=float(cost or 0),tokens=tokens,meta={})
            order.append(tag(record))
            times.append(usage_time(record))
        return Counter(order),order,times
    def snapshot(parent):
        folder=directory(parent,'db')
        def checkpoint():
            for suffix in ('-wal','-shm','-journal'):
                require('data.sqlite'+suffix not in os.listdir(folder),'writer or SQLite sidecar present')
        checkpoint()
        marker,stamp=read(folder,'.migrated-from-json',4096)
        image,identity=read(folder,'data.sqlite',8*1048576,parent)
        checkpoint()
        require(image.startswith(b'SQLite format 3\0') and image[18:20] in (b'\1\1',b'\2\2'),'invalid SQLite')
        # deserialize cannot open WAL mode; only adjust the detached, checkpointed memory copy.
        with closing(sqlite3.connect(':memory:',cached_statements=0)) as db:
            db.deserialize(image[:18]+b'\1\1'+image[20:])
            for pragma in ('trusted_schema=OFF','temp_store=MEMORY','query_only=ON'):
                db.execute('PRAGMA '+pragma)
            db.set_progress_handler(lambda:int(time.monotonic()>deadline),1000)
            actual={name:kind for schema,name,kind,*_ in db.execute('PRAGMA table_list')
                    if schema=='main' and not name.startswith('sqlite_')}
            require(actual==dict.fromkeys(tables,'table'),'unexpected schema')
            require(db.execute('PRAGMA integrity_check(1)').fetchone()==('ok',),'integrity')
            versions=dict(db.execute("SELECT key,value FROM _meta WHERE key IN ('schemaVersion','backupSchemaVersion','migratedAt')"))
            require(versions.get('schemaVersion')=='1' and versions.get('backupSchemaVersion')=='3'
                    and versions.get('migratedAt'),'missing migration metadata')
            rows={}
            policies={}
            usage_order=[]
            usage_times=[]
            times={}
            previous_id=None
            total=0
            for table,fields in tables.items():
                columns=fields.split()
                schema=list(db.execute('PRAGMA table_xinfo('+table+')'))
                require(sorted(c[1] for c in schema)==sorted(columns) and not any(c[6] for c in schema),'columns '+table)
                records=rows[table]={}
                order_by=' ORDER BY id ASC' if table=='usageHistory' else ''
                for values in db.execute('SELECT '+','.join(columns)+' FROM '+table+order_by):
                    total+=1
                    require(total<=50000 and time.monotonic()<deadline,'snapshot limit')
                    record=dict(zip(columns,values))
                    if table=='usageHistory':
                        row_id=record.pop('id')
                        require(type(row_id) is int and (previous_id is None or row_id>previous_id),
                                'invalid usage identity')
                        previous_id=row_id
                        for field in ('tokens','meta'):
                            require(isinstance(record[field],str),'missing usage JSON')
                            record[field]=json.loads(record[field],object_pairs_hook=unique_object)
                        token=tag(record)
                        usage_order.append(token)
                        usage_times.append(usage_time(record))
                        records[token]=records.get(token,0)+1
                        continue
                    key=values[:2 if table=='kv' else 1]
                    token=tag(key)
                    require(None not in key and token not in records,'duplicate or missing identity '+table)
                    if table=='_meta' and key[0]=='migratedAt': record['value']=True
                    for field in ('data','models','tokens','meta','accessAllow'):
                        if record.get(field) is not None: record[field]=json.loads(record[field])
                    if table=='apiKeys':
                        credential=tag(record['key'])
                        require(credential not in policies,'duplicate credential')
                        policies[credential]=tag([record[f] for f in policy_fields])
                    records[token]=tag(record)
                    stamps=time_tags(record)
                    if stamps: times.setdefault(table,{})[token]=stamps
            if rows['usageHistory']!=expected_history and len(usage_times)==len(expected_times):
                if all(a[0]==b[0] for a,b in zip(expected_times,usage_times)):
                    diagnose(dict(enumerate(v for _,v in expected_times)),
                             dict(enumerate(v for _,v in usage_times)),'legacy usage')
            require(rows['usageHistory']==expected_history,'legacy usage missing, changed or duplicated')
            require(usage_order==expected_order,'legacy usage order changed')
            return (identity,stamp,hmac.digest(secret,marker,'sha256'),tag(versions)),rows,policies,times
    policy_fields='id isActive accessRestricted accessAllow limitType limitValue limitReset expiresAt'.split()
    def compare(left,right,label):
        for table,stamps in left[3].items():
            if left[1][table]!=right[1][table]: diagnose(stamps,right[3].get(table,{}),label+' '+table)
        require(left[2]==right[2],label+' key identity, access, quota or expiry changed')
        for table,records in left[1].items():
            other=right[1][table]
            require(records.keys()==other.keys(),label+' missing or extra rows '+table)
            require(records==other,label+' changed rows '+table)
    with ExitStack() as stack:
        root=Path(stack.enter_context(tempfile.TemporaryDirectory(dir=B,prefix='k11-')))
        base=directory(lock,root.name)
        parents={}
        for side in ('node','rust'):
            os.mkdir(side,0o700,dir_fd=base)
            parents[side]=directory(base,side)
            print('K11',side,'DATA_DIR',root/side,flush=True)
        step('seeded')
        inputs=seed(parents['node'])
        require('db.json' in inputs and inputs==seed(parents['rust']) and
                all(set(os.listdir(fd))==set(inputs) for fd in parents.values()),'expected identical legacy inputs only')
        require('usage.json' in inputs,'missing usage source')
        expected_history,expected_order,expected_times=history(inputs['usage.json'])
        main=json.loads(inputs['db.json'])
        expected={}
        for row in main.get('apiKeys',[]):
            access=row.get('access',{})
            require(row.get('quota') is None and row.get('limit') is None,'unsupported legacy quota')
            allow=row.get('accessAllow',access.get('allow'))
            if isinstance(allow,str): allow=json.loads(allow)
            credential=tag(row['key'])
            require(credential not in expected and row['id'] and row['key'],'invalid legacy key')
            expected[credential]=tag([row['id'],int(row.get('isActive',True)),
                int(row.get('accessRestricted',access.get('restricted',False))),allow,
                row.get('limitType'),float(row['limitValue']) if row.get('limitValue') is not None else None,
                row.get('limitReset'),row.get('expiresAt')])
        first={}
        for stage in ('first','second'):
            for side,fd in parents.items():
                step(side+'-'+stage+'-stopped')
                check_paths()
                require(seed(fd)==inputs,'legacy inputs changed')
                current=snapshot(fd)
                check_paths()
                if stage=='first':
                    first[side]=current
                else:
                    require(current[0]==first[side][0],side+' DB or migration stamp replaced')
                    compare(first[side],current,side+' reopen')
                print('K11 captured',side,stage,{k:sum(v.values()) if k=='usageHistory' else len(v) for k,v in current[1].items()},flush=True)
        compare(first['node'],first['rust'],'Node/Rust')
        require(expected==first['node'][2],'legacy key identity, access, quota or expiry changed')
        for table in ('providerConnections','providerNodes','proxyPools','apiKeys','combos'):
            ids=[tag([row['id']]) for row in main.get(table,[])]
            require(len(set(ids))==len(ids) and set(ids)==first['node'][1][table].keys(),'legacy row loss or duplication '+table)
        check_paths()
        print('K11 supplied logical snapshots agree; migration execution not attested',flush=True)

if not listing and sys.argv[1:]==['--migration-snapshots']:
    try:
        migration_snapshots()
    except Exception:
        sys.exit('K11 blocked: unsafe, missing or unreadable input')
    sys.exit(0)

if not listing: node=Path(shutil.which('node')).resolve(strict=True)
def limits():
    for kind,n in [(resource.RLIMIT_CORE,0),(resource.RLIMIT_FSIZE,1048576),(resource.RLIMIT_CPU,5),(resource.RLIMIT_NOFILE,256)]:
        try:
            hard=resource.getrlimit(kind)[1]
            cap=n if hard==resource.RLIM_INFINITY else min(n,hard)
            resource.setrlimit(kind,(cap,cap))
        except (ValueError,OSError) as exc:
            os.write(2,f'limit {kind}: {exc}'.encode())
            os._exit(125)

if not listing:
    lib=c.CDLL('/usr/lib/libsandbox.dylib')
    lib.sandbox_check.argtypes=[c.c_int,c.c_char_p,c.c_int]

def isolate():
    limits()
    err=c.c_char_p()
    if lib.sandbox_init(profile.encode(),0,c.byref(err)):
        os.write(2,err.value or b'sandbox failed')
        os._exit(125)

def verify(pid):
    denied=[lib.sandbox_check(pid,op,0) for op in (b'network-inbound',b'network-outbound',b'mach-lookup',b'process-fork')]
    for path in (ROOT/'progress/parity.txt',K,ROOT/'.sandbox/web-deps',ROOT.parent,work/'tmp'):
        for op in (b'file-read-data',b'file-write-data'):
            denied.append(lib.sandbox_check(pid,op,1,os.fsencode(path)))
    print('post-exec network/mach/progress/source/cache/tmp',denied,flush=True)
    if database or native_usage or restricted_chat or embedding or preview_cross or public_get or claude_json or responses_chat:
        for path in (Path.home(),Path.home()/'.9router/db/data.sqlite',Path.home()/'Library/Caches',B,ROOT.parent/'node_modules'):
            if any(lib.sandbox_check(pid,op,1,os.fsencode(path))!=1 for op in (b'file-read-data',b'file-write-data')):
                sys.exit('private path policy mismatch')
        for path in (work/'home',work/'home/parity-db/db/data.sqlite',work/'cache'):
            for op in (b'file-read-data',b'file-write-data'):
                decision=lib.sandbox_check(pid,op,1,os.fsencode(path))
                if decision!=0: sys.exit(f'isolated path policy mismatch: {path.relative_to(work)} {op} {decision}')
    if denied!=[1]*12+[0,0]:
        sys.exit('policy mismatch')
# Darwin aliases AS to RSS; sample aggregate resident memory instead.
RAM_KIB=256*1024
DISK_KIB=64*1024
MAX_PROCS=1
DEADLINE=time.monotonic()+120

def disk():
    return int(subprocess.check_output(['/usr/bin/du','-sk',work],env=env,timeout=3).split()[0])
def tree(root,known):
    lines=subprocess.check_output(['/bin/ps','-axo','pid=,ppid=,pgid=,rss=,state='],env=env,timeout=2).splitlines()
    rows={int(pid):(int(parent),int(group),int(rss),state) for pid,parent,group,rss,state in map(bytes.split,lines)}
    owned={pid for pid,(_,group,_,_) in rows.items() if group==root or pid in known}
    while True:
        children={pid for pid,(parent,*_) in rows.items() if parent in owned}
        if children<=owned:
            break
        owned.update(children)
    known.intersection_update(rows)
    known.update(owned)
    return sum(rows[pid][2] for pid in owned),rows.get(root,(0,0,0,b''))[3]

def regular(p):
    if p.resolve()!=p or not stat.S_ISREG(p.lstat().st_mode): sys.exit('unsafe file' if listing else 'unsafe file '+str(p))
    return p.read_bytes()

sums={}
for line in regular(K.parent/'SHA256SUMS').decode().splitlines():
    digest,sep,name=line.partition('  ')
    if (not sep or not re.fullmatch('[0-9a-f]{64}',digest)
            or not re.fullmatch(r'K00(?:\.json|/[A-Za-z0-9_./()\[\]-]+)',name)
            or any(part in ('','.','..') for part in name.split('/')) or name in sums):
        sys.exit('invalid or duplicate K00 checksum entry')
    sums[name]=digest
if 'K00.json' not in sums or (K.parent/'K00.json').lstat().st_nlink!=1 or (
        hashlib.sha256(regular(K.parent/'K00.json')).hexdigest()!=sums.pop('K00.json')):
    sys.exit('missing, linked or mismatched K00 metadata')

def source(name):
    if 'K00/'+name not in sums or (K/name).lstat().st_nlink!=1: sys.exit('missing or linked K00 source')
    data=regular(K/name)
    if hashlib.sha256(data).hexdigest()!=sums['K00/'+name]: sys.exit('K00 mismatch')
    return data.decode().splitlines(True)

def chat_scope():
    snapshot=B/'source-fr9v7bz8'
    manifests={'package.json','package-lock.json','jsconfig.json'}
    usage='src/app/api/usage/[connectionId]/route.js'
    required={'src/app/api/health/route.js','src/app/api/v1/chat/completions/route.js',
              'src/sse/handlers/chat.js','src/lib/db/index.js','src/lib/db/repos/settingsRepo.js',
              'src/lib/db/repos/usageRepo.js','open-sse/handlers/chatCore.js',
              'open-sse/handlers/chatCore/sseToJsonHandler.js','open-sse/utils/error.js',
              'open-sse/config/errorConfig.js'}
    files=set()
    def visit(path):
        info=path.lstat()
        if stat.S_ISDIR(info.st_mode):
            for child in path.iterdir(): visit(child)
            return
        name=path.relative_to(snapshot).as_posix()
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink!=1 or name in files or name==usage
                or 'K00/'+name not in sums):
            sys.exit('K01 blocked: unsafe, duplicate or unknown source')
        files.add(name)
    try:
        if not stat.S_ISDIR(snapshot.lstat().st_mode): sys.exit('K01 blocked: unsafe snapshot')
        for sub in ('src','open-sse'):
            folder=snapshot/sub
            if not stat.S_ISDIR(folder.lstat().st_mode): sys.exit('K01 blocked: unsafe source directory')
            visit(folder)
        for name in manifests:
            if not stat.S_ISREG((snapshot/name).lstat().st_mode): sys.exit('K01 blocked: unsafe manifest')
            visit(snapshot/name)
        # progress/parity.txt:11,23 record counts, not an approved inventory.
        if not required<=files or len(files)!=568: sys.exit('K01 blocked: incomplete or changed snapshot scope')
        for name in files:
            if hashlib.sha256(regular(snapshot/name)).hexdigest()!=sums['K00/'+name]:
                sys.exit('K01 blocked: snapshot mismatch')
        original=files.copy()
        files.difference_update(manifests)
        files.update(('package.json',usage))
        if len(files)!=567: sys.exit('K01 blocked: changed base scope')
        for name in (original|files if listing else files): source(name)
    except (OSError,UnicodeError):
        sys.exit('K01 blocked: missing or unreadable source')
    if not listing: print('K01 provisional scope only; inventory completeness not verified',flush=True)
    return original,files

def part(name,a,b):
    return ''.join(source(name)[a-1:b])

def option(flag,argc):
    if listing: return selected==flag
    return len(sys.argv)==argc and sys.argv[1]==flag

health=option('--health',3)
quota=option('--quota',3)
access=option('--access',3)
restricted_chat=option('--restricted-chat',3)
embedding=option('--embedding-missing-input',3)
errors=restricted_chat or embedding or access or (option('--errors',3))
k01_reply=option('--k01-replies',3)
split_chat=option('--split-chat',3)
replay_usage=split_chat or option('--replay-usage',3)
native_usage=replay_usage or k01_reply or option('--usage-native',3)
meter=native_usage or (option('--usage',3))
keys=option('--keys',4)
management=option('--management',4)
models_only=option('--models-projection',4)
projection=models_only or (option('--projection',4))
models=projection or management or (option('--models',4))
saml_login=option('--saml-login',4)
auth_status=saml_login or (option('--auth-status',4))
saml_settings=auth_status or (option('--saml-settings',4))
settings=saml_settings or (option('--settings',4))
database=option('--database',4)
routes=option('--routes',4)
codex_bulk=option('--codex-bulk',4)
oauth_callback=option('--oauth-callback',4)
oauth_missing=oauth_callback or codex_bulk or (option('--oauth-missing',4))
kiro_proxy=option('--kiro-proxy',4)
grok_bulk=option('--grok-bulk',4)
public_get=option('--public-get',4)
oauth_errors=public_get or oauth_missing or kiro_proxy or grok_bulk or (option('--oauth-errors',4))
provider_status=option('--provider-status',3)
provider_limit=provider_status or (option('--provider-limit',3))
responses_terminals=option('--responses-chat-terminals',3)
responses_items=option('--responses-chat-items',3)
forced_clients=option('--responses-forced-clients',3)
combo_json=option('--combo-json',3)
responses_chat=combo_json or forced_clients or responses_items or responses_terminals or option('--responses-chat',3)
nested=option('--nested',3)
claude_sse=option('--naming-claude-sse',3)
claude_fields=option('--naming-claude-json-fields',3)
health_json=option('--health-json',3)
claude_json=health_json or claude_fields or option('--naming-claude-json',3)
naming=claude_json or claude_sse or (option('--naming',3))
preview_missing=option('--preview-missing-model',4)
preview_openai=option('--preview-openai',4)
preview_cross=option('--preview-cross',4)
preview_errors=preview_cross or preview_missing or preview_openai or (option('--preview-errors',4))
preview=preview_errors or (option('--ollama-preview',4))
usage_restart=option('--usage-restart',3)
cache_pricing=sys.argv[1:]==['--cache-pricing']
meter=meter or usage_restart
usage_reprice=option('--usage-reprice',4)
admin=usage_reprice or preview or oauth_errors or routes or database or settings or models or keys or option('--admin',4)
chat=responses_chat or provider_limit or nested or naming or admin or meter or errors or quota or (option('--chat',3))
if listing and not chat: sys.exit('K01 requires a chat-scope mode')
if not listing and (native_usage or restricted_chat or embedding or responses_chat or usage_reprice or cache_pricing or usage_restart or saml_settings or preview or oauth_errors or naming or nested or provider_limit):
    rust_run=B.parent/'k03/build/run'
    if rust_run.resolve()!=rust_run or not rust_run.is_dir(): sys.exit('unsafe Rust lock')
    rust_lock=os.open(rust_run,os.O_RDONLY)
    try: fcntl.flock(rust_lock,fcntl.LOCK_SH|fcntl.LOCK_NB)
    except BlockingIOError: sys.exit('Rust busy')
if not (health or chat or cache_pricing) and len(sys.argv)!=1: sys.exit('usage: offline.py [--split-chat chat-download-NAME | --k01-replies chat-download-NAME < synthetic.json | --health-json chat-download-NAME | --combo-json chat-download-NAME | --embedding-missing-input chat-download-NAME | --responses-chat chat-download-NAME | --responses-chat-terminals chat-download-NAME | --responses-chat-items chat-download-NAME | --responses-forced-clients chat-download-NAME | --cache-pricing | --nested chat-download-NAME | --naming chat-download-NAME | --naming-claude-json chat-download-NAME | --naming-claude-json-fields chat-download-NAME | --oauth-errors chat-download-NAME health-download-NAME | --models-projection chat-download-NAME health-download-NAME | --projection chat-download-NAME health-download-NAME | --management chat-download-NAME health-download-NAME | --routes chat-download-NAME health-download-NAME | --health health-download-NAME | --chat chat-download-NAME | --quota chat-download-NAME | --errors chat-download-NAME | --restricted-chat chat-download-NAME | --access chat-download-NAME | --usage-native chat-download-NAME | --usage chat-download-NAME | --database chat-download-NAME health-download-NAME | --settings chat-download-NAME health-download-NAME | --models chat-download-NAME health-download-NAME | --keys chat-download-NAME health-download-NAME | --admin chat-download-NAME health-download-NAME]')
if listing:
    snapshot_scope,base_scope=chat_scope()
elif health or chat:
    mode='health' if health else 'chat'
    if not re.fullmatch(mode+'-download-[a-z0-9_]+',sys.argv[2]): sys.exit('unsafe download path')
    if chat: _,base_scope=chat_scope()
    packages=json.loads(''.join(source('package-lock.json')))['packages']
    libs=Path(tempfile.mkdtemp(dir=B,prefix=mode+'-libs-'))/'node_modules'
    total=0
    web=('next','@swc/helpers','react','react-dom','@next/env','tslib','scheduler')
    engine=(
        'uuid','undici','ajv','fast-uri','fast-deep-equal','require-from-string','json-schema-traverse','node-machine-id')
    if admin and not re.fullmatch('health-download-[a-z0-9_]+',sys.argv[3]): sys.exit('unsafe download path')
    names=web+engine if admin else web if health else engine
    if preview_cross or public_get:
        modules=ROOT.parent/'node_modules'
        installed=json.loads(regular(modules/'.package-lock.json'))['packages']
    for name in names:
        meta=packages['node_modules/'+name]
        if (preview_cross or public_get) and any(installed['node_modules/'+name][k]!=meta[k] for k in ('version','resolved','integrity')):
            sys.exit('installed lock mismatch')
        raw=regular(B/sys.argv[3 if admin and name in web else 2]/name/'archive.tgz')
        if 'sha512-'+base64.b64encode(hashlib.sha512(raw).digest()).decode()!=meta['integrity']: sys.exit('integrity mismatch')
        import io
        dest=libs/name
        dest.mkdir(parents=True)
        with tarfile.open(fileobj=io.BytesIO(raw),mode='r|gz') as archive:
            for member in archive:
                if member.isdir(): continue
                parts=member.name.split('/')
                if parts[0]!='package' or any(x in ('','.','..') for x in parts) or not member.isfile(): sys.exit('unsafe member')
                if not member.name.endswith(('.js','.json','.cjs','.mjs')): continue
                total+=member.size
                if total>200*1024*1024: sys.exit('package limit')
                target=dest.joinpath(*parts[1:]);target.parent.mkdir(parents=True,exist_ok=True)
                with target.open('xb') as out:
                    if preview_cross or public_get:
                        local=modules.joinpath(name,*parts[1:])
                        if local.stat().st_size!=member.size: sys.exit('installed size mismatch')
                        data=regular(local)
                        if data!=archive.extractfile(member).read(): sys.exit('installed content mismatch')
                        out.write(data)
                    else:
                        shutil.copyfileobj(archive.extractfile(member),out)
                target.chmod(0o400)
        manifest=json.loads(regular(dest/'package.json'))
        if (manifest['name'],manifest['version'])!=(name,meta['version']): sys.exit('package mismatch')
        print(name,meta['version'],'verified',flush=True)
    if health or admin:
        # Compare the handler subset with K00, not with an installed Next tree.
        verified={'node_modules/'+name for name in web}
        pending=['node_modules/next']
        seen=set()
        missing=set()
        while pending:
            key=pending.pop()
            if key in seen: continue
            seen.add(key)
            meta=packages.get(key,{})
            if not all(meta.get(field) for field in ('version','resolved','integrity')):
                missing.add('lock: '+key)
            if key not in verified:
                missing.add(key+'@'+meta.get('version','?'))
            deps=set(meta.get('dependencies',{}))
            deps.update(dep for dep in meta.get('peerDependencies',{})
                        if not meta.get('peerDependenciesMeta',{}).get(dep,{}).get('optional'))
            if key=='node_modules/next': deps.add('@next/swc-darwin-arm64')
            for dep in deps:
                candidates=[str(base/'node_modules'/dep) for base in (Path(key),*Path(key).parents) if base.name!='node_modules']
                target=next((path for path in candidates if path in packages),None)
                if key=='node_modules/next' and dep=='postcss' and target!=candidates[0]:
                    missing.add('lock: '+candidates[0])
                elif target is None:
                    missing.add('lock: '+key+' -> '+dep)
                else:
                    pending.append(target)
        print('Handler web subset verified; Next build not verified (K00, darwin-arm64); missing evidence:',
              ', '.join(sorted(missing)) or 'build execution',flush=True)
    if auth_status:
        modules=ROOT.parent/'node_modules'
        local=json.loads(regular(modules/'.package-lock.json'))['packages']
        pending=['node_modules/@node-saml/node-saml']
        copied=set()
        while pending:
            key=pending.pop()
            if key in copied: continue
            copied.add(key)
            meta=packages[key]
            if any(local[key][k]!=meta[k] for k in ('version','resolved','integrity')): sys.exit('SAML lock mismatch')
            package=modules.parent/key
            if package.resolve()!=package: sys.exit('unsafe SAML package')
            for dep in meta.get('dependencies',{}):
                if not re.fullmatch(r'(?:@[\w.-]+/)?[\w-][\w.-]*',dep): sys.exit('unsafe dependency')
                candidates=[base/'node_modules'/dep for base in (Path(key),*Path(key).parents) if base.name!='node_modules']
                pending.append(next(str(p) for p in candidates if str(p) in packages))
            for path in sorted(package.rglob('*')):
                rel=path.relative_to(package)
                if 'node_modules' in rel.parts or path.suffix not in ('.js','.json','.cjs','.mjs') or not path.is_file(): continue
                data=regular(path)
                total+=len(data)
                if total>200*1024*1024: sys.exit('package limit')
                target=libs.parent/key/rel
                target.parent.mkdir(parents=True,exist_ok=True)
                with target.open('xb') as out: out.write(data)
                target.chmod(0o400)
        print('SAML installed locks matched',len(copied),flush=True)
    if oauth_missing or auth_status:
        modules=ROOT.parent/'node_modules'
        installed=json.loads(regular(modules/'.package-lock.json'))['packages']['node_modules/jose']
        pinned=packages['node_modules/jose']
        if any(installed[key]!=pinned[key] for key in ('version','resolved','integrity')):
            sys.exit('jose lock mismatch')
        package=modules/'jose'
        manifest=json.loads(regular(package/'package.json'))
        if (manifest['name'],manifest['version'])!=('jose',pinned['version']):
            sys.exit('jose package mismatch')
        digest=hashlib.sha256()
        for path in [package/'package.json',*sorted((package/'dist/webapi').rglob('*.js'))]:
            relative=path.relative_to(package)
            data=regular(path)
            total+=len(data)
            if total>200*1024*1024: sys.exit('package limit')
            target=libs/'jose'/relative
            target.parent.mkdir(parents=True,exist_ok=True)
            with target.open('xb') as out: out.write(data)
            target.chmod(0o400)
            digest.update(os.fsencode(relative)+b'\0'+hashlib.sha256(regular(target)).digest())
        if not (libs/'jose/dist/webapi/index.js').is_file(): sys.exit('missing jose entry')
        print('jose',pinned['version'],'installed lock matched, runtime SHA256',digest.hexdigest(),flush=True)
elif not cache_pricing:
    # Treat brackets as literal characters rather than a glob.
    usage='src/app/api/usage/[connectionId]/route.js'
    for vendor in ('claude','codex'):
        if '@/'+usage[4:] not in part('src/sse/services/'+vendor+'QuotaRecovery.js',16,16): sys.exit('reference changed')
    ref=Path(tempfile.mkdtemp(dir=B,prefix='reference-'))/usage
    ref.parent.mkdir(parents=True)
    ref.write_bytes(''.join(source(usage)).encode())
    ref.chmod(0o400)
    if regular(ref)!=regular(K/usage): sys.exit('reference mismatch')
    print('verified',ref,flush=True)

boot="""
const fs=require('node:fs');
if(process.arch!=='arm64'||require('node:os').homedir()!==process.env.HOME||require('node:os').tmpdir()!==process.env.TMPDIR||fs.existsSync(process.env.DATA_DIR))process.exit(2);
fs.writeSync(1,JSON.stringify(process.env)+'\\n');
process.kill(process.pid,'SIGSTOP');
const gate=Buffer.alloc(1);
if(fs.readSync(0,gate)!==1||gate[0]!==1)process.exit(3);
fs.mkdirSync(process.env.DATA_DIR);
fs.mkdirSync(process.env.HOME+'/.9router');
import('./case.mjs').catch(e=>{console.error(e);process.exitCode=1;});
"""
if claude_json:
    boot=boot.replace('console.error(e);',"console.log(e?.code==='ERR_ASSERTION'?'DIAG assertion':'DIAG exception');")
if database:
    # Reserve the exact file for policy checks; leave SQLite initialization to K00.
    boot=boot.replace('fs.mkdirSync(process.env.DATA_DIR);','checkDatabase();').replace(
        "process.kill(process.pid,'SIGSTOP');", """
const home=process.env.HOME,data=process.env.DATA_DIR,dir=data+'/db',file=dir+'/data.sqlite';
if(process.cwd()!==home.slice(0,-5)+'/app'||!home.endsWith('/home')||data!==home+'/parity-db')process.exit(4);
function privateDir(path){
  const info=fs.lstatSync(path);
  if(!info.isDirectory()||fs.realpathSync(path)!==path||info.uid!==process.getuid()||(info.mode&0o7777)!==0o700)process.exit(4);
}
privateDir(home);
for(const path of [data,dir]){
  fs.mkdirSync(path,{mode:0o700});
  privateDir(path);
}
const fd=fs.openSync(file,'wx',0o600);
const original=fs.fstatSync(fd,{bigint:true});
function checkDatabase(){
  if(process.env.HOME!==home||process.env.DATA_DIR!==data)process.exit(4);
  for(const path of [home,data,dir])privateDir(path);
  for(const [path,name] of [[data,'db'],[dir,'data.sqlite']]){
    const entries=fs.readdirSync(path);
    if(entries.length!==1||entries[0]!==name)process.exit(4);
  }
  const info=fs.lstatSync(file,{bigint:true});
  if(!info.isFile()||info.nlink!==1n||info.size!==0n||info.dev!==original.dev||info.ino!==original.ino||
     info.uid!==BigInt(process.getuid())||(info.mode&0o7777n)!==0o600n||fs.realpathSync(file)!==file)process.exit(4);
}
checkDatabase();
globalThis.checkParityDatabase=checkDatabase;
process.kill(process.pid,'SIGSTOP');""")
elif native_usage or restricted_chat or embedding or preview_cross or public_get or claude_json or responses_chat:
    # Materialize an empty SQLite database for the exact-file sandbox check.
    boot=boot.replace('fs.mkdirSync(process.env.DATA_DIR);','').replace(
        "process.kill(process.pid,'SIGSTOP');", """
const home=process.env.HOME;
if(process.env.DATA_DIR!==home+'/parity-db')process.exit(4);
for(const dir of [home,process.env.DATA_DIR,process.env.DATA_DIR+'/db']){
  if(dir!==home)fs.mkdirSync(dir,{mode:0o700});
  const info=fs.lstatSync(dir);
  if(fs.realpathSync(dir)!==dir||!info.isDirectory()||info.uid!==process.getuid()||(info.mode&0o7777)!==0o700)process.exit(4);
}
const file=process.env.DATA_DIR+'/db/data.sqlite';
const fd=fs.openSync(file,'wx',0o600);
try{
  const original=fs.fstatSync(fd);
  const db=new (require('node:sqlite').DatabaseSync)(file);
  try{
    db.exec('PRAGMA user_version=0');
    if(db.prepare('PRAGMA quick_check').get().quick_check!=='ok'||db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get())process.exit(4);
  }finally{db.close();}
  const info=fs.lstatSync(file);
  if(!info.isFile()||info.dev!==original.dev||info.ino!==original.ino||info.nlink!==1||
     info.uid!==process.getuid()||(info.mode&0o7777)!==0o600||info.size===0)process.exit(4);
}finally{fs.closeSync(fd);}
process.kill(process.pid,'SIGSTOP');""")
if claude_fields:
    boot=boot.replace("import('./case.mjs')", "globalThis.parityInput=JSON.parse(fs.readFileSync(0,'utf8'));import('./case.mjs')")
def run():
    args=[str(node),'--max-old-space-size=96','--v8-pool-size=1','-e',boot]
    end=min(DEADLINE,time.monotonic()+10)
    known=set()
    checked=False
    peak=0
    next_disk=0
    with tempfile.TemporaryFile(dir=work) as out, subprocess.Popen(args,cwd=app,env=env,stdin=subprocess.PIPE,stdout=out,stderr=subprocess.DEVNULL if database or keys or settings else subprocess.STDOUT,start_new_session=True,preexec_fn=isolate) as proc:
        try:
            while proc.poll() is None:
                rss,state=tree(proc.pid,known)
                peak=max(peak,rss)
                if rss>RAM_KIB or len(known)>MAX_PROCS or time.monotonic()>end or os.fstat(out.fileno()).st_size>1048576:
                    sys.exit('resource limit')
                if time.monotonic()>=next_disk:
                    if disk()>DISK_KIB:
                        sys.exit('disk limit')
                    next_disk=time.monotonic()+0.5
                if state.startswith(b'T') and not checked:
                    verify(proc.pid)
                    if json.loads(os.pread(out.fileno(),65536,0))!=env: sys.exit('environment mismatch')
                    checked=True
                    proc.stdin.write(bytes([1]))
                    if claude_fields: proc.stdin.write(json.dumps(item).encode())
                    proc.stdin.close()
                    os.kill(proc.pid,signal.SIGCONT)
                elif state.startswith(b'T') and usage_restart and item['id']=='usage-reopen' and not backup_baseline:
                    output=os.pread(out.fileno(),1048576,0)
                    if output.endswith(b'\nBACKUP_READY\n'):
                        backup_baseline.update(backup_pages())
                        os.kill(proc.pid,signal.SIGCONT)
                time.sleep(0.02)
        finally:
            try:
                os.killpg(proc.pid,signal.SIGKILL)
            except ProcessLookupError:
                pass
        out.seek(0)
        text=out.read(1048576).decode(errors='replace')
        result=text.partition('\n')[2]
        if usage_restart:
            repo='src/lib/db/repos/usageRepo.js'
            signals=((353,'Failed to save usage stats:','usage write failed'),
                     (152,'Error calculating cost:','usage cost calculation failed'))
            lines=result.split('\n')
            if item['id']=='usage-reopen':
                failures=[label for label in ('BACKUP_FAILED','SOURCE_CHECK_FAILED') if label in lines]
                if failures: sys.exit('SQLite: '+', '.join(failures))
                if not proc.returncode and (not backup_baseline or lines.count('BACKUP_READY')!=1 or
                        lines.count('BACKUP_VERIFIED')!=1 or lines.index('BACKUP_READY')>=lines.index('BACKUP_VERIFIED')):
                    sys.exit('insufficient evidence: SQLite backup')
            for number,prefix,message in signals:
                if f'console.error("{prefix}", e);' not in part(repo,number,number):
                    sys.exit('insufficient evidence: usage replay')
                if any(line==prefix or line.startswith(prefix+' ') for line in lines):
                    sys.exit(message)
            if item['id']=='usage-copy':
                # Both sentinels share stderr with the caught cost and write errors.
                begin,end_marker='USAGE_REPLAY_BEGIN','USAGE_REPLAY_END'
                if (lines.count(begin)!=1 or lines.count(end_marker)!=1 or
                        lines.index(end_marker)!=lines.index(begin)+1):
                    sys.exit('insufficient evidence: usage replay')
        if projection and item['id']=='providers/client' and checked and proc.returncode==1 and disk()<=DISK_KIB:
            if "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'jose' imported from "+str(libs.parent/'src/lib/oauth/providers/chatgpt.js') in result:
                print('BLOCKED providers/client: offline package jose missing')
                blocked[item['id']]='ERR_MODULE_NOT_FOUND: jose (src/lib/oauth/providers/chatgpt.js)'
                return []
        print(item['id'],'post-exec',checked,'exit',proc.returncode,'peak KiB',peak,('' if replay_usage or k01_reply or usage_restart or embedding or claude_json or public_get or database or settings or keys or (quota or errors) and not proc.returncode else result[-800:]),flush=True)
        if proc.returncode or not checked or result.splitlines().count(marker_line+item['id'])!=1 or disk()>DISK_KIB:
            if settings: print(re.findall(r'^CASE [a-zA-Z0-9-]+$',result,re.M)[-1:])
            if database or keys or settings: print(re.findall(r'^FAIL [A-Z_]+$',result,re.M))
            sys.exit('measurement failed')

    rows=[line[8:] for line in result.split('\n') if line.startswith('OBSERVE ')]
    if len(rows)!=1: sys.exit('missing or duplicate observation')
    measured=json.loads(rows[0])
    if responses_chat or cache_pricing or provider_limit or nested or naming or meter or admin: return measured
    if errors and item['status']!=429:
        if measured['status']!=item['status'] or measured['headers']!=['application/json','*',None,None,None,None,None]: sys.exit('unexpected error response')
        print(item['id'], measured['status'],bytes(measured['bytes']).decode(),flush=True)
        return measured
    if quota or restricted_chat:
        retry='false' if item['status']==429 or not item['required'] else None
        headers=['application/json','*',None,None,None,retry,None]
        if measured['status']!=item['status'] or measured['headers']!=headers: sys.exit('quota mismatch')
        body=json.loads(bytes(measured['bytes']))
        if not re.fullmatch(r'[A-Za-z0-9 .:/_$"()\-]+',body['error']['message']): sys.exit('unexpected message')
        print(item['id'],headers,body,flush=True)
        return measured
    if item['id'].startswith('sse-'):
        expected=item['response']
    elif health:
        empty=item['method']=='OPTIONS'
        expected={'status':item['status'],'headers':[None if empty else 'application/json','*',item['methods'],'*',None],
                  'bytes':[] if empty else list(json.dumps(item['response'],separators=(',',':')).encode())}
    else:
        expected={'status':item['status'],'headers':['application/json','*',None,None,None],
                  'bytes':list(json.dumps(item['response'],ensure_ascii=False,separators=(',',':')).encode())}
    if measured!=expected: sys.exit('observation mismatch')
    return measured

tests=ROOT/'tests/node_parity'
items=json.loads(regular(tests/'cases.json'))+json.loads(regular(tests/'sse.json'))
ids={'chat-invalid-json','sse-no-chunks','sse-first-choice','sse-late-call-id'}
if chat: ids={'chat-missing-model'}
if quota:
    items=[dict(id='chat-'+label,required=required,kind=kind,value=value,status=status,
                method='POST',path='/api/v1/chat/completions',body='{"model":"offline/probe"}')
           for label,required,kind,value,status in (
               ('expired-required',True,None,None,401),('expired-optional',False,None,None,401),
               ('tokens',True,'tokens',10,429),('usd',True,'usd',1.25,429),
               ('tokens-zero',True,'tokens',0,403),('usd-zero',True,'usd',0,403))]
    ids={i['id'] for i in items}
if restricted_chat:
    # Inputs from restricted_key_rejects_ollama_and_commandcode_before_dispatch.
    public_model='oc/mimo-v2.6-flash-free'
    items=[dict(id=f'restricted-{label}-{mode}',scenario='restricted',required=True,status=status,
                allow=['ollama/glm-5.4','commandcode/deepseek/deepseek-v4-flash'],
                method='POST',path='/api/v1/chat/completions',accept=accept,
                body=json.dumps(dict(model=model,stream=mode=='sse',messages=[dict(role='user',content='synthetic request')]),
                                sort_keys=True,separators=(',',':')))
           for label,model,status in [('ollama','ollama/gpt-oss:120b',403),
                                      ('commandcode','commandcode/deepseek/deepseek-v4-pro',403),
                                      ('public',public_model,403),('exhausted',public_model,429)]
           for mode,accept in [('json','application/json'),('sse','text/event-stream')]]
    ids={i['id'] for i in items}
elif access:
    target='openai/gpt-4o'
    alias='parity-alias'
    items=[dict(id='chat-'+scenario,scenario=scenario,required=required,status=status,
                active=active,restricted=restricted,allow=allow,alias=alias,target=target,
                method='POST',path='/api/v1/chat/completions',accept='application/json',
                body=json.dumps(dict(model=model,stream=False,messages=[dict(role='user',content='probe')])))
           for scenario,required,active,restricted,allow,model,status in (
               ('alias-empty',True,True,True,[],alias,403),
               ('alias-missing-allow',True,True,True,None,alias,403),
               ('alias-default-access',True,True,False,None,alias,404),
               ('alias-disabled-required',True,False,True,[target],alias,401),
               ('alias-disabled-optional',False,False,True,[target],alias,404),
               ('alias-disabled-denied',False,False,True,[],alias,403),
               ('alias-listed-target',True,True,True,[target],alias,404),
               ('alias-listed-name',True,True,True,[alias],target,404),
               ('alias-other-target',True,True,True,['openai/gpt-4o-mini'],alias,403))]
    ids={i['id'] for i in items}
elif embedding:
    items=[dict(id='embedding-missing-input',scenario='missing-input',required=True,status=400,
                method='POST',path='/api/v1/embeddings',accept='application/json',
                body=json.dumps(dict(model='openai/synthetic-only')))]
    ids={items[0]['id']}
elif errors:
    items=[dict(id=f'chat-{scenario}-{mode}',scenario=scenario,required=True,status=status,
                method='POST',path='/api/v1/chat/completions',accept=accept,
                body=json.dumps(dict(model='openai/gpt-4o',stream=mode=='sse',messages=[dict(role='user',content='probe')])))
           for scenario,status in [('no-account',404),('blocked-model',403),('invalid-key',401)]
           for mode,accept in [('json','application/json'),('sse','text/event-stream')]]
    ids={i['id'] for i in items}
if cache_pricing:
    items=[dict(id='cache-pricing')]
    ids={items[0]['id']}
elif usage_restart:
    items=[dict(id='usage-'+phase) for phase in ('write','reopen','copy','copy-reopen')]
    ids={i['id'] for i in items}
elif split_chat:
    contract=regular(ROOT/'tests/chat_contract.rs')
    start=b'fn split_sse_and_json_preserve_text_finish_and_raw_usage() {'
    if contract.count(start)!=1: sys.exit('ambiguous split chat source')
    sample,stop,_=contract[contract.index(start):].partition(b'    assert!(stream.is_done());')
    digest=hashlib.sha256(sample).hexdigest()
    if not stop or digest!='077a11d0489122e149306474bf063f46b2080f155682351595113c3596b3c2f3':
        sys.exit('split chat source changed')
    source_text=sample.decode()
    usage=source_text.split('let usage = json!(',1)[1].split(');',1)[0]
    direct=source_text.split('let direct = translate_response(',1)[1].split('json!(',1)[1].split('),',1)[0]
    reply=direct.replace(':usage}',':'+usage+'}')
    model=json.loads(reply)['model']
    literals=source_text.split('let raw = concat!(',1)[1].split(');',1)[0]
    packets=''.join(json.loads('['+literals+']'))
    items=[dict(id='split-chat-'+kind,kind=kind,payload=payload,sourceSha256=digest,splitModel=model,
                inputSha256=hashlib.sha256(payload.encode()).hexdigest())
           for kind,payload in [('json',reply),('buffered',packets),('sse',packets)]]
    ids={i['id'] for i in items}
elif replay_usage:
    raw=regular(ROOT/'src/sse/mod.rs')
    digest=hashlib.sha256(raw).hexdigest()
    if digest!='bbb675f3d087980e28866093b25d3715d8a90a846fcdc56cd8436af91ff0fbe7':
        sys.exit('replay source changed')
    replay=raw.decode().split('pub(crate) fn respond(request: reqwest::Request)',1)[1]
    chunks=replay.split('let chunks = [',1)[1].split('];',1)[0].strip().removesuffix(',')
    packets=json.loads('['+chunks+']')
    reply=replay.split('} else if case == Case::Rejected {',1)[1].split('} else {',1)[1].split('r#"',1)[1].split('"#',1)[0]
    json.loads(reply)
    if len(packets)!=4 or not all(isinstance(x,str) and x for x in packets): sys.exit('invalid replay chunks')
    items=[dict(id=name,kind=kind,payload=payload,sourceSha256=digest,
                inputSha256=hashlib.sha256(json.dumps(payload,separators=(',',':')).encode()).hexdigest())
           for name,kind,payload in [('json_usage','json',reply),('fragmented_sse_usage','sse',packets)]]
    ids={i['id'] for i in items}
elif k01_reply:
    # Pin only the upstream inputs of local_chat_json_then_sse, never its expectations.
    pins={'json':'0a2142b35188e4642d55cb60509dd6abd9246c7ff8aff8e2ef46d929a669903a','sse':'1c1aa91857f82c83b682bf41907effaf8afd7af8fb593263f63c73b112eb7323'}
    items=[dict(id='k01-'+kind,kind=kind,inputSha256=pin) for kind,pin in pins.items()]
    ids={case['id'] for case in items}
    if not listing:
        def unique(pairs):
            obj=dict(pairs)
            if len(obj)!=len(pairs): raise ValueError
            return obj
        try:
            if not stat.S_ISREG(os.fstat(0).st_mode): raise ValueError
            data=sys.stdin.buffer.read(65537)
            if len(data)>65536: raise ValueError
            inputs=json.loads(data.decode('utf8'),object_pairs_hook=unique)
            if not isinstance(inputs,dict) or inputs.keys()!=pins.keys(): raise ValueError
            for case in items:
                payload=inputs[case['kind']]
                canonical=json.dumps(payload,sort_keys=True,separators=(',',':'),allow_nan=False).encode()
                if hashlib.sha256(canonical).hexdigest()!=case['inputSha256']: raise ValueError
                case['payload']=payload
        except (OSError,ValueError,RecursionError):
            sys.exit('K01 blocked: expected pinned synthetic {json: object, sse: string} on redirected stdin')
elif native_usage:
    shared=dict(input_tokens=100,output_tokens=2,input_tokens_details=dict(cached_tokens=25),cache_read_input_tokens=25)
    items=[dict(id='usage-'+name+'-'+mode,claude=name=='claude',stream=mode=='sse',usage=shared)
           for name in ('claude','responses') for mode in ('sse','json')]
    items.append(dict(id='usage-responses-sse-cache-read-only',claude=False,stream=True,
                      usage={k:v for k,v in shared.items() if k!='input_tokens_details'}))
    items.append(dict(id='usage-cache-read-only-zero',direct=True,
                      usage=dict(input_tokens=0,output_tokens=0,cache_read_input_tokens=25)))
    ids={i['id'] for i in items}
elif meter:
    request={'model':'ok','stream':True}
    items=[dict(id='usage-'+label,body=body,done=done,late=late,details=details)
           for label,body,done,late,details in (
               ('default',None,2,True,None),('request',request,1,True,None),
               ('no-trailer',request,1,False,None),('empty-body',{},1,False,None),
               ('zero',request,1,False,[0,0]),('mixed',request,1,False,[4,1]),
               ('full',request,1,False,[10,2]),('over',request,1,False,[11,3]))]
    ids={i['id'] for i in items}
if admin:
    items=[dict(id="settings/database")] if database else [dict(id="settings")] if settings else [dict(id='keys')] if keys else [dict(id=name) for name in (('models/alias','models/disabled') if models else ('combos','pricing'))]
    ids={i['id'] for i in items}
if usage_reprice:
    items=[dict(id='usage-reprice')]
    ids={i['id'] for i in items}
if management:
    items=[dict(id=name,management=True) for name in ('models/custom','models/availability','models/alias','providers/[id]/overrides')]
    ids={i['id'] for i in items}
if projection:
    items=[dict(id='models')]
    if not models_only: items.append(dict(id='providers/client'))
    ids={i['id'] for i in items}
if routes:
    probes={
        'v1/messages/count_tokens':['{','{}','{"messages":[{"content":"abc𐐀"}]}',
            json.dumps(dict(system='abc',tools=[{'x':True}],messages=[dict(content=[
                dict(type='text',text='ok'),dict(type='tool_use',name='go',input={'a':12}),
                dict(type='tool_result',content=['yes']),dict(type='thinking',thinking='xyz'),{'x':False}])]))],
        'v1/api/chat':['{','{}','{"messages":[],"stream":true}'],
        'tags':[None],
        'locale':['{','{}','{"locale":"zh"}','{"locale":"vi"}','{"locale":"zh-TW"}']}
    items=[dict(id=name,bodies=bodies) for name,bodies in probes.items()]
    ids=set(probes)
if oauth_errors:
    missing_key='API key is required'
    key_cases=[(dict(apiKey=value),missing_key) for value in ('   ',1)]+[({},missing_key)]
    invalid_provider="Invalid provider. Use 'google' or 'github'"
    probes={
        'kiro/api-key':key_cases,
        'kiro/import':[({},'Refresh token is required'),({'refreshToken':1},'Refresh token is required')],
        'kiro/import-cli-proxy':[({'json':'{'},'CLIProxyAPI auth JSON is invalid'),({'auth':1},'CLIProxyAPI auth JSON is required')],
        'kiro/social-authorize':[('',invalid_provider),('?provider=Google',invalid_provider)],
        'kiro/social-exchange':[({},'Missing required fields'),({'code':'x','codeVerifier':'x','provider':'other'},'Invalid provider')],
        'xiaomi-mimo/api-key':key_cases+[({'apiKey':'invalid'},'Invalid key format — expected sk- prefix')]}
    if kiro_proxy:
        endpoint='https://login.microsoftonline.com/'
        probes={'kiro/import-cli-proxy':[
            ({},'token_endpoint is required'),
            ({'cliProxyAuth':1},'CLIProxyAPI auth JSON is required'),
            ({'auth':{'token_endpoint':1}},'token_endpoint is required'),
            ({'token_endpoint':endpoint},'access_token is required'),
            ({'tokenEndpoint':endpoint,'accessToken':1},'access_token is required')]}
    if oauth_missing:
        probes={name:[(value,message) for value in ({},{field:''},{field:1})]
                for name,field,message in [('iflow/cookie','cookie','Cookie is required'),
                                           ('codex/import-token','accessToken','Access token is required')]}
    if codex_bulk or grok_bulk:
        provider='grok-cli' if grok_bulk else 'codex'
        empty=dict(error='No accounts provided')
        missing='Missing access_token / accessToken' if grok_bulk else 'Missing accessToken'
        invalid='Item is not an object'
        def rejected(*errors):
            payload=dict(total=len(errors)) if grok_bulk else {}
            payload.update(success=0,failed=len(errors),results=[dict(index=i,ok=False,error=e) for i,e in enumerate(errors)])
            return payload
        cases=[(value,empty) for value in ([],dict(accounts=[]),None,False,1,'')]+[
            ({},rejected(missing)),(dict(accounts=1),rejected(missing)),
            ([None,False,1,'',[],{}],rejected(*([invalid]*5),missing))]
        for field in (('accessToken','access_token') if grok_bulk else ('accessToken',)):
            accounts=[{field:v} for v in ('',None,False,1,[],{})]
            cases.append((dict(accounts=accounts),rejected(*([missing]*len(accounts)))))
        probes={provider+'/bulk-import':cases}
    items=[dict(id='oauth/'+name,cases=cases) for name,cases in probes.items()]
    ids={i['id'] for i in items}
if oauth_callback:
    items=[dict(id=f'oauth/{provider}/{action}-{label}',provider=provider,action=action,query=query,status=status,payload=payload)
           for provider in ('codex','xai') for action,label,query,status,payload in (
               ('start-proxy','missing-port','',400,dict(error='Missing app_port')),
               ('poll-status','missing-state','',400,dict(error='Missing state')),
               ('poll-status','unknown-state','?state=offline-absent',200,dict(status='unknown')))]
    ids={i['id'] for i in items}
if nested:
    missing='No active credentials for provider: openai'
    failed='All fusion panel models failed'
    items=[dict(id=f'nested-{model}-{mode}',method='POST',path='/api/v1/chat/completions',
                required=True,status=status,message=message,
                body=dict(model=model,stream=mode=='sse',messages=[dict(role='user',content='synthetic request')]))
           for model,status,message in [('inner',404,missing),('panel',503,failed),
                                        ('panel-first',503,missing),('panel-last',404,failed)]
           for mode in ('json','sse')]
    ids={i['id'] for i in items}
if claude_sse or claude_json:
    suffix='json' if claude_json else 'sse'
    marker='Return isNewTopic and title'
    user=dict(role='user',content='  Một  hai\nba bốn ')
    items=[dict(id='naming-claude-'+label+suffix,method='POST',path='/api/v1/chat/completions',
                required=False,enabled=True,title=title,claude=True,
                body=dict(model='openai/naming-offline',stream=claude_sse,system=system,messages=messages))
           for label,system,messages,title in (
               ('',marker,[user],'Một hai ba'),
               ('blocks-',[dict(type='text',text='Return'),dict(type='text',text='isNewTopic and title')],
                [dict(role='user',content=[dict(type='text',text='Đầu'),dict(type='text',text='hai\tba bốn')])],'Đầu hai ba'),
               ('shadowed-',marker,[dict(role='system',content='Ordinary chat'),user],None))]
    if health_json:
        if not listing:
            raw=regular(B/'results-bpr6evh3/node.json')
            if hashlib.sha256(raw).hexdigest()!='aec98f2f10a7b3bd6072f55f57d7b0eaab138dc32c6e749d1557834b9d078c40': sys.exit('Claude reference changed')
            refs=json.loads(raw)
            for case in items:
                payload=dict(refs[case['id'][:-4]+'sse']['request'],stream=False)
                if payload!=case['body']: sys.exit('Claude input mismatch')
                case.update(required=True,body=json.dumps(payload))
        for label,path,body in (
            ('image-missing-model','images/generations','{"prompt":"probe"}'),
            ('image-missing-prompt','images/generations','{"model":"probe"}'),
            ('stt-invalid-multipart','audio/transcriptions','{}'),
            ('search-blank-query','search','{"provider":"tavily","query":"   "}')):
            items.append(dict(id=label,method='POST',path='/api/v1/'+path,required=True,enabled=False,body=body))
    ids={i['id'] for i in items}
elif naming:
    cases=[('', '  Một  hai\nba bốn ', 'Một hai ba'),
           ('unicode-', '\ufeffe\u0301\u00a0海\u0085岸\ufeff𐐀\u2028cuối', 'e\u0301 海\u0085岸 𐐀'),
           ('blocks-', [dict(type='text',text='Đầu'),dict(type='image_url',url=''),
                        dict(type='text',text='hai\tba bốn')], 'Đầu hai ba'),
           ('blank-', '\t\r\n\u3000\ufeff\u2029 ', ''),
           ('off-', '  Một  hai\nba bốn ', None)]
    marker='Return isNewTopic and title'
    system=dict(role='system',content=marker)
    scenarios=[]
    for label,content,title in cases:
        messages=[system,dict(role='user',content=content)]
        if label=='blocks-': messages.append(dict(role='user',content='Tin sau'))
        scenarios.append((label,messages,title))
    scenarios.extend([
        ('no-user-',[system],''),
        ('empty-first-user-',[system,dict(role='user',content=''),dict(role='user',content='Do not use this')],''),
        ('later-system-',[dict(role='system',content='Ordinary chat'),system,dict(role='user',content='No local title')],None),
        ('user-marker-only-',[dict(role='system',content='Return isnewtopic and title'),dict(role='user',content=marker)],None)])
    items=[]
    for label,messages,title in scenarios:
        for mode,stream in [('json',False),('sse',True)]:
            items.append(dict(id='naming-'+label+mode,method='POST',path='/api/v1/chat/completions',
                              required=False,enabled=label!='off-',title=title,
                              body=dict(model='openai/naming-offline',stream=stream,messages=messages)))
    ids={i['id'] for i in items}
if preview_errors:
    unknown='unsupported-preview'
    content=dict(messages=[dict(role='user',content='Hello')])
    if preview_cross or public_get:
        items=[]
        target='openai/gpt-4o'
        alias='preview-alias'
        for source_format,fields,messages in (
                ('claude',dict(content,system='Guide'),[dict(role='system',content='Guide'),*content['messages']]),
                ('gemini',dict(contents=[dict(role='user',parts=[dict(text='Hello')])]),content['messages']),
                ('openai-responses',dict(input='Hello'),content['messages'])):
            for label,model in [('prefix',target),('alias',alias)]:
                for stream_label,options in [('default',{}),('false',dict(stream=False))]:
                    body=dict(fields,model=model,**options)
                    items.append(dict(id=f'preview-cross-{source_format}-{label}-{stream_label}',step=2,
                                      envelope=dict(body=body),sourceFormat=source_format,target=target,
                                      alias=alias if label=='alias' else None,messages=messages))
    elif preview_openai:
        items=[]
        for label,options in [('absent',{}),('false',dict(stream=False)),('true',dict(stream=True))]:
            body=dict(content,model='openai/gpt-4o',**options)
            items.append(dict(id='preview-step-two-openai-'+label,step=2,
                              envelope=dict(body=body),result=dict(body=body)))
    elif preview_missing:
        items=[dict(id='preview-step-one-without-model',step=1,envelope=content,
                    result=dict(provider=None,model=None,sourceFormat='openai',targetFormat='openai')),
               dict(id='preview-step-two-without-model',step=2,envelope=dict(body=content),result=dict(body=content))]
    else:
        items=[dict(id='preview-missing-model',step=3,envelope=dict(provider='ollama',body=content),
                    error='provider and model required'),
               dict(id='preview-unsupported-provider',step=3,envelope=dict(provider=unknown,model='gpt-oss:20b',body=content),
                    error=f'No active connection for provider: {unknown}')]
    ids={i['id'] for i in items}
elif preview:
    items=[dict(id='ollama-images',messages=[
        dict(role='user',content=[dict(type='image_url',image_url='data:image/png;base64,AA==')]),
        dict(role='user',content=[dict(type='text',text='First'),
            dict(type='image_url',image_url='data:image/png;base64,AQID'),
            dict(type='image_url',image_url=dict(url='https://example.invalid/image.png')),
            dict(type='text',text='Second'),dict(type='image_url',image_url=dict(url='data:image/jpeg;base64,BAUG'))])],
        expected=[dict(role='user',content='First\nSecond',images=['AQID','BAUG'])]),
        dict(id='ollama-tools',messages=[dict(role='user',content='Compare items'),
            dict(role='assistant',content='Checking',tool_calls=[
                dict(id='call_a',type='function',index=0,function=dict(name='read_item',arguments='{')),
                dict(id='call_b',type='function',index=1,function=dict(name='list_items',arguments=dict(limit=2)))]),
            dict(role='tool',tool_call_id='call_b',name='ignored',content='two'),
            dict(role='tool',tool_call_id='call_a',content=[dict(type='text',text='one')])],
        expected=[dict(role='user',content='Compare items'),
            dict(role='assistant',content='Checking',tool_calls=[
                dict(type='function',function=dict(index=0,name='read_item',arguments={})),
                dict(type='function',function=dict(index=1,name='list_items',arguments=dict(limit=2)))]),
            dict(role='tool',tool_name='list_items',content='two'),dict(role='tool',tool_name='read_item',content='one')])]
    ids={i['id'] for i in items}
if provider_status:
    items=[dict(id='provider-status',cases=[
        ('enable',dict(isActive=True),True,'unavailable',False),
        ('disable',dict(isActive=False),False,'unavailable',False),
        ('success',dict(testStatus='success'),False,'success',False),
        ('error',dict(testStatus='error'),False,'error',False),
        ('active',dict(testStatus='active'),False,'active',True),
        ('both',dict(isActive=True,testStatus='active',lastError='new',lastErrorAt='2002-01-01T00:00:00.000Z'),True,'active',True)])]
    ids={i['id'] for i in items}
elif provider_limit:
    items=[dict(id='provider-limit-'+strategy,strategy=strategy,expected=expected) for strategy,expected in (
        ('round-robin',[['a',2],['b',1]]),('fill-first',[['a',1],['a',1]]))]
    ids={i['id'] for i in items}
if auth_status:
    if saml_login:
        items=[dict(id='saml-login-'+label,mode=mode,cert=cert,blocked=blocked_case) for label,mode,cert,blocked_case in (
            ('sso-missing','sso',False,False),('sso-configured','sso',True,True),('both','both',True,False))]
    else:
        items=[dict(id='auth-status-'+mode,mode=mode) for mode in ('password','both','sso')]
    ids={i['id'] for i in items}
if health: ids={'health-get','health-options'}
if public_get:
    items=[dict(id=name) for name in ('providers/web-login','oauth/cursor/import')]
    ids={i['id'] for i in items}
if combo_json:
    items=[dict(id='combo-json')]
    ids={items[0]['id']}
elif responses_chat:
    contract=regular(ROOT/'tests/chat_contract.rs').decode()
    samples=re.findall(r'let delta = json!\((\{"type":"response.output_text.delta"[^\n]+)\);\s*let completed = json!\((\{"type":"response.completed".*?\}\})\);',contract,re.S)
    if len(samples)!=1: sys.exit('ambiguous Responses samples')
    delta,completed=map(json.loads,samples[0])
    def frame(event):
        return 'event: '+event['type']+'\ndata: '+json.dumps(event,ensure_ascii=False,separators=(',',':'))+'\n\n'
    items=[dict(id='responses-chat-'+terminal+'-'+end,raw=frame(delta)+extra+suffix)
           for terminal,extra in [('missing',''),('completed',frame(completed))]
           for end,suffix in [('eof',''),('done','data: [DONE]\n\n')]]
    if responses_terminals:
        cases=[]
        for terminal,status in [('done','completed'),('incomplete','incomplete')]:
            for prefix,events in [('delta',frame(delta)),('no-delta','')]:
                for label in ('usage','no-usage'):
                    response=dict(completed['response'],status=status)
                    if label=='no-usage': response.pop('usage')
                    if status=='incomplete': response['incomplete_details']={'reason':'max_output_tokens'}
                    event={'type':'response.'+terminal,'response':response}
                    cases.append(dict(id=f'{terminal}-{prefix}-{label}',raw=events+frame(event)))
        for label,fields in [
                ('lower-usage',dict(usage=dict(input_tokens=2,output_tokens=1,total_tokens=3))),
                ('no-usage',{}),
                ('nested-incomplete',dict(status='incomplete',incomplete_details=dict(reason='max_output_tokens')))]:
            response=dict(completed['response'])
            if label=='no-usage': response.pop('usage')
            response.update(fields)
            done=dict(type='response.done',response=response)
            cases.append(dict(id='completed-then-done-'+label,raw=frame(completed)+frame(done)))
        items=[dict(id='responses-chat-terminals',cases=cases)]
    if responses_items or forced_clients:
        message,tool=completed['response']['output']
        first=dict(message,id='msg_a')
        last=dict(message,id='msg_b',content=[dict(type='output_text',text='nắng')])
        reasoning=dict(type='reasoning',id='rs_a',summary=[dict(type='summary_text',text='A')])
        other=dict(tool,id='fc_b',call_id='call_b',name='forecast',arguments='{"day":2}')
        changed=dict(tool,arguments='{"day":3}')
        cases=[]
        def collect_case(label,done,output):
            events=[dict(type='response.output_item.done',output_index=index,item=value) for index,value in done]
            events.append(dict(completed,response=dict(completed['response'],output=output)))
            cases.append(dict(id=label,raw=''.join(map(frame,events))))
        collect_case('tool-missing-in-completed',[(1,tool)],[first])
        collect_case('completed-only',[],[first,tool])
        messages=[first,reasoning,last]
        collect_case('messages-reasoning',enumerate(messages),messages)
        collect_case('parallel',[(1,other),(0,tool)],[tool,other])
        collect_case('repeat-id',[(0,tool),(1,other),(0,changed)],[changed,other])
        collect_case('repeat-call-id',[(0,tool),(1,dict(other,call_id=tool['call_id']))],[])
        collect_case('repeat-item-id',[(0,tool),(1,dict(other,id=tool['id']))],[])
        items=[dict(id='responses-chat-items',cases=cases)]
        if forced_clients:
            output=[first,reasoning,last,tool,other]
            response=dict(completed['response'],id='resp_clients',created_at=1700000000,model='upstream-model',output=output)
            raw=frame(dict(completed,response=response))
            done=''.join(frame(dict(type='response.output_item.done',output_index=i,item=value))
                         for i,value in enumerate(output))
            items=[dict(id='responses-forced-clients'+suffix,raw=prefix+raw,model='requested-model')
                   for suffix,prefix in [('', ''),('-items',done)]]
            for label,finish,delta_body,client in [
                ('blank-usage','incomplete',{'content':'  '},'OPENAI'),
                ('blank-filter','content_filter',{'content':''},'OPENAI'),
                ('claude-end-turn','stop',{'content':''},'CLAUDE'),
                ('thinking-incomplete','incomplete',{'reasoning_content':'sample'},'CLAUDE')]:
                chunk=dict(id='chatcmpl-'+label,created=1700000000,choices=[dict(index=0,delta=delta_body,finish_reason=finish)])
                tokens=dict(prompt_tokens=3,completion_tokens=0,total_tokens=3)
                raw=''.join('data: '+json.dumps(x)+'\n\n' for x in (chunk,dict(choices=[],usage=tokens)))+'data: [DONE]\n\n'
                items.append(dict(id='forced-'+label,raw=raw,model='requested-model',client=client,chatInput=True))
            late=dict(prompt_tokens=3,completion_tokens=1,total_tokens=4)
            revised=dict(prompt_tokens=3,completion_tokens=2,total_tokens=5)
            for label,reports in [('late-usage',[late]),('double-usage',[late,revised])]:
                base=dict(id='chatcmpl-'+label,created=1700000000)
                chunks=[dict(base,choices=[dict(index=0,delta={'content':'hello'},finish_reason=None)]),
                        dict(base,choices=[dict(index=0,delta={},finish_reason='stop')])]
                chunks.extend(dict(base,choices=[],usage=report) for report in reports)
                raw=''.join('data: '+json.dumps(x)+'\n\n' for x in chunks)+'data: [DONE]\n\n'
                items.append(dict(id='forced-'+label,raw=raw,model='requested-model',client='OPENAI',chatInput=True))
            cancelled=dict(response,status='cancelled',output=[])
            assert cancelled['usage']['input_tokens']+cancelled['usage']['output_tokens']>0
            items.append(dict(id='forced-cancelled',raw=frame(dict(type='response.cancelled',response=cancelled)),
                              model='requested-model',client='OPENAI_RESPONSES'))
    ids={i['id'] for i in items}
if len({i['id'] for i in items})!=len(items): sys.exit('duplicate case')

def case_scope():
    files=base_scope.copy()
    if health_json:
        files.update('src/app'+case['path']+'/route.js' for case in items)
        files.update('src/sse/handlers/'+name+'.js' for name in ('imageGeneration','stt','search'))
        files.add('src/shared/utils/ssrfGuard.js')
        files.update('open-sse/handlers/'+name+'.js' for name in
                     ('codexStt','codexSttAudio','geminiLiveStt','imageGenerationCore','sttCore'))
        files.update(name[4:] for name in sums if name.startswith((
            'K00/open-sse/handlers/imageProviders/','K00/open-sse/handlers/search/')) and name.endswith('.js'))
    elif embedding:
        files.update(('src/sse/handlers/embeddings.js','src/lib/localDb.js',
                      'open-sse/handlers/embeddingsCore.js','open-sse/config/embeddingParams.js'))
        files.update(name[4:] for name in sums if name.startswith('K00/open-sse/handlers/embeddingProviders/') and name.endswith('.js'))
    elif preview:
        files.update(('src/app/api/translator/translate/route.js','src/lib/localDb.js'))
    elif oauth_callback:
        files.update(('src/app/api/oauth/[provider]/[action]/route.js','src/models/index.js',
                      'src/lib/localDb.js','src/lib/disabledModelsDb.js','src/lib/oauth/providerHelpers.js',
                      'src/lib/oauth/utils/server.js','src/lib/oauth/utils/ideDetect.js','src/lib/oauth/utils/pkce.js',
                      'open-sse/services/minimaxCodeLease.js','open-sse/shared/mimoAccount.js',
                      'open-sse/shared/zedAuth.js','open-sse/services/googleAiPlanAuth.js','open-sse/utils/dpop.js',
                      'open-sse/config/grokCli.js','open-sse/config/chatgpt.js'))
        files.update(name[4:] for name in sums if name.startswith(('K00/src/lib/oauth/providers/','K00/src/lib/oauth/constants/')) and name.endswith('.js'))
    elif public_get:
        files.update('src/app/api/'+name+'/route.js' for name in ids)
        files.update(('src/models/index.js','src/lib/localDb.js','src/lib/disabledModelsDb.js',
                      'src/lib/oauth/services/cursor.js','src/lib/oauth/constants/oauth.js',
                      'src/shared/constants/providers.js','src/shared/constants/providersDisplay.js',
                      'open-sse/services/webLogin.js','open-sse/services/webLoginConfig.js',
                      'open-sse/services/webIdentity.js','open-sse/services/grokTlsClient.js',
                      'open-sse/services/lazyRuntime.js','open-sse/services/browserProfileCache.js',
                      'open-sse/executors/browserExecutableCheck.js','open-sse/utils/writableDataDir.js',
                      'open-sse/utils/geminiCookies.js','open-sse/utils/webCookieAuth.js','open-sse/utils/dpop.js'))
    elif oauth_errors:
        if grok_bulk: files.add('src/lib/oauth/providerHelpers.js')
        files.update('src/app/api/'+name+'/route.js' for name in ids)
        files.update(('src/models/index.js','src/lib/localDb.js','src/lib/disabledModelsDb.js',
                      'src/lib/oauth/services/kiro.js','src/lib/oauth/constants/oauth.js',
                      'src/lib/oauth/utils/pkce.js','src/lib/oauth/kiroExternalIdp.js',
                      'open-sse/shared/kiroIdentity.js','open-sse/config/kiroClient.js'))
    elif routes:
        files.update('src/app/api/'+name+'/route.js' for name in ids)
        files.update(('src/i18n/config.js','open-sse/config/ollamaModels.js','open-sse/utils/ollamaTransform.js'))
    elif keys:
        files.update(('src/shared/utils/machineId.js','src/app/api/keys/route.js','src/app/api/keys/[id]/route.js'))
    elif saml_settings:
        if auth_status:
            files.update(('src/lib/localDb.js','src/lib/dataDir.js','src/lib/auth/dashboardSession.js',
                          'src/lib/auth/oidc.js','src/lib/auth/saml.js'))
            if saml_login:
                files.update(('src/app/api/auth/login/route.js','src/dashboardGuard.js','src/shared/utils/machineId.js',
                              'src/lib/auth/loginLimiter.js','src/lib/auth/trustedPeer.js'))
            else:
                files.add('src/app/api/auth/status/route.js')
        else:
            files.update(('src/lib/localDb.js','src/lib/network/outboundProxy.js','src/app/api/settings/route.js'))
    elif settings:
        files.update(('src/lib/localDb.js','src/lib/network/outboundProxy.js'))
        # Only exercise non-password paths; the offline set lacks bcryptjs.
        route='src/app/api/settings/route.js'
        files.discard(route)
    elif models:
        if management or projection: files.add('src/shared/constants/models.js')
        files.update(('src/models/index.js','src/lib/disabledModelsDb.js','src/lib/localDb.js'))
        files.update('src/app/api/'+name+'/route.js' for name in ids)
    elif admin and not database:
        files.update('src/app/api/'+route+'/route.js' for route in ('combos','combos/[id]','pricing'))
    return files

if listing:
    def inventory(names):
        return [{'path':name,'sha256':sums['K00/'+name]} for name in sorted(names)]

    def changes(before,after):
        return dict(added=inventory(after-before),removed=inventory(before-after))

    files=case_scope()
    for name in sorted(files-base_scope): source(name)
    if not ids or not ids<={item['id'] for item in items}: sys.exit('K01 blocked: missing cases')
    # A single staged tree is shared by every case in this mode.
    delta=changes(base_scope,files)
    report=dict(status='candidate',mode=selected,base=inventory(base_scope),
                snapshot_to_base=changes(snapshot_scope,base_scope),
                cases={case:delta for case in sorted(ids)})
    if k01_reply: report['syntheticInputs']=pins
    if settings and not saml_settings:
        route='src/app/api/settings/route.js'
        source(route)
        report['modified_inputs']=inventory({route})
    print(json.dumps(report,indent=2))
    sys.exit(0)

observations={}
blocked={}
for item in items:
    if item['id'] not in ids:
        print('SKIP',item['id'])
        continue
    work=Path(tempfile.mkdtemp(dir=B))
    print(work,flush=True)
    for name in ('home','tmp','cache','data','app'):
        (work/name).mkdir()
    app=work/'app'
    for p in (node,work):
        if not re.fullmatch(r'[a-zA-Z0-9/._+-]+',str(p)): sys.exit('unsafe path')
    ssl_config=work/'openssl.cnf'
    ssl_config.touch(mode=0o600,exist_ok=False)
    env=dict(HOME=str(work/'home'),TMPDIR=str(work/'tmp'),DATA_DIR=str(work/'home/parity-db'),XDG_CACHE_HOME=str(work/'cache'),OPENSSL_CONF=str(ssl_config),PATH='/usr/bin:/bin',LC_ALL='C',RAYON_NUM_THREADS='1',GOMAXPROCS='1',UV_THREADPOOL_SIZE='1',PARITY_CASE=item["id"],PARITY_ISOLATED="1",npm_config_offline='true',npm_config_ignore_scripts='true')
    if restricted_chat or preview or naming or oauth_errors or routes or database or models or settings: env["PORT"]="0"
    if database or settings:
        boot=boot.replace('console.error(e);','process.stdout.write("FAIL "+String(e.code||e.name)+"\\n");')
    if keys:
        env['PORT']='0'
        boot=boot.replace('console.error(e);','process.stdout.write("FAIL "+String(e.code||e.name)+"\\n");')
    profile=f'''(version 1)
(deny default)
(import "dyld-support.sb")
(allow sysctl-read file-read-metadata)
(allow signal (target self))
(allow file-read* file-map-executable (subpath "/System/Volumes/Preboot/Cryptexes/OS/System/Library") (subpath "/usr/lib") (subpath "/System/Library") (subpath "/System/Volumes/Preboot/Cryptexes/OS/usr/lib") (subpath "/private/var/db/dyld") (subpath "{work}") (literal "/dev/null" "/dev/random" "/dev/urandom"))
(allow file-read* process-exec* file-map-executable (literal "{node}"))
(allow file-write* (subpath "{work}") (literal "/dev/null"))
(deny file-read* (with errno ENOENT) (literal "/private/etc/ssl/openssl.cnf"))
(deny network* mach-lookup process-fork)
'''
    code='import assert from "node:assert/strict";\nconst item='+('globalThis.parityInput' if claude_fields else json.dumps(item))+';\n'
    if cache_pricing:
        (app/'pricing.mjs').write_bytes(''.join(source('open-sse/providers/pricing.js')).encode())
        code+="""import {getPricingForModel,calculateCostFromTokens} from './pricing.mjs';
const price=getPricingForModel('claude','claude-sonnet-4-6');
const read={input_tokens:10,output_tokens:2,cache_read_input_tokens:4};
const mixed={...read,cache_creation_input_tokens:3,cache_creation_1h_input_tokens:1};
const observed=[calculateCostFromTokens(read,price),calculateCostFromTokens(mixed,price)];
assert.ok(Math.abs(observed[0]-0.0000492)<1e-12);
assert.ok(Math.abs(observed[1]-0.0000537)<1e-12);
"""
    elif health:
        profile+=f'(allow file-read* (subpath "{libs}"))\n'
        (app/'node_modules').symlink_to(libs,target_is_directory=True)
        route='src/app/api/health/route.js'
        (app/route).parent.mkdir(parents=True)
        (app/route).write_bytes(''.join(source(route)).encode())
        (app/'package.json').write_text('{"type":"module"}')
        code+="""import { registerHooks } from 'node:module';
registerHooks({resolve(specifier,ctx,next){return next(specifier==='next/server'?'next/server.js':specifier,ctx)}});
const route=await import('./src/app/api/health/route.js');
assert.equal(item.path,'/api/health');
assert.equal(item.id,'health-'+item.method.toLowerCase());
const result=await route[item.method](new Request('http://127.0.0.1'+item.path,{method:item.method}));
assert.equal(result.status,item.status);
assert.equal(result.body===null,item.method==='OPTIONS');
const headers=['content-type','access-control-allow-origin','access-control-allow-methods','access-control-allow-headers','set-cookie'].map(name=>result.headers.get(name));
assert.deepStrictEqual(headers,[item.response?'application/json':null,'*',item.methods,'*',null]);
const bytes=Array.from(new Uint8Array(await result.arrayBuffer()));
assert.deepStrictEqual(bytes,Array.from(new TextEncoder().encode(item.response?JSON.stringify(item.response):'')));
const observed={status:result.status,headers,bytes};
"""
    elif item['id'].startswith('sse-'):
        reasoning='open-sse/translator/concerns/reasoning.js'
        code+=part(reasoning,5,5)
        gemini=''.join(source('open-sse/translator/formats/gemini.js')[124:])
        code+=gemini[:gemini.index('\n}')+2]+'\n'
        code+=part(reasoning,33,47)
        code+=part('open-sse/handlers/chatCore/sseToJsonHandler.js',91,159)
        code+='const observed=parseSSEToOpenAIResponse(item.raw,item.model); assert.deepStrictEqual(observed,item.response);\n'
    else:
        if chat:
            profile+=f'(allow file-read* (subpath "{libs.parent}"))\n'
            if not observations:
                files=case_scope()
                if saml_settings:
                    modules=ROOT.parent/'node_modules'
                    installed=json.loads(regular(modules/'.package-lock.json'))['packages']['node_modules/bcryptjs']
                    pinned=packages['node_modules/bcryptjs']
                    if any(installed[key]!=pinned[key] for key in ('version','resolved','integrity')):
                        sys.exit('bcryptjs lock mismatch')
                    package=modules/'bcryptjs'
                    manifest=json.loads(regular(package/'package.json'))
                    if (manifest['name'],manifest['version'])!=('bcryptjs',pinned['version']):
                        sys.exit('bcryptjs package mismatch')
                    dest=libs/'bcryptjs'
                    dest.mkdir()
                    for name in ('package.json','index.js'):
                        data=regular(package/name)
                        total+=len(data)
                        if total>200*1024*1024: sys.exit('package limit')
                        with (dest/name).open('xb') as out: out.write(data)
                        (dest/name).chmod(0o400)
                    print('bcryptjs',pinned['version'],'installed lock matched, index SHA256',hashlib.sha256(regular(dest/'index.js')).hexdigest(),flush=True)
                elif settings:
                    route='src/app/api/settings/route.js'
                    text=''.join(source(route))
                    omitted='import bcrypt from "bcryptjs";'
                    if text.count(omitted)!=1: sys.exit('unexpected settings imports')
                    dest=libs.parent/route
                    dest.parent.mkdir(parents=True,exist_ok=True)
                    dest.write_text(text.replace(omitted,''))
                    dest.chmod(0o400)
                for name in sorted(files):
                    dest=libs.parent/name
                    dest.parent.mkdir(parents=True,exist_ok=True)
                    with dest.open('xb') as out: out.write(''.join(source(name)).encode())
                    dest.chmod(0o400)
                # Bridge the actual CommonJS export without changing the package or K00.
                (libs.parent/'machine-id.mjs').write_text("import pkg from 'node-machine-id'; export const {machineIdSync}=pkg; if(typeof machineIdSync!=='function')throw Error('missing export');")
                print('K00 verified',len(files),libs.parent,flush=True)
            code+="""import {registerHooks} from 'node:module';
import {pathToFileURL} from 'node:url';
import {existsSync,statSync,readFileSync} from 'node:fs';
const root=pathToFileURL("""+json.dumps(str(libs.parent)+'/')+""");
registerHooks({resolve(id,ctx,next){
  let url;
  if(id==='next/headers')return next(new URL('node_modules/next/headers.js',root).href,ctx);
  if(id==='next/server')return next(new URL('node_modules/next/server.js',root).href,ctx);
  if(id==='node-machine-id'&&['open-sse/shared/machineId.js','src/shared/utils/machineId.js'].some(path=>ctx.parentURL===new URL(path,root).href))return next(new URL('machine-id.mjs',root).href,ctx);
  if(id.startsWith('@/'))url=new URL('src/'+id.slice(2),root);
  else if(id.startsWith('open-sse/'))url=new URL(id,root);
  else if(id.startsWith('.')&&ctx.parentURL?.startsWith(root.href)&&!ctx.parentURL.includes('/node_modules/'))url=new URL(id,ctx.parentURL);
  else return next(id,ctx);
  for(const suffix of ['', '.js','/index.js','.json']){
    const file=new URL(url.href+suffix);
    if(file.href.startsWith(root.href)&&existsSync(file)&&statSync(file).isFile())return next(file.href,ctx);
  }
  throw new Error('Unresolved '+id+' from '+ctx.parentURL);
}});
"""
            if combo_json:
                env['PORT']='0'
                code+="""const {getAdapter}=await import('@/lib/db/driver.js');
const db=await getAdapter();
assert.equal(readFileSync(process.env.DATA_DIR+'/db/data.sqlite').subarray(0,15).toString(),'SQLite format 3');
assert.equal(db.get('SELECT COUNT(*) AS n FROM providerConnections').n,0);
const {isZeroContentResponse}=await import('open-sse/services/combo.js');
const usage={prompt_tokens:3,completion_tokens:0,total_tokens:3};
const choice=(message,finish_reason='incomplete')=>({choices:[{message,finish_reason}]});
const blank=choice({content:''});
const tool={id:'call_a',type:'function',function:{name:'weather',arguments:'{}'}};
const delta=(message)=>({choices:[{message,delta:{content:'hello'},finish_reason:'incomplete'}]});
const claude=(content,stop_reason)=>({content,stop_reason});
const thinking=[{type:'thinking',thinking:'sample'}];
const inputs={outputEmpty:{output:[]},choicesEmpty:{choices:[]},text:choice({content:'hello'}),
 tool:choice({content:null,tool_calls:[tool]}),usageOnly:{usage},choicesUsage:{choices:[],usage},
 blank,blankUsage:{...blank,usage},blankStop:choice({content:''},'stop'),
 blankFilter:choice({content:''},'content_filter'),textFilter:choice({content:'hello'},'content_filter'),
 nullMessageDelta:delta(null),emptyMessageDelta:delta({}),
 reasoningContent:choice({content:null,reasoning_content:'sample'}),
 blankReasoning:choice({content:null,reasoning_content:'  '}),reasoning:choice({content:null,reasoning:'sample'}),
 claudeEndTurn:claude([],'end_turn'),claudeIncomplete:claude([],'incomplete'),
 thinkingIncomplete:claude(thinking,'incomplete'),thinkingEndTurn:claude(thinking,'end_turn'),
 textIncomplete:claude([{type:'text',text:'hello'}],'incomplete')};
const observed={};
for(const [name,input] of Object.entries(inputs)){
 const zero=isZeroContentResponse(input);
 assert.equal(typeof zero,'boolean');
 observed[name]={input,zero};
}
"""
            elif forced_clients:
                env['PORT']='0'
                code+="""const {getAdapter}=await import('@/lib/db/driver.js');
const db=await getAdapter();
assert.equal(readFileSync(process.env.DATA_DIR+'/db/data.sqlite').subarray(0,15).toString(),'SQLite format 3');
assert.equal(db.get('SELECT COUNT(*) AS n FROM providerConnections').n,0);
const {FORMATS}=await import('open-sse/translator/formats.js');
const {handleForcedSSEToJson}=await import('open-sse/handlers/chatCore/sseToJsonHandler.js');
const {appendRequestLog}=await import('@/lib/usageDb.js');
const observed={input:item.raw,requested:item.model,clients:{}};
const {isZeroContentResponse}=await import('open-sse/services/combo.js');
const clients=item.client?[FORMATS[item.client]]:[FORMATS.OPENAI,FORMATS.CLAUDE,FORMATS.GEMINI];
const targetFormat=item.chatInput?FORMATS.OPENAI:FORMATS.OPENAI_RESPONSES;
const provider=item.chatInput?'example':'codex';
const history=()=>db.all('SELECT promptTokens,completionTokens,tokens FROM usageHistory');
assert.equal(history().length,0);
for(const sourceFormat of clients){
 assert.ok(sourceFormat && FORMATS.OPENAI_RESPONSES);
 const providerResponse=new Response(item.raw,{headers:{'content-type':'text/event-stream'}});
 const result=await handleForcedSSEToJson({providerResponse,sourceFormat,targetFormat,
  provider,model:item.model,body:{model:item.model,stream:false},stream:false,requestStartTime:Date.now(),appendLog:appendRequestLog});
 assert.equal(result.success,true);
 assert.equal(result.response.status,200);
 observed.clients[sourceFormat]={status:result.response.status,headers:Object.fromEntries(result.response.headers),body:await result.response.json()};
}
assert.equal(Object.keys(observed.clients).length,clients.length);
if(item.client){
 const body=observed.clients[clients[0]].body;
 observed.zero=isZeroContentResponse(body);
 for(let i=0;i<100&&!history().length;i++)await new Promise(resolve=>setTimeout(resolve,10));
 observed.usageHistory=history().map(row=>({...row,tokens:JSON.parse(row.tokens)}));
}
"""
            elif responses_chat:
                env['PORT']='0'
                code+=r"""const {FORMATS}=await import('open-sse/translator/formats.js');
const {createSSEStream}=await import('open-sse/utils/stream.js');
const {convertResponsesStreamToJson}=await import('open-sse/transformer/streamToJsonConverter.js');
assert.ok(FORMATS.OPENAI_RESPONSES && FORMATS.OPENAI);
async function measure(rawInput){
const input=()=>new Blob([rawInput]).stream();
const buffered=await convertResponsesStreamToJson(input());
const stream=createSSEStream({targetFormat:FORMATS.OPENAI_RESPONSES,sourceFormat:FORMATS.OPENAI,model:'synthetic',body:{stream:true}});
const raw=await new Response(input().pipeThrough(stream)).text();
const frames=raw.split('\n\n').filter(Boolean).map(frame=>{
 assert.ok(frame.startsWith('data: '));
 const data=frame.slice(6);
 if(data==='[DONE]')return data;
 const {choices,usage}=JSON.parse(data);
 return {choices,usage};
});
return {buffered:{status:buffered.status,output:buffered.output,usage:buffered.usage},frames};
}
const observed=item.cases?{}:await measure(item.raw);
if(item.cases){
 for(const sample of item.cases)observed[sample.id]=await measure(sample.raw);
 assert.equal(Object.keys(observed).length,item.cases.length);
}
"""
            elif provider_status:
                env['PORT']='0'
                code+="""const {getAdapter}=await import('@/lib/db/driver.js');
const {updateProviderConnection,getProviderConnectionById}=await import('@/lib/db/repos/connectionsRepo.js');
const db=await getAdapter();
assert.equal(readFileSync(process.env.DATA_DIR+'/db/data.sqlite').subarray(0,15).toString(),'SQLite format 3');
assert.equal(db.get('SELECT COUNT(*) AS n FROM providerConnections').n,0);
assert.equal(globalThis.__routerModelSync,undefined);
const stamp='2001-01-01T00:00:00.000Z',until='2099-01-01T00:00:00.000Z';
const initial={testStatus:'unavailable',lastError:'busy',lastErrorAt:stamp,errorCode:429,rateLimitedUntil:until,
 backoffLevel:3,modelLock_demo:until,modelLock___all:until,modelLockOther:'keep'};
const observed=[];
for(const [id,patch,isActive,testStatus,reset] of item.cases){
 const before=id==='disable';
 db.run(`INSERT INTO providerConnections(id,provider,authType,name,isActive,data,createdAt,updatedAt)
 VALUES (?,'offline','apikey',?,?,?,?,?)`,[id,id,Number(before),JSON.stringify(initial),stamp,stamp]);
 const expected={...initial,testStatus};
 if(reset)Object.assign(expected,{lastError:patch.lastError??null,lastErrorAt:patch.lastErrorAt??null,
  errorCode:null,rateLimitedUntil:null,backoffLevel:0,modelLock_demo:null,modelLock___all:null});
 const saved=await updateProviderConnection(id,patch);
 const read=await getProviderConnectionById(id);
 const row=db.get('SELECT isActive,data FROM providerConnections WHERE id=?',[id]);
 const data=JSON.parse(row.data);
 assert.equal(row.isActive,Number(isActive));
 for(const value of [saved,read,{...data,isActive:row.isActive===1}]){
  assert.equal(value.isActive,isActive);
  for(const [key,want] of Object.entries(expected))assert.equal(value[key],want,`${id}: ${key}`);
 }
 observed.push({id,before,patch,isActive:read.isActive,data:Object.fromEntries(Object.keys(expected).map(k=>[k,data[k]]))});
}
assert.equal(db.get('SELECT COUNT(*) AS n FROM providerConnections').n,item.cases.length);
const {deleteProviderConnection,getProviderConnections}=await import('@/lib/db/repos/connectionsRepo.js');
const provider='offline-order';
const siblings=await getProviderConnections({provider:'offline'});
assert.equal(siblings.length,item.cases.length);
for(const [id,priority] of [['first',2],['middle',5],['last',8]]){
 db.run(`INSERT INTO providerConnections(id,provider,authType,name,isActive,priority,data,createdAt,updatedAt)
 VALUES (?,?,'apikey',?,1,?,'{}',?,?)`,[id,provider,id,priority,stamp,stamp]);
}
async function checkOrder(id,result,expected){
 const rows=await getProviderConnections({provider});
 const order=rows.map(r=>[r.id,r.priority]);
 assert.deepEqual(order,expected);
 assert.deepEqual(db.all('SELECT id,priority FROM providerConnections WHERE provider=? ORDER BY priority',[provider])
  .map(r=>[r.id,r.priority]),expected);
 assert.deepEqual(await getProviderConnections({provider:'offline'}),siblings);
 observed.push({id,result,order});
}
const moved=await updateProviderConnection('last',{priority:2});
assert.equal(moved.priority,2);
assert.equal((await getProviderConnectionById('last')).priority,1);
await checkOrder('priority-tie',moved.priority,[['last',1],['first',2],['middle',3]]);
const remaining=[['last',1],['middle',2]];
for(const [id,want] of [['delete-middle',true],['delete-missing',false]]){
 const deleted=await deleteProviderConnection('first');
 assert.equal(deleted,want);
 assert.equal(await getProviderConnectionById('first')??null,null);
 await checkOrder(id,deleted,remaining);
}
assert.equal(db.get('SELECT COUNT(*) AS n FROM usageHistory').n,0);
"""
            elif provider_limit:
                env['PORT']='0'
                code+="""const {getAdapter}=await import('@/lib/db/driver.js');
const {getSettings,updateSettings}=await import('@/lib/db/index.js');
const {getProviderCredentials}=await import('@/sse/services/auth.js');
const db=await getAdapter();
assert.equal(readFileSync(process.env.DATA_DIR+'/db/data.sqlite').subarray(0,15).toString(),'SQLite format 3');
assert.equal(db.get('SELECT COUNT(*) AS n FROM providerConnections').n,0);
const provider='openai',stamp='2001-01-01T00:00:00.000Z';
const config={fallbackStrategy:item.strategy,stickyRoundRobinLimit:4,providerStrategies:{[provider]:{stickyRoundRobinLimit:2}}};
await updateSettings(config);
const settings=await getSettings();
for(const [field,value] of Object.entries(config))assert.deepEqual(settings[field],value);
for(const [id,priority,data] of [['a',1,{lastUsedAt:stamp,consecutiveUseCount:1}],['b',2,{}]]){
 db.run(`INSERT INTO providerConnections(id,provider,authType,name,isActive,priority,data,createdAt,updatedAt)
 VALUES (?,?,'apikey',?,1,?,?,?,?)`,[id,provider,id,priority,JSON.stringify(data),stamp,stamp]);
}
const observed={config,picks:[],updatedAtChanged:[]};
const readUpdatedAt=id=>db.get('SELECT updatedAt FROM providerConnections WHERE id=?',[id]).updatedAt;
async function pick(){
 const {connectionId}=await getProviderCredentials(provider);
 const row=db.get('SELECT data FROM providerConnections WHERE id=?',[connectionId]);
 return [connectionId,JSON.parse(row.data).consecutiveUseCount];
}
for(const expected of item.expected){
 const before=readUpdatedAt(expected[0]);
 const actual=await pick();
 assert.deepEqual(actual,expected);
 observed.picks.push(actual);
 observed.updatedAtChanged.push(readUpdatedAt(actual[0])!==before);
}
if(item.strategy==='fill-first'){
 const override={fallbackStrategy:'round-robin',providerStrategies:{[provider]:{stickyRoundRobinLimit:0}}};
 await updateSettings(override);
 observed.zeroOverride={...override,picks:[await pick(),await pick(),await pick(),await pick()]};
 await updateSettings({stickyRoundRobinLimit:0});
 observed.zeroBoth={stickyRoundRobinLimit:0,picks:[await pick(),await pick(),await pick()]};
}
assert.equal(db.get('SELECT COUNT(*) AS n FROM usageHistory').n,0);
"""
            elif health_json:
                code+="""const {getSettings,updateSettings}=await import('@/lib/db/index.js');
assert.equal((await getSettings()).requireApiKey,true);
assert.equal(readFileSync(process.env.DATA_DIR+'/db/data.sqlite').subarray(0,15).toString(),'SQLite format 3');
"""
            elif embedding:
                env['PORT']='0'
                code+="""const {handleEmbeddings}=await import('@/sse/handlers/embeddings.js');
const {getSettings}=await import('@/lib/db/index.js');
const required=(await getSettings()).requireApiKey;
assert.equal(required,true);
assert.equal(item.method,'POST');
assert.equal(item.path,'/api/v1/embeddings');
assert.deepEqual(JSON.parse(item.body),{model:'openai/synthetic-only'});
"""
            elif not (meter or admin):
                code+="""const {POST:handleChat}=await import('@/app/api/v1/chat/completions/route.js');
const {getSettings,updateSettings}=await import('@/lib/db/index.js');
assert.equal((await getSettings()).requireApiKey,true);
const required=item.required??false;
if(!required)await updateSettings({requireApiKey:false});
assert.equal((await getSettings()).requireApiKey,required);
assert.equal(readFileSync(process.env.DATA_DIR+'/db/data.sqlite').subarray(0,15).toString(),'SQLite format 3');
assert.equal(item.method,'POST');
assert.equal(item.path,'/api/v1/chat/completions');
if(item.required===undefined)assert.equal(item.body,'{}');
"""
        else:
            for name in ('src/sse/utils/logger.js','open-sse/config/errorConfig.js','open-sse/config/runtimeConfig.js','open-sse/utils/error.js'):
                dest=app/name
                dest.parent.mkdir(parents=True,exist_ok=True)
                dest.write_bytes(''.join(source(name)).encode())
            (app/'package.json').write_text('{"type":"module"}')
            code+="""import * as log from './src/sse/utils/logger.js';
import { HTTP_STATUS } from './open-sse/config/runtimeConfig.js';
import { errorResponse } from './open-sse/utils/error.js';
"""
            code+=part('src/sse/handlers/chat.js',55,62)+'}\n'
        if admin:
            if database:
                code+="""const {DATA_FILE}=await import('@/lib/db/paths.js');
assert.equal(DATA_FILE,process.env.DATA_DIR+'/db/data.sqlite');
"""
            code+="const {getAdapter}=await import('@/lib/db/driver.js');\n"
            if database: code+="globalThis.checkParityDatabase();\n"
            code+="""const db=await getAdapter();
assert.equal(readFileSync(process.env.DATA_DIR+'/db/data.sqlite').subarray(0,15).toString(),'SQLite format 3');
"""
            if public_get:
                code+="""import {createHash} from 'node:crypto';
const {NextRequest}=await import('next/server');
const request=new NextRequest('http://127.0.0.1/api/'+item.id);
assert.equal(request.method,'GET');
assert.equal(request.nextUrl.search,'');
const count=()=>db.get('SELECT COUNT(*) AS n FROM providerConnections').n;
assert.equal(count(),0);
const {getWritableDataDir}=await import('open-sse/utils/writableDataDir.js');
assert.equal(getWritableDataDir(),process.env.DATA_DIR);
const profiles=process.env.DATA_DIR+'/browser-profiles';
assert.ok(!existsSync(profiles));
const {GET}=await import('@/app/api/'+item.id+'/route.js');
const result=await GET(request);
assert.equal(count(),0);
assert.ok(!existsSync(profiles));
assert.equal(result.status,200);
const headers=['content-type','access-control-allow-origin','access-control-allow-methods','access-control-allow-headers','set-cookie'].map(k=>result.headers.get(k));
assert.deepEqual(headers,['application/json',null,null,null,null]);
const raw=Buffer.from(await result.arrayBuffer());
const body=JSON.parse(raw.toString('utf8'));
const observed={status:result.status,headers,length:raw.length,sha256:createHash('sha256').update(raw).digest('hex')};
if(item.id==='providers/web-login'){
 assert.deepEqual(body,{providers:['grok-web','chatgpt-web','gemini-web','muse-web','deepseek-web','uc-web'],profiles:[]});
 observed.body=body;
}else{
 assert.equal(item.id,'oauth/cursor/import');
 assert.deepEqual(Object.keys(body).sort(),['instructions','method','provider','requiredFields']);
 assert.equal(body.provider,'cursor');
 assert.equal(body.requiredFields.length,2);
 observed.body={provider:body.provider,fieldCount:body.requiredFields.length};
}
"""
            elif usage_reprice:
                code+="""const {PATCH}=await import('@/app/api/pricing/route.js');
const {saveRequestUsage,getUsageHistory}=await import('@/lib/db/repos/usageRepo.js');
const tokens={prompt_tokens:10,completion_tokens:2,cached_tokens:4,reasoning_tokens:1};
const now=Date.now();
const patches=[];
assert.deepEqual(await getUsageHistory(),[]);
for(const [connectionId,minutes,rate] of [['before',10,1],['after',5,2]]){
 const prices={example:{demo:{input:2*rate,output:3*rate,cached:rate,reasoning:4*rate}}};
 const response=await PATCH(new Request('http://127.0.0.1:0/api/pricing',{
  method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify(prices)}));
 assert.equal(response.status,200);
 const payload=await response.json();
 assert.deepEqual(payload,prices);
 patches.push(payload);
 await saveRequestUsage({timestamp:new Date(now-minutes*60000).toISOString(),provider:'example',model:'demo',
  connectionId,endpoint:'/v1/chat/completions',cost:999,tokens:{...tokens}});
}
const history=await getUsageHistory();
assert.deepEqual(history.map(row=>row.connectionId),['before','after']);
for(const row of history)assert.deepEqual(row.tokens,tokens);
const total=history.reduce((sum,row)=>sum+row.cost,0);
const observed={patches,history,total};
console.log('USD',history.map(row=>row.cost),total);
for(const [actual,expected] of [[history[0].cost,26],[history[1].cost,52],[total,78]]){
 assert(Number.isFinite(actual)&&Math.abs(actual-expected/1e6)<1e-15);
}
"""
            elif auth_status:
                code+="""const {createRequire}=await import('node:module');
const require=createRequire(new URL('package.json',root));
globalThis.AsyncLocalStorage=(await import('node:async_hooks')).AsyncLocalStorage;
const login=item.id.startsWith('saml-login-');
const route=await import(login?'@/app/api/auth/login/route.js':'@/app/api/auth/status/route.js');
const {updateSettings}=await import('@/lib/db/index.js');
const {createRequestStoreForAPI}=require('next/dist/server/async-storage/request-store.js');
const {workUnitAsyncStorage}=require('next/dist/server/app-render/work-unit-async-storage.external.js');
const {createWorkStore}=require('next/dist/server/async-storage/work-store.js');
const {workAsyncStorage}=require('next/dist/server/app-render/work-async-storage.external.js');
const url=new URL('http://127.0.0.1:0/api/auth/'+(login?'login':'status'));
const context=createWorkStore({page:url.pathname+'/route',renderOpts:{experimental:{},supportsDynamicResponse:true},previouslyRevalidatedTags:[]});
"""
                if saml_login:
                    code+="""const {default:bcrypt}=await import(new URL('node_modules/bcryptjs/index.js',root));
const password=require('node:crypto').randomBytes(32).toString('hex');
const config={requireLogin:true,authMode:item.mode,ssoType:'saml',samlEntryPoint:'https://idp.invalid/login',
 samlCert:item.cert?'synthetic':'',password:await bcrypt.hash(password,10)};
await updateSettings(config);
const stored=JSON.parse(db.get('SELECT data FROM settings WHERE id=1').data);
for(const [key,value] of Object.entries(config))assert.ok(stored[key]===value);
assert.ok(await bcrypt.compare(password,stored.password));
const request=new Request(url,{method:'POST',headers:{'content-type':'application/json',host:url.host},body:JSON.stringify({password})});
let issued=0;
const store=createRequestStoreForAPI(request,url,undefined,values=>{issued=values.length});
const result=await workAsyncStorage.run(context,()=>workUnitAsyncStorage.run(store,()=>route.POST(request)));
const expected=item.blocked?{error:'Password login is disabled. Use SAML SSO sign in.'}:{success:true,mustChangePassword:false};
assert.equal(result.status,item.blocked?403:200);
assert.equal(result.headers.get('content-type'),'application/json');
assert.equal(result.headers.get('cache-control'),item.blocked?null:'no-store');
assert.equal(result.headers.has('set-cookie'),false);
assert.deepEqual(await result.json(),expected);
assert.equal(issued,item.blocked?0:1);
const observed={status:result.status,body:expected,issued,cacheControl:result.headers.get('cache-control')};
"""
                else:
                    code+="""const {GET}=route;
const request=new Request(url);
const store=createRequestStoreForAPI(request,url);
const authMode=item.mode,ssoType=authMode==='sso'?'saml':'oidc';
const config={authMode,ssoType,requireLogin:true,oidcIssuerUrl:'https://issuer.invalid/',oidcClientId:'sample',
 oidcClientSecret:authMode==='sso'?'   ':'synthetic',oidcLoginLabel:'  Offline  ',samlLoginLabel:'   ',
 samlEntryPoint:'https://idp.invalid/login',samlCert:authMode==='password'?'':'synthetic'};
await updateSettings(config);
const stored=JSON.parse(db.get('SELECT data FROM settings WHERE id=1').data);
for(const [key,value] of Object.entries(config))assert.equal(stored[key],value);
const result=await workAsyncStorage.run(context,()=>workUnitAsyncStorage.run(store,()=>GET(request)));
const observed={status:result.status,headers:Object.fromEntries(result.headers),body:await result.json()};
assert.equal(observed.status,200);
assert.deepEqual(observed.headers,{'content-type':'application/json'});
assert.deepEqual(observed.body,{requireLogin:true,authMode,ssoType,oidcConfigured:authMode!=='sso',oidcLoginLabel:'Offline',
 samlConfigured:authMode!=='password',samlLoginLabel:'Sign in with SAML SSO',hasPassword:false,
 displayName:'Password user',loginMethod:'Password',authenticated:false,oidcName:null,oidcEmail:null,oidcLogin:false,
 samlName:null,samlEmail:null,samlLogin:false});
"""
            elif saml_settings:
                code+="""const route=await import('@/app/api/settings/route.js');
const observed=[];
const path='http://127.0.0.1:0/api/settings';
const cert=Buffer.from('synthetic offline sample').toString('base64');
const initial={authMode:'password',ssoType:'saml',samlEntryPoint:'https://idp.invalid/login',
 samlIssuer:'urn:offline:sp',samlAttributeEmail:'mail',samlAttributeName:'displayName',
 samlLoginLabel:'Offline',samlCert:cert};
const state={};
for(const [label,patch] of [['save',initial],['partial',{samlLoginLabel:'Offline B'}],
 ['change-idp',{samlEntryPoint:'https://second.invalid/login'}],['blank',{samlCert:''}],
 ['restore',{samlCert:cert}],['mask',{samlCert:'******'}]]){
 console.log('CASE '+label);
 Object.assign(state,patch);
 for(const method of ['PATCH','GET']){
  const request=new Request(path,{method,headers:{'content-type':'application/json'},
   body:method==='PATCH'?JSON.stringify(patch):undefined});
  const result=await route[method](request);
  assert.equal(result.status,200);
  assert.equal(result.headers.get('cache-control'),'no-store');
  assert.equal(result.headers.get('content-type'),'application/json');
  const data=await result.json();
  assert(!('password' in data||'oidcClientSecret' in data));
  const row=JSON.parse(db.get('SELECT data FROM settings WHERE id=1').data);
  for(const [key,value] of Object.entries(state)){
   assert.equal(row[key],value);
   assert.equal(data[key],value);
  }
  observed.push({label,method,status:result.status,authMode:data.authMode,ssoType:data.ssoType,
   certReturned:Object.hasOwn(data,'samlCert'),certStored:row.samlCert===cert?'sample':row.samlCert===''?'empty':'mask'});
 }
}
"""
            elif preview_errors:
                code+="""const {POST}=await import('@/app/api/translator/translate/route.js');
const counts=()=>[db.get('SELECT COUNT(*) AS n FROM providerConnections').n,
 db.get('SELECT COUNT(*) AS n FROM usageHistory').n];
assert.deepStrictEqual(counts(),[0,0]);
if(item.sourceFormat){
 const {detectFormat}=await import('open-sse/services/provider.js');
 const {setModelAlias}=await import('@/lib/db/index.js');
 const {getModelInfo}=await import('@/sse/services/model.js');
 const client=item.envelope.body;
 assert.equal(detectFormat(client),item.sourceFormat);
 if(item.alias)await setModelAlias(item.alias,item.target);
 const resolved=await getModelInfo(client.model);
 assert.equal(`${resolved.provider}/${resolved.model}`,item.target);
}
const request={step:item.step,body:item.envelope};
const path='/api/translator/translate';
const result=await POST(new Request('http://127.0.0.1:0'+path,{
 method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(request)}));
const observed={method:'POST',path,request,status:result.status,headers:Object.fromEntries(result.headers),body:await result.text(),counts:counts()};
assert.deepStrictEqual(observed.headers,{'content-type':'application/json'});
if(item.step===3){
 assert.equal(observed.status,400);
 assert.equal(observed.body,JSON.stringify({success:false,error:item.error}));
}else{
 assert.equal(observed.status,200);
 if(item.sourceFormat){
  const payload=JSON.parse(observed.body);
  assert.equal(payload.success,true);
  assert.ok(Array.isArray(payload.result.body.messages));
  observed.alias=item.alias;
  observed.target=item.target;
  observed.sourceFormat=item.sourceFormat;
  observed.matchesResolved=payload.result.body.model===item.target.split('/')[1];
  observed.matchesStream=payload.result.body.stream===(request.body.body.stream!==false);
  observed.matchesMessages=JSON.stringify(payload.result.body.messages)===JSON.stringify(item.messages);
 }else assert.deepStrictEqual(JSON.parse(observed.body),{success:true,result:item.result});
}
assert.deepStrictEqual(observed.counts,[0,0]);
"""
            elif preview:
                code+="""const {POST}=await import('@/app/api/translator/translate/route.js');
const stamp='2001-01-01T00:00:00.000Z';
assert.equal(db.get('SELECT COUNT(*) AS n FROM providerConnections').n,0);
db.run(`INSERT INTO providerConnections(id,provider,authType,name,isActive,data,createdAt,updatedAt)
 VALUES ('preview','ollama','apikey','offline',1,'{}',?,?)`,[stamp,stamp]);
const input={step:3,body:{provider:'ollama',model:'gpt-oss:20b',body:{messages:item.messages}}};
const result=await POST(new Request('http://127.0.0.1:0/api/translator/translate',{
 method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input)}));
assert.equal(result.status,200);
const payload=await result.json();
assert.equal(payload.success,true);
const observed={status:result.status,success:payload.success,messages:payload.result.body.messages};
assert.deepStrictEqual(observed.messages,item.expected);
assert.equal(db.get('SELECT COUNT(*) AS n FROM usageHistory').n,0);
"""
            elif oauth_callback:
                code+="""const {provider,action,query}=item;
assert(['codex','xai'].includes(provider));
assert(action==='start-proxy'?query==='':action==='poll-status'&&['','?state=offline-absent'].includes(query));
const path=`/api/oauth/${provider}/${action}${query}`;
const count=()=>db.get('SELECT COUNT(*) AS n FROM providerConnections').n;
assert.equal(count(),0);
const {GET}=await import('@/app/api/oauth/[provider]/[action]/route.js');
const result=await GET(new Request('http://127.0.0.1:0'+path),{params:Promise.resolve({provider,action})});
const observed={method:'GET',path,status:result.status,headers:Object.fromEntries(result.headers),body:await result.text()};
assert.equal(observed.status,item.status);
assert.deepEqual(observed.headers,{'content-type':'application/json'});
assert.equal(observed.body,JSON.stringify(item.payload));
assert.equal(count(),0);
assert(!process.getActiveResourcesInfo().some(type=>type.includes('Server')));
"""
            elif oauth_errors:
                code+="""const route=await import(`@/app/api/${item.id}/route.js`);
const observed=[];
const count=()=>db.get('SELECT COUNT(*) AS n FROM providerConnections').n;
assert.equal(count(),0);
const bulk=['oauth/codex/bulk-import','oauth/grok-cli/bulk-import'].includes(item.id);
for(const [input,error] of item.cases){
 const get=!bulk&&typeof input==='string';
 const method=get?'GET':'POST';
 const path='/api/'+item.id+(get?input:'');
 const options=get?{method}:{method,headers:{'content-type':'application/json'},body:JSON.stringify(input)};
 const result=await route[method](new Request('http://127.0.0.1:0'+path,options));
 assert.equal(result.status,bulk&&error.results?200:400);
 const headers=Object.fromEntries(result.headers);
 assert.deepEqual(headers,{'content-type':'application/json'});
 const body=await result.text();
 assert.equal(body,JSON.stringify(bulk?error:{error}));
 assert.equal(count(),0);
 observed.push({method,path,input,status:result.status,headers,body});
}
"""
            elif routes:
                code+="""const locale=item.id==='locale';
const tags=item.id==='tags';
const ollama=item.id==='v1/api/chat';
const {createRequire}=await import('node:module');
const require=createRequire(new URL('package.json',root));
globalThis.AsyncLocalStorage=(await import('node:async_hooks')).AsyncLocalStorage;
const route=await import(`@/app/api/${item.id}/route.js`);
const url=new URL('/api/'+item.id,'http://127.0.0.1:0');
const observed=[];
if(ollama){
 const {updateSettings}=await import('@/lib/db/index.js');
 await updateSettings({requireApiKey:false});
 assert.equal(db.get('SELECT COUNT(*) AS n FROM providerConnections').n,0);
}
for(const body of locale?item.bodies:[undefined,...item.bodies]){
 const method=body===undefined?'OPTIONS':tags?'GET':'POST';
 const request=new Request(url,{method,body,headers:method==='POST'?{'content-type':'application/json'}:{}});
 let result,cookies=[];
 if(locale){
  const {createRequestStoreForAPI}=require('next/dist/server/async-storage/request-store.js');
  const {workUnitAsyncStorage}=require('next/dist/server/app-render/work-unit-async-storage.external.js');
  const store=createRequestStoreForAPI(request,url,undefined,values=>{cookies=values});
  const {createWorkStore}=require('next/dist/server/async-storage/work-store.js');
  const {workAsyncStorage}=require('next/dist/server/app-render/work-async-storage.external.js');
  const context=createWorkStore({page:url.pathname+'/route',renderOpts:{experimental:{},supportsDynamicResponse:true},previouslyRevalidatedTags:[]});
  result=await workAsyncStorage.run(context,()=>workUnitAsyncStorage.run(store,()=>route.POST(request)));
  if(result.status===200)assert.equal(cookies.length,1);
 }else result=await route[method](request);
 const bytes=Array.from(new Uint8Array(await result.arrayBuffer()));
 observed.push({method,body,status:result.status,headers:Object.fromEntries(result.headers),cookies,bytes});
 console.log('ROUTE',method,result.status,cookies.length,bytes.length);
}
"""
            elif database:
                code+="""const {exportDb,importDb}=await import('@/lib/db/index.js');
const observed=[];
const fields=['settings','providerConnections','providerNodes','proxyPools','apiKeys','combos','modelAliases','customModels','mitmAlias','pricing'];
const initial=await exportDb();
assert.deepEqual(Object.keys(initial),fields);
assert.deepEqual(initial.apiKeys,[]);
observed.push('initial-shape');
const stamp='2001-01-01T00:00:00.000Z';
const common={createdAt:stamp,updatedAt:stamp};
const sample={settings:{theme:'dark'},providerConnections:[{id:'c',provider:'example',isActive:false,extra:7,...common}],
 providerNodes:[{id:'n',name:'Demo',...common}],proxyPools:[{id:'p',...common}],apiKeys:[],
 combos:[{id:'b',name:'Demo',models:['example/demo'],...common}],modelAliases:{demo:'example/demo'},
 customModels:[{providerAlias:'example',id:'demo'}],mitmAlias:{editor:{demo:'example/demo'}},pricing:{example:{demo:{input:2}}}};
const saved=await importDb(sample);
assert.deepEqual(saved,await exportDb());
assert.equal(saved.settings.theme,'dark');
assert.deepEqual(saved.providerConnections,[{...sample.providerConnections[0],authType:'oauth',name:null,email:null,priority:null}]);
assert.deepEqual(saved.providerNodes,[{...sample.providerNodes[0],type:null}]);
assert.deepEqual(saved.proxyPools,[{...sample.proxyPools[0],isActive:true,testStatus:'unknown'}]);
assert.deepEqual(saved.combos,[{...sample.combos[0],kind:null}]);
for(const key of ['apiKeys','modelAliases','customModels','mitmAlias','pricing'])assert.deepEqual(saved[key],sample[key]);
observed.push('import-export-defaults');
assert.deepEqual(await importDb(saved),saved);
observed.push('round-trip');
for(const bad of [null,[],42])await assert.rejects(importDb(bad),/Invalid database payload/);
assert.deepEqual(await exportDb(),saved);
observed.push('reject-null-array-number');
await assert.rejects(importDb({settings:{theme:'light'},combos:[null]}),TypeError);
assert.deepEqual(await exportDb(),saved);
observed.push('transaction-rollback');
for(const scope of ['providerModels','other'])db.run('INSERT INTO kv(scope,key,value) VALUES(?,?,?)',[scope,'probe','1']);
const cleared=await importDb({});
for(const key of fields.slice(1))assert.deepEqual(cleared[key],Array.isArray(saved[key])?[]:{});
assert.equal(db.get('SELECT count(*) AS n FROM settings').n,0);
assert.deepEqual(db.all('SELECT scope FROM kv WHERE key=?',['probe']).map(r=>r.scope),['other']);
observed.push('replace-empty-scoped-clear');
"""
            else:
                code+="""const route=await import(`@/app/api/${item.id}/route.js`);
const detail=['keys','combos'].includes(item.id)?await import(`@/app/api/${item.id}/[id]/route.js`):null;
const observed=[];
async function call(method,status,input,suffix='',error){
 const overrides=item.id==='providers/[id]/overrides';
 const id=overrides?suffix:suffix.startsWith('/')?suffix.slice(1):null;
 const path='/api/'+(overrides?item.id.replace('[id]',id):item.id+suffix);
 const body=input==='{'?input:JSON.stringify(input);
 const request=new Request('http://127.0.0.1'+path,{method,body,headers:{'content-type':'application/json'}});
 const result=await (id&&detail?detail:route)[method](request,{params:Promise.resolve({id})});
 const payload=await result.json();
 assert.equal(result.status,status,method+' '+path);
 assert.deepEqual([...result.headers],[['content-type','application/json']]);
 if(error)assert.deepEqual(payload,{error});
 if(item.id==='keys')observed.push({method,status:result.status});
 else observed.push({method,path,body,status:result.status,headers:[...result.headers],payload});
 return payload;
}
if(item.id==='settings'){
 const preset={name:'Demo',system:'',pairs:[{user:' a ',assistant:' b '}]};
 const cfg={active:'Demo',presets:[preset]};
 const smart={fallbackStrategy:'smart',routerModel:'example/a',smartPolicy:'custom',confidenceThreshold:0.8,sessionSticky:true};
 const fusion={fallbackStrategy:'fusion',judgeModel:'example/b',fusionTuning:{minPanel:2,stragglerGraceMs:0,panelHardTimeoutMs:500}};
 const strategy=entry=>({comboStrategy:entry.fallbackStrategy,comboStrategies:{sample:entry}});
 const prompt=customPromptConfig=>({customPromptConfig});
 const state={};
 async function check(label,patch,error=null,expected=patch){
   console.log('CASE '+label);
   assert(Object.keys(patch).every(k=>['comboStrategies','comboStrategy','customPromptConfig','customPromptEnabled','customPrompt'].includes(k)));
   for(const method of ['PATCH','GET']){
     const result=await route[method](new Request('http://127.0.0.1/api/settings',{method,body:method==='PATCH'?JSON.stringify(patch):undefined}));
     const failure=method==='PATCH'&&error;
     assert.equal(result.status,failure?400:200);
     assert.equal(result.headers.get('cache-control'),failure?null:'no-store');
     const data=await result.json();
     if(failure)assert.deepEqual(data,{error});
     else {
       if(method==='PATCH')Object.assign(state,expected);
       for(const [k,v] of Object.entries(state))assert.deepEqual(data[k],v);
     }
     observed.push({label,method,status:result.status,error:failure||null});
   }
 }
 await check('smart',strategy(smart));
 await check('fusion',strategy(fusion));
 await check('custom-zero',strategy({...smart,confidenceThreshold:0}));
 await check('minPanel-one',strategy({...fusion,fusionTuning:{minPanel:1}}));
 await check('empty',prompt({active:'',presets:[]}));
 await check('strip-extra',prompt({...cfg,x:1,presets:[{...preset,x:1,pairs:[{...preset.pairs[0],x:1}]}]}),null,prompt(cfg));
 const enabled={customPromptEnabled:true,customPrompt:'sample'};
 await check('enabled',enabled,null,{...enabled,...prompt({...cfg,presets:[{...preset,system:enabled.customPrompt}]})});
 await check('enabled-type',{customPromptEnabled:1},'Invalid custom prompt settings');
 await check('prompt-type',{customPrompt:1},'Invalid custom prompt settings');
 await check('shape',prompt(null),'Invalid prompt presets');
 await check('active',prompt({...cfg,active:'demo'}),'Invalid active preset');
 await check('duplicate',prompt({...cfg,presets:[preset,{...preset,name:'demo'}]}),'Preset names must be unique');
 for(const [label,change,error] of [['trim',{name:' Demo'},'Enter a preset name'],['system',{system:1},'Invalid prompt preset'],['pair',{pairs:[{user:' ',assistant:'b'}]},'Complete both messages in each pair']])await check(label,prompt({...cfg,presets:[{...preset,...change}]}),error);
 const sized=n=>({...cfg,presets:[{...preset,system:'x'.repeat(n)}]});
 const limit=1024*1024-Buffer.byteLength(JSON.stringify(cfg));
 // Do not persist a 1 MiB payload under the 1 MiB sandbox file cap.
 await check('oversize',prompt(sized(limit+1)),'Prompt presets exceed 1 MB');
}else if(item.id==='providers/client'){
 const {importDb}=await import('@/lib/db/index.js');
 const createdAt='2026-01-01T00:00:00Z';
 const rows=[['github','oauth'],['deepseek','apikey'],['minimax-code','mcode-lease'],['github','apikey'],['sample','oauth']];
 const providerConnections=rows.map(([provider,authType],i)=>({provider,authType,id:'p'+i,priority:i+1,
   createdAt,updatedAt:createdAt,isActive:i!==1,name:i?'sample':'a'.repeat(32),
   ...(i?{}:{lastError:'busy',providerSpecificData:{region:'test',ignored:'discard',baseUrl:'https://example.invalid/?demo=1'}})}));
 await importDb({providerConnections});
 for(const query of ['', '?sort=provider','?page=99&pageSize=2x','?page=-1&pageSize=999','?accountStatus=inactive',
   '?provider=deepseek&accountStatus=active','?provider=github&provider=sample','?provider=sample']){
   const data=await call('GET',200,undefined,query);
   assert.deepEqual(data.providerOptions,['deepseek','github','minimax-code']);
   assert.equal(data.totals.eligibleConnections,3);
   if(!query){
     assert.deepEqual(data.connections.map(c=>c.id),['p0','p1','p2']);
     assert.equal(data.connections[0].name,'aaaaaaaa***');
     assert(!('ignored' in data.connections[0].providerSpecificData));
   }
 }
}else if(item.id==='models'){
 const {createHash}=await import('node:crypto');
 const model='opencode-go/deepseek-flash',alias='fast';
 const kv=(scope,key,value)=>db.run('INSERT OR REPLACE INTO kv(scope,key,value) VALUES(?,?,?)',[scope,key,JSON.stringify(value)]);
 async function snapshot(state){
   const payload=await call('GET',200);
   const rows=payload.models;
   assert(rows.length>0);
   observed.at(-1).payload={state,count:rows.length,sha256:createHash('sha256').update(JSON.stringify(payload)).digest('hex'),
     selected:rows.filter(m=>m.routedModel==='ocg/deepseek-flash'||['demo','mmf'].includes(m.provider))};
 }
 await snapshot('empty');
 await call('PUT',400,{model});
 await call('PUT',200,{model,alias});
 await call('PUT',400,{model:'demo/x',alias});
 await snapshot('alias');
 for(const [providerAlias,id,type] of [['ocg','deepseek-flash'],['demo','blocked'],['demo','image','image'],['mmf','hidden'],['demo','x']]){
   kv('customModels',[providerAlias,id,type||'llm'].join('|'),{providerAlias,id,type,name:'sample',caps:{vision:true}});
 }
 kv('disabledModels','demo',['blocked']);
 kv('disabledModels','opencode-go',['deepseek-flash']);
 kv('disabledModels','ocg',[]);
 await snapshot('shadow');
 kv('disabledModels','ocg',['deepseek-flash']);
 await snapshot('disabled');
}else if(item.id==='models/custom'){
 const base={providerAlias:'sample',id:'demo'},query='?providerAlias=sample&id=demo';
 await call('POST',400,{id:base.id});
 await call('POST',500,'{');
 await call('POST',200,{...base,caps:{vision:false,other:true,reasoning:1},transport:'gemini-live',upstreamModelId:'  real/demo  '});
 await call('GET',200);
 await call('POST',200,{...base,name:'updated',upstreamModelId:'bad\\nvalue'});
 await call('POST',200,{...base,type:'stt',transport:' gemini-live ',upstreamModelId:'x'.repeat(257)});
 await call('GET',200);
 await call('DELETE',400,undefined,'?providerAlias=sample');
 await call('DELETE',200,undefined,query);
 await call('GET',200);
 await call('DELETE',200,undefined,query+'&type=stt');
 await call('GET',200);
}else if(item.id==='models/availability'){
 const {importDb}=await import('@/lib/db/index.js');
 const base={provider:'sample',name:'offline',isActive:true,createdAt:'2026-01-01T00:00:00Z',updatedAt:'2026-01-01T00:00:00Z'};
 await importDb({providerConnections:[{...base,id:'a',testStatus:'unavailable',modelLock_demo:'2099-01-01T00:00:00Z',lastError:'busy'},{...base,id:'b',testStatus:'unavailable',modelLock_old:'2000-01-01T00:00:00Z'}]});
 await call('GET',200);
 await call('POST',400,{action:'clearCooldown',provider:'sample'});
 await call('POST',500,'{');
 await call('POST',200,{action:'clearCooldown',provider:'sample',model:'demo'});
 await call('GET',200);
}else if(item.id==='providers/[id]/overrides'){
 const put=(headers,status=400)=>call('PUT',status,{headers},'gh');
 await put({'X-Sample':'one','X-Empty':'','X-Null':null},200);
 await call('GET',200,undefined,'github');
 for(const headers of [[],{'X Space':'x'},{'X-Number':1},{'X-Text':'a\\nb'},{'X-Long':'x'.repeat(8193)},{HoSt:'sample'},Object.fromEntries(Array.from({length:21},(_,i)=>['X-'+i,'x']))])await put(headers);
 await call('GET',200,undefined,'gh');
 await call('PUT',200,'{','github');
 await call('GET',200,undefined,'gh');
}else if(item.management&&item.id==='models/alias'){
 const model={provider:'sample',model:'demo'};
 for(const alias of ['a+b/đ','A+b/đ'])await call('PUT',200,{model,alias});
 await call('GET',200);
 await call('DELETE',200,undefined,'?alias='+encodeURIComponent('a+b/đ'));
 await call('GET',200);
}else if(item.id==='models/alias'){
 const alias='short name',query='?alias=short%20name';
 await call('GET',200);
 for(const model of ['example/a','example/b']){
  await call('PUT',200,{model,alias});
  await call('GET',200);
 }
 await call('PUT',400,{alias});
 await call('PUT',400,{model:'example/b',alias:''});
 await call('PUT',500,'{');
 await call('DELETE',400,undefined,'?alias=');
 await call('GET',200);
 await call('DELETE',200,undefined,query);
 await call('DELETE',200,undefined,query);
 await call('GET',200);
}else if(item.id==='models/disabled'){
 const providerAlias='example',query='?providerAlias='+providerAlias;
 await call('GET',200);
 await call('GET',200,undefined,query);
 for(const ids of [[],['a','a','b'],['b','c']]){
  await call('POST',200,{providerAlias,ids});
  await call('GET',200);
 }
 await call('POST',200,{providerAlias:'other',ids:['a']});
 await call('POST',400,{ids:[]});
 await call('POST',400,{providerAlias,ids:'a'});
 await call('POST',500,'{');
 await call('DELETE',400);
 await call('GET',200,undefined,query);
 for(const suffix of [query+'&id=b',query,'?providerAlias=other&id=a']){
  await call('DELETE',200,undefined,suffix);
  await call('GET',200);
 }
}else if(item.id==='keys'){
 const {writeFileSync}=await import('node:fs');
 const {randomUUID,createHash}=await import('node:crypto');
 const seed=randomUUID();
 writeFileSync(process.env.DATA_DIR+'/machine-id',seed,{flag:'wx',mode:0o600});
 const machine=createHash('sha256').update(seed+'endpoint-proxy-salt').digest('hex').slice(0,16);
 assert.deepEqual(await call('GET',200),{keys:[]});
 await call('POST',400,{},'','Name is required');
 const created=await call('POST',201,{name:' sample ',machineId:'ignored',access:{restricted:true},limit:{type:'tokens',value:'10',reset:'never'}});
 assert(created.machineId===machine&&created.name===' sample '&&created.key.startsWith('sk-'+machine+'-'));
 const path='/'+created.id;
 const first=(await call('GET',200,undefined,path)).key;
 assert(first.key===created.key&&first.isActive&&!first.access.restricted&&!('limitStatus' in first));
 const list=(await call('GET',200)).keys;
 assert(list.length===1&&list[0].key===created.key&&list[0].limitStatus.used===0);
 await call('PUT',400,{access:{restricted:1}},path);
 const updated=(await call('PUT',200,{name:' changed ',note:' note ',isActive:false,access:{restricted:true,allow:[' Foo ','foo','']},limit:null},path)).key;
 assert(updated.key===created.key&&!updated.isActive&&updated.limit===null&&updated.name==='changed'&&updated.note==='note');
 assert.deepEqual(updated.access,{restricted:true,allow:['Foo']});
 const odd=(await call('PUT',200,{isActive:'false'},path)).key;
 assert(odd.isActive===true);
 const numeric=(await call('PUT',200,{limit:{type:'tokens',value:'0x10',reset:'never'}},path)).key;
 assert(numeric.limit.value===16);
 assert((await call('GET',200,undefined,path)).key.isActive===true);
 await call('DELETE',200,undefined,path);
 for(const method of ['GET','PUT','DELETE'])await call(method,404,method==='PUT'?{}:undefined,path,'Key not found');
 assert((await call('GET',200)).keys.length===0);
}else if(detail){
 const list=async combos=>assert.deepEqual(await call('GET',200),{combos});
 await list([]);
 const invalid='Name can only contain letters, numbers, -, _ and .';
 const duplicate='Combo name already exists';
 await call('POST',400,{},'','Name is required');
 await call('POST',400,{name:'bad name'},'',invalid);
 await call('POST',500,'{','','Failed to create combo');
 const name='demo.A-1_b';
 const a=await call('POST',201,{name});
 assert.match(a.id,/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
 assert.equal(new Date(a.createdAt).toISOString(),a.createdAt);
 assert.deepEqual(a,{id:a.id,name,models:[],kind:null,createdAt:a.createdAt,updatedAt:a.createdAt});
 const path='/'+a.id;
 await call('POST',400,{name},'',duplicate);
 const b=await call('POST',201,{name:'second',models:['example/b'],kind:'chat'});
 assert.notEqual(a.id,b.id);assert.equal(b.kind,'chat');assert.deepEqual(b.models,['example/b']);
 await list([a,b]);
 await call('PUT',400,{name:'second'},path,duplicate);
 await call('PUT',400,{name:'bad/name'},path,invalid);
 await call('PUT',500,'{',path,'Failed to update combo');
 assert.deepEqual(await call('GET',200,undefined,path),a);
 const patch={name:'renamed',models:['example/a','example/b']};
 const changed=await call('PUT',200,patch,path);
 assert.deepEqual(changed,{...a,...patch,updatedAt:changed.updatedAt});
 assert(changed.updatedAt>=a.updatedAt);
 assert.deepEqual(await call('GET',200,undefined,path),changed);
 for(const key of [path,'/'+b.id])assert.deepEqual(await call('DELETE',200,undefined,key),{success:true});
 for(const verb of ['GET','PUT','DELETE'])await call(verb,404,verb==='PUT'?{}:undefined,path,'Combo not found');
 await list([]);
}else{
 const base=await call('GET',200);
 assert(Object.keys(base).length>0&&!base.example&&!base.other);
 const rates={input:0,output:3,cached:1,reasoning:4,cache_creation:0.5};
 const custom={example:{demo:rates,keep:{input:2}},other:{test:{output:1}}};
 assert.deepEqual(await call('PATCH',200,custom),custom);
 assert.deepEqual(await call('GET',200),{...base,...custom});
 const next={...custom,example:{...custom.example,demo:{output:7}}};
 assert.deepEqual(await call('PATCH',200,{example:{demo:{output:7}}}),next);
 const bad='Invalid pricing value for input in example/demo: must be non-negative number';
 for(const [body,message] of [[null,'Invalid pricing data format'],[{example:null},'Invalid pricing for provider: example'],
  [{example:{demo:null}},'Invalid pricing for model: example/demo'],[{example:{demo:{extra:1}}},'Invalid pricing field: extra for example/demo'],
  [{example:{keep:{input:9},demo:{input:-1}}},bad],[{example:{demo:{input:'1'}}},bad]])await call('PATCH',400,body,'',message);
 await call('PATCH',500,'{','','Failed to update pricing');
 assert.deepEqual(await call('GET',200),{...base,...next});
 assert.deepEqual(await call('DELETE',200,undefined,'?provider=example&model=demo'),{...base,...next,example:{keep:custom.example.keep}});
 assert.deepEqual(await call('DELETE',200,undefined,'?provider=example'),{...base,other:custom.other});
 assert.deepEqual(await call('DELETE',200),base);
 assert.equal(db.get("SELECT COUNT(*) AS n FROM kv WHERE scope='pricing'").n,0);
}
"""
        elif usage_restart:
            env.update(PORT='0',TZ='Asia/Ho_Chi_Minh')
            db_dir=work/'home/parity-db/db'
            if item['id']=='usage-copy-reopen':
                profile+=f'(deny file-read* file-write* (subpath "{source_dir}"))\n'
                original_db=restored_dir
                if not os.path.samestat(copy_identity,(original_db/'data.sqlite').lstat()): sys.exit('snapshot replaced')
            if item['id']=='usage-write':
                original_db=db_dir
            elif item['id']=='usage-copy':
                staging=work/'data/db'
                staging.mkdir()
                copy=staging/'data.sqlite'
                snapshot.rename(copy)
                if not os.path.samestat(copy_identity,copy.lstat()): sys.exit('snapshot replaced')
                profile+=f'(deny file-read* file-write* (subpath "{source_dir}"))\n'
                code+="""import {renameSync} from 'node:fs';
renameSync('../data/db',process.env.DATA_DIR+'/db');
"""
            else:
                if original_db.resolve()!=original_db or not original_db.is_dir(): sys.exit('unsafe DB directory')
                sqlite=original_db/'data.sqlite'
                if not regular(sqlite).startswith(b'SQLite format 3\0'): sys.exit('missing SQLite')
                identity=sqlite.stat()
                staging=work/'data/db'
                staging.mkdir()
                for name in ('data.sqlite','data.sqlite-wal','data.sqlite-shm'):
                    path=original_db/name
                    if not path.exists(): continue
                    if path.lstat().st_nlink!=1: sys.exit('unexpected DB link')
                    regular(path)
                    path.rename(staging/name)
                code+="""import {renameSync} from 'node:fs';
renameSync('../data/db',process.env.DATA_DIR+'/db');
"""
            code+="""const file=process.env.DATA_DIR+'/db/data.sqlite';
const writing=item.id==='usage-write';
assert.equal(existsSync(file),!writing);
const {getAdapter}=await import('@/lib/db/driver.js');
const {saveRequestUsage,getUsageHistory}=await import('@/lib/db/repos/usageRepo.js');
const db=await getAdapter();
assert.equal(readFileSync(file).subarray(0,15).toString(),'SQLite format 3');
const entry={timestamp:'2026-01-02T12:00:00.000Z',provider:'offline',model:'probe',connectionId:'sample',endpoint:'/v1/chat/completions',tokens:{prompt_tokens:10,completion_tokens:2,cached_tokens:4}};
const priced={...entry,provider:'example',model:'demo'};
const boundary=[
 {timestamp:'2026-01-04T16:59:59.999Z',dateKey:'2026-01-04',factor:1,microUSD:22},
 {timestamp:'2026-01-04T17:00:00.001Z',dateKey:'2026-01-05',factor:2,microUSD:44},
];
const extra={timestamp:'2026-01-06T12:00:00.000Z',dateKey:'2026-01-06',factor:3,microUSD:66};
const sampleFor=({timestamp,factor})=>({...priced,timestamp,tokens:{
 prompt_tokens:10*factor,completion_tokens:2*factor,cached_tokens:4*factor,
}});
if(item.id==='usage-copy-reopen')boundary.push(extra);
const expected=[entry,...boundary.map(sampleFor)];
const lifetime=()=>Number(db.get("SELECT value FROM _meta WHERE key='totalRequestsLifetime'")?.value??0);
if(writing){
 assert.deepEqual(await getUsageHistory(),[]);
 assert.equal(db.get('SELECT count(*) AS n FROM usageDaily').n,0);
 assert.equal(lifetime(),0);
 db.run('INSERT INTO kv(scope,key,value) VALUES(?,?,?)',['pricing',priced.provider,JSON.stringify({[priced.model]:{input:2,output:3,cached:1}})]);
 for(const sample of expected)await saveRequestUsage(structuredClone(sample));
}
const history=await getUsageHistory();
assert.equal(history.length,expected.length);
const rows=db.all('SELECT dateKey,data FROM usageDaily ORDER BY dateKey');
assert.equal(rows.length,expected.length);
const days=rows.map(({dateKey,data})=>({dateKey,day:JSON.parse(data)}));
for(const [i,sample] of expected.entries()){
 const {apiKeyMasked,cost,...record}=history.find(row=>row.timestamp===sample.timestamp);
 assert.deepEqual(record,{...sample,status:'ok'});
 const {dateKey,factor,microUSD}=i===0?{dateKey:'2026-01-02',factor:1,microUSD:0}:boundary[i-1];
 assert.equal(new Date(sample.timestamp).getTimezoneOffset(),-420);
 assert.equal(days[i].dateKey,dateKey);
 const {day}=days[i];
 const totals={requests:1,promptTokens:10*factor,completionTokens:2*factor,cachedTokens:4*factor,cost};
 if(i===0)assert.equal(cost,0);
 else assert.ok(Math.abs(cost*1e6-microUSD)<1e-10);
 for(const [key,value] of Object.entries(totals))assert.equal(day[key],value);
 assert.deepEqual(day.byProvider[sample.provider],totals);
}
assert.equal(lifetime(),expected.length);
assert.equal(db.get('SELECT COUNT(*) AS n FROM providerConnections').n,0);
const observed={history,...days[0],days,lifetime:lifetime()};
"""
        elif k01_reply or replay_usage:
            code+=r"""const {getAdapter}=await import('@/lib/db/driver.js');
const {FORMATS}=await import('open-sse/translator/formats.js');
const {createRequestLogger}=await import('open-sse/utils/requestLogger.js');
const {createStreamController}=await import('open-sse/utils/streamHandler.js');
const {handleNonStreamingResponse}=await import('open-sse/handlers/chatCore/nonStreamingHandler.js');
const {handleStreamingResponse,buildOnStreamComplete}=await import('open-sse/handlers/chatCore/streamingHandler.js');
const {appendRequestLog}=await import('@/lib/usageDb.js');
const db=await getAdapter();
const replay=Object.hasOwn(item,'sourceSha256');
const read=()=>db.all(`SELECT provider,model,connectionId,endpoint,promptTokens,completionTokens,cost${replay?',apiKey':''} FROM usageHistory ORDER BY id`);
assert.equal(read().length,0);
const split=Object.hasOwn(item,'splitModel');
const [provider,model,connectionId]=replay?['openai-compatible-replay',split?item.splitModel:'demo','account']:['openai-compatible-k01','synthetic-k01','k01'];
const endpoint='/v1/chat/completions',stream=item.kind==='sse',format=FORMATS.OPENAI;
const body={model,stream,messages:[{role:'user',content:replay?'ping':'synthetic request'}]};
const mime=stream?'text/event-stream':'application/json';
const splitSse=split&&item.kind!=='json';
const providerResponse=splitSse?new Response(ReadableStream.from(Array.from(new TextEncoder().encode(item.payload),byte=>Uint8Array.of(byte))),
 {headers:{'content-type':'text/event-stream'}}):replay?new Response(stream?ReadableStream.from(item.payload.map(chunk=>new TextEncoder().encode(chunk))):item.payload,
 {headers:{'content-type':mime}}):stream?new Response(item.payload,{headers:{'content-type':mime}}):Response.json(item.payload);
const ctx={providerResponse,provider,model,connectionId,body,stream,sourceFormat:format,targetFormat:format,
 clientRawRequest:{endpoint},reqLogger:await createRequestLogger(format,format,model),
 appendLog:appendRequestLog,requestStartTime:Date.now()};
if(replay)ctx.apiKey='synthetic-client';
const {response}=stream?await handleStreamingResponse({...ctx,...buildOnStreamComplete(ctx),
 streamController:createStreamController({provider,model})}):await handleNonStreamingResponse(ctx);
assert.equal(response.headers.get('content-type')?.split(';')[0],mime);
assert(!response.headers.has('set-cookie')&&!response.headers.has('authorization'));
const bytes=new Uint8Array(await response.arrayBuffer());
const raw=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
const count=value=>{assert(Number.isSafeInteger(value)&&value>=0);return value};
function project(value){
 const row={};
 for(const [key,allowed] of Object.entries({id:['chatcmpl-k01','chatcmpl-k01-json'],model:[model],object:['chat.completion','chat.completion.chunk']})){
  if(split&&key==='id'&&key in value){assert.match(value.id,/^chatcmpl-\d{13}$/);continue}
  if(key in value){assert(allowed.includes(value[key]));row[key]=value[key]}
 }
 if('usage' in value){
  row.usage=value.usage===null?null:{};
  for(const k of ['prompt_tokens','completion_tokens','total_tokens'])if(k in (value.usage??{}))row.usage[k]=count(value.usage[k]);
 }
 if('choices' in value)row.choices=value.choices.map(choice=>{
  const out={};
  if('index' in choice)out.index=count(choice.index);
  if('finish_reason' in choice){assert([null,'stop'].includes(choice.finish_reason));out.finish_reason=choice.finish_reason}
  for(const k of ['message','delta'])if(k in choice){
   const part=choice[k];out[k]={};
   if('role' in part){assert.equal(part.role,'assistant');out[k].role=part.role}
   if('content' in part){assert((split?[null,'','m','ưa','mưa']:replay?[null,'','pong']:[null,'','offline','first',' second']).includes(part.content));out[k].content=part.content}
  }
  return out;
 });
 return row;
}
const observed={scope:'response-handler-only',inputSha256:item.inputSha256,status:response.status,mime,byteLength:bytes.length};
if(replay)observed.sourceSha256=item.sourceSha256;
if(splitSse)observed.upstreamChunkBytes=1;
if(stream){
 observed.events=[];
 for(const line of raw.split(/\r?\n/)){
  if(!line)continue;
  assert(line.startsWith('data:'));
  const data=line.slice(5).trimStart();
  observed.events.push(data==='[DONE]'?data:project(JSON.parse(data)));
 }
}else observed.json=project(JSON.parse(raw));
for(let i=0;i<100&&!read().length;i++)await new Promise(resolve=>setTimeout(resolve,10));
observed.usageAtRead=read().map(row=>{
 assert(Number.isFinite(row.cost));
 return {...(replay?{sameApiKey:row.apiKey===ctx.apiKey}:{}),sameProvider:row.provider===provider,sameModel:row.model===model,sameConnection:row.connectionId===connectionId,
  sameEndpoint:row.endpoint===endpoint,promptTokens:count(row.promptTokens),completionTokens:count(row.completionTokens),cost:row.cost};
});
"""
        elif meter:
            code+="""const {getAdapter}=await import('@/lib/db/driver.js');
const {createPassthroughStreamWithLogger}=await import('open-sse/utils/stream.js');
const {saveUsageStats}=await import('open-sse/handlers/chatCore/requestDetail.js');
const {estimateInputTokens}=await import('open-sse/utils/usageTracking.js');
const db=await getAdapter();
const provider='example',model=item.details||item.usage?'demo':'ok';
const rates={input:2,output:3,cached:1,reasoning:4};
if(item.details||item.usage)db.run('INSERT INTO kv(scope,key,value) VALUES(?,?,?)',['pricing',provider,JSON.stringify({[model]:rates})]);
let observed;
if(item.usage){
 assert.equal(db.get('SELECT count(*) AS n FROM usageHistory').n,0);
 assert.equal(readFileSync(process.env.DATA_DIR+'/db/data.sqlite').subarray(0,15).toString(),'SQLite format 3');
}
if(item.direct){
 observed={input:item.usage,rates};
 saveUsageStats({provider,model,tokens:item.usage,connectionId:'test',silent:true});
}else if(item.usage){
 const {FORMATS}=await import('open-sse/translator/formats.js');
 const {createRequestLogger}=await import('open-sse/utils/requestLogger.js');
 const {handleNonStreamingResponse}=await import('open-sse/handlers/chatCore/nonStreamingHandler.js');
 const {appendRequestLog}=await import('@/lib/usageDb.js');
 const {claude,stream,usage}=item;
 const format=claude?FORMATS.CLAUDE:FORMATS.OPENAI_RESPONSES;
 const endpoint=claude?'/v1/messages':'/v1/responses';
 const body={model,stream},connectionId='test';
 const reqLogger=await createRequestLogger(format,format,model);
 const message={id:'msg_demo',type:'message',role:'assistant',model,content:[{type:'text',text:'a'}],stop_reason:'end_turn',usage};
 const response={id:'resp_demo',object:'response',model,status:'completed',output:[],usage};
 let input,wire,final;
 if(stream){
  const events=claude?[
   {type:'message_start',message:{...message,content:[],stop_reason:null,usage:{...usage,output_tokens:0}}},
   {type:'content_block_start',index:0,content_block:{type:'text',text:''}},
   {type:'content_block_delta',index:0,delta:{type:'text_delta',text:'a'}},
   {type:'content_block_stop',index:0},
   {type:'message_delta',delta:{stop_reason:'end_turn'},usage:{output_tokens:usage.output_tokens}},
   {type:'message_stop'}]:[{type:'response.completed',response}];
  input=events.map(e=>'event: '+e.type+'\\ndata: '+JSON.stringify(e)+'\\n\\n').join('');
  let count=0;
  const transform=createPassthroughStreamWithLogger(provider,reqLogger,model,connectionId,body,(_,tokens)=>{
   count++;final=tokens;
   saveUsageStats({provider,model,tokens,connectionId,endpoint,silent:true});
  });
  const text=await new Response(new Response(input).body.pipeThrough(transform)).text();
  assert.equal(count,1);
  const lines=text.split('\\n');
  if(item.id==='usage-responses-sse'){
   const eventOrder=[];
   for(const line of lines){
    if(!line.startsWith('data:'))continue;
    const data=line.slice(5).trim();
    if(data==='[DONE]')eventOrder.push(data);
    else{
     const type=data.startsWith('{')?JSON.parse(data).type:null;
     eventOrder.push(typeof type==='string'&&/^response[.][a-z_]+(?:[.][a-z_]+)*$/.test(type)?type:'other');
    }
   }
   observed={eventOrder,doneCount:eventOrder.filter(type=>type==='[DONE]').length};
  }
  wire=lines.filter(x=>x.startsWith('data: {')).map(x=>JSON.parse(x.slice(6))).map(x=>x.message?.usage??x.response?.usage??x.usage).filter(Boolean);
 }else{
  input=claude?message:response;
  const result=await handleNonStreamingResponse({providerResponse:Response.json(input),provider,model,sourceFormat:format,targetFormat:format,
   body,stream,connectionId,clientRawRequest:{endpoint},requestStartTime:Date.now(),reqLogger,appendLog:appendRequestLog});
  assert.equal(result.response.status,200);
  wire=[(await result.response.json()).usage];
 }
 assert.ok(wire[0]);
 observed={input,rates,wire,final,...observed};
}else{
const finish={choices:[{delta:{content:'a'},finish_reason:'stop'}]};
if(item.details){
 const [cached_tokens,reasoning_tokens]=item.details;
 finish.usage={prompt_tokens:10,completion_tokens:2,prompt_tokens_details:{cached_tokens},completion_tokens_details:{reasoning_tokens}};
}
const frames=[finish];
if(item.late)frames.push({choices:[],usage:{prompt_tokens:8,completion_tokens:1}});
const packets=frames.map(x=>'data: '+JSON.stringify(x)+'\\n\\n');
packets.push('data: [DONE]\\n\\n'.repeat(item.done));
let callbacks=0,final;
const transform=createPassthroughStreamWithLogger(provider,null,model,'test',item.body,(_,tokens)=>{
 callbacks++;final=tokens;
 saveUsageStats({provider,model,tokens,connectionId:'test',endpoint:'/v1/chat/completions',silent:true});
});
const output=await new Response(ReadableStream.from(packets.map(x=>new TextEncoder().encode(x))).pipeThrough(transform)).text();
assert.equal(callbacks,1);
const wire=output.split('\\n').filter(x=>x.startsWith('data: {')).map(x=>JSON.parse(x.slice(6)).usage);
observed={input:estimateInputTokens(item.body),wire,final};
}
const read=()=>db.all('SELECT promptTokens,completionTokens,cost,tokens FROM usageHistory');
for(let i=0;i<100&&!read().length;i++)await new Promise(resolve=>setTimeout(resolve,10));
const rows=read();
if(item.direct&&!rows.length){
 observed.sqlite=null;
}else{
assert.equal(rows.length,1);
const {promptTokens,completionTokens,cost,tokens}=rows[0];
const stored=JSON.parse(tokens);
if(item.usage){
 observed.sqlite={promptTokens,completionTokens,cost,stored};
}else{
 const {final,wire}=observed;
assert.equal(promptTokens,stored.prompt_tokens);assert.equal(completionTokens,stored.completion_tokens);
assert.equal(promptTokens,final.prompt_tokens);
if(item.details){
 const [cache,reason]=item.details;
 assert.equal(stored.cached_tokens,cache);assert.equal(stored.reasoning_tokens??0,reason);
 assert.equal(promptTokens,10);assert.equal(completionTokens,2);
 assert(Math.abs(cost*1e6-(2*Math.max(0,10-cache)+cache+6+reason*4))<1e-10);
}else{
 assert.equal(final.estimated,true);assert.equal(wire[0].prompt_tokens,2000+estimateInputTokens(item.body));
 assert.equal(promptTokens,wire[0].prompt_tokens);assert.equal(completionTokens,1);
}
Object.assign(observed,{stored,cost});
}
}
"""
        elif nested or naming:
            code+="""const {getAdapter}=await import('@/lib/db/driver.js');
const db=await getAdapter();
const counts=()=>['providerConnections','usageHistory'].map(table=>db.get(`SELECT COUNT(*) AS n FROM ${table}`).n);
assert.deepEqual(counts(),[0,0]);
"""
            if health_json:
                code+="""const {POST}=await import('@/app'+item.path+'/route.js');
if(item.enabled)await updateSettings({ccFilterNaming:true});
const settings=await getSettings();
assert.equal(settings.requireApiKey,true);
if(item.enabled)assert.equal(settings.ccFilterNaming,true);
const key='synthetic-parity-only';
db.run(`INSERT INTO apiKeys(id,key,name,machineId,isActive,createdAt) VALUES('probe',?,'probe','offline',1,CURRENT_TIMESTAMP)`,[key]);
const headers={'content-type':'application/json',...(item.enabled?
 {'user-agent':'claude-cli/offline',accept:'application/json'}:{connection:'close'})};
const request=new Request('http://127.0.0.1:0'+item.path,{method:item.method,
 headers:{...headers,authorization:'Bearer '+key},body:item.body});
const result=await POST(request);
const body=await result.text();
assert.deepEqual(counts(),[0,0]);
assert(!result.headers.has('set-cookie')&&!result.headers.has('authorization'));
const observed={method:request.method,path:item.path,requestHeaders:headers,request:JSON.parse(item.body),
 rawRequest:item.body,requireApiKey:settings.requireApiKey,ccFilterNaming:settings.ccFilterNaming,
 status:result.status,headers:Object.fromEntries(result.headers),body};
assert(!JSON.stringify(observed).includes(key));
"""
            elif nested:
                env['PORT']='0'
                code+="""const strategy={panel:{fallbackStrategy:'fusion'}};
await updateSettings({comboStrategy:'fallback',comboStrategies:strategy});
const settings=await getSettings();
assert.equal(settings.requireApiKey,true);
assert.equal(settings.comboStrategy,'fallback');
assert.deepEqual(settings.comboStrategies,strategy);
const key='synthetic-parity-only';
db.run(`INSERT INTO apiKeys(id,key,isActive,createdAt) VALUES('combo',?,1,CURRENT_TIMESTAMP)`,[key]);
const combos={inner:['mistral/offline','openai/offline'],panel:['inner','openai/panel'],
 'panel-first':['panel','inner'],'panel-last':['inner','panel']};
for(const [name,members] of Object.entries(combos)){
 db.run(`INSERT INTO combos(id,name,kind,models,createdAt,updatedAt)
 VALUES(?,?,'llm',?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,[name,name,JSON.stringify(members)]);
}
const accept=item.body.stream?'text/event-stream':'application/json';
const result=await handleChat(new Request('http://127.0.0.1:0'+item.path,{method:item.method,
 headers:{authorization:'Bearer '+key,'content-type':'application/json',accept},body:JSON.stringify(item.body)}));
const body=await result.json();
assert.deepEqual(counts(),[0,0]);
assert.equal(result.status,item.status);
assert.equal(result.headers.get('content-type'),'application/json');
assert.deepEqual(body,{error:{message:item.message}});
const observed={request:item.body,accept,status:result.status,contentType:result.headers.get('content-type'),body};
"""
            else:
                code+="""const enabled=item.enabled;
const local=item.title!==null;
await updateSettings({ccFilterNaming:enabled});
assert.equal((await getSettings()).ccFilterNaming,enabled);
const stream=item.body.stream;
const mime=stream?'text/event-stream':'application/json';
const request=new Request('http://127.0.0.1'+item.path,{method:item.method,
 headers:{'user-agent':'claude-cli/offline','content-type':'application/json',accept:mime},body:JSON.stringify(item.body)});
const result=await handleChat(request);
"""
                if claude_json:
                    code+="""const {isDeepStrictEqual}=await import('node:util');
const raw=await result.text();
assert.deepEqual(counts(),[0,0]);
const parse=value=>{try{return JSON.parse(value)}catch(e){if(e instanceof SyntaxError)return undefined;throw e}};
const message=parse(raw);
const content=message?.content;
const block=content?.[0];
const observed={status:result.status,json:result.headers.get('content-type')==='application/json',
 corsStar:result.headers.get('access-control-allow-origin')==='*',cookie:result.headers.has('set-cookie'),
 parsed:message!==undefined,contentLength:Array.isArray(content)?content.length:null,
 modelMatches:message?.model===item.body.model,assistant:message?.role==='assistant',
 textBlock:block?.type==='text',titleMatches:isDeepStrictEqual(parse(block?.text),{isNewTopic:true,title:item.title}),
 modelNotFound:message?.error?.code==='model_not_found',
 noCredentials:message?.error?.message==='No active credentials for provider: openai'};
"""
                    if claude_fields:
                        code+="""assert(message && typeof message==='object' && !Array.isArray(message));
const fields={usagePresent:Object.hasOwn(message,'usage'),stopReasonPresent:Object.hasOwn(message,'stop_reason')};
if(fields.usagePresent){
 const usage=message.usage;
 if(usage!==null){
  assert(typeof usage==='object' && !Array.isArray(usage));
  const allowed=['input_tokens','output_tokens','cache_creation_input_tokens','cache_read_input_tokens'];
  assert(Object.entries(usage).every(([key,n])=>allowed.includes(key)&&Number.isSafeInteger(n)&&n>=0));
 }
 fields.usage=usage;
}
if(fields.stopReasonPresent){
 assert([null,'end_turn','max_tokens','stop_sequence','tool_use','pause_turn','refusal'].includes(message.stop_reason));
 fields.stop_reason=message.stop_reason;
}
observed.fields=fields;
"""
                else:
                    code+="""assert.equal(result.status,local?200:404);
assert.equal(result.headers.get('content-type'),local?mime:'application/json');
assert.equal(result.headers.get('access-control-allow-origin'),'*');
assert(!result.headers.has('set-cookie'));
const body=await result.text();
if(!local){
 const {error}=JSON.parse(body);
 assert.equal(error.code,'model_not_found');
 assert.equal(error.message,'No active credentials for provider: openai');
}else if(item.claude){
 assert.equal(result.headers.get('cache-control'),'no-cache');
 assert.equal(result.headers.get('connection'),'keep-alive');
 const frames=body.split('\\n\\n');
 assert.deepEqual(frames.splice(-2),['data: [DONE]','']);
 const events=frames.map(frame=>{
  const [event,data,...extra]=frame.split('\\n');
  assert.equal(extra.length,0);
  assert(data.startsWith('data: '));
  const row=JSON.parse(data.slice(6));
  assert.equal(event,'event: '+row.type);
  return row;
 });
 assert.deepEqual(events.map(row=>row.type),['message_start','content_block_start','content_block_delta','content_block_stop','message_delta','message_stop']);
 const [start,block,delta,stop,finish]=events;
 assert.equal(start.message.model,item.body.model);
 assert.equal(start.message.role,'assistant');
 assert.deepEqual(start.message.usage,{input_tokens:0,output_tokens:0});
 assert.deepEqual([block.index,delta.index,stop.index],[0,0,0]);
 assert.deepEqual(block.content_block,{type:'text',text:''});
 assert.equal(delta.delta.type,'text_delta');
 assert.deepEqual(JSON.parse(delta.delta.text),{isNewTopic:true,title:item.title});
 assert.equal(finish.delta.stop_reason,'end_turn');
 assert.deepEqual(finish.usage,{input_tokens:1,output_tokens:1});
}else{
if(stream)assert(body.endsWith('data: [DONE]\\n\\n'));
const rows=stream?body.split('\\n').filter(line=>line.startsWith('data: {')).map(line=>JSON.parse(line.slice(6))):[JSON.parse(body)];
const text=rows.map(row=>row.choices?.[0]?.[stream?'delta':'message']?.content??'').join('');
assert.deepEqual(JSON.parse(text),{isNewTopic:true,title:item.title});
assert(rows.some(row=>row.choices?.[0]?.finish_reason==='stop'));
}
assert.deepEqual(counts(),[0,0]);
const observed={ccFilterNaming:enabled,request:item.body,status:result.status,headers:Object.fromEntries(result.headers),body};
"""
        elif quota or errors:
            code+="""const {getAdapter}=await import('@/lib/db/driver.js');
const {getApiKeyByKey,getApiKeyPeriodUsage}=await import('@/lib/db/repos/apiKeysRepo.js');
const db=await getAdapter();
const key='synthetic-parity-only';
const stamp='2001-01-01T00:00:00.000Z';
if(item.scenario){
 assert.equal(db.get('SELECT COUNT(*) AS n FROM providerConnections').n,0);
 assert.equal(await getApiKeyByKey(key),null);
 if(item.scenario==='restricted'){
  db.run(`INSERT INTO apiKeys(id,key,name,machineId,isActive,createdAt,accessRestricted,accessAllow) VALUES('restricted',?,'probe','offline',1,?,1,?)`,[key,stamp,JSON.stringify(item.allow)]);
  if(item.status===429){
   db.run(`UPDATE apiKeys SET limitType='tokens',limitValue=1,limitReset='never' WHERE id='restricted'`);
   db.run(`INSERT INTO usageHistory(timestamp,apiKey,promptTokens,completionTokens) VALUES(CURRENT_TIMESTAMP,?,1,0)`,[key]);
   assert.equal((await getApiKeyPeriodUsage(key,'never')).tokens,1);
  }
  assert.deepEqual((await getApiKeyByKey(key)).access,{restricted:true,allow:item.allow});
 }else if(item.alias){
  const {setModelAlias}=await import('@/lib/db/index.js');
  const {getModelInfo}=await import('@/sse/services/model.js');
  await setModelAlias(item.alias,item.target);
  const resolved=await getModelInfo(item.alias);
  assert.equal(`${resolved.provider}/${resolved.model}`,item.target);
  const columns=['id','key','name','machineId','isActive','createdAt'];
  const values=['probe',key,'probe','offline',Number(item.active),stamp];
  if(item.restricted){columns.push('accessRestricted');values.push(1);}
  if(item.allow!==null){columns.push('accessAllow');values.push(JSON.stringify(item.allow));}
  db.run(`INSERT INTO apiKeys(${columns.join(',')}) VALUES(${values.map(()=>'?').join(',')})`,values);
  const record=await getApiKeyByKey(key);
  assert.equal(record.isActive,item.active);
  assert.deepEqual(record.access,{restricted:item.restricted,allow:item.allow??[]});
 }else if(item.scenario!=='invalid-key'){
  const restricted=item.scenario==='blocked-model';
  db.run(`INSERT INTO apiKeys(id,key,name,machineId,isActive,createdAt,accessRestricted,accessAllow) VALUES(?,?,?,?,1,?,?,'[]')`,['probe',key,'probe','offline',stamp,Number(restricted)]);
  const record=await getApiKeyByKey(key);
  assert.equal(Boolean(record.access?.restricted),restricted);
  if(restricted)assert.deepEqual(record.access.allow,[]);
 }
}else{
const expiry=item.kind?null:stamp;
assert.equal((await getApiKeyByKey(key)),null);
db.run(`INSERT INTO apiKeys(id,key,name,machineId,isActive,createdAt,accessRestricted,accessAllow,limitType,limitValue,limitReset,expiresAt) VALUES(?,?,?,?,1,?,1,'[]',?,?,?,?)`,['probe',key,'probe','offline',stamp,item.kind,item.value,item.kind?'never':null,expiry]);
const record=await getApiKeyByKey(key);
assert.deepEqual(record.access,{restricted:true,allow:[]});
assert.equal(record.expiresAt,expiry);
assert.deepEqual(record.limit,item.value?{type:item.kind,value:item.value,reset:'never'}:null);
if(item.value){
 db.run(`INSERT INTO usageHistory(timestamp,provider,model,apiKey,promptTokens,completionTokens,cost,status,tokens,meta) VALUES(?,?,?,?,?,?,?,?,?,?)`,[stamp,'offline','probe',key,6,4,1.25,'success','{}','{}']);
 assert.deepEqual(await getApiKeyPeriodUsage(key,'never'),{tokens:10,cost:1.25});
}
}
const handler=item.scenario==='missing-input'?handleEmbeddings:handleChat;
const result=await handler(new Request('http://127.0.0.1'+item.path,{method:item.method,body:item.body,headers:{...(item.accept?{accept:item.accept}:{}),'content-type':'application/json',authorization:'Bearer '+key}}));
assert.equal(result.status,item.status);
const bytes=Array.from(new Uint8Array(await result.arrayBuffer()));
const payload=JSON.parse(new TextDecoder().decode(Uint8Array.from(bytes)));
assert(!JSON.stringify(payload).includes(key));
if(item.scenario==='restricted'){
 assert.equal(db.get('SELECT COUNT(*) AS n FROM providerConnections').n,0);
 assert.equal(db.get('SELECT COUNT(*) AS n FROM usageHistory').n,item.status===429?1:0);
 if(item.status===403){
  assert.deepEqual(payload,{error:{message:`This API key is not allowed to use model "${JSON.parse(item.body).model}"`,type:'permission_error',code:'insufficient_quota'}});
 }else assert.equal(payload.error.code,'quota_exceeded');
}else if(item.scenario==='missing-input'){
 assert.deepEqual(payload,{error:{message:'Missing required field: input',type:'invalid_request_error',code:'bad_request'}});
 assert.equal(db.get('SELECT COUNT(*) AS n FROM providerConnections').n,0);
 assert.equal(db.get('SELECT COUNT(*) AS n FROM usageHistory').n,0);
}else if(item.alias){
 assert.equal(db.get('SELECT COUNT(*) AS n FROM providerConnections').n,0);
 assert.equal(payload.error.code,({401:'invalid_api_key',403:'insufficient_quota',404:'model_not_found'})[item.status]);
 if(item.status===404)assert.equal(payload.error.message,'No active credentials for provider: openai');
 if(item.status===403)assert(payload.error.message.includes(item.alias));
}else if(item.scenario==='no-account')assert.equal(payload.error.message,'No active credentials for provider: openai');
else if(item.scenario==='blocked-model')assert.equal(payload.error.code,'insufficient_quota');
else if(item.status===429||!required){
 assert.equal(payload.error.code,required?'quota_exceeded':'key_expired');
 assert.equal(payload.error.type,required?'rate_limit_error':'authentication_error');
 assert.equal(payload.type,'error');
}else if(item.status===401)assert.equal(payload.error.message,'Invalid API key');
const fields=['content-type','access-control-allow-origin','access-control-allow-methods','access-control-allow-headers','set-cookie','x-should-retry','retry-after'];
assert([...result.headers.keys()].every(h=>fields.includes(h)));
const headers=fields.map(h=>result.headers.get(h));
const observed={status:result.status,headers,bytes};
"""
        elif not (provider_limit or responses_chat):
            code+="""const {method,path,body,status,response}=item;
const request=new Request(`http://127.0.0.1${path}`,{method,body,headers:{'content-type':'application/json'}});
const result=await handleChat(request);
assert.equal(result.status,status);
assert.equal(result.headers.get('content-type'),'application/json');
assert.equal(result.headers.get('access-control-allow-origin'),'*');
for(const header of ['access-control-allow-methods','access-control-allow-headers','set-cookie'])assert(!result.headers.has(header));
const bytes=new Uint8Array(await result.arrayBuffer());
assert.deepStrictEqual(bytes,new TextEncoder().encode(JSON.stringify(response)));
const headers=['content-type','access-control-allow-origin','access-control-allow-methods','access-control-allow-headers','set-cookie'].map(name=>result.headers.get(name));
const observed={status:result.status,headers,bytes:Array.from(bytes)};
"""
    marker_line='MEASURED ' if native_usage or claude_json or responses_chat else 'MATCH '
    if usage_restart and item['id']=='usage-reopen':
        boot=boot.replace('console.error(e);','')
        source_dir=db_dir
        snapshot=work/'data/snapshot.sqlite'
        backup_baseline={}
        def backup_pages():
            if source_dir.resolve()!=source_dir or not source_dir.is_dir(): sys.exit('unsafe SQLite directory')
            pages={}
            for suffix in ('','-wal','-journal'):
                path=source_dir/('data.sqlite'+suffix)
                try:
                    info=path.lstat()
                except FileNotFoundError:
                    if suffix: continue
                    sys.exit('missing SQLite source')
                if (not stat.S_ISREG(info.st_mode) or info.st_nlink!=1 or info.st_uid!=os.getuid() or
                        info.st_mode&0o077 or (not suffix and not os.path.samestat(identity,info))):
                    sys.exit('unsafe SQLite source')
                pages[suffix]=(info.st_dev,info.st_ino,info.st_mtime_ns,info.st_ctime_ns,hashlib.sha256(regular(path)).digest())
            return pages
        code+="""const {backup}=await import('node:sqlite');
assert.equal(db.driver,'node:sqlite');
const destination='../data/snapshot.sqlite';
assert.deepEqual((await import('node:fs')).readdirSync('../data'),[]);
const {createHash}=await import('node:crypto');
const {lstatSync}=await import('node:fs');
// Compare persistent pages before shutdown can checkpoint the WAL.
function sourcePages(){
 return [file,file+'-wal',file+'-journal'].map(path=>{
  if(!existsSync(path))return null;
  const info=lstatSync(path,{bigint:true});
  assert.ok(info.isFile()&&info.nlink===1n&&info.uid===BigInt(process.getuid())&&!(info.mode&0o077n));
  return [info.dev,info.ino,info.mtimeNs,info.ctimeNs,createHash('sha256').update(readFileSync(path)).digest('hex')];
 });
}
const pages=sourcePages();
const {writeSync}=await import('node:fs');
writeSync(1,'\\nBACKUP_READY\\n');
process.kill(process.pid,'SIGSTOP');
let backupComplete=false;
try{
 await backup(db.raw,destination);
 backupComplete=true;
}finally{
 try{
  assert.deepEqual(sourcePages(),pages);
 }catch(checkError){
  console.error('SOURCE_CHECK_FAILED');
  if(backupComplete)throw checkError;
 }
 if(!backupComplete)console.error('BACKUP_FAILED');
}
writeSync(1,'BACKUP_VERIFIED\\n');
"""
    if usage_restart and item['id'] in ('usage-copy','usage-copy-reopen'):
        def copy_source_error():
            try:
                if before!=fingerprint(source_dir): return 'SQLite source changed (SOURCE_CHANGED)'
            except (Exception,SystemExit):
                return 'SQLite: SOURCE_CHECK_FAILED'
            return None
        code+="""assert.equal(db.get('PRAGMA integrity_check').integrity_check,'ok');
assert.deepEqual(db.all('PRAGMA foreign_key_check'),[]);
"""
        if item['id']=='usage-copy':
            restored_dir=db_dir
            code+="""await saveRequestUsage(sampleFor(extra));
assert.equal(lifetime(),expected.length+1);
console.error('USAGE_REPLAY_BEGIN');
await saveRequestUsage(sampleFor(extra));
console.error('USAGE_REPLAY_END');
assert.equal(lifetime(),expected.length+1);
"""
    (app/'case.mjs').write_text(code+'console.log("OBSERVE "+JSON.stringify(observed));console.log("'+marker_line+'"+item.id);\n')
    try:
        measured=run()
        if usage_restart and item['id']=='usage-reopen' and not backup_baseline:
            sys.exit('insufficient evidence: SQLite backup')
    except BaseException:
        if usage_restart and item['id']=='usage-reopen':
            diagnostic='insufficient evidence: SQLite backup; source not verified'
            if backup_baseline:
                try:
                    unchanged=backup_pages()==backup_baseline
                except (Exception,SystemExit):
                    diagnostic='insufficient evidence: SQLite backup; source check failed'
                else:
                    diagnostic='SQLite backup incomplete; '+('source unchanged' if unchanged else 'source changed')
            print(diagnostic,file=sys.stderr,flush=True)
        if usage_restart and item['id'] in ('usage-copy','usage-copy-reopen'):
            diagnostic=copy_source_error()
            if diagnostic: print(diagnostic,file=sys.stderr,flush=True)
        raise
    else:
        if usage_restart and item['id'] in ('usage-copy','usage-copy-reopen'):
            diagnostic=copy_source_error()
            if diagnostic: sys.exit(diagnostic)
    observations[item['id']]=measured
    if usage_restart and item['id']=='usage-reopen':
        def fingerprint(directory):
            if directory.resolve()!=directory or not directory.is_dir(): sys.exit('unsafe SQLite directory')
            files={}
            for path in directory.iterdir():
                info=path.lstat()
                if path.name=='backups':
                    if (not stat.S_ISDIR(info.st_mode) or info.st_uid!=os.getuid() or
                            stat.S_IMODE(info.st_mode)!=0o700 or path.resolve()!=path or any(path.iterdir())):
                        sys.exit('unsafe SQLite backups directory')
                    files[path.name]=(info.st_dev,info.st_ino,info.st_mtime_ns,info.st_ctime_ns)
                    continue
                if info.st_nlink!=1 or info.st_uid!=os.getuid() or info.st_mode&0o077: sys.exit('unsafe SQLite file')
                files[path.name]=(info.st_dev,info.st_ino,info.st_mtime_ns,info.st_ctime_ns,hashlib.sha256(regular(path)).digest())
            return files
        if not os.path.samestat(identity,(source_dir/'data.sqlite').lstat()): sys.exit('SQLite identity changed')
        before=fingerprint(source_dir)
        copy_identity=snapshot.lstat()
        if (copy_identity.st_nlink!=1 or copy_identity.st_uid!=os.getuid() or copy_identity.st_mode&0o077 or
                os.path.samestat(identity,copy_identity) or not regular(snapshot).startswith(b'SQLite format 3\0')):
            sys.exit('unsafe SQLite snapshot')
if usage_restart:
    if before!=fingerprint(source_dir): sys.exit('SQLite source changed')
    if not os.path.samestat(copy_identity,(db_dir/'data.sqlite').lstat()): sys.exit('snapshot identity changed')
    if observations['usage-write']!=observations['usage-reopen']: sys.exit('usage restart mismatch')
    baseline=observations['usage-reopen']
    if observations['usage-copy']!=baseline: sys.exit('usage snapshot mismatch')
    restored=observations['usage-copy-reopen']
    if restored['lifetime']!=baseline['lifetime']+1: sys.exit('restored lifetime mismatch')
    for field in ('history','days'):
        if len(restored[field])!=len(baseline[field])+1 or restored[field][:-1]!=baseline[field]:
            sys.exit('restored usage mismatch')
    print('MATCH independent SQLite snapshot: usage and unchanged source',flush=True)
    print('MATCH usage restart: same SQLite, history, daily and lifetime',flush=True)
if models_only and len(observations['models'])!=7: sys.exit('incomplete models projection')
if observations.keys()!=ids: sys.exit('incomplete observations')
if access:
    for status in {i['status'] for i in items}:
        group=[observations[i['id']] for i in items if i['status']==status]
        if any(row!=group[0] for row in group): sys.exit('access response mismatch')
elif errors and not embedding:
    for case in items[::2]:
        if observations[case['id']]!=observations[case['id'][:-4]+'sse']: sys.exit('stream mismatch')
output=Path(tempfile.mkdtemp(dir=B,prefix='results-'))/'node.json'
if claude_fields:
    fields={name:row.pop('fields') for name,row in observations.items()}
    detail=output.with_name('claude-fields.json')
    detail.write_text(json.dumps(fields,indent=2)+'\n')
    detail.chmod(0o400)
    print('Claude fields',detail,hashlib.sha256(regular(detail)).hexdigest(),fields)
output.write_text(json.dumps(observations,ensure_ascii=False,indent=2)+'\n')
if responses_terminals: print('Terminal observations SHA256',hashlib.sha256(regular(output)).hexdigest())
if claude_fields:
    digest=hashlib.sha256(regular(output)).hexdigest()
    print('Original projection SHA256',digest)
    if digest!='f1fb1e512c89f811b938c78fbe69c9b4540a76c743687e3819d64e6d1cc4d10e': sys.exit('original projection changed')
output.chmod(0o400)
print('Node unit observations:',output)
if health_json:
    print('Health JSON SHA256',hashlib.sha256(regular(output)).hexdigest())
elif claude_json:
    mismatches=[]
    for case in items:
        name=case['id']
        row=observations[name]
        local=case['title'] is not None
        expected=dict(status=200 if local else 404,json=True,corsStar=True,cookie=False,parsed=True)
        if local:
            # K00 merges usage into message_start but leaves the title in the SSE delta.
            expected.update(modelMatches=True,assistant=True,contentLength=0,textBlock=False,titleMatches=False)
        else:
            expected.update(modelNotFound=True,noCredentials=True)
        diff=[key for key,value in expected.items() if row[key]!=value]
        print(name,'status',row['status'],'contentLength',row['contentLength'],'MISMATCH '+','.join(diff) if diff else 'MATCH',flush=True)
        if diff: mismatches.append(name)
    if mismatches: sys.exit('expectation mismatch: '+', '.join(mismatches))
if projection:
    evidence={'runner':hashlib.sha256(regular(Path(__file__).resolve())).hexdigest(),
              'node.json':hashlib.sha256(regular(output)).hexdigest(),
              'routes':{name:dict(samples=len(rows),sha256=sums['K00/src/app/api/'+name+'/route.js']) for name,rows in observations.items()},
              'modelsDigest':'SHA256(JSON.stringify(payload)), UTF-8; selected rows only retained',
              'blocked':blocked,'rustRuntimeCompared':False}
    summary=output.with_name('evidence.json')
    summary.write_text(json.dumps(evidence,indent=2)+'\n')
    summary.chmod(0o400)
    print(evidence)
    if blocked: sys.exit(2)
