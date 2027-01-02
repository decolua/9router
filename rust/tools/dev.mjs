import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { parseEnv } from 'node:util';
import { readFileSync, mkdirSync, realpathSync, watch, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { build } from '../web/node_modules/vite/dist/node/index.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const host = '127.0.0.1', port = 20139;
const api = `http://${host}:${port}`;
const work = join(root, '.runtime/dev');
if (!existsSync(work)) mkdirSync(work, { recursive: true, mode: 0o700 });
const runtime = realpathSync(work);
for (const sub of ['home', 'data', 'tmp']) mkdirSync(join(runtime, sub), { recursive: true, mode: 0o700 });
const target = join(root, 'target');
const bin = join(target, 'debug', process.platform === 'win32' ? 'router9.exe' : 'router9');
const web = join(root, 'web');
const providerKeys = [
  'AZURE_ENDPOINT', 'AZURE_DEPLOYMENT',
  'AZURE_API_VERSION', 'AZURE_ORGANIZATION', 'ONBOARD_MAX_ATTEMPTS', 'ONBOARD_TIMEOUT_MS',
  'ONBOARD_RETRY_DELAY_MS', 'ANTIGRAVITY_STREAM_READINESS_TIMEOUT_MS', 'EAGER_PROJECT_ID_REFRESH',
  'CURSOR_EMPTY_TURN_MAX_RETRIES', 'CURSOR_EMPTY_TURN_RETRY_DELAY_MS', 'CURSOR_TAIL_ONLY_THRESHOLD',
  'GEMINI_NATIVE_TTS_FETCH_TIMEOUT_MS', 'VIDEO_FETCH_TIMEOUT_MS', 'EMPTY_PEEK_DEADLINE_MS',
  'RESPONSES_JSON_IDLE_TIMEOUT_MS', 'STREAM_FIRST_CHUNK_TIMEOUT_MS', 'FETCH_CONNECT_TIMEOUT_MS',
  'MINIMAX_CODE_RESPONSE_HEADERS_TIMEOUT_MS', 'QODER_CONTEXT_TIER', 'QODER_MODEL_QUEUE_MAX_WAIT_MS',
  'KIRO_TOOL_CALL_REPAIR_BUFFER_MAX_BYTES', 'KIRO_TOOL_CALL_REPAIR_STALL_TIMEOUT_MS',
  'KIRO_TOOL_CALL_REPAIR_TIMEOUT_MS', 'KIRO_TOOL_CALL_REPAIR_TTFT_TIMEOUT_MS',
  'BG_REFRESH_DELAY_MS', 'BG_REFRESH_GOOGLE_DELAY_MS', 'MODEL_CATALOG_SYNC',
  'DISABLE_BACKGROUND_TOKEN_REFRESH', 'TUNNEL_TRANSPORT_PROTOCOL', 'CLOUDFLARED_PROTOCOL',
  'ENABLE_REQUEST_LOGS', 'OBSERVABILITY_ENABLED', 'OBSERVABILITY_BATCH_SIZE',
  'OBSERVABILITY_FLUSH_INTERVAL_MS', 'OBSERVABILITY_MAX_JSON_SIZE', 'OBSERVABILITY_MAX_RECORDS',
  'ENABLE_TRANSLATOR', 'API_TIMEOUT_MS', 'OFFLINE', 'NO_COLOR',
];
// Network routing and local integrations must be explicitly configured for this dev instance.
const localKeys = [
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'ROUTER9_RELAY_TARGETS', 'ROUTER9_RELAY_KEYS', 'ROUTER9_REFRESH_RELAY_TARGETS',
  'ROUTER9_PROXY_TEST_URLS', 'ROUTER_AUDIO_RELAY_URL', 'HEADROOM_URL', 'SEARXNG_URL',
  'ROUTER9_OIDC_CALLBACK_ORIGINS', 'ROUTER9_OIDC_PROXY_ORIGINS', 'SAML_IDP_ENTITY_ID',
  'MINIMAX_DESKTOP_DATA_DIR', 'ROUTER9_IMPORT_DIR', 'ROUTER9_AWS_PROFILES',
];
function backendEnv() {
  const path = join(root, '.env.local');
  const local = existsSync(path) ? parseEnv(readFileSync(path, 'utf8')) : {};
  const env = {};
  for (const key of providerKeys) {
    const value = process.env[key] ?? local[key];
    if (value) env[key] = value;
  }
  for (const key of localKeys) {
    if (local[key]) env[key] = local[key];
  }
  // The dev database may contain real accounts; never schedule traffic by default.
  if (local.ROUTER9_DEV_BACKGROUND !== '1') {
    env.RUST_TEST_THREADS = '1';
    env.DISABLE_BACKGROUND_TOKEN_REFRESH = '1';
    env.MODEL_CATALOG_SYNC = 'off';
  }
  return env;
}

const dist = join(target, 'debug', 'web', 'dist');
const revisionPath = 'assets/dev-reload.json';
let revision;
const vite = await build({
  root: web, clearScreen: false, logLevel: 'warn',
  build: { outDir: dist, emptyOutDir: false, watch: {}, minify: false },
  plugins: [{
    name: 'dev-reload',
    transformIndexHtml() {
      revision = String(Date.now());
      return [{ tag: 'script', injectTo: 'body', children: `
        if (!location.pathname.startsWith('/callback')) {
          async function checkRevision() {
            try {
              const res = await fetch('/${revisionPath}', { cache: 'no-store', referrerPolicy: 'no-referrer' });
              if (res.ok && (await res.json()).revision !== '${revision}') return location.reload();
            } catch { /* Rust may be rebuilding. */ }
            setTimeout(checkRevision, 2000);
          }
          setTimeout(checkRevision, 2000);
        }` }];
    },
    async writeBundle() {
      if (!revision) throw new Error('Missing dev revision');
      const { writeFile, rename } = await import('node:fs/promises');
      const path = join(dist, revisionPath);
      await writeFile(path + '.tmp', JSON.stringify({ revision }));
      await rename(path + '.tmp', path);
    },
  }],
});
let server, compiler, timer, busy = false, dirty = false, closing = false;
const watchers = [];
async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, 'close');
  child.kill('SIGTERM');
  await closed;
}
async function shutdown(code = 0) {
  if (closing) return;
  closing = true;
  clearTimeout(timer);
  for (const watcher of watchers) watcher.close();
  await Promise.allSettled([stop(compiler), stop(server), vite.close()]);
  process.exitCode = code;
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => shutdown());
async function rebuild() {
  dirty = true;
  if (busy || closing) return;
  busy = true;
  try {
    while (dirty && !closing) {
      dirty = false;
      compiler = spawn('cargo', ['build', '--locked', '--bin', 'router9', '--target-dir', target, '-j', '2', '--message-format', 'short'], {
        cwd: root, stdio: 'inherit', env: { ...process.env, CARGO_PROFILE_DEV_DEBUG: '0', CARGO_INCREMENTAL: '1' },
      });
      const [code] = await once(compiler, 'close');
      compiler = undefined;
      if (code !== 0) { console.error('Build failed; waiting for edits.'); continue; }
      if (dirty || closing) continue;
      const backend = backendEnv();
      await stop(server);
      if (closing) return;
      const child = spawn(bin, ['--host', host, '--port', String(port), '--no-browser', '--skip-update', '--log'], {
        stdio: ['ignore', 'inherit', 'inherit'], cwd: runtime,
        env: { ...backend, PATH: process.env.PATH, HOME: join(runtime,'home'), TMPDIR: join(runtime,'tmp'),
          DATA_DIR: join(runtime,'data'), container: 'docker', NEXT_PUBLIC_BASE_URL: api,
        },
      });
      server = child;
      child.once('error', console.error);
      child.once('exit', () => { if (server === child) server = undefined; });
      for (let i = 0; i < 120 && server === child && !closing; i++) {
        await delay(250);
        try {
          const res = await fetch(`${api}/api/health`, { signal: AbortSignal.timeout(1000) });
          if (res.ok && (await res.json()).ok && server === child) {
            console.log(`Ready: ${api}/dashboard | API: ${api}/v1`);
            break;
          }
        } catch { /* Startup can still be opening SQLite. */ }
      }
      if (!server && !closing) { console.error('Backend stopped. Check port and startup errors.'); await shutdown(1); }
    }
  } catch (error) { console.error(error); await shutdown(1); }
  finally { busy = false; }
}
function schedule() {
  clearTimeout(timer);
  timer = setTimeout(rebuild, 350);
}
vite.on('event', event => {
  if (event.code === 'ERROR') console.error(event.error);
  if (event.code === 'BUNDLE_END') console.log(`Dashboard rebuilt in ${event.duration}ms`);
});
for (const dir of ['src', 'open-sse', 'cli', 'web/src/public-providers']) {
  watchers.push(watch(resolve(root, dir), { recursive: true }, (_, file) => {
    if (!file || (!file.includes('node_modules') && /\.(rs|json|toml|lock|sql)$/.test(file))) schedule();
  }));
}
watchers.push(watch(root, (_, file) => { if (['Cargo.toml', 'Cargo.lock', '.env.local'].includes(file)) schedule(); }));
await rebuild();
