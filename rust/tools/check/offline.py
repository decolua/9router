import json, re, hashlib, shutil, time, ctypes as c, os, resource, subprocess, signal, tempfile, sys, stat, fcntl
from pathlib import Path
from collections import namedtuple

ROOT = Path(__file__).resolve().parents[2]
K = ROOT/'.sandbox/k03'
B = K/'build'
R = K/'rust'
CLT = '/Library/Developer/CommandLineTools'
if os.uname().machine!='arm64':
    os.execv('/usr/bin/arch',['arch','-arm64','/usr/bin/python3','-I',str(Path(__file__).resolve()),*sys.argv[1:]])
os.umask(0o077)
for p in [K,B,R,*(B/x for x in ('home','cargo','run','data','cache','tmp','target'))]:
    if p.resolve()!=p or p.stat().st_uid!=os.getuid() or stat.S_IMODE(p.stat().st_mode)!=0o700:
        sys.exit('unsafe directory '+str(p))
lock=os.open(B/'run',os.O_RDONLY)
fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
work=Path(tempfile.mkdtemp(dir=B/'run'))
ssl_config=work/'openssl.cnf'
ssl_config.touch(mode=0o600,exist_ok=False)
env=dict(OPENSSL_CONF=str(ssl_config),RUST_TEST_THREADS='1',PORT="0",RAYON_NUM_THREADS="1",CARGO_PROFILE_TEST_DEBUG="0",CARGO_PROFILE_DEV_DEBUG="0",CARGO_PROFILE_DEV_STRIP="none",CARGO_PROFILE_TEST_STRIP="none",HOME=str(B/'home'),CARGO_HOME=str(B/'cargo'),DATA_DIR=str(B/'data'),TMPDIR=str(B/'tmp'),XDG_CACHE_HOME=str(B/'cache'),CARGO_TARGET_DIR=str(B/'target'),CARGO_NET_OFFLINE='true',CARGO_BUILD_JOBS='1',CARGO_INCREMENTAL='0',RUSTC=str(R/'bin/rustc'),PATH=f'{R}/bin:{CLT}/usr/bin:/usr/bin:/bin',SDKROOT=CLT+'/SDKs/MacOSX.sdk',LC_ALL='C')
# The isolated Darwin rustc embeds prefixed jemalloc; purge unused pages promptly.
chat_target=sys.argv[1:]==['--groups','chat_contract']
if sys.platform == "darwin":
    env["_RJEM_MALLOC_CONF"] = "dirty_decay_ms:0,muzzy_decay_ms:0"
    if chat_target or sys.argv[1:] in (['--snapshot-build-split'],['--groups','replay']):
        # Limit Darwin malloc magazines for Cargo and release unused rustc extents.
        env.update(MallocNanoZone="0", MallocMaxMagazines="1",
                   MallocSpaceEfficient="1", MallocAggressiveMadvise="1")
        env["_RJEM_MALLOC_CONF"] += ",narenas:1,tcache:false,retain:false"
profile=f'''(version 1)
(deny default)
(import "dyld-support.sb")
(allow process-fork sysctl-read file-read-metadata)
(allow signal (target self))
(allow file-read* file-map-executable (subpath "/System/Volumes/Preboot/Cryptexes/OS/System/Library") (subpath "/usr/lib") (subpath "/System/Library") (subpath "/System/Volumes/Preboot/Cryptexes/OS/usr/lib") (subpath "/private/var/db/dyld") (subpath "{CLT}") (subpath "{R}") (subpath "{B}") (literal "/dev/null" "/dev/random" "/dev/urandom"))
(allow file-read* process-exec* file-map-executable (literal "/usr/bin/env" "/usr/bin/true" "/bin/sh" "/bin/bash" "/bin/dash" "/usr/bin/false" "/usr/bin/ar" "/usr/bin/ld") (subpath "{R}/bin") (subpath "{CLT}/usr/bin") (subpath "{B}/target"))
(allow file-write* (subpath "{B}") (literal "/dev/null"))
(allow file-read* (literal "{ROOT}/Cargo.toml" "{ROOT}/Cargo.lock") (subpath "{ROOT}/tests") (subpath "{ROOT}/src") (subpath "{ROOT}/open-sse") (subpath "{ROOT}/web") (subpath "{ROOT}/cli"))
(deny file-read* (with errno ENOENT) (literal "/private/etc/ssl/openssl.cnf"))
(deny network* mach-lookup)
'''

REPLAY_PREFIX='sse::replay::'
split_suite=chat_target or sys.argv[1:]==['--groups','replay']
test_groups = {
    'parity_contract': ['--test','parity_contract'],
    'usage_parity': ['--test','usage_parity'],
    'lib': ['--lib'],
    'replay': ['--lib',REPLAY_PREFIX],
}
split_codegen = sys.argv[1:] == ['--snapshot-build-split']
snapshot_build = split_codegen or sys.argv[1:] == ['--snapshot-build']
BUILD_RESERVE_KIB = 160*1024
split_check = sys.argv[1:] == ['--snapshot-check-split']
snapshot_check = split_check or sys.argv[1:] == ['--snapshot-check']
groups = snapshot_check or snapshot_build or sys.argv[1:2] == ['--groups']
if chat_target:
    test_groups['chat_contract']=['--test','chat_contract']
if groups and len(sys.argv)>2:
    if len(sys.argv)!=3 or sys.argv[2] not in test_groups:
        sys.exit('invalid group')
    test_groups = {sys.argv[2]:test_groups[sys.argv[2]]}
# Limit the local crate only; dependencies retain their cached test profile.
test_config = [arg for setting in ('debug=0','incremental=false','codegen-units=512' if split_suite else 'codegen-units=1')
               for arg in ('--config','profile.test.package.router9.'+setting)]
if groups:
    profile += f'(deny file-write* (subpath "{work}"))\n'
    profile += f'(deny file-read-data (subpath "{ROOT}/src") (subpath "{ROOT}/open-sse") (subpath "{ROOT}/tests") (subpath "{ROOT}/web") (subpath "{ROOT}/cli"))\n'
    probe_dir=Path(tempfile.mkdtemp(dir=B/'run'))
else:
    probe_dir=work

def limits():
    for kind,n in [(resource.RLIMIT_CORE,0),(resource.RLIMIT_FSIZE,268435456),(resource.RLIMIT_CPU,90),(resource.RLIMIT_NOFILE,256)]:
        try:
            hard=resource.getrlimit(kind)[1]
            cap=n if hard==resource.RLIM_INFINITY else min(n,hard)
            resource.setrlimit(kind,(cap,cap))
        except (ValueError,OSError) as exc:
            os.write(2,f'limit {kind}: {exc}'.encode())
            os._exit(125)

lib=c.CDLL('/usr/lib/libsandbox.dylib',use_errno=True)
lib.sandbox_check.argtypes=[c.c_int,c.c_char_p,c.c_int]

def isolate():
    limits()
    err=c.c_char_p()
    if lib.sandbox_init(profile.encode(),0,c.byref(err)):
        os.write(2,err.value or b'sandbox failed')
        os._exit(125)

