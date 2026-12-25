import { execFile } from "node:child_process";
import os from "node:os";
import { promisify } from "node:util";

const run = promisify(execFile);

export function parseAgyUsage(stdout) {
  const groups = JSON.parse(stdout)?.command?.data?.groups || [];
  const quotas = {};
  for (const group of groups) {
    const label = group.name.startsWith("Gemini") ? "Gemini" : "Claude/GPT";
    for (const bucket of group.buckets || []) {
      const used = Math.round((1 - (bucket.remaining_fraction ?? 1)) * 100);
      quotas[`${label} ${bucket.window}`] = { used, total: 100, resetAt: bucket.reset_time || null };
    }
  }
  return Object.keys(quotas).length ? { quotas } : { message: "agy returned no quota data" };
}

export async function getAntigravityAcpUsage() {
  try {
    const { stdout } = await run(process.env.CLI_AGY_BIN?.trim() || "agy", ["usage", "--json"], {
      cwd: os.tmpdir(),
      timeout: 30000,
    });
    return parseAgyUsage(stdout);
  } catch (error) {
    return { message: `agy usage failed: ${error.message.slice(0, 200)}` };
  }
}
