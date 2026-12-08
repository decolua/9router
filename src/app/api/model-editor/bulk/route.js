import { NextResponse } from "next/server";
import { getStudioModel, getStudioModels, setStudioModel, deleteStudioModel } from "@/lib/db/repos/modelEditorRepo.js";
import { getCombos } from "@/lib/db/repos/combosRepo.js";
import { reconcileAllowedModels } from "@/lib/db/repos/apiKeysRepo.js";
import { findStudioCycle } from "@/shared/utils/studioComboGuard.js";
import { normalizeTarget } from "@/lib/modelTargetNormalize.js";

export const dynamic = "force-dynamic";

/**
 * PATCH /api/model-editor/bulk - { names: [...], patch: { ... }, renames: { old: new } }
 *
 * Editing twenty virtual models one at a time is how a multiplier ends up
 * half-applied, so the same field is written to every selected model in one
 * call. Shared fields (owned_by, context window, multipliers, target) go in
 * `patch`; the name is per-model, so `renames` carries old -> new and is
 * applied model by model - two models can never share a name.
 */
const BULK_FIELDS = new Set(["inputMultiplier", "outputMultiplier", "contextWindow", "ownedBy", "targetModel", "group"]);
const STRING_FIELDS = new Set(["ownedBy", "targetModel", "group"]);
const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9 ._-]{0,63}(\/[a-zA-Z0-9][a-zA-Z0-9 ._-]{0,63})*$/;

function normalizePatch(patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    return { error: "No changes given" };
  }
  const clean = {};
  for (const [key, value] of Object.entries(patch)) {
    if (!BULK_FIELDS.has(key)) return { error: `Field "${key}" cannot be changed in bulk` };
    if (STRING_FIELDS.has(key)) {
      const str = String(value ?? "").trim();
      if (key === "targetModel" && !str) return { error: "Target model cannot be empty" };
      if (str.length > 200) return { error: `${key} is too long` };
      clean[key] = str;
      continue;
    }
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return { error: `${key} must be a number of 0 or more` };
    clean[key] = n;
  }
  // An empty patch is only valid when the call carries renames; the caller
  // decides that, because a rename is a change too.
  return { patch: clean };
}

function normalizeRenames(renames) {
  if (!renames || typeof renames !== "object" || Array.isArray(renames)) return { renames: {} };
  const out = {};
  const seen = new Set();
  for (const [from, to] of Object.entries(renames)) {
    const key = String(from ?? "").trim();
    const next = String(to ?? "").trim();
    if (!key || key === next) continue;
    if (!NAME_RE.test(next)) {
      return { error: `"${next}" is not a valid model name (letters, numbers, dot, dash, underscore, slashes for prefixes)` };
    }
    const lower = next.toLowerCase();
    if (seen.has(lower)) return { error: `Two models cannot both be named "${next}"` };
    seen.add(lower);
    out[key] = next;
  }
  return { renames: out };
}

export async function PATCH(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  const names = Array.isArray(body?.names)
    ? body.names.map(String).map((n) => n.trim()).filter(Boolean)
    : [];
  if (!names.length) return NextResponse.json({ error: "No models selected" }, { status: 400 });
  if (names.length > 200) {
    return NextResponse.json({ error: "Select at most 200 models at once" }, { status: 400 });
  }

  const parsed = normalizePatch(body?.patch);
  if (parsed.error) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const renameCheck = normalizeRenames(body?.renames);
  if (renameCheck.error) return NextResponse.json({ error: renameCheck.error }, { status: 400 });
  const renames = renameCheck.renames;
  if (!Object.keys(parsed.patch || {}).length && !Object.keys(renames).length) {
    return NextResponse.json({ error: "No changes given" }, { status: 400 });
  }
  // A rename-only call has no shared patch; keep the response shape stable.
  if (!Object.keys(parsed.patch || {}).length) parsed.patch = {};

  const all = await getStudioModels();
  const studioTargets = new Map(all.map((m) => [m.callName, m.targetModel]));

  // A rename may only land on a name nobody else holds: the call name IS the
  // model id clients send, so a collision would silently steal another model.
  if (Object.keys(renames).length) {
    const taken = new Set(all.map((m) => m.callName.toLowerCase()));
    for (const from of Object.keys(renames)) taken.delete(from.toLowerCase());
    const combos = await getCombos().catch(() => []);
    const comboNames = new Set(combos.map((c) => String(c.name || "").toLowerCase()));
    for (const [from, to] of Object.entries(renames)) {
      const lower = to.toLowerCase();
      if (taken.has(lower)) return NextResponse.json({ error: `"${to}" is already used by another model` }, { status: 400 });
      if (comboNames.has(lower)) return NextResponse.json({ error: `"${to}" is already used by a combo` }, { status: 400 });
      taken.add(lower);
    }
  }

  if (parsed.patch.targetModel !== undefined) {
    parsed.patch.targetModel = await normalizeTarget(parsed.patch.targetModel);
    for (const name of names) {
      const chain = findStudioCycle({
        callName: renames[name] || name,
        comboName: parsed.patch.targetModel,
        combosByName: new Map(),
        studioTargets,
      });
      if (chain) {
        return NextResponse.json(
          { error: `Routing ${name} to ${parsed.patch.targetModel} would loop: ${chain.join(" -> ")}` },
          { status: 400 },
        );
      }
    }
  }

  const updated = [];
  const missing = [];
  const renamed = {};

  for (const name of names) {
    try {
      const existing = await getStudioModel(name);
      if (!existing) {
        missing.push(name);
        continue;
      }
      // setStudioModel writes a whole record, so the untouched fields travel
      // back in exactly as they were read - a bulk edit is not a re-pointing.
      // A multiplier set to 0 removes it, which is what the create form does
      // with an empty field too.
      const pick = (key, fallback) =>
        parsed.patch[key] !== undefined ? Number(parsed.patch[key]) : fallback;

      const nextName = renames[name] || name;
      const patchTarget = parsed.patch.targetModel;
      await setStudioModel({
        callName: nextName,
        // Display name is derived from the name now that the form no longer
        // asks for one, so a rename carries it along instead of leaving the
        // old label behind in listings.
        displayName: nextName === name ? existing.displayName : nextName,
        ownedBy: parsed.patch.ownedBy !== undefined ? parsed.patch.ownedBy : existing.ownedBy,
        targetModel: patchTarget !== undefined ? patchTarget : existing.targetModel,
        // A re-pointed model shows the new target; leaving it alone keeps the
        // label the operator originally picked.
        targetLabel: patchTarget !== undefined ? patchTarget : existing.targetLabel,
        contextWindow: pick("contextWindow", Number(existing.contextWindow) || 0),
        systemPrompt: existing.systemPrompt,
        group: parsed.patch.group !== undefined ? String(parsed.patch.group).trim() : existing.group,
        inputMultiplier: pick("inputMultiplier", existing.inputMultiplier),
        outputMultiplier: pick("outputMultiplier", existing.outputMultiplier),
        antiProbe: existing.antiProbe,
      });
      if (nextName !== name) {
        await deleteStudioModel(name);
        renamed[name] = nextName;
      }
      updated.push(nextName);
    } catch {
      missing.push(name);
    }
  }

  if (Object.keys(renamed).length) {
    // Keys listing an old name follow it rather than pointing at a model that
    // no longer exists.
    await reconcileAllowedModels({ renamed: Object.fromEntries(Object.entries(renamed).map(([a, b]) => [a.toLowerCase(), b])) });
  }

  return NextResponse.json({ updated, missing, applied: parsed.patch, renamed });
}
