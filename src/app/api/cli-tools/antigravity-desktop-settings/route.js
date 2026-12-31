import { canAccessLocalOnlyRoute } from "@/dashboardGuard";
import { getApiKeyById, getCombos, getSettings } from "@/lib/db/index.js";
import { changeDesktop, desktopStatus, DesktopConflict, readDesktop } from "@/lib/antigravityDesktop.js";
import { CLI_TOOLS } from "@/shared/constants/cliTools.js";
import { isKeyExpired } from "@/shared/utils/keyLimits.js";
import { enforceKeyAccess, getKeyAccessContext } from "@/sse/services/keyAccess.js";

const { maxModels } = CLI_TOOLS["antigravity-desktop"];
const MAX_NAME_LENGTH = 512;
const reply = (body, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const fail = (error, status = 400) => reply({ error }, status);

async function status(overview) {
  const config = await readDesktop();
  const state = await desktopStatus(config);
  const key = config?.keyId ? await getApiKeyById(config.keyId) : null;
  const { requireApiKey } = await getSettings();
  if (config && (config.keyId || requireApiKey) && (!key?.isActive || isKeyExpired(key))) state.has9Router = false;
  if (overview) return reply({ installed: state.installed, has9Router: state.has9Router });
  return reply({
    ...state, requiresKey: !!requireApiKey, revision: config?.revision ?? null,
    models: config?.models || [],
    configuredKey: config?.keyId ? { id: config.keyId, masked: key?.isActive && !isKeyExpired(key) ? "••••" : "Unavailable" } : null,
  });
}

function failure(error) {
  if (error instanceof DesktopConflict) return fail(error.message, 409);
  console.error("Antigravity Desktop settings error:", error.code || error.name);
  return fail("Could not access Desktop settings. Check your login profile and file permissions.", 500);
}

export async function GET(request) {
  try {
    if (request && !await canAccessLocalOnlyRoute(request)) return fail("Local only", 403);
    return await status(!request);
  } catch (error) { return failure(error); }
}

async function update(request, restore) {
  try {
    if (!await canAccessLocalOnlyRoute(request)) return fail("Local only", 403);
    if (request.headers.has("origin") && new URL(request.headers.get("origin")).host !== request.headers.get("host")) return fail("Local only", 403);
    if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") return fail("Expected JSON.", 415);
    const data = await request.json().catch(() => null);
    if (!data || !(data.revision === null || typeof data.revision === "string")) return fail("Refresh Desktop settings before applying.");
    if (restore) {
      await changeDesktop(data.revision, null);
      return await status(false);
    }
    const { models, keyId } = data;
    if (!Array.isArray(models) || !models.length || models.length > maxModels || new Set(models).size !== models.length ||
        models.some(id => typeof id !== "string" || !id.trim() || id.trim() !== id || id.length > MAX_NAME_LENGTH || /\p{Cc}/u.test(id))) {
      return fail(`Choose 1–${maxModels} distinct models or combos.`);
    }
    const combos = (await getCombos()).filter(combo => models.includes(combo.name));
    if (combos.some(combo => (combo.kind && combo.kind !== "llm") || !combo.models?.length)) return fail("Choose chat combos with at least one model.");
    if (keyId !== null && (typeof keyId !== "string" || !keyId)) return fail("Invalid key selection.");
    const key = keyId ? await getApiKeyById(keyId) : null;
    if ((keyId || (await getSettings()).requireApiKey) && (!key?.isActive || isKeyExpired(key))) return fail("Select an active 9Router API key.");
    if (key) {
      const ctx = await getKeyAccessContext({ headers: new Headers({ authorization: `Bearer ${key.key}` }) });
      if (ctx?.denied) return fail("This key has reached its limit. Choose another key.");
      for (const model of models) {
        if (await enforceKeyAccess(ctx, model)) return fail(`This key does not allow ${model}.`);
      }
    }
    await changeDesktop(data.revision, { keyId, models });
    return await status(false);
  } catch (error) { return failure(error); }
}

export async function POST(request) { return update(request, false); }
export async function DELETE(request) { return update(request, true); }
