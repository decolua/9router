import { canAccessLocalOnlyRoute } from "@/dashboardGuard";
import { CliFileConflict } from "@/lib/cliSettingsFiles.js";
import { changeManaged, managedStatus, MANAGED_IDS } from "@/lib/managedCliSettings.js";
import { CLI_TOOLS } from "@/shared/constants/cliTools.js";
import { describeCliKey, InvalidSelection, resolveModelSelection } from "../../modelSelection.js";

const reply = (body, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const fail = (message, status = 400) => reply({ error: { message } }, status);

async function dispatch(request, { params }) {
  try {
    const { tool } = await params;
    if (!MANAGED_IDS.includes(tool)) return fail("Unknown tool.", 404);
    if (!await canAccessLocalOnlyRoute(request)) return fail("Open the dashboard on the computer running this tool.", 403);
    if (request.method === "GET") {
      const { apiKey, ...state } = await managedStatus(tool);
      return reply({ ...state, configuredKey: await describeCliKey(apiKey) });
    }
    const origin = request.headers.get("origin");
    if (origin && (!URL.canParse(origin) || new URL(origin).host !== request.headers.get("host"))) return fail("Local dashboard required.", 403);
    if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") return fail("Expected JSON.", 415);
    const data = await request.json().catch(() => null);
    if (typeof data?.revision !== "string") return fail("Refresh the settings before applying.");
    const restore = request.method === "DELETE";
    const select = state => {
      if (tool === "cursor-cli") return {};
      const spec = CLI_TOOLS[tool];
      if (spec.singleModel && data.models?.length !== 1) throw new InvalidSelection("Choose one model or combo.");
      return resolveModelSelection(data, state, spec.nativeKey);
    };
    await changeManaged(tool, data.revision, restore ? null : select);
    return reply({ message: restore ? "Restored the original settings. Restart the tool." : "Settings applied. Restart the tool to use the new configuration." });
  } catch (error) {
    if (error instanceof InvalidSelection) return fail(error.message);
    if (error instanceof CliFileConflict) return fail(error.message, 409);
    console.error("CLI configuration failed:", error.code || error.name);
    return fail("Could not update settings. Check file permissions and refresh.", 500);
  }
}

export { dispatch as GET, dispatch as POST, dispatch as DELETE };
