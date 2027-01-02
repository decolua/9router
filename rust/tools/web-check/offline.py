import shutil, time, ctypes as c, os, resource, subprocess, signal, sys, stat, fcntl
from pathlib import Path
from html.parser import HTMLParser

ROOT = Path(__file__).resolve().parents[2]
import json, base64, hashlib, tarfile, re, io
B=ROOT/'.sandbox/web-build'
CACHE=ROOT/'.sandbox/web-deps/fresh-lnkb_4tn/cache/_cacache/content-v2/sha512'
if os.uname().machine!='arm64':
    os.execv('/usr/bin/arch',['arch','-arm64','/usr/bin/python3','-I',str(Path(__file__).resolve()),*sys.argv[1:]])
os.umask(0o077)
candidate=sys.argv[1:]==['--build','--web-candidate']
if not candidate and sys.argv[1:] not in (['--probe'],['--build']):
    sys.exit('specify --probe or --build [--web-candidate]')
if candidate:
    # Reserve stdout for one JSON value after final verification.
    candidate_output=sys.stdout
    sys.stdout=sys.stderr
DIR_FLAGS=os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW
WEB=ROOT/'web'

def directory(path):
    path.relative_to(ROOT)
    current=Path(ROOT.anchor)
    fd=os.open(current,DIR_FLAGS)
    try:
        for part in path.relative_to(current).parts:
            if part=='..': sys.exit('unsafe path')
            current=current/part
            child=os.open(part,DIR_FLAGS,dir_fd=fd)
            os.close(fd)
            fd=child
            if current in (B.parent,B,CACHE.parents[3]):
                info=os.fstat(fd)
                if info.st_uid!=os.getuid() or stat.S_IMODE(info.st_mode)!=0o700:
                    sys.exit('unsafe directory '+str(current))
        return os.dup(fd)
    finally:
        os.close(fd)

os.close(directory(WEB))
os.close(directory(CACHE))
sandbox=directory(B.parent)
try:
    try:
        os.mkdir(B.name,0o700,dir_fd=sandbox)
    except FileExistsError:
        pass
finally:
    os.close(sandbox)
lock=directory(B)
fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
work=B/('tmp'+os.urandom(16).hex())
os.mkdir(work.name,0o700,dir_fd=lock)
work_fd=os.open(work.name,DIR_FLAGS,dir_fd=lock)

def new_file(path,anonymous=False):
    relative=path.relative_to(work)
    if not relative.parts or '..' in relative.parts: sys.exit('unsafe destination')
    parent=os.dup(work_fd)
    try:
        for part in relative.parts[:-1]:
            try:
                os.mkdir(part,0o700,dir_fd=parent)
            except FileExistsError:
                pass
            child=os.open(part,DIR_FLAGS,dir_fd=parent)
            os.close(parent)
            parent=child
        fd=os.open(relative.name,os.O_RDWR|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600,dir_fd=parent)
        try:
            if anonymous: os.unlink(relative.name,dir_fd=parent)
            return os.fdopen(fd,'w+b')
        except BaseException:
            os.close(fd)
            raise
    finally:
        os.close(parent)

print(work,flush=True)
for name in ('home','tmp','tmp/cache','data','app'):
    os.mkdir(name,0o700,dir_fd=work_fd)
app=work/'app'
node=Path(shutil.which('node')).resolve(strict=True)
es=app/'node_modules/@esbuild/darwin-arm64/bin/esbuild'
for p in (node,work):
    if not re.fullmatch(r'[a-zA-Z0-9/._+-]+',str(p)): sys.exit('unsafe path')
