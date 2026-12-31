"use server";

import { NextResponse } from "next/server";
import { describeCliKey, resolveCliApiKey, sameCliEndpoint } from "../resolveApiKey.js";
import { parseYAML, stringifyYAML } from "confbox";
import fs from "fs/promises";
import path from "path";
import os from "os";
import { exec } from "child_process";
import { promisify } from "util";

const execAsync = promisify(exec);

const PROVIDER_ID = "9router";
const getOmpDir = () => path.join(os.homedir(), ".omp", "agent");
const getOmpDbPath = () => path.join(getOmpDir(), "agent.db");
const getOmpModelsYmlPath = () => path.join(getOmpDir(), "models.yml");

const checkOmpInstalled = async () => {
  const isWindows = os.platform() === "win32";
  try {
    const command = isWindows ? "where omp" : "which omp";
    await execAsync(command, { windowsHide: true });
    return true;
  } catch {
    try {
      await fs.access(getOmpDbPath());
      return true;
    } catch {
      try {
        await fs.access(getOmpModelsYmlPath());
        return true;
      } catch {
        return false;
      }
    }
  }
};

const readModelsYml = async () => {
  let text;
  try {
    text = await fs.readFile(getOmpModelsYmlPath(), "utf-8");
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
  // Earlier Apply versions left duplicate fields under the 9router provider.
  const config = parseYAML(text, { json: true }) ?? {};
  if (typeof config !== "object" || Array.isArray(config) ||
      (config.providers != null && (typeof config.providers !== "object" || Array.isArray(config.providers)))) {
    throw new Error("Invalid models.yml");
  }
  return config;
};

// Only update an existing credential store. A failed insert must not erase its old key.
async function updateStoredKey(apiKey, baseUrl) {
  const dbPath = getOmpDbPath();
  try {
    await fs.access(dbPath);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }

  const sqlite = !process.versions.bun && process.getBuiltinModule?.("node:sqlite");
  let db;
  if (process.versions.bun) {
    const { Database } = await import("bun:sqlite");
    db = new Database(dbPath, { create: false });
  } else if (sqlite) {
    db = new sqlite.DatabaseSync(dbPath);
  } else {
    const { default: Database } = await import("better-sqlite3");
    db = new Database(dbPath, { fileMustExist: true });
  }
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'auth_credentials'").get()) return;
    const now = Math.floor(Date.now() / 1000);
    db.exec("BEGIN IMMEDIATE");
    db.prepare("DELETE FROM auth_credentials WHERE provider = ?").run(PROVIDER_ID);
    db.prepare(
      "INSERT INTO auth_credentials (provider, credential_type, data, disabled_cause, identity_key, created_at, updated_at) VALUES (?, ?, ?, NULL, NULL, ?, ?)"
    ).run(PROVIDER_ID, "api_key", JSON.stringify({ apiKey, baseUrl }), now, now);
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

export async function GET() {
  try {
    const installed = await checkOmpInstalled();
    if (!installed) {
      return NextResponse.json({
        installed: false,
        config: null,
        message: "Oh My Pi is not installed",
      });
    }

    const config = await readModelsYml();
    const provider = config.providers?.[PROVIDER_ID];

    return NextResponse.json({
      installed: true,
      has9Router: !!provider,
      baseUrl: provider?.baseUrl,
      configuredKey: await describeCliKey(provider?.apiKey),
      configPath: getOmpModelsYmlPath(),
    });
  } catch {
    return NextResponse.json({ error: { message: "Failed to read Oh My Pi settings" } }, { status: 500 });
  }
}

export async function POST(request) {
  let rawBody;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json({ error: { message: "Invalid JSON body" } }, { status: 400 });
  }

  try {
    const { baseUrl, apiKey } = rawBody || {};
    if (typeof baseUrl !== "string" || !baseUrl.trim()) {
      return NextResponse.json({ error: { message: "baseUrl is required" } }, { status: 400 });
    }

    if (apiKey != null && typeof apiKey !== "string") {
      return NextResponse.json({ error: { message: "Invalid API key" } }, { status: 400 });
    }
    const config = await readModelsYml();
    config.providers ??= {};
    const current = config.providers[PROVIDER_ID];
    const keepKey = !apiKey?.trim() && typeof current?.apiKey === "string" && !!current.apiKey.trim();
    if (keepKey && !sameCliEndpoint(current.baseUrl, baseUrl)) {
      return NextResponse.json({ error: { message: "Select an API key for the new endpoint." } }, { status: 400 });
    }
    const resolvedKey = await resolveCliApiKey(keepKey ? current.apiKey : apiKey);
    config.providers[PROVIDER_ID] = {
      baseUrl: baseUrl.endsWith("/v1") ? baseUrl : `${baseUrl}/v1`,
      apiKey: resolvedKey,
      api: "openai-completions",
      authHeader: true,
      disableStrictTools: true,
      discovery: { type: "proxy" },
    };
    await fs.mkdir(getOmpDir(), { recursive: true });
    await fs.writeFile(getOmpModelsYmlPath(), stringifyYAML(config), "utf-8");

    try {
      await updateStoredKey(resolvedKey, baseUrl);
    } catch {
      return NextResponse.json({ error: { message: "models.yml was saved, but the Oh My Pi credential store could not be updated." } }, { status: 500 });
    }

    return NextResponse.json({
      success: true,
      message: "Oh My Pi settings applied! Run 'omp' and all 9Router models appear under 9router in /model.",
      configPath: getOmpModelsYmlPath(),
    });
  } catch {
    return NextResponse.json({ error: { message: "Failed to update Oh My Pi settings" } }, { status: 500 });
  }
}

export async function DELETE() {
  try {
    const config = await readModelsYml();
    if (config.providers?.[PROVIDER_ID]) {
      delete config.providers[PROVIDER_ID];
      if (!Object.keys(config.providers).length) delete config.providers;
      if (Object.keys(config).length) {
        await fs.writeFile(getOmpModelsYmlPath(), stringifyYAML(config), "utf-8");
      } else {
        await fs.rm(getOmpModelsYmlPath(), { force: true });
      }
    }

    return NextResponse.json({
      success: true,
      message: "9Router removed from Oh My Pi",
    });
  } catch {
    return NextResponse.json({ error: { message: "Failed to reset Oh My Pi settings" } }, { status: 500 });
  }
}
