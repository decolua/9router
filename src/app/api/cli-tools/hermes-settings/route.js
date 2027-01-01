"use server";

import { NextResponse } from "next/server";
import { describeCliKey, sameCliEndpoint } from "../resolveApiKey.js";
import { exec } from "child_process";
import { parseEnv, promisify } from "util";
import fs from "fs/promises";
import os from "os";

import {
  API_KEY_REF,
  buildModelBlock,
  buildDelegationBlock,
  buildAuxRoleBlock,
  parseModelBlock,
  parseDelegationBlock,
  parseAuxRoles,
  upsertModelBlock,
  upsertDelegationBlock,
  upsertAuxRole,
  removeModelBlock,
  removeDelegationBlock,
  removeAuxRole,
  upsertEnvVar,
  has9RouterConfig,
  isCustomBlock,
  parseSttBlock,
  is9RouterStt,
  upsertStt9Router,
  removeStt9Router,
} from "./hermesYaml.js";
import { resolveHermesHome, listProfiles, dirExists } from "./hermesProfiles.js";

const execAsync = promisify(exec);

const PROVIDER_NAME = "9router";
const API_KEY_ENV = "OPENAI_API_KEY";

// Profile comes from ?profile= on GET (all-statuses calls GET() with no argument at all,
// so every reader must tolerate a missing request) and from the JSON body on POST/DELETE.
// POST/DELETE fall back to the query string — callers reach for either.
const getQueryParam = (request, key) => {
  if (!request) return null;
  try {
    const url = request.nextUrl || (typeof request.url === "string" ? new URL(request.url) : null);
    return url?.searchParams?.get(key) || null;
  } catch {
    return null;
  }
};

const getProfileParam = (request) => getQueryParam(request, "profile");

const truthy = (value) => value === true || value === "true" || value === "1";

const resolveHome = (profile) => {
  try {
    return { home: resolveHermesHome(profile) };
  } catch (error) {
    return { error: error.message };
  }
};

const readTextFile = async (file) => {
  try {
    return await fs.readFile(file, "utf-8");
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  }
};

const readConfigYaml = (home) => readTextFile(home.configPath);
const readEnvFile = (home) => readTextFile(home.envPath);

// Named profile homes are created by `hermes profile create` — never by us: a directory
// without identity files is not a profile, and we must not fabricate one.
const writeHomeConfig = async (home, yaml) => {
  if (home.isDefault) await fs.mkdir(home.dir, { recursive: true });
  await fs.writeFile(home.configPath, yaml);
};

// Only ever upserts the OPENAI_API_KEY line — per-profile .env files also carry bot tokens
// and messaging-channel credentials that must stay untouched.
const writeHomeEnv = async (home, apiKey) => {
  if (!apiKey) return;
  if (home.isDefault) await fs.mkdir(home.dir, { recursive: true });
  const env = upsertEnvVar(await readEnvFile(home), API_KEY_ENV, apiKey);
  await fs.writeFile(home.envPath, env);
};

const checkHermesInstalled = async () => {
  try {
    const isWindows = os.platform() === "win32";
    const command = isWindows ? "where hermes" : "which hermes";
    await execAsync(command, { windowsHide: true });
    return true;
  } catch {
    try {
      await fs.access(resolveHermesHome(null).configPath);
      return true;
    } catch {
      return false;
    }
  }
};

export async function GET(request) {
  try {
    const installed = await checkHermesInstalled();
    if (!installed) {
      return NextResponse.json({ installed: false, settings: null, message: "Hermes Agent is not installed" });
    }

    const { home, error } = resolveHome(getProfileParam(request));
    if (error) return NextResponse.json({ error }, { status: 400 });
    if (!home.isDefault && !(await dirExists(home.dir))) {
      return NextResponse.json({ error: `Hermes profile "${home.name}" not found` }, { status: 404 });
    }

    const yaml = await readConfigYaml(home);
    const model = parseModelBlock(yaml);
    const delegation = parseDelegationBlock(yaml);
    const auxiliary = parseAuxRoles(yaml);
    const stt = parseSttBlock(yaml);
    const usesEnv = model?.api_key === API_KEY_REF || is9RouterStt(stt);
    const configuredKey = usesEnv ? parseEnv(await readEnvFile(home))[API_KEY_ENV] : null;
    return NextResponse.json({
      configuredKey: await describeCliKey(configuredKey),
      installed: true,
      profile: { name: home.name, dir: home.dir, isDefault: home.isDefault },
      settings: { model, delegation, auxiliary, stt },
      has9Router: has9RouterConfig(model) || has9RouterConfig(delegation) || Object.values(auxiliary).some(has9RouterConfig),
      has9RouterStt: is9RouterStt(stt),
      configPath: home.configPath,
    });
  } catch (error) {
    console.log("Error checking hermes settings:", error);
    return NextResponse.json({ error: "Failed to check hermes settings" }, { status: 500 });
  }
}