ssl_config=work/'openssl.cnf'
new_file(ssl_config).close()
env=dict(HOME=str(work/'home'),TMPDIR=str(work/'tmp'),DATA_DIR=str(work/'data'),XDG_CACHE_HOME=str(work/'tmp/cache'),OPENSSL_CONF=str(ssl_config),PATH='/usr/bin:/bin',LC_ALL='C',RAYON_NUM_THREADS='1',GOMAXPROCS='1',UV_THREADPOOL_SIZE='1',ESBUILD_BINARY_PATH=str(es),npm_config_offline='true',npm_config_ignore_scripts='true')
profile=f'''(version 1)
(deny default)
(import "dyld-support.sb")
(allow process-fork sysctl-read file-read-metadata)
(allow signal (target self))
(allow file-read* file-map-executable (subpath "/System/Volumes/Preboot/Cryptexes/OS/System/Library") (subpath "/usr/lib") (subpath "/System/Library") (subpath "/System/Volumes/Preboot/Cryptexes/OS/usr/lib") (subpath "/private/var/db/dyld") (subpath "{work}") (literal "/dev/null" "/dev/random" "/dev/urandom"))
(allow file-read* process-exec* file-map-executable (literal "{node}" "{es}"))
(allow file-write* (subpath "{work}/tmp") (subpath "{app}/dist") (literal "/dev/null"))
(deny file-read* (with errno ENOENT) (literal "/private/etc/ssl/openssl.cnf"))
(deny network* mach-lookup)
'''

def limits():
    for kind,n in [(resource.RLIMIT_CORE,0),(resource.RLIMIT_FSIZE,268435456),(resource.RLIMIT_CPU,90),(resource.RLIMIT_NOFILE,256)]:
        try:
            hard=resource.getrlimit(kind)[1]
            cap=n if hard==resource.RLIM_INFINITY else min(n,hard)
            resource.setrlimit(kind,(cap,cap))
        except (ValueError,OSError) as exc:
            os.write(2,f'limit {kind}: {exc}'.encode())
            os._exit(125)

lib=c.CDLL('/usr/lib/libsandbox.dylib')
lib.sandbox_check.argtypes=[c.c_int,c.c_char_p,c.c_int]

def isolate():
    limits()
    err=c.c_char_p()
    if lib.sandbox_init(profile.encode(),0,c.byref(err)):
        os.write(2,err.value or b'sandbox failed')
        os._exit(125)

def verify(pid):
    denied=[lib.sandbox_check(pid,op,0) for op in (b'network-inbound',b'network-outbound',b'mach-lookup')]
    for path in (ROOT/'progress/web-deps.txt',ROOT/'web/package.json',CACHE,work/'tmp'):
        for op in (b'file-read-data',b'file-write-data'):
            denied.append(lib.sandbox_check(pid,op,1,os.fsencode(path)))
    print('post-exec network/mach/progress/source/cache/tmp',denied,flush=True)
    if denied!=[1]*9+[0,0]:
        sys.exit('policy mismatch')
    # Query prospective paths without creating anything in the build output.
    for path in (app/'dist',app/'dist/assets/index.js',work/'tmp/cache/entry',app/'dist-other'):
        expected=int(path==app/'dist-other')
        for op in (b'file-write-create',b'file-write-data'):
            if lib.sandbox_check(pid,op,1,os.fsencode(path))!=expected:
                sys.exit('output/cache policy mismatch: '+op.decode()+' '+str(path))
    for path in (app,app/'vite.config.js',app/'src',app/'node_modules',es,ssl_config):
        if lib.sandbox_check(pid,b'file-write-data',1,os.fsencode(path))!=1:
            sys.exit('input write policy mismatch')

# Darwin aliases AS to RSS; sample aggregate resident memory instead.
RAM_KIB=1024*1024
DISK_KIB=1536*1024
MAX_PROCS=16
DEADLINE=time.monotonic()+120

def disk():
    return int(subprocess.check_output(['/usr/bin/du','-sk',B],env=env,timeout=3).split()[0])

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

