"use server";

import { NextResponse } from "next/server";
import { requireDashboardApiAccess } from "@/dashboardGuard";
import { GET as claudeGet } from "../claude-settings/route";
import { GET as codexGet } from "../codex-settings/route";
import { GET as antigravityDesktopGet } from "../antigravity-desktop-settings/route";
import { GET as opencodeGet } from "../opencode-settings/route";
import { GET as droidGet } from "../droid-settings/route";
import { GET as openclawGet } from "../openclaw-settings/route";
import { GET as hermesGet } from "../hermes-settings/route";
import { GET as coworkGet } from "../cowork-settings/route";
import { GET as clineGet } from "../cline-settings/route";
import { GET as kiloGet } from "../kilo-settings/route";
import { managedOverview, MANAGED_IDS } from "@/lib/managedCliSettings.js";
import { GET as deepseekHarnessGet } from "../deepseek-harness-settings/route";
import { GET as deepseekTuiGet } from "../deepseek-tui-settings/route";
import { GET as jcodeGet } from "../jcode-settings/route";
import { GET as grokBuildGet } from "../grok-build-settings/route";
import { GET as devinGet } from "../devin-settings/route";
import { GET as piGet } from "../pi-settings/route";
import { GET as ompGet } from "../omp-settings/route";
import { GET as crushGet } from "../crush-settings/route";
import { GET as forgeGet } from "../forge-settings/route";
import { GET as smeltGet } from "../smelt-settings/route";
import { GET as codewhaleGet } from "../codewhale-settings/route";

const STATUS_GETTERS = {
  ...Object.fromEntries(MANAGED_IDS.map(id => [id, () => managedOverview(id)])),
  claude: claudeGet,
  codex: codexGet,
  opencode: opencodeGet,
  "antigravity-desktop": antigravityDesktopGet,
  droid: droidGet,
  openclaw: openclawGet,
  hermes: hermesGet,
  cowork: coworkGet,
  cline: clineGet,
  kilo: kiloGet,
  "deepseek-harness": deepseekHarnessGet,
  "deepseek-tui": deepseekTuiGet,
  jcode: jcodeGet,
  "grok-build": grokBuildGet,
  devin: devinGet,
  pi: piGet,
  omp: ompGet,
  crush: crushGet,
  forge: forgeGet,
  smelt: smeltGet,
  codewhale: codewhaleGet,
};

export async function GET(request) {
  const denied = await requireDashboardApiAccess(request);
  if (denied) return denied;

  const entries = await Promise.all(
    Object.entries(STATUS_GETTERS).map(async ([toolId, getter]) => {
      try {
        const res = await getter();
        if (!res.ok) return [toolId, null];
        const data = await res.json();
        if (typeof data?.installed !== "boolean") return [toolId, null];
        // Only these two flags belong on the overview, never the underlying settings.
        return [toolId, { installed: data.installed, has9Router: data.has9Router === true }];
      } catch {
        return [toolId, null];
      }
    })
  );
  return NextResponse.json(Object.fromEntries(entries), { headers: { "Cache-Control": "no-store" } });
}