def verify(pid):
    denied=[lib.sandbox_check(pid,op,0) for op in (b'network-inbound',b'network-outbound',b'mach-lookup')]
    for path in (ROOT/'progress/build.log',K/'test',B/'tmp'):
        for op in (b'file-read-data',b'file-write-data'):
            denied.append(lib.sandbox_check(pid,op,1,os.fsencode(path)))
    print('post-exec network/mach/log/test/tmp',denied,flush=True)
    if denied!=[1]*7+[0,0]:
        sys.exit('policy mismatch')

# Darwin aliases AS to RSS; sample aggregate resident memory instead.
RAM_KIB=1024*1024
SPLIT_BUILD_RAM_KIB=(3072 if split_codegen else 2048)*1024
DISK_KIB=2560*1024
MAX_PROCS=16
BUILD_SECONDS=300
TEST_SECONDS=120
WALL_SECONDS=BUILD_SECONDS if snapshot_build or split_suite else TEST_SECONDS
phase_start=time.monotonic()
DEADLINE=phase_start+WALL_SECONDS

def finish_suite_phase(label):
    now=time.monotonic()
    print('suite phase',label,'seconds',round(now-phase_start,3),flush=True)
    if now>=DEADLINE:
        sys.exit('suite phase time limit')
    return now

DISK_ATTEMPTS=3
RUSTC_GONE=re.compile(rb'du: '+re.escape(os.fsencode(B/'target/debug/deps'))+rb'/rmeta[A-Za-z0-9]{6}: No such file or directory\n')

DISK_SECONDS=3
FINAL_DISK_SECONDS=10
SAMPLE_SECONDS=0.08

def disk(compiling=False,monitor=None,end=None):
    final_limit=min(end if end is not None else DEADLINE,time.monotonic()+FINAL_DISK_SECONDS)
    deadline=min(final_limit,time.monotonic()+DISK_SECONDS) if monitor else final_limit
    for attempt in range(DISK_ATTEMPTS):
        args=['/usr/bin/du','-sk',B]
        with subprocess.Popen(args,env=env,stdout=subprocess.PIPE,stderr=subprocess.PIPE) as scan:
            try:
                while True:
                    remaining=deadline-time.monotonic()
                    if remaining<=0:
                        sys.exit('disk measurement timeout')
                    try:
                        stdout,stderr=scan.communicate(timeout=min(remaining,SAMPLE_SECONDS) if monitor else remaining)
                        if time.monotonic()>deadline:
                            sys.exit('disk measurement timeout')
                        result=subprocess.CompletedProcess(args,scan.returncode,stdout,stderr)
                        break
                    except subprocess.TimeoutExpired:
                        if monitor and not monitor():
                            # Only a fully exited session can wait for a slow final measurement.
                            deadline=final_limit
            finally:
                if scan.poll() is None:
                    scan.kill()
        if not result.returncode and not result.stderr:
            size,path=result.stdout.split(None,1)
            if not size.isdigit() or path!=os.fsencode(B)+b'\n':
                sys.exit('invalid disk measurement')
            return int(size)
        sys.stderr.buffer.write(result.stderr)
        # Discard partial totals when rustc removes temporary metadata during traversal.
        if not (compiling and attempt+1<DISK_ATTEMPTS and result.returncode==1 and RUSTC_GONE.fullmatch(result.stderr)):
            sys.exit('disk measurement failed')

# Only the observed dependency check profile of the isolated toolchain.
CHECK_LIB_PROFILE=12410652206962508598