def run(args,seconds=8,probe=False):
    end=min(DEADLINE,time.monotonic()+seconds)
    known=set()
    checked=False
    peak=0
    next_disk=0
    with new_file(work/os.urandom(16).hex(),anonymous=True) as out, subprocess.Popen(args,cwd=app,env=env,stdin=subprocess.PIPE if probe=="es" else subprocess.DEVNULL,stdout=out,stderr=subprocess.STDOUT,start_new_session=True,preexec_fn=isolate) as proc:
        try:
            while proc.poll() is None:
                rss,state=tree(proc.pid,known)
                peak=max(peak,rss)
                if rss>RAM_KIB or len(known)>MAX_PROCS or time.monotonic()>end or os.fstat(out.fileno()).st_size>OUTPUT_LIMIT:
                    sys.exit('resource limit')
                if time.monotonic()>=next_disk:
                    if disk()>DISK_KIB:
                        sys.exit('disk limit')
                    next_disk=time.monotonic()+0.5
                if probe=='es' and not checked and not state.startswith(b'T') and os.fstat(out.fileno()).st_size>=5:
                    os.kill(proc.pid,signal.SIGSTOP)
                if probe and state.startswith(b'T') and not checked:
                    verify(proc.pid)
                    checked=True
                    os.kill(proc.pid,signal.SIGCONT)
                    if probe=='es': proc.stdin.close()
                time.sleep(0.08)
        finally:
            try:
                os.killpg(proc.pid,signal.SIGKILL)
            except ProcessLookupError:
                pass
            for pid in known-{proc.pid}:
                try:
                    if os.getpgid(pid)!=proc.pid and os.getsid(pid)==proc.pid:
                        os.kill(pid,signal.SIGKILL)
                except ProcessLookupError:
                    pass
        # A final burst can land between the last sample and process exit.
        length=os.fstat(out.fileno()).st_size
        if length>OUTPUT_LIMIT: sys.exit('output limit')
        out.seek(0)
        data=out.read(OUTPUT_LIMIT+1)
        if len(data)!=length or os.fstat(out.fileno()).st_size!=length:
            sys.exit('incomplete or changed output')
        print('step',probe or 'build',proc.returncode,'peak KiB',peak,flush=True)
        if proc.returncode or (probe and not checked):
            sys.exit('BLOCKED: subprocess or policy probe failed')
        if disk()>DISK_KIB: sys.exit('disk limit')
        if probe=='es':
            expected=version.encode('ascii')
            if not expected or data!=len(expected).to_bytes(4,'little')+expected:
                sys.exit('invalid esbuild version frame')
            return
        if not data.endswith(b'\n'): sys.exit('incomplete output')
        try:
            text=data.decode('utf-8')
            if probe=='node' and json.loads(text)!=env: sys.exit('environment mismatch')
        except (ValueError,RecursionError):
            sys.exit('invalid subprocess output')
        return text

print('Darwin arm64 one job, 120s wall / 90s CPU per process, 1GiB RSS, 1536MiB disk, 16 processes, 1MiB output per step, no port/network',flush=True)

def read_file(parent,name):
    info=os.stat(name,dir_fd=parent,follow_symlinks=False)
    if not stat.S_ISREG(info.st_mode) or info.st_nlink!=1: sys.exit('unsafe file '+name)
    fd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=parent)
    with os.fdopen(fd,'rb') as stream:
        if not os.path.samestat(info,os.fstat(fd)): sys.exit('input changed')
        return stream.read()

def regular(p):
    parent=directory(p.parent)
    try:
        return read_file(parent,p.name)
    finally:
        os.close(parent)

def snapshot(base,copy=False,dependencies=False):
    hashes={}
    def visit(parent,key):
        if time.monotonic()>DEADLINE: sys.exit('snapshot timeout')
        name=key.name
        if not dependencies and (name.startswith('.') or name=='node_modules'): sys.exit('unsafe input '+str(key))
        info=os.stat(name,dir_fd=parent,follow_symlinks=False)
        if stat.S_ISDIR(info.st_mode):
            child=os.open(name,DIR_FLAGS,dir_fd=parent)
            try:
                if not os.path.samestat(info,os.fstat(child)): sys.exit('input changed')
                for entry in os.listdir(child): visit(child,key/entry)
            finally:
                os.close(child)
            return
        data=read_file(parent,name)
        hashes[key]=hashlib.sha256(data).digest()
        if copy:
            with new_file(app/key) as out: out.write(data)
    root=directory(base)
    try:
        names=('node_modules',) if dependencies else ('package.json','package-lock.json','index.html','vite.config.js','src','public')
        for name in names: visit(root,Path(name))
    finally:
        os.close(root)
    return hashes

