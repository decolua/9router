/**
 * The cache relay inside the real Next server, against the real API, on this machine's own
 * Claude login. Spends a little haiku usage.
 *
 *   node scripts/fork/check-claude-cli-relay-server-live.mjs --live
 *
 * No CLI_CLAUDE_* variable is set, so it runs what a fresh deployment runs. Starts `next dev
 * --webpack` on port 21986 over a throwaway DATA_DIR, adopts the host login as the account,
 * and sends a six-turn tool conversation (a call, its result, a text answer and a new
 * question, repeated) through /v1/chat/completions. It prints each turn's status, time and
 * cache read, and the relay's own log lines. Healthy: every turn 200 in a few seconds, the
 * relay line showing "failure":null and "status":200, and cached_tokens close to the whole
 * prompt from the third turn. The failure this exists to catch is a request that reaches the
 * relay and never gets an answer.
 *
 * Needs the repo's dependencies installed (including @aws-sdk/credential-providers).
 */
import { spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

if (!process.argv.includes("--live")) {
  console.log("This spends haiku usage on the host login. Re-run with --live.");
  process.exit(2);
}

const ROOT = process.env.REPO_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const PORT = 21986;
const PASSWORD = `pw-${crypto.randomBytes(6).toString("hex")}`;
const DATA_DIR = path.join(os.tmpdir(), `9r-server-real-${Date.now()}`);
const env = { ...process.env };
for (const k of Object.keys(env)) if (k.startsWith("CLI_CLAUDE_")) delete env[k];
delete env.JWT_SECRET;

const call = (opts, body) => new Promise((resolve, reject) => {
  const r = http.request({ host: "127.0.0.1", port: PORT, timeout: 240000, ...opts }, (res) => {
    let data = "";
    res.on("data", (c) => { data += c; });
    res.on("end", () => { let json = null; try { json = JSON.parse(data); } catch { /* sse */ } resolve({ status: res.statusCode, headers: res.headers, body: data, json }); });
  });
  r.on("error", reject);
  r.on("timeout", () => r.destroy(new Error("request timeout")));
  if (body) r.write(body);
  r.end();
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

fs.mkdirSync(DATA_DIR, { recursive: true });
let log = "";
const server = spawn(process.execPath, [path.join(ROOT, "node_modules", "next", "dist", "bin", "next"), "dev", "--webpack", "--port", String(PORT)], {
  cwd: ROOT,
  env: { ...env, DATA_DIR, INITIAL_PASSWORD: PASSWORD, PORT: String(PORT), ENABLE_REQUEST_LOGS: "false", NODE_OPTIONS: `--require "${path.join(ROOT, "custom-server.js").replace(/\\/g, "/")}"` },
  stdio: ["ignore", "pipe", "pipe"],
});
server.stdout.on("data", (d) => { log += d; });
server.stderr.on("data", (d) => { log += d; });
const finish = (code) => { try { server.kill(); } catch { /* gone */ } setTimeout(() => { try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch { /* best effort */ } process.exit(code); }, 1500); };
process.on("SIGINT", () => finish(1));

try {
  const t0 = Date.now();
  for (;;) {
    try { const h = await call({ method: "GET", path: "/api/health" }); if (h.status < 500 || (Date.now() - t0 > 20000 && h.status === 500)) { if (h.status === 500) console.log("health 500 body:", h.body.slice(0, 300)); break; } } catch { /* not up */ }
    if (Date.now() - t0 > 300000) throw new Error("server did not start\n" + log.slice(-1500));
    await sleep(2000);
  }
  console.log(`server up after ${Math.round((Date.now() - t0) / 1000)}s`);
  const login = await call({ method: "POST", path: "/api/auth/login", headers: { "content-type": "application/json" } }, JSON.stringify({ password: PASSWORD }));
  const m = /auth_token=([^;]+)/.exec([].concat(login.headers["set-cookie"] || []).join("; "));
  if (!m) throw new Error("login failed: " + login.body.slice(0, 200));
  const hdr = { cookie: `auth_token=${m[1]}`, "content-type": "application/json" };
  const acc = await call({ method: "POST", path: "/api/cli-tools/claude-cli-accounts", headers: hdr }, JSON.stringify({ adoptHost: true, name: "host" }));
  console.log("adopt host login:", acc.status, acc.json?.account?.id ? "ok" : acc.body.slice(0, 200));
  const keyRes = await call({ method: "POST", path: "/api/keys", headers: hdr }, JSON.stringify({ name: "server-real" }));
  const apiKey = keyRes.json?.apiKey?.key || keyRes.json?.key || keyRes.json?.apiKey;
  if (!apiKey) throw new Error("no key: " + keyRes.body.slice(0, 200));

  const nonce = crypto.randomBytes(4).toString("hex");
  const words = ["amber", "birch", "cedar", "delta", "ember", "fjord", "grove", "harbor", "iris", "jade", "kelp", "lumen"];
  let doc = "";
  for (let i = 0; doc.length < 40000; i += 1) doc += `${words[(i * 7 + nonce.charCodeAt(i % 8)) % 12]}-${nonce}-${i} `;
  const WEATHER = { type: "function", function: { name: "get_weather", description: "Current weather for a city", parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } } };
  const messages = [
    { role: "system", content: `Answer briefly. Use the get_weather tool whenever asked about weather. Run ${nonce}.` },
    { role: "user", content: `Reference text, ignore it:\n${doc}\nWhat is the weather in Seoul? Call the get_weather tool.` },
  ];
  let bad = 0;
  for (let i = 0; i < 6; i += 1) {
    const t = Date.now();
    const r = await call({ method: "POST", path: "/v1/chat/completions", headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` } },
      JSON.stringify({ model: "claude-cli/claude-cli-haiku", messages, tools: [WEATHER], stream: false }));
    const ms = Date.now() - t;
    const msg = r.json?.choices?.[0]?.message;
    const u = r.json?.usage || {};
    console.log(`turn ${i + 1}: HTTP ${r.status} ${ms} ms  ${msg?.tool_calls ? "tool call" : "text"}  usage=${JSON.stringify(u).slice(0, 220)}`);
    if (r.status !== 200 || !msg) { bad += 1; console.log("  body:", r.body.slice(0, 300)); break; }
    if (msg.tool_calls?.length) {
      const c = msg.tool_calls[0];
      messages.push({ role: "assistant", content: null, tool_calls: [{ id: c.id, type: "function", function: c.function }] });
      messages.push({ role: "tool", tool_call_id: c.id, content: i === 0 ? "Sunny, 21C" : "Rainy, 17C" });
    } else {
      messages.push({ role: "assistant", content: msg.content || "ok" });
      messages.push({ role: "user", content: "And in Busan? Call the get_weather tool." });
    }
  }
  const lines = log.split("\n").filter((l) => /cache relay|CLAUDE-CLI/i.test(l)).slice(-30);
  console.log("\nserver log (relay lines):\n" + (lines.join("\n") || "  (none)"));
  finish(bad ? 1 : 0);
} catch (e) {
  console.log("FAILED:", e.message);
  console.log(log.slice(-1200));
  finish(1);
}