// Endpoint + API key across every profile: refresh the 9router blocks each profile already
// has (models stay per-profile), and wire up profiles that have no main model yet using the
// model chosen in this request. Profiles on another provider are reported, never rewritten.
const applyToAllProfiles = async ({ normalizedBaseUrl, apiKey, model }) => {
  const profiles = await listProfiles();
  const results = [];
  for (const profile of profiles) {
    const home = resolveHermesHome(profile.name);
    try {
      let yaml = await readConfigYaml(home);
      const main = parseModelBlock(yaml);

      if (main?.default && isCustomBlock(main)) {
        yaml = upsertModelBlock(yaml, buildModelBlock(main.default, normalizedBaseUrl));
        const delegation = parseDelegationBlock(yaml);
        if (delegation?.model && isCustomBlock(delegation)) {
          yaml = upsertDelegationBlock(yaml, buildDelegationBlock(delegation.model, normalizedBaseUrl));
        }
        for (const [role, cfg] of Object.entries(parseAuxRoles(yaml))) {
          if (cfg?.model && isCustomBlock(cfg)) {
            yaml = upsertAuxRole(yaml, role, buildAuxRoleBlock(role, cfg.model, normalizedBaseUrl));
          }
        }
        await writeHomeConfig(home, yaml);
        await writeHomeEnv(home, apiKey);
        results.push({ profile: profile.name, status: "updated", model: main.default });
      } else if (main?.default) {
        results.push({
          profile: profile.name,
          status: "skipped",
          reason: `main model uses provider "${main.provider || "unknown"}" — configure this profile individually`,
        });
      } else if (model) {
        yaml = upsertModelBlock(yaml, buildModelBlock(model, normalizedBaseUrl));
        await writeHomeConfig(home, yaml);
        await writeHomeEnv(home, apiKey);
        results.push({ profile: profile.name, status: "updated", model });
      } else {
        results.push({ profile: profile.name, status: "skipped", reason: "no main model configured" });
      }
    } catch (error) {
      results.push({ profile: profile.name, status: "failed", reason: error.message });
    }
  }
  const updated = results.filter((r) => r.status === "updated").length;
  return NextResponse.json({
    success: updated > 0,
    bulk: true,
    results,
    updated,
    skipped: results.length - updated,
    message: `Updated endpoint on ${updated} profile(s)`,
  });
};

export async function POST(request) {
  try {
    const body = await request.json();
    const { baseUrl, apiKey, model, selections, audio } = body;
    if (apiKey != null && (typeof apiKey !== "string" || /[\r\n]/.test(apiKey))) {
      return NextResponse.json({ error: "Invalid API key" }, { status: 400 });
    }
    // selections: [{role, model}] — "default" plus any auxiliary/delegation slots.
    // Legacy callers (CLI quick setup) send a bare `model` → treat as default role.
    const sel = Array.isArray(selections) && selections.some((s) => s?.role && s?.model)
      ? selections.filter((s) => s?.role && s?.model)
      : model ? [{ role: "default", model }] : [];
    const defaultSel = sel.find((s) => s.role === "default");
    if (!baseUrl || (!defaultSel && !audio)) {
      return NextResponse.json({ error: "baseUrl and model are required" }, { status: 400 });
    }

    // audio: { enabled, model } — wire Hermes speech-to-text through 9router's
    // /v1/audio/transcriptions. Absent = leave the stt section untouched (legacy CLI
    // callers). enabled:true needs a provider-qualified STT model (9router routes on it);
    // enabled:false removes exactly the wiring this endpoint writes.
    const audioEnabled = audio ? truthy(audio.enabled) : false;
    const audioModel = typeof audio?.model === "string" ? audio.model.trim() : "";
    if (audioEnabled && !audioModel) {
      return NextResponse.json({ error: "audio.model is required when enabling audio transcription" }, { status: 400 });
    }

    const normalizedBaseUrl = baseUrl.endsWith("/v1") ? baseUrl : `${baseUrl}/v1`;

    // applyToAll refreshes endpoint + API key only (and the model blocks those belong to);
    // the stt wiring is per-profile and follows the single-profile path below.
    if (truthy(body.applyToAll ?? getQueryParam(request, "applyToAll"))) {
      return await applyToAllProfiles({ normalizedBaseUrl, apiKey, model: defaultSel?.model });
    }

    // Profile target: JSON body first, then ?profile= — callers reach for either.
    const { home, error } = resolveHome(body.profile ?? getProfileParam(request));
    if (error) return NextResponse.json({ error }, { status: 400 });
    if (!home.isDefault && !(await dirExists(home.dir))) {
      return NextResponse.json({ error: `Hermes profile "${home.name}" not found` }, { status: 404 });
    }

    // Update config.yaml — upsert each role block, keep everything else
    let newYaml = await readConfigYaml(home);
    if (!apiKey && (sel.length || audioEnabled) && parseEnv(await readEnvFile(home))[API_KEY_ENV]) {
      const current = parseModelBlock(newYaml);
      const stt = parseSttBlock(newYaml);
      const currentUrl = current?.api_key === API_KEY_REF ? current.base_url : is9RouterStt(stt) && stt.base_url;
      if (!sameCliEndpoint(currentUrl, normalizedBaseUrl)) {
        return NextResponse.json({ error: "Select an API key for the new endpoint." }, { status: 400 });
      }
    }
    for (const { role, model: roleModel } of sel) {
      if (role === "default") {
        newYaml = upsertModelBlock(newYaml, buildModelBlock(roleModel, normalizedBaseUrl));
      } else if (role === "delegation") {
        newYaml = upsertDelegationBlock(newYaml, buildDelegationBlock(roleModel, normalizedBaseUrl));
      } else {
        newYaml = upsertAuxRole(newYaml, role, buildAuxRoleBlock(role, roleModel, normalizedBaseUrl));
      }
    }
    if (audio) {
      if (audioEnabled) {
        newYaml = upsertStt9Router(newYaml, audioModel, normalizedBaseUrl);
      } else if (is9RouterStt(parseSttBlock(newYaml))) {
        // Never remove stt wiring this endpoint did not write — a user's own STT
        // provider choice survives an audio-disabled Apply.
        newYaml = removeStt9Router(newYaml);
      }
    }
    await writeHomeConfig(home, newYaml);

    // Update .env — upsert OPENAI_API_KEY only when caller provides one
    await writeHomeEnv(home, apiKey);

    return NextResponse.json({
      success: true,
      message: home.isDefault ? "Hermes settings applied successfully!" : `Hermes settings applied to profile "${home.name}"!`,
      profile: { name: home.name, dir: home.dir, isDefault: home.isDefault },
      stt9Router: is9RouterStt(parseSttBlock(newYaml)),
      configPath: home.configPath,
    });
  } catch (error) {
    console.log("Error updating hermes settings:", error);
    return NextResponse.json({ error: "Failed to update hermes settings" }, { status: 500 });
  }
}

