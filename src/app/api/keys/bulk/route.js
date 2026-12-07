import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { getDashboardAuthSession } from "@/lib/auth/dashboardSession";
import { getApiKeys, updateApiKey } from "@/lib/db/repos/apiKeysRepo.js";
import { recordSecurityEvent } from "@/lib/db/repos/securityLogRepo.js";

export const dynamic = "force-dynamic";

/**
 * PATCH /api/keys/bulk - { ids: [...], patch: { ... } }
 *
 * Editing twenty keys one at a time is how a limit ends up half-applied, so the
 * same field is written to every selected key in one call. The whitelist mirrors
 * the Issue-access-key form: everything an operator can choose when creating a
 * key can be rewritten in bulk, including the name, system prompt, monthly spend
 * cap and permission map.
 *
 * Two things stay out on purpose: the secret value itself (`key`) and the row
 * id, because a bulk action that regenerates credentials is a bulk action that
 * locks people out. Names are supported through a template (`{name}`, `{n}`) so
 * two keys never end up sharing one unique name. Anything not in the whitelist is
 * rejected rather than ignored, so a typo does not look like it worked.
 */
const BULK_FIELDS = new Set([
  "name",
  "isActive",
  "tokenLimit",
  "resetInterval",
  "rpmLimit",
  "tpmLimit",
  "dailyCostLimit",
  "monthlyCostLimit",
  "requestLimit",
  "limitKind",
  "allowedModels",
  "expiresAt",
  "systemPrompt",
  "permissions",
  "group",
]);

function normalizePatch(patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return null;
  const clean = {};
  for (const [key, value] of Object.entries(patch)) {
    if (!BULK_FIELDS.has(key)) {
      return { error: `Field "${key}" cannot be changed in bulk` };
    }
    clean[key] = value;
  }
  if (!Object.keys(clean).length) return { error: "No editable fields given" };
  if (clean.permissions !== undefined) {
    if (!clean.permissions || typeof clean.permissions !== "object" || Array.isArray(clean.permissions)) {
      return { error: "permissions must be an object" };
    }
  }
  if (clean.name !== undefined && typeof clean.name !== "string") {
    return { error: "name must be a string" };
  }
  return { patch: clean };
}

export async function PATCH(request) {
  try {
    // A key session may hold manageApiKeys and still must not rewrite twenty
    // keys at once; bulk is an administrator action.
    const cookieStore = await cookies();
    const session = await getDashboardAuthSession(cookieStore.get("auth_token")?.value);
    if (!session || session.role === "apikey") {
      return NextResponse.json({ error: "Only a password sign-in can bulk edit keys" }, { status: 403 });
    }

    const body = await request.json().catch(() => ({}));
    const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : [];
    if (!ids.length) {
      return NextResponse.json({ error: "No keys selected" }, { status: 400 });
    }
    if (ids.length > 500) {
      return NextResponse.json({ error: "Select at most 500 keys at once" }, { status: 400 });
    }

    const parsed = normalizePatch(body.patch);
    if (parsed.error) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }

    const keys = await getApiKeys();
    const byId = new Map(keys.map((k) => [k.id, k]));
    const targets = ids.filter((id) => byId.has(id));
    const missing = ids.filter((id) => !byId.has(id));

    // The name is the one field that cannot be shared: two keys with the same
    // name would break creation anyway. It is written as a template so a bulk
    // rename can still produce distinct names per key.
    const nameTemplate = typeof parsed.patch.name === "string" ? parsed.patch.name.trim() : null;
    if (nameTemplate && targets.length > 1 && !nameTemplate.includes("{name}") && !nameTemplate.includes("{n}")) {
      return NextResponse.json(
        { error: "Name needs {name} or {n} when several keys are selected" },
        { status: 400 },
      );
    }
    const sharedPatch = { ...parsed.patch };
    delete sharedPatch.name;
    // Names already taken; a key keeps its own name without counting as a clash.
    const takenNames = new Set(keys.map((k) => String(k.name || "").toLowerCase()));

    const updated = [];
    const failed = [];
    const renames = {};
    let index = 0;
    for (const id of targets) {
      index += 1;
      const patch = { ...sharedPatch };
      try {
        if (nameTemplate) {
          const current = String(byId.get(id)?.name || "");
          const next = nameTemplate
            .replaceAll("{name}", current)
            .replaceAll("{n}", String(index))
            .trim();
          if (!next) {
            failed.push({ id, error: "name resolved to empty" });
            continue;
          }
          const lower = next.toLowerCase();
          if (lower !== current.toLowerCase() && takenNames.has(lower)) {
            failed.push({ id, error: `a key named "${next}" already exists` });
            continue;
          }
          patch.name = next;
        }
        const result = await updateApiKey(id, patch);
        if (result) {
          updated.push(id);
          if (patch.name) {
            takenNames.add(patch.name.toLowerCase());
            if (patch.name !== byId.get(id)?.name) renames[String(byId.get(id)?.name || "")] = patch.name;
          }
        } else {
          failed.push({ id, error: "not found" });
        }
      } catch (err) {
        failed.push({ id, error: err?.message || "update failed" });
      }
    }

    if (updated.length) {
      await recordSecurityEvent({
        type: "keys_bulk_update",
        severity: "info",
        actor: "Dashboard password user",
        method: "PATCH",
        path: "/api/keys/bulk",
        status: 200,
        detail: `${updated.length} key(s) updated in bulk: ${Object.keys(parsed.patch).join(", ")}`,
      });
    }

    return NextResponse.json({
      updated: updated.length,
      failed,
      missing,
      renames,
      fields: Object.keys(parsed.patch),
    });
  } catch (error) {
    console.log("Error bulk-updating keys:", error);
    return NextResponse.json({ error: "Failed to bulk update keys" }, { status: 500 });
  }
}