source=snapshot(ROOT/'web',True)
if source!=snapshot(app): sys.exit('copy mismatch')
manifest=json.loads(regular(app/'package.json'))
packages=json.loads(regular(app/'package-lock.json'))['packages']
if any(manifest[k]!=packages[''][k] for k in ('dependencies','devDependencies')): sys.exit('lock mismatch')
expected_deps={}
verified=installed=size=0
for key,v in packages.items():
    if not key: continue
    if not re.fullmatch(r'(?:node_modules/(?:@[\w.-]+/)?[\w-][\w.-]*/?)+',key): sys.exit('unsafe key')
    if 'integrity' not in v and key.startswith('node_modules/@tailwindcss/oxide-wasm32-wasi/node_modules/'): continue
    alg,digest=v['integrity'].split('-',1)
    h=base64.b64decode(digest,validate=True).hex()
    if alg!='sha512' or len(h)!=hashlib.sha512().digest_size*2: sys.exit('bad integrity')
    payload=regular(CACHE/h[:2]/h[2:4]/h[4:])
    if hashlib.sha512(payload).hexdigest()!=h: sys.exit('bad cache')
    verified+=1
    if 'darwin' not in v.get('os',['darwin']) or 'arm64' not in v.get('cpu',['arm64']): continue
    installed+=1
    with tarfile.open(fileobj=io.BytesIO(payload),mode='r|gz') as archive:
        for item in archive:
            parts=Path(item.name).parts
            if not parts or parts[0]=='/' or (len(parts)<2 and item.isfile()) or '..' in parts or not (item.isfile() or item.isdir()): sys.exit('unsafe tar member '+repr((key,item.name,item.type)))
            if item.isdir(): continue
            size+=item.size
            if size>768*1024**2 or time.monotonic()>DEADLINE: sys.exit('extraction limit')
            dest=(app/key).joinpath(*parts[1:])
            with new_file(dest) as out:
                digest=hashlib.sha256()
                with archive.extractfile(item) as member:
                    while block:=member.read(65536):
                        digest.update(block)
                        out.write(block)
                if out.tell()!=item.size: sys.exit('incomplete dependency')
                expected_deps[dest.relative_to(app)]=digest.digest()
                if dest==es: os.fchmod(out.fileno(),0o700)
    if json.loads(regular(app/key/'package.json'))['version']!=v['version']: sys.exit('version mismatch')
if verified!=183: sys.exit('cache count')

OUTPUT_LIMIT=1024*1024

def verify_inputs():
    failures=[]
    for label,base,deps,expected in (
        ('dependencies',app,True,expected_deps),
        ('source copy',app,False,source),
        ('web source',WEB,False,source),
    ):
        try:
            if snapshot(base,dependencies=deps)!=expected:
                failures.append(label+' changed')
        except (Exception,SystemExit):
            failures.append(label+' verification failed')
    if failures: sys.exit('; '.join(failures))

print('verified/installed',verified,installed,flush=True)
verify_inputs()
try:
    run([str(node),'-e',"if(process.arch!=='arm64')process.exit(2); process.kill(process.pid,'SIGSTOP');console.log(JSON.stringify(process.env))"],probe='node')
    version=packages['node_modules/esbuild']['version']
    if version!=packages['node_modules/@esbuild/darwin-arm64']['version']: sys.exit('esbuild package mismatch')
    run([str(es),'--service='+version],probe='es')
except BaseException:
    try:
        verify_inputs()
    except SystemExit as failure:
        print('Input check:',failure.code,file=sys.stderr,flush=True)
    raise
verify_inputs()
if sys.argv[1]=='--probe': sys.exit(0)