export async function DELETE(request) {
  try {
    let body = null;
    if (request && typeof request.json === "function") {
      try {
        body = await request.json();
      } catch {
        body = null; // CLI reset sends an empty body → default profile
      }
    }

    const { home, error } = resolveHome(body?.profile ?? getProfileParam(request));
    if (error) return NextResponse.json({ error }, { status: 400 });
    if (!home.isDefault && !(await dirExists(home.dir))) {
      return NextResponse.json({ error: `Hermes profile "${home.name}" not found` }, { status: 404 });
    }

    let yaml = "";
    try {
      yaml = await fs.readFile(home.configPath, "utf-8");
    } catch (readError) {
      if (readError.code === "ENOENT") {
        return NextResponse.json({ success: true, profile: home.name, message: "No config file to reset" });
      }
      throw readError;
    }

    // Only drop blocks 9router wrote (custom provider) — a model/delegation/aux block owned
    // by another provider is this profile's own configuration and must survive a reset.
    const removed = { model: false, delegation: false, auxiliary: [], stt: false };
    const kept = [];

    const main = parseModelBlock(yaml);
    if (main && isCustomBlock(main)) {
      yaml = removeModelBlock(yaml);
      removed.model = true;
    } else if (main) {
      kept.push("model");
    }

    const delegation = parseDelegationBlock(yaml);
    if (delegation && isCustomBlock(delegation)) {
      yaml = removeDelegationBlock(yaml);
      removed.delegation = true;
    } else if (delegation) {
      kept.push("delegation");
    }

    for (const [role, cfg] of Object.entries(parseAuxRoles(yaml))) {
      if (isCustomBlock(cfg)) {
        yaml = removeAuxRole(yaml, role);
        removed.auxiliary.push(role);
      }
    }

    const sttCfg = parseSttBlock(yaml);
    if (sttCfg && is9RouterStt(sttCfg)) {
      yaml = removeStt9Router(yaml);
      removed.stt = true;
      // User settings living inside the block (language, local, ...) survive the key
      // removal — report the remainder as kept, like any other preserved section.
      if (parseSttBlock(yaml)) kept.push("stt");
    } else if (sttCfg) {
      kept.push("stt");
    }

    yaml = yaml.replace(/^\n+/, "");
    await writeHomeConfig(home, yaml);

    const scope = home.isDefault ? "" : ` in profile "${home.name}"`;
    return NextResponse.json({
      success: true,
      profile: home.name,
      removed,
      kept,
      message: `${PROVIDER_NAME} model blocks removed${scope}`,
    });
  } catch (error) {
    console.log("Error resetting hermes settings:", error);
    return NextResponse.json({ error: "Failed to reset hermes settings" }, { status: 500 });
  }
}
