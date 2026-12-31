import { canAccessLocalOnlyRoute } from "@/dashboardGuard";
import { HarnessConflict, harnessInstalled, readHarness, updateHarness } from "@/lib/deepseekHarness.js";
import { describeCliKey, InvalidSelection, resolveModelSelection } from "../modelSelection.js";

const reply = (body, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const fail = (message, status = 400) => reply({ error: { message } }, status);

function failure(error) {
  if (error instanceof InvalidSelection) return fail(error.message);
  if (error instanceof HarnessConflict) return fail(error.message, 409);
  console.error("DeepSeek Harness settings error:", error.code || error.name);
  return fail("Could not access Harness settings. Check the Harness home and file permissions.", 500);
}

export async function GET(request) {
  try {
    if (request && !await canAccessLocalOnlyRoute(request)) return fail("Open the dashboard on the computer running Harness.", 403);
    const installed = await harnessInstalled();
    if (!installed) return reply({ installed, has9Router: false });
    const state = await readHarness();
    const summary = { installed, has9Router: state.has9Router };
    if (!request) return reply(summary);
    const models = state.models.map(({ id, contextWindow, maxTokens, input, reasoningEfforts }) => ({
      id, contextWindow, maxOutput: maxTokens, vision: input?.includes("image"), reasoning: !!reasoningEfforts,
      thinking_levels: reasoningEfforts ? Object.keys(reasoningEfforts) : null,
    }));
    return reply({
      ...summary, revision: state.revision, canRestore: state.canRestore,
      baseUrl: state.baseUrl, configuredKey: await describeCliKey(state.apiKey),
      config: { model: state.defaultModel, models },
    });
  } catch (error) { return failure(error); }
}

async function update(request, restore) {
  try {
    if (!await canAccessLocalOnlyRoute(request)) return fail("Open the dashboard on the computer running Harness.", 403);
    const origin = request.headers.get("origin");
    if (origin && (!URL.canParse(origin) || new URL(origin).host !== request.headers.get("host"))) return fail("Local dashboard required.", 403);
    if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") return fail("Expected JSON.", 415);
    const data = await request.json().catch(() => null);
    if (typeof data?.revision !== "string") return fail("Refresh Harness settings before applying.");
    if (!restore && !await harnessInstalled()) return fail("Install DeepSeek Harness or start it once, then refresh.");
    await updateHarness(data.revision, restore ? null : state => resolveModelSelection(data, state));
    return reply({ message: restore ? "Restored. Restart Harness to use your original settings." : "Applied. Restart Harness to use 9Router in Web and Headless." });
  } catch (error) { return failure(error); }
}

export async function POST(request) { return update(request, false); }
export async function DELETE(request) { return update(request, true); }