# Native ESM loading avoids Vite's temporary config inside node_modules.
build_script=r'''
import { build } from 'vite';
import { createHash } from 'node:crypto';
const result = await build({ logLevel: 'warn', configLoader: 'native', cacheDir: process.env.TMPDIR });
const entries = new Set();
const startup = new Set();
const required = new Set();
const fingerprints = new Map();
for (const { output } of [result].flat()) {
    for (const item of output) {
        const name = item.fileName;
        if (item.type !== 'chunk' && item.type !== 'asset') throw new Error('Unknown Vite output type');
        const content = item.type === 'chunk' ? item.code : item.source;
        if (fingerprints.has(name) || !(typeof content === 'string' || content instanceof Uint8Array)) {
            throw new Error('Missing or ambiguous Vite content');
        }
        fingerprints.set(name, [Buffer.byteLength(content), createHash('sha256').update(content).digest('hex')]);
        required.add(name);
    }
    const emitted = new Map(output.map(item => [item.fileName, item.type]));
    if (emitted.size !== output.length) throw new Error('Ambiguous Vite output');
    const chunks = output.filter(item => item.type === 'chunk');
    if (!chunks.some(item => item.isEntry)) throw new Error('Missing Vite entry graph');
    for (const chunk of chunks) {
        const { fileName, imports, dynamicImports, referencedFiles, viteMetadata } = chunk;
        if (!Array.isArray(imports) || !Array.isArray(dynamicImports) || !Array.isArray(referencedFiles)
            || !(viteMetadata?.importedCss instanceof Set) || !(viteMetadata?.importedAssets instanceof Set)) {
            throw new Error('Incomplete Vite dependency metadata');
        }
        required.add(fileName);
        if (chunk.isEntry === true) startup.add(fileName);
        if (chunk.isDynamicEntry) entries.add(fileName);
        for (const name of [...imports, ...dynamicImports]) {
            if (emitted.get(name) !== 'chunk') throw new Error('Unresolved Vite import: '+JSON.stringify(name));
        }
        for (const name of [...referencedFiles, ...viteMetadata.importedCss, ...viteMetadata.importedAssets]) {
            if (!emitted.has(name)) throw new Error('Unresolved Vite resource: '+JSON.stringify(name));
            required.add(name);
        }
    }
}
console.log('vite-graph='+JSON.stringify({ entries: [...entries], startup: [...startup], required: [...required], fingerprints: [...fingerprints] }));
'''

public_asset=re.compile(r'assets/[\w-][\w.-]*|favicon\.svg|manifest\.webmanifest',re.ASCII)

class AssetParser(HTMLParser):
    CDATA_CONTENT_ELEMENTS=('script','style','textarea','title','xmp','iframe','noembed','noframes','noscript')

    def __init__(self):
        super().__init__()
        self.assets=set()
        self.modules=set()
        self.non_entry_contexts=[]
        self.pending=None
        self.plaintext=False

    def handle_endtag(self,tag):
        if self.plaintext: return
        if self.non_entry_contexts and self.non_entry_contexts[-1]==tag:
            self.non_entry_contexts.pop()
        if tag=='script' and self.pending is not None:
            self.modules.add(self.pending)
            self.pending=None

    def handle_startendtag(self,tag,attrs):
        if tag in self.CDATA_CONTENT_ELEMENTS or tag=='template':
            sys.exit('invalid self-closing HTML element: '+tag)
        super().handle_startendtag(tag,attrs)

    def handle_starttag(self,tag,attrs):
        # HTML plaintext consumes the rest of the document, even a literal closing tag.
        if tag=='plaintext': self.plaintext=True
        if self.plaintext: return
        if tag in ('template','svg'): self.non_entry_contexts.append(tag)
        seen=set()
        for name,value in attrs:
            if name not in ('src','href'): continue
            if name in seen: sys.exit('duplicate HTML asset attribute')
            seen.add(name)
            self.assets.add(re.sub('^/','',value or ''))

        if tag=='script' and not self.non_entry_contexts:
            if sum(name=='type' for name,_ in attrs)>1: sys.exit('duplicate script type')
            values=dict(attrs)
            if (values.get('type') or '').lower()=='module' and values.get('src'):
                self.pending=re.sub('^/','',values['src'])