def reclaim_chat_metadata():
    before=disk()
    # Allow a second build-sized window for transient link and staging files.
    if before+2*BUILD_RESERVE_KIB<=DISK_KIB:
        return
    debug=B/'target/debug'
    deps=debug/'deps'
    fingerprints=debug/'.fingerprint'
    def safe(path,directory=False):
        info=path.lstat()
        mode=(stat.S_IFDIR|0o700) if directory else (stat.S_IFREG|0o600)
        if (info.st_uid!=os.getuid() or info.st_mode!=mode or path.resolve(strict=True)!=path
                or not directory and info.st_nlink!=1):
            sys.exit('unsafe check cache')
        return info
    for folder in (B/'target',debug,deps,fingerprints):
        safe(folder,True)
    if not os.path.samestat(os.fstat(lock),safe(B/'run',True)):
        sys.exit('changed run lock')
    def read(path,limit=1048576):
        info=safe(path)
        with os.fdopen(os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK),'rb') as stream:
            if not os.path.samestat(info,os.fstat(stream.fileno())):
                sys.exit('changed check cache')
            return stream.read(limit)
    registry=B/'cargo/registry/src'
    def checked_path(raw,base):
        # Inspect directories before folding .. so a symlink detour cannot disappear.
        if b'\0' in raw or b':' in raw or raw.endswith((b'/',b'/.',b'/..')):
            return None
        path=Path(os.fsdecode(raw))
        if base not in path.parents:
            return None
        current=base
        try:
            for part in path.parent.relative_to(base).parts:
                if part=='..':
                    if current==base:
                        return None
                    current=current.parent
                else:
                    current=current/part
                    if not stat.S_ISDIR(current.lstat().st_mode):
                        return None
            result=current/path.name
            return result if stat.S_ISREG(result.lstat().st_mode) else None
        except OSError:
            return None
    removed=0
    fd=os.open(deps,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
    try:
        for folder in sorted(fingerprints.iterdir()):
            match=re.fullmatch(r'([A-Za-z0-9_-]+)-([0-9a-f]{16})',folder.name)
            if not match or match[1]=='router9':
                continue
            name=match[1].replace('-','_')
            stem=name+'-'+match[2]
            meta=deps/('lib'+stem+'.rmeta')
            dep=deps/(stem+'.d')
            fingerprint=folder/('lib-'+name+'.json')
            safe(folder,True)
            if not all(os.path.lexists(p) for p in (meta,dep,fingerprint)):
                continue
            if any(os.path.lexists(meta.with_suffix(ext)) for ext in ('.rlib','.dylib')):
                continue
            record=json.loads(read(fingerprint))
            expected='debug/.fingerprint/'+folder.name+'/dep-lib-'+name
            if (record.get('profile')!=CHECK_LIB_PROFILE or record.get('local')!=[
                    {'CheckDepInfo':{'dep_info':expected,'checksum':False}}]):
                continue
            data=read(dep)
            if len(data)!=dep.lstat().st_size:
                continue
            rules=[line for line in data.splitlines() if line and not line.startswith(b'#')]
            if len(rules)<2:
                continue
            dep_target,_,inputs=rules[0].partition(b': ')
            meta_target,_,meta_inputs=rules[1].partition(b': ')
            sources=inputs.split()
            phony={src+b':' for src in sources}
            if (not sources or b':' in inputs or inputs!=meta_inputs
                    or not phony.issuperset(rules[2:])):
                continue
            if (checked_path(dep_target,deps)!=dep or checked_path(meta_target,deps)!=meta
                    or registry.resolve(strict=True)!=registry
                    or not all(checked_path(src,registry) for src in sources)):
                continue
            info=safe(meta)
            if read(meta,8)!=b'rust\x00\x00\x00\n':
                continue
            if (not os.path.samestat(os.fstat(fd),safe(deps,True)) or not os.path.samestat(info,safe(meta))
                    or time.monotonic()>=DEADLINE):
                sys.exit('check cache changed or deadline reached')
            os.unlink(meta.name,dir_fd=fd)
            removed+=1
    finally:
        os.close(fd)
    print('chat check metadata removed',removed,'disk KiB',before,'->',disk(),flush=True)

ProcessRow=namedtuple('ProcessRow','parent group uid rss state name')

def tree(root,known):
    lines=subprocess.check_output(['/bin/ps','-axo','pid=,ppid=,pgid=,uid=,rss=,state=,comm='],env=env,timeout=2).splitlines()
    rows={}
    for line in lines:
        pid,parent,group,uid,rss,state,*command=line.split(None,6)
        name=os.path.basename(command[0]).decode(errors='replace') if command else 'unknown'
        rows[int(pid)]=ProcessRow(int(parent),int(group),int(uid),int(rss),state,name)
    if not rows or os.getpid() not in rows:
        sys.exit('incomplete process snapshot')
    owned={pid for pid,row in rows.items() if row.group==root or pid in known or pid==root}
    # Reparented children may have moved to a different process group.
    for pid,row in rows.items():
        if pid<=1 or pid in owned or row.uid!=os.geteuid():
            continue
        try:
            if os.getsid(pid)==root:
                owned.add(pid)
        except ProcessLookupError:
            continue
    while True:
        children={pid for pid,row in rows.items() if row.parent in owned}
        if children<=owned:
            break
        owned.update(children)
    known.intersection_update(rows)
    known.update(owned)
    return {pid:rows[pid] for pid in owned}

def cleanup(proc,known):
    root=proc.pid
    # Re-scan after exit as well: children can outlive the session leader.
    until=time.monotonic()+2
    while True:
        owned=tree(root,known)
        if root in owned and (proc.returncode is not None or owned[root].parent!=os.getpid()):
            sys.exit('unverified session leader')
        targets=set()
        for pid,row in owned.items():
            if row.state.startswith(b'Z'):
                continue
            if pid<=1 or row.uid!=os.geteuid():
                sys.exit(f'unverified process owner pid={pid}')
            try:
                if os.getsid(pid)!=root or os.getpgid(pid)!=row.group:
                    sys.exit(f'unverified process session pid={pid}')
            except ProcessLookupError:
                continue
            targets.add(pid)
        if not targets:
            return
        if time.monotonic()>=until:
            sys.exit('process cleanup timeout')
        # Signal only live members of the private session, never a stale group ID.
        for pid in sorted(targets,key=lambda pid:pid!=root):
            try:
                if os.getsid(pid)!=root:
                    sys.exit(f'process session changed pid={pid}')
                os.kill(pid,signal.SIGKILL)
            except ProcessLookupError:
                continue


REPLAY_NAMES={REPLAY_PREFIX+name for name in ('responses_replay_both_prefixes',
    'messages_replay_both_prefixes','json_usage','fragmented_sse_usage',
    'denied_no_dispatch','rejected_no_usage','cancelled_no_usage')}

CHAT_NAMES={'chat_rejections_follow_node_order_on_both_routes',
    'persisted_token_budget_rejects_both_modes_without_charging_again',
    'persisted_zero_limit_does_not_block_spent_key',
    'usd_budget_blocks_at_and_above_limit_without_charging_again',
    'expiry_precedes_exhausted_usd_budget_at_each_auth_gate',
    'legacy_compatible_provider_requires_base_url_for_both_api_types',
    'executor_requires_a_connection_destination_in_both_modes',
    'split_sse_and_json_preserve_text_finish_and_raw_usage'}

def suite_build_args():
    options=test_groups['chat_contract'] if chat_target else ['--lib']
    return [cargo,'test',*options,'--no-run','--message-format=json-render-diagnostics',
            *test_config,'--locked','--offline',*manifest]

def suite_digest(binary):
    for folder in (B/'target/debug',B/'target/debug/deps'):
        info=folder.lstat()
        if (folder.resolve()!=folder or info.st_uid!=os.getuid() or info.st_mode!=stat.S_IFDIR|0o700):
            sys.exit('unsafe suite target')
    if (binary.parent!=B/'target/debug/deps' or not re.fullmatch(('chat_contract' if chat_target else 'router9')+'-[0-9a-f]{16}',binary.name)
            or binary.resolve(strict=True)!=binary):
        sys.exit('invalid suite path')
    with os.fdopen(os.open(binary,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK),'rb') as stream:
        info=os.fstat(stream.fileno())
        if info.st_uid!=os.getuid() or info.st_nlink!=1 or info.st_mode!=stat.S_IFREG|0o700:
            sys.exit('unsafe suite file')
        header=stream.read(32)
        if (len(header)!=32 or header[:8]!=bytes.fromhex('cffaedfe0c000001')
                or header[12:16]!=bytes.fromhex('02000000') or not int.from_bytes(header[16:20],'little')
                or not 0<int.from_bytes(header[20:24],'little')<=info.st_size-32):
            sys.exit('invalid suite executable')
        h=hashlib.sha256(header)
        for block in iter(lambda:stream.read(65536),b''):
            h.update(block)
        if stream.tell()!=info.st_size or not os.path.samestat(info,binary.lstat()):
            sys.exit('changed suite executable')
        return h.hexdigest()

def suite_binary(text):
    rows=[json.loads(line) for line in text.splitlines() if line.startswith('{')]
    outputs=[row for row in rows if row.get('executable')]
    name,kind,src=('chat_contract','test','tests/chat_contract.rs') if chat_target else ('router9','lib','src/lib.rs')
    if chat_target:
        # Cargo also emits the non-test application binary for integration tests.
        outputs=[row for row in outputs if row['profile']['test'] is True]
    if len(outputs)!=1 or not rows or rows[-1]!={'reason':'build-finished','success':True}:
        sys.exit('invalid suite build output')
    artifact=outputs[0]
    target=artifact['target']
    if (artifact['reason']!='compiler-artifact' or artifact['fresh'] is not False
            or artifact['manifest_path']!=str(work/'Cargo.toml') or artifact['profile']['test'] is not True
            or target['name']!=name or target['kind']!=[kind] or target['src_path']!=str(work/src)
            or artifact['executable'] not in artifact['filenames']):
        sys.exit('unverified suite build')
    return Path(artifact['executable'])

def run(args,seconds=8,probe=False,preload=isolate):
    global session_pending
    suite_build=(split_suite and args[0]==str(R/'bin/cargo') and args==suite_build_args())
    suite_run=args[1]==REPLAY_PREFIX or (chat_target and args[1:]==['--test-threads=1'])
    compiling=suite_build or (args[0]==str(R/'bin/cargo') and args[1] in ('check','build'))
    ram_limit=SPLIT_BUILD_RAM_KIB if compiling and (suite_build or args[1]=='check' or split_codegen) else RAM_KIB
    start=time.monotonic()
    end=min(DEADLINE,start+seconds)
    if split_suite and start>=end:
        sys.exit('suite deadline before launch')
    known=set()
    checked=False
    breakdown=(0,[])
    peak=0
    next_disk=0
    if preload is not isolate:
        session_pending=True
    with tempfile.TemporaryFile(dir=probe_dir) as out, subprocess.Popen(args,cwd=probe_dir if probe else work,env=env,stdin=subprocess.DEVNULL,stdout=out,stderr=subprocess.STDOUT,start_new_session=True,preexec_fn=preload) as proc:
        def sample():
            nonlocal peak,breakdown
            owned=tree(proc.pid,known)
            rss=sum(row.rss for row in owned.values())
            if rss>peak:
                breakdown=sorted(((row.rss,row.name,pid) for pid,row in owned.items()),reverse=True)
            peak=max(peak,rss)
            now=time.monotonic()
            size=os.fstat(out.fileno()).st_size
            if rss>ram_limit or len(known)>MAX_PROCS or now>end or size>1048576:
                sys.exit(f'resource limit step={args[1]} KiB/name/pid={breakdown} rssKiB={rss}/{ram_limit} peak={peak} processes={len(known)}/{MAX_PROCS} elapsed={now-start:.3f}/{end-start:.3f}s output={size}/1048576')
            return {pid:row for pid,row in owned.items() if not row.state.startswith(b'Z')}
        try:
            while proc.poll() is None:
                owned=sample()
                if time.monotonic()>=next_disk:
                    used=disk(compiling=compiling,monitor=sample,end=end)
                    if used>DISK_KIB:
                        sys.exit(f'disk limit KiB={used}/{DISK_KIB}')
                    next_disk=time.monotonic()+0.5
                if probe and not checked and proc.pid in owned and owned[proc.pid].state.startswith(b'T'):
                    leader=owned[proc.pid]
                    if leader.parent!=os.getpid() or leader.uid!=os.geteuid() or os.getsid(proc.pid)!=proc.pid:
                        sys.exit("unverified probe owner")
                    verify(proc.pid)
                    checked=True
                    os.kill(proc.pid,signal.SIGCONT)
                time.sleep(SAMPLE_SECONDS)
        finally:
            cleanup(proc,known)
            if split_suite and suite_run:
                out.seek(0)
                results=re.findall(rb'^test (\S+) \.\.\. (ok|FAILED)$',out.read(1048576),re.MULTILINE)
                names=CHAT_NAMES if chat_target else REPLAY_NAMES
                completed={name.decode(errors='replace'):state for name,state in results}
                passed=sum(completed.get(name)==b'ok' for name in names)
                failed=sum(completed.get(name)==b'FAILED' for name in names)
                os.write(writer,f'{passed} {failed}\n'.encode())
            if preload is not isolate:
                proc.wait(timeout=2)
                if any(not row.state.startswith(b'Z') for row in tree(proc.pid,known).values()):
                    sys.exit('direct session still active')
                session_pending=False
        out.seek(0)
        text=out.read(1048576).decode(errors='replace')
        final_disk=disk(end=end)
        if final_disk>DISK_KIB:
            sys.exit('disk limit')
        print(Path(args[0]).name,args[1],proc.returncode,'peak KiB',peak,'KiB/name/pid',breakdown,'disk KiB',final_disk,'seconds',round(time.monotonic()-start,3),flush=True)
        if split_suite and time.monotonic()>end:
            sys.exit('suite step time limit')
        if preload is not isolate:
            if os.fstat(out.fileno()).st_size>1048576 or time.monotonic()>end:
                sys.exit('direct test output or time limit')
            if behavioral and args[1]=='--list' and not proc.returncode:
                names=text.splitlines()
                count=len(names)-2
                if (count<1 or names[-2] or names[-1]!=f'{count} tests, 0 benchmarks'
                        or len(set(names[:-2]))!=count or not all(x.endswith(': test') for x in names[:-2])
                        or disk()>DISK_KIB):
                    sys.exit('invalid test listing')
                if library and (not exact or not {name+': test' for name in exact}.issubset(names[:-2])):
                    sys.exit('missing required library test')
                print('direct controls passed; outside exec EPERM; listed',count,flush=True)
                return count
            if control_only and not proc.returncode:
                if text!='direct controls passed\n' or disk()>DISK_KIB:
                    sys.exit('unverified direct controls')
                print('direct controls passed',flush=True)
                return
            if library and not proc.returncode and any(
                    text.splitlines().count(f'test {name} ... ok')!=1 for name in exact):
                sys.exit('missing exact library test result')
            if behavioral and not proc.returncode and not re.search(
                    rf'^test result: ok\. {listed} passed; 0 failed; 0 ignored; 0 measured; {filtered} filtered out;',text,re.MULTILINE):
                sys.exit('test count mismatch')
            if not proc.returncode and not re.search(r'^test result: ok\. [1-9][0-9]* passed;',text,re.MULTILINE):
                sys.exit('missing successful non-empty test result')
        if split_codegen and args[1]=='build':
            os.write(writer,f'{proc.returncode} {source}\n'.encode())
            if os.fstat(out.fileno()).st_size>1048576 or time.monotonic()>end:
                sys.exit('build output or time limit')
        if suite_build or suite_run:
            if os.fstat(out.fileno()).st_size>1048576 or time.monotonic()>end or disk()>DISK_KIB:
                sys.exit('suite output, time or disk limit')
            if proc.returncode:
                print(text if suite_run else text[-2000:],flush=True)
                sys.exit(proc.returncode)
            if suite_build:
                return suite_binary(text)
            print(text,flush=True)
            passed=re.findall(r'^test (\S+) \.\.\. ok$',text,re.MULTILINE)
            names=CHAT_NAMES if chat_target else REPLAY_NAMES
            suffix=' 0 filtered out;' if chat_target else ''
            if (len(passed)!=len(names) or set(passed)!=names or not re.search(
                    rf'^test result: ok\. {len(names)} passed; 0 failed; 0 ignored; 0 measured;{suffix}',text,re.MULTILINE)):
                sys.exit('missing suite result')
            return proc.returncode
        if args[1]=='test':
            print(text,flush=True)
            if disk()>DISK_KIB:
                sys.exit('disk limit')
            if groups:
                return proc.returncode
            sys.exit(proc.returncode)
        if proc.returncode or (probe and not checked):
            sys.exit('BLOCKED '+text[-24000:])
        if probe:
            actual=dict(line.split('=',1) for line in text.splitlines())
            for key in ('PWD','SHLVL','_','OLDPWD'):
                actual.pop(key,None)
            if actual!=env:
                sys.exit('unexpected env keys '+str(set(actual)^set(env)))
            print('clean env confirmed')
        else:
            print(text[-2000:])
        if disk()>DISK_KIB:
            sys.exit('disk limit')

rss_label=f'{RAM_KIB//1024}MiB RSS'
if not any(arg.startswith('--direct-test') for arg in sys.argv[1:]):
    steps='check/build' if split_codegen else 'check/test --no-run' if split_suite else 'check'
    rss_label+=f' ({SPLIT_BUILD_RAM_KIB//1024}MiB for Cargo {steps})'
wall_label=f'{WALL_SECONDS}s build + {TEST_SECONDS}s test' if split_suite else f'{WALL_SECONDS}s'
print(f'Darwin arm64 one job, {wall_label} wall / 90s CPU per process, {rss_label}, {DISK_KIB//1024}MiB disk, 16 processes, 1MiB output per step, no port/network',flush=True)
# Direct tests never enter the shell probes or Cargo staging below.
if any(arg.startswith('--direct-test') for arg in sys.argv[1:]):
    import re
    control_only=sys.argv[1]=='--direct-test-control'
    if len(sys.argv)!=4 or sys.argv[1] not in ('--direct-test','--direct-test-control') or not re.fullmatch('[0-9a-f]{64}',sys.argv[3]):
        sys.exit('usage: --direct-test ABSOLUTE_TEST_BINARY SHA256')
    source=Path(sys.argv[2])
    expected=sys.argv[3]
    match=re.fullmatch(r'(auth_contract|chat_contract|local_chat|parity_contract|provider_contract|registry_contract|startup_contract|usage_parity|router9|lib)(?:-[0-9a-f]{16})?',source.name)
    library=bool(match and match[1] in ('router9','lib'))
    exact=(
        'open_sse::executors::tests::stored_api_type_overrides_legacy_id',
        'open_sse::executors::tests::compatible_transport_uses_connection_not_body',
        'api::auth::saml::tests::metadata_escapes_issuer_and_uses_only_configured_origin',
        'api::auth::saml::tests::metadata_rejects_forbidden_xml_characters',
        'api::auth::saml::tests::rejects_invalid_fields_before_certificate_check',
        'api::auth::saml::tests::pem_format_does_not_verify_signatures_or_enable_acs',
        'api::auth::saml::tests::signed_post_checks_trust_conditions_request_and_replay',
        'api::auth::saml::tests::unsigned_xml_is_rejected_by_samael',
        'api::auth::saml::tests::session_gate_rejects_unsigned_expired_wrong_audience_and_replayed_assertions',
        'api::auth::oidc::tests::verifies_signed_id_token_and_rejects_wrong_key_or_claims_offline',
        'api::auth::oidc::tests::rejects_wrong_state_cookies_and_replay_before_exchange',
        'sse::replay::messages_replay_both_prefixes',
        'sse::replay::responses_replay_both_prefixes',
        'sse::replay::fragmented_sse_usage',
        'sse::speech::tests::full_audio_commits_on_delivery_without_an_eof_poll',
        'sse::speech::tests::dropping_unread_audio_does_not_commit',
        'sse::speech::core::tests::commits_only_after_clean_eof',
        'sse::speech::core::tests::cancellation_drops_source_and_completion',
        'sse::speech::core::tests::rejects_empty_or_failed_stream_before_first_byte',
        'sse::speech::core::tests::audio_limit_counts_first_chunk_and_rejects_one_extra_byte',
        'sse::speech::core::tests::partial_audio_error_never_commits',
        'sse::videos::tests::late_poll_respects_first_terminal_status_and_owner',
        'sse::videos::tests::reopened_terminal_and_disabled_jobs_stop_before_dispatch',
        'sse::embeddings::tests::cancellation_during_cleanup_charges_confirmed_usage_once',
        'sse::embeddings::tests::failed_usage_write_preserves_embedding_response',
        'lib::db::usage::tests::only_new_committed_usage_notifies',
        'lib::db::usage::tests::cancelled_usage_rolls_back_before_reopen',
        'lib::db::usage::tests::usage_reopens_with_prices_filters_and_image_duplicates',
    ) if library else ()
    # Only this independently recorded build may supply external test binaries.
    def verified_build_test():
        import json
        record=Path('/private/tmp/router9-build-e3g1qrht/compile-flpjx5us')
        deps=record.parent/'target/debug/deps'
        suite=match[1]
        if (source.parent!=deps or suite not in ('registry_contract','chat_contract','provider_contract',
                'usage_parity','auth_contract','local_chat','router9') or not re.fullmatch(suite+r'-[0-9a-f]{16}',source.name)):
            return False
        for folder in (record.parent,record,deps.parent.parent,deps.parent,deps):
            st=folder.lstat()
            if folder.resolve()!=folder or st.st_uid!=os.getuid() or st.st_mode!=stat.S_IFDIR|0o700:
                return False
        def evidence(name,digest):
            with os.fdopen(os.open(record/name,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK),'rb') as stream:
                st=os.fstat(stream.fileno())
                if st.st_uid!=os.getuid() or st.st_mode!=stat.S_IFREG|0o600 or st.st_nlink!=1:
                    sys.exit('unsafe build evidence')
                data=stream.read(16*1024*1024)
            if hashlib.sha256(data).hexdigest()!=digest or len(data)!=st.st_size:
                sys.exit('changed build evidence')
            return data
        result=json.loads(evidence('result.json','d5aeacfa0e2d56119fcca6cbe54e4c8cb2147cf4d0f5697b742c6c4f70d1af8d'))
        evidence('sources.json',result['source_sha256'])
        entries=json.loads(evidence('executables.json','016b6ac8e618b85309222ffed7a4645dcb712a05a80a8bcabb7482cb144ed46d'))
        cargo=evidence('cargo.jsonl','106d0cef61d25a70e4370390aad08b72d0a2e293dcdc265e7cd6d478c95b29e3')
        snapshot=record/'snapshot'
        rows=[x for x in entries if x['suite']==suite and x['executable']==str(source)]
        artifacts=[x for x in map(json.loads,cargo.splitlines()) if x.get('executable')==str(source)]
        if len(rows)!=1 or len(artifacts)!=1 or source.lstat().st_nlink!=1:
            return False
        row,artifact=rows[0],artifacts[0]
        target=artifact['target']
        kind,src=('lib',snapshot/'src/lib.rs') if library else ('test',snapshot/'tests'/(suite+'.rs'))
        return (result['exit']==0 and not result['source_changes'] and not result['changed_binaries'] and not result['snapshot_changes']
                and row['executable']==str(source) and row['sha256']==expected
                and artifact['reason']=='compiler-artifact' and not artifact['fresh']
                and artifact['manifest_path']==str(snapshot/'Cargo.toml')
                and artifact['profile']==row['profile'] and row['profile']['test'] is True
                and target['kind']==[kind] and target['name']==suite
                and target['src_path']==str(src))
    if (not match or (library and B in source.parents) or not source.is_absolute()
            or (B not in source.parents and not verified_build_test())
            or source.resolve(strict=True)!=source or not re.fullmatch(r'[A-Za-z0-9_./-]+',str(work))):
        sys.exit('invalid test binary path')
    self_probe=B not in source.parents and match[1] in ('auth_contract','local_chat','usage_parity')
    allow_child=self_probe or match[1] in ('auth_contract','local_chat','parity_contract')
    binary=work/'test-bin'
    private=work/'private'
    private.mkdir(mode=0o700)
    env={key:env[key] for key in ('OPENSSL_CONF','RUST_TEST_THREADS','PORT','RAYON_NUM_THREADS','LC_ALL')}
    for key in ('HOME','DATA_DIR','TMPDIR','XDG_CACHE_HOME'):
        folder=private/key
        folder.mkdir(mode=0o700)
        if folder.resolve()!=folder or folder.stat().st_uid!=os.getuid() or stat.S_IMODE(folder.stat().st_mode)!=0o700:
            sys.exit('unsafe test directory')
        env[key]=str(folder)
    env.update(TMP=env['TMPDIR'],TEMP=env['TMPDIR'],SQLITE_TMPDIR=env['TMPDIR'])
    session_pending=False
    directory=os.open(binary.parent,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
    dir_mode,file_mode=0o700,0o600
    reader=None

    def verify_directory():
        current=os.fstat(directory)
        if (current.st_uid!=os.getuid() or current.st_mode!=stat.S_IFDIR|dir_mode
                or binary.parent.resolve()!=binary.parent or not os.path.samestat(current,binary.parent.lstat())):
            sys.exit('unsafe direct test directory')

    def verify_copy():
        verify_directory()
        current=os.fstat(reader)
        entry=os.stat(binary.name,dir_fd=directory,follow_symlinks=False)
        if (current.st_uid!=os.getuid() or current.st_mode!=stat.S_IFREG|file_mode
                or current.st_nlink!=1 or not os.path.samestat(created,current)
                or not os.path.samestat(current,entry)):
            sys.exit('unsafe direct test copy')

    try:
        verify_directory()
        with os.fdopen(os.open(source,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK),'rb') as inp:
            info=os.fstat(inp.fileno())
            if (not stat.S_ISREG(info.st_mode) or info.st_uid!=os.getuid() or info.st_mode&0o6022
                    or not info.st_mode&stat.S_IXUSR or info.st_size<16 or source.resolve()!=source
                    or not os.path.samestat(info,source.lstat())):
                sys.exit('unsafe test executable')
            if disk()+(info.st_size+1023)//1024+4096>DISK_KIB:
                sys.exit('insufficient test space')
            # Only a native arm64 Mach-O executable, never an interpreter script.
            header=inp.read(16)
            if header[:8]!=bytes.fromhex('cffaedfe0c000001') or header[12:]!=bytes.fromhex('02000000'):
                sys.exit('invalid test executable format')
            inp.seek(0)
            remaining=info.st_size
            with os.fdopen(os.open(binary.name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600,dir_fd=directory),'wb') as out:
                created=os.fstat(out.fileno())
                reader=os.open(binary.name,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=directory)
                verify_copy()
                while remaining:
                    block=inp.read(min(65536,remaining))
                    if not block or time.monotonic()>=DEADLINE:
                        sys.exit('test binary copy interrupted')
                    out.write(block)
                    remaining-=len(block)
            if inp.read(1):
                sys.exit('test binary changed')
        verify_copy()
        os.fchmod(reader,0o500)
        file_mode=0o500
        os.fchmod(directory,0o500)
        dir_mode=0o500
        verify_copy()
        digest=hashlib.sha256()
        with os.fdopen(os.dup(reader),'rb') as inp:
            for block in iter(lambda:inp.read(65536),b''):
                digest.update(block)
        if digest.hexdigest()!=expected or binary.resolve()!=binary or disk()>DISK_KIB or time.monotonic()>=DEADLINE:
            sys.exit('test binary verification or budget failed')
        print('direct test',source.name,'SHA256',expected,'self-exec',allow_child,flush=True)
        profile=f'''(version 1)
    (deny default)
    (import "dyld-support.sb")
    (allow sysctl-read file-read-metadata)
    (allow signal (target self))
    (allow file-read* file-map-executable (subpath "/System/Volumes/Preboot/Cryptexes/OS/System/Library") (subpath "/usr/lib") (subpath "/System/Library") (subpath "/System/Volumes/Preboot/Cryptexes/OS/usr/lib") (subpath "/private/var/db/dyld"))
    (allow file-read* process-exec* file-map-executable (literal "{binary}"))
    (allow file-read* (literal "{ssl_config}" "/dev/random" "/dev/urandom"))
    (allow file-read* file-write* (subpath "{private}") (literal "/dev/null"))
    (deny file-read* (with errno ENOENT) (literal "/private/etc/ssl/openssl.cnf"))
    (deny network* mach-lookup)
    '''
        if allow_child:
            profile+='(allow process-fork)\n'
        behavioral=library or self_probe or B not in source.parents and match[1] in ('registry_contract','chat_contract','provider_contract')
        if behavioral:
            import errno
            if allow_child!=self_probe or not Path('/usr/bin/true').is_file() or not os.access('/usr/bin/true',os.X_OK):
                sys.exit('invalid negative control')
        def direct_isolate():
            isolate()
            pid=os.getpid()
            def check(label,op,want,path=None):
                args=() if path is None else (os.fsencode(path),)
                c.set_errno(0)
                actual=lib.sandbox_check(pid,op,int(path is not None),*args)
                if actual!=want:
                    code=c.get_errno()
                    detail=f' errno={code} ({os.strerror(code)})' if actual==-1 else ''
                    os.write(2,f'control {label} {op.decode()} expected={want} actual={actual}{detail} exit=125\n'.encode())
                    os._exit(125)
            for op in (b'network-inbound',b'network-outbound',b'mach-lookup'):
                check('global',op,1)
            check('global',b'process-fork',int(not allow_child))
            for label,path,read,write,execute in (('binary',binary,0,1,0),('private',private,0,0,1),
                    ('data',B/'data',1,1,1),('tmp',B/'tmp',1,1,1),('cargo',R/'bin/cargo',1,1,1),('shell','/bin/sh',1,1,1)):
                for op,want in ((b'file-read-data',read),(b'file-write-data',write),(b'process-exec',execute)):
                    if not behavioral or op!=b'process-exec':
                        check(label,op,want,path)
            if behavioral:
                # A forked control must inherit the denials and hard limits before any suite runs.
                if self_probe:
                    limits_before=[(key,resource.getrlimit(key)) for key in (
                        resource.RLIMIT_CPU,resource.RLIMIT_CORE,resource.RLIMIT_NOFILE,resource.RLIMIT_FSIZE)]
                    child=os.fork()
                    if child:
                        until=min(DEADLINE,time.monotonic()+2)
                        while time.monotonic()<until:
                            done,status=os.waitpid(child,os.WNOHANG)
                            if done:
                                if status!=73<<8:
                                    os._exit(125)
                                return
                            time.sleep(0.01)
                        os.kill(child,signal.SIGKILL)
                        os.waitpid(child,0)
                        os._exit(125)
                    leader=pid
                    pid=os.getpid()
                    if os.getsid(0)!=leader or any(resource.getrlimit(k)!=v for k,v in limits_before):
                        os._exit(125)
                    for op in (b'network-inbound',b'network-outbound',b'mach-lookup'):
                        check('child',op,1)
                    check('child',b'file-write-data',1,binary)
                    check('child',b'file-read-data',1,B/'data')
                try:
                    os.execve('/usr/bin/true',['true'],env)
                except OSError as exc:
                    if exc.errno!=errno.EPERM:
                        os.write(2,f'outside exec errno={exc.errno}\n'.encode())
                        os._exit(125)
                    if self_probe:
                        os._exit(73)
            elif control_only:
                os.write(2,b'direct controls passed\n')
                os._exit(0)
        work=probe_dir=private
        if behavioral:
            excluded=['--skip','local_chat_json_then_sse'] if self_probe and match[1]=='local_chat' else []
            filtered=int(bool(excluded))
            listed=run([str(binary),'--list',*excluded],preload=direct_isolate)
            if control_only:
                sys.exit(0)
        if library:
            filtered=listed-len(exact)
            listed=len(exact)
            excluded=['--exact',*exact]
        run([str(binary),'--test-threads=1',*(excluded if behavioral else [])],110,preload=direct_isolate)
        sys.exit(0)
    finally:
        try:
            if reader is not None and not session_pending:
                verify_copy()
                os.fchmod(directory,0o700)
                dir_mode=0o700
                try:
                    verify_copy()
                    os.unlink(binary.name,dir_fd=directory)
                finally:
                    os.fchmod(directory,0o500)
        finally:
            if reader is not None:
                os.close(reader)
            os.close(directory)

def verify_archive(key):
    folder=B/key
    dest=folder/'router9'
    directory=folder.lstat()
    if (not stat.S_ISDIR(directory.st_mode) or directory.st_uid!=os.getuid()
            or stat.S_IMODE(directory.st_mode)!=0o500 or dest.resolve(strict=True)!=dest):
        sys.exit('unsafe archive directory')
    with os.fdopen(os.open(dest,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK),'rb') as inp:
        info=os.fstat(inp.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_uid!=os.getuid() or info.st_nlink!=1
                or stat.S_IMODE(info.st_mode)!=0o500):
            sys.exit('unsafe archive executable')
        header=inp.read(32)
        if (len(header)!=32 or header[:8]!=bytes.fromhex('cffaedfe0c000001')
                or header[12:16]!=bytes.fromhex('02000000') or not int.from_bytes(header[16:20],'little')
                or not 0<int.from_bytes(header[20:24],'little')<=info.st_size-32):
            sys.exit('expected native ARM64 Mach-O executable')
        h=hashlib.sha256(header)
        for block in iter(lambda:inp.read(65536),b''):
            h.update(block)
        if (h.hexdigest()!=key or not os.path.samestat(info,dest.lstat())
                or not os.path.samestat(directory,folder.lstat()) or dest.resolve(strict=True)!=dest):
            sys.exit('archive changed')
    return dest


def record_build(pid,reader):
    import re
    _,status=os.waitpid(pid,0)
    code=os.waitstatus_to_exitcode(status)
    with os.fdopen(reader,'rb') as stream:
        report=stream.read(256)
    if split_suite:
        group='chat_contract' if chat_target else 'replay'
        match=re.fullmatch(rb'(?:([0-9a-f]{64})\n(?:([0-9a-f]{64})\n(?:([0-9]{1,6}) ([0-9]{1,6})\n)?)?)?',report)
        source,binary,passed,failed=match.groups() if match else (None,)*4
        phase='test' if binary else 'build'
        counts=f'passed={int(passed)} failed={int(failed)}' if passed else (
            'passed=unknown failed=unknown' if binary else 'passed=0 failed=0')
        snapshot=source.decode() if source else 'unknown'
        key=binary.decode() if binary else 'unknown'
        append_build_log([f'group={group} snapshot_SHA256={snapshot} binary_SHA256={key} phase={phase} {counts} exit={code}'])
        sys.exit(code if code>=0 else 128-code)
    match=re.fullmatch(rb'(-?[0-9]+) ([0-9a-f]{64})\n([0-9a-f]{64})?',report)
    stamp=lambda: time.strftime('%Y-%m-%dT%H:%M:%SZ',time.gmtime())
    lines=[f'{stamp()} 10 cargo build --locked --offline for 09']
    if match:
        lines.extend(['snapshot SHA256 '+match[2].decode(),f'cargo build {int(match[1])} --bin router9 --locked --offline'])
    lines.append(f'launcher exit={code}')
    if code==0:
        if not match or int(match[1])!=0 or not match[3]:
            sys.exit('missing split build result')
        key=match[3].decode()
        dest=verify_archive(key)
        if disk()>DISK_KIB or time.monotonic()>DEADLINE or re.search(r'\s',str(dest)):
            sys.exit('invalid final build conditions')
        proof=f'09 ARM64 SHA256={key} path={dest}'
        lines.extend([proof+' mode=0500 dir=0500 independent verified',f'{stamp()} {proof} independent 0500 verified'])
    append_build_log(lines)
    sys.exit(code if code>=0 else 128-code)


def append_build_log(lines):
    log=ROOT/'progress/build.log'
    def validate_log(info):
        if (not stat.S_ISREG(info.st_mode) or info.st_uid!=os.getuid() or info.st_nlink!=1
                or info.st_mode&0o022 or log.resolve(strict=True)!=log or not os.path.samestat(info,log.lstat())):
            sys.exit('unsafe build log')
    validate_log(log.lstat())
    data=('\n'+'\n'.join(lines)+'\n').encode()
    with os.fdopen(os.open(log,os.O_WRONLY|os.O_APPEND|os.O_NOFOLLOW|os.O_NONBLOCK),'ab',buffering=0) as out:
        fcntl.flock(out,fcntl.LOCK_EX|fcntl.LOCK_NB)
        validate_log(os.fstat(out.fileno()))
        if out.write(data)!=len(data):
            sys.exit('incomplete build log')


if split_codegen or split_suite:
    # Only the supervisor records the launcher status, never Cargo output.
    reader,writer=os.pipe()
    sys.stdout.flush()
    pid=os.fork()
    if pid:
        os.close(writer)
        record_build(pid,reader)
    os.close(reader)

run(['/usr/bin/true','probe'])
run(['/bin/sh','-c','kill -STOP $$; : > local-probe && /usr/bin/env'],probe=True)
if sys.argv[1:]==['--policy-probe']:
    sys.exit(0)
cargo=str(R/'bin/cargo')
# Keep rustc's working directory inside the sandbox without granting root listing.
manifest=['--manifest-path',str(work/'Cargo.toml')]
if groups:
    def digest(base, copy=False):
        h=hashlib.sha256()
        files=[]
        for name in ('Cargo.toml','Cargo.lock','src','tests','open-sse','web','cli'):
            path=base/name
            if path.is_symlink() or not path.exists():
                sys.exit('invalid source')
            files.extend(path.rglob('*') if path.is_dir() else [path])
        for f in sorted(files,key=lambda f:f.relative_to(base).as_posix()):
            if f.is_symlink():
                sys.exit('source link')
            if f.is_dir():
                continue
            if not f.is_file() or f.resolve()!=f:
                sys.exit('invalid source file')
            rel=f.relative_to(base)
            data=f.read_bytes()
            h.update(os.fsencode(rel)+b'\0'+hashlib.sha256(data).digest())
            if copy:
                dest=work/rel
                dest.parent.mkdir(parents=True,exist_ok=True)
                with dest.open('xb') as out:
                    out.write(data)
                dest.chmod(0o400)
        return h.hexdigest()

    if snapshot_build and disk()+BUILD_RESERVE_KIB>DISK_KIB:
        sys.exit('insufficient build space before snapshot')
    source=digest(ROOT)
    if split_suite:
        os.write(writer,(source+'\n').encode())
    if source!=digest(ROOT,True) or source!=digest(work) or source!=digest(ROOT):
        sys.exit('source changed during snapshot')
    for folder in [*work.rglob('*'),work]:
        if folder.is_dir():
            folder.chmod(0o500)
    print('snapshot SHA256',source,work,flush=True)
    if disk()+32768>DISK_KIB:
        sys.exit('insufficient check space')
    # Separate Cargo processes release scheduler memory while sharing target artifacts.
    test_targets = (test_groups['usage_parity'], test_groups['parity_contract']) if split_check else (test_groups['chat_contract'] if chat_target else ['--tests'],)
    for options in (['--lib'], ['--bin','router9'], *test_targets):
        if disk()+32768>DISK_KIB:
            sys.exit('insufficient check space')
        print('check',*options,flush=True)
        run([cargo,'check',*options,'--locked','--offline',*manifest],110)
        if source!=digest(work):
            sys.exit('snapshot changed during check')
    if snapshot_check:
        print('live source after',digest(ROOT))
        sys.exit(0)
    if snapshot_build:
        if split_codegen:
            reclaim_chat_metadata()
        if disk()+BUILD_RESERVE_KIB>DISK_KIB:
            sys.exit('insufficient build space')
        print('standalone build --bin router9 (not cargo test)',flush=True)
        # Split only the local crate into smaller LLVM modules, keeping dependency caches.
        config=['--config','profile.dev.package.router9.codegen-units=256'] if split_codegen else []
        print('build overrides',config,flush=True)
        run([cargo,'build','--bin','router9','--locked','--offline',*config,*manifest],110)
        if source!=digest(work):
            sys.exit('snapshot changed during build')
        binary=B/'target/debug/router9'
        if binary.resolve()!=binary or not binary.is_file():
            sys.exit('invalid binary')
        def sha(path):
            h=hashlib.sha256()
            with path.open('rb') as inp:
                for block in iter(lambda:inp.read(65536),b''):
                    h.update(block)
            return h.hexdigest()
        key=sha(binary)
        print('binary SHA256',key,flush=True)
        dest=B/key/'router9'
        if split_codegen and dest.parent.exists():
            verify_archive(key)
        elif not dest.exists():
            if disk()+binary.stat().st_size//1024+4096>DISK_KIB:
                sys.exit('insufficient binary archive space')
            dest.parent.mkdir(mode=0o700)
            with binary.open('rb') as inp,dest.open('xb') as out:
                shutil.copyfileobj(inp,out)
            dest.chmod(0o500)
            if split_codegen:
                dest.parent.chmod(0o500)
        if dest.resolve()!=dest or sha(dest)!=key:
            sys.exit('archive mismatch')
        live=digest(ROOT)
        print('verified binary',dest,'disk KiB',disk(),'live source after',live,flush=True)
        if split_codegen:
            if live!=source or source!=digest(work):
                sys.exit('source changed before archive verification')
            os.write(writer,key.encode())
            os.close(writer)
        sys.exit(0)
    if chat_target:
        reclaim_chat_metadata()
    status=0
    for label,options in test_groups.items():
        # Reserve archive, object files, and two linked outputs before codegen.
        if disk()+BUILD_RESERVE_KIB>DISK_KIB:
            sys.exit('insufficient test space')
        print('group',label,test_config[-1],flush=True)
        private=Path(tempfile.mkdtemp(dir=B/'run'))
        for key in ('HOME','DATA_DIR','TMPDIR','XDG_CACHE_HOME'):
            (private/key).mkdir(mode=0o700)
            env[key]=str(private/key)
        if split_suite:
            binary=run(suite_build_args(),110)
            expected=suite_digest(binary)
            print(label,'binary',binary.name,'SHA256',expected,flush=True)
            if source!=digest(work) or source!=digest(ROOT) or suite_digest(binary)!=expected:
                sys.exit('suite inputs changed')
            profile+=f'(deny file-write* (subpath "{B}/target"))\n'
            phase_start=finish_suite_phase('build')
            DEADLINE=phase_start+TEST_SECONDS
            os.write(writer,(expected+'\n').encode())
            filters=[] if chat_target else [REPLAY_PREFIX]
            code=run([str(binary),*filters,'--test-threads=1'],110)
            if suite_digest(binary)!=expected or source!=digest(ROOT):
                sys.exit('suite binary or source changed')
        else:
            code=run([cargo,'test',*test_config,'--locked','--offline',*manifest,*options],110)
        if source!=digest(work):
            sys.exit('snapshot changed')
        print('verified',label,'exit',code,flush=True)
        status=status or code
    live=digest(ROOT)
    print('live source after',live)
    if split_suite:
        if live!=source:
            sys.exit('suite source changed')
        finish_suite_phase('test')
    sys.exit(status)
for name in ('src','tests','open-sse','web','cli'):
    (work/name).symlink_to(ROOT/name,target_is_directory=True)
if (ROOT/'Cargo.lock').exists():
    for name in ('Cargo.toml','Cargo.lock'):
        source=ROOT/name
        if not stat.S_ISREG(source.lstat().st_mode):
            sys.exit('invalid manifest or lock')
        shutil.copyfile(source,work/name)
elif sys.argv[1:] in (['--build-only'],['--test-only']) or '--contract' in sys.argv:
    sys.exit('missing Cargo.lock')
else:
    shutil.copyfile(ROOT/'Cargo.toml',work/'Cargo.toml')
    run([cargo,'generate-lockfile','--offline'],20)
    lockpath=work/'Cargo.lock'
    if not stat.S_ISREG(lockpath.lstat().st_mode) or lockpath.stat().st_size>1048576:
        sys.exit('invalid lock')
    with (ROOT/'Cargo.lock').open('xb') as dest:
        dest.write(lockpath.read_bytes())
if sys.argv[1:]==['--build-only']:
    run([cargo,'build','--locked','--offline',*manifest],110)
    sys.exit(0)
if sys.argv[1:2]==['--contract']:
    if len(sys.argv)!=3 or sys.argv[2] not in ('parity_contract','usage_parity'):
        sys.exit('invalid contract')
    run([cargo,'test',*test_config,'--locked','--offline','--test',sys.argv[2],*manifest],110)
if sys.argv[1:]==['--test-only']:
    run([cargo,'test',*test_config,'--locked','--offline','--no-fail-fast',*manifest],110)
run([cargo,'check','--locked','--offline',*manifest],110)
if sys.argv[1:] != ['--check-only']:
    run([cargo,'test',*test_config,'--locked','--offline',*manifest],110)