def inventory(dynamic,startup,required,fingerprints):
    files={}
    problems=[]
    references=set()
    modules=set()
    paths=set()
    remaining=OUTPUT_LIMIT
    def report(reason,path):
        nonlocal remaining
        message=reason+': '+json.dumps(path)
        remaining-=len(message)+1
        if remaining<0: sys.exit('inventory output limit')
        problems.append(message)
    def visit(directory,prefix):
        nonlocal remaining
        empty=True
        with os.scandir(directory) as entries:
            for entry in entries:
                empty=False
                if time.monotonic()>DEADLINE: sys.exit('inventory timeout')
                name=entry.name
                if name in ('.','..') or '/' in name or '\\' in name or ':' in name:
                    sys.exit('unsafe output path')
                key=prefix+name
                if candidate:
                    if (not re.fullmatch(r'[\w-][\w.-]*',name,re.ASCII) or name.endswith('.')
                            or re.fullmatch(r'con|prn|aux|nul|com[1-9]|lpt[1-9]',name.split('.')[0],re.I)
                            or key.lower() in paths):
                        sys.exit('invalid or duplicate web path: '+json.dumps(key))
                    paths.add(key.lower())
                info=entry.stat(follow_symlinks=False)
                folder=stat.S_ISDIR(info.st_mode)
                if not folder and (not stat.S_ISREG(info.st_mode) or info.st_nlink!=1):
                    sys.exit('unsafe output entry')
                flags=os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK
                fd=os.open(name,flags|(os.O_DIRECTORY if folder else 0),dir_fd=directory)
                try:
                    current=os.fstat(fd)
                    if not os.path.samestat(info,current): sys.exit('output changed')
                    if folder:
                        visit(fd,key+'/')
                        continue
                    digest=hashlib.sha256()
                    size=0
                    html=bytearray() if key=='index.html' else None
                    while block:=os.read(fd,65536):
                        size+=len(block)
                        if size>info.st_size or time.monotonic()>DEADLINE: sys.exit('inventory limit')
                        digest.update(block)
                        if html is not None and size<=OUTPUT_LIMIT: html.extend(block)
                    if size!=info.st_size or os.fstat(fd).st_ctime_ns!=info.st_ctime_ns:
                        sys.exit('output changed')
                    row=json.dumps(dict(path=key,size=size,sha256=digest.hexdigest(),dynamicEntry=key in dynamic))
                    remaining-=len(row)+1
                    if remaining<0: sys.exit('inventory output limit')
                    files[key]=row
                    if not size: report('empty web file',key)
                    if html is not None:
                        if size>OUTPUT_LIMIT:
                            report('entry too large to verify',key)
                        else:
                            parser=AssetParser()
                            parser.feed(html.decode())
                            parser.close()
                            modules.update(parser.modules)
                            for asset in parser.assets:
                                if not public_asset.fullmatch(asset):
                                    report('invalid HTML asset',asset)
                                else:
                                    references.add(asset)
                finally:
                    os.close(fd)
        if empty: report('empty web directory',prefix or './')
    flags=os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW
    root=os.open(app.name,flags,dir_fd=work_fd)
    try:
        dist=os.open('dist',flags,dir_fd=root)
        try:
            visit(dist,'')
        finally:
            os.close(dist)
    finally:
        os.close(root)
    for key in sorted(files): print(files[key])
    # Vite copies public files verbatim outside its chunk graph.
    public={path.relative_to('public').as_posix():digest.hex()
            for path,digest in source.items() if path.parts[0]=='public'}
    for key in ('backgrounds/wallpaper.svg','backgrounds/wallpaper-dark.svg',
                'favicon.ico','favicon.svg','manifest.webmanifest'):
        if key not in public: report('missing required public source',key)
    for key,expected in public.items():
        if key not in files: report('missing public output',key)
        elif json.loads(files[key])['sha256']!=expected: report('changed public output',key)
    if candidate and public.keys() & required: sys.exit('overlapping public and Vite paths')
    if 'index.html' not in files: problems.append('missing index.html')
    for key in sorted(required-files.keys()): report('missing Vite graph output',key)
    for key,row in files.items():
        if key in fingerprints:
            actual=json.loads(row)
            if [actual['size'],actual['sha256']]!=fingerprints[key]: report('changed Vite output',key)
        elif key not in public or key in required or key=='index.html':
            report('missing Vite content evidence',key)
    if not any(re.fullmatch(r'assets/[\w.-]+\.js',key,re.ASCII) for key in files):
        problems.append('missing assets/*.js')
    if not any(key.endswith('.js') for key in modules & references & startup & files.keys()):
        problems.append('missing Vite module entry script in index.html')
    for key in sorted(references-files.keys()): report('missing referenced asset',key)
    if problems: sys.exit('Web distribution ineligible for prepack:\n'+'\n'.join(sorted(problems)))
    return files

try:
    if os.path.lexists(app/'dist'): sys.exit('unclean output')
    text=run([str(node),'--max-old-space-size=640','--v8-pool-size=1','--input-type=module','-e',build_script],110)
    if source!=snapshot(WEB): sys.exit('stale copy')
    reports=[line.partition('=')[2] for line in text.split('\n') if line.startswith('vite-graph=')]
    if len(reports)!=1: sys.exit('missing or ambiguous Vite graph')
    try:
        graph=json.loads(reports[0])
    except (ValueError,RecursionError):
        sys.exit('invalid or truncated Vite graph')
    if not isinstance(graph,dict): sys.exit('invalid Vite graph')
    for field in ('entries','startup','required'):
        names=graph.get(field)
        if not isinstance(names,list) or not all(isinstance(key,str) and key for key in names):
            sys.exit('invalid Vite graph '+field)
    required=set(graph['required'])
    entries=set(graph['entries'])
    startup=set(graph['startup'])
    if not startup or not startup<=required or len(startup)!=len(graph['startup']):
        sys.exit('missing or inconsistent Vite startup evidence')
    if not entries or not entries<=required: sys.exit('missing or inconsistent dynamic entry evidence')
    records=graph.get('fingerprints')
    if not isinstance(records,list): sys.exit('missing Vite fingerprints')
    fingerprints={}
    for record in records:
        if not isinstance(record,list) or len(record)!=2: sys.exit('invalid Vite fingerprint record')
        name,values=record
        if not isinstance(name,str) or name not in required or name in fingerprints:
            sys.exit('unknown or duplicate Vite fingerprint')
        if (not isinstance(values,list) or len(values)!=2 or type(values[0]) is not int or values[0]<=0
                or not isinstance(values[1],str) or not re.fullmatch('[0-9a-f]{64}',values[1])):
            sys.exit('invalid Vite fingerprint')
        fingerprints[name]=values
    if required!=fingerprints.keys() or 'index.html' not in fingerprints:
        sys.exit('incomplete Vite output fingerprints')
    if candidate and (len(required)!=len(graph['required']) or len(entries)!=len(graph['entries'])):
        sys.exit('duplicate Vite graph path')
    files=inventory(entries,startup,required,fingerprints)
except BaseException:
    try:
        verify_inputs()
    except SystemExit as failure:
        print('Input check:',failure.code,file=sys.stderr,flush=True)
    raise
verify_inputs()
print(app/'dist',flush=True)
if candidate:
    release=manifest.get('version')
    launcher=json.loads(regular(ROOT/'cli/package.json'))
    versions=re.findall(r'^pub const CLI_VERSION: &str = "([^"]+)";',regular(ROOT/'cli/mod.rs').decode(),re.M)
    if (not isinstance(release,str) or not release or versions!=[release]
            or launcher.get('name')!='9router' or launcher.get('version')!=release):
        sys.exit('launcher, CLI and web versions must match')
    hashes={key:json.loads(files[key])['sha256'] for key in sorted(files)}
    print(json.dumps(dict(version=release,files=hashes)),file=candidate_output,flush=True)
