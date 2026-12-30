import { NextResponse } from "next/server";
import { exec } from "child_process";
import { promisify } from "util";
import fs from "fs/promises";
import path from "path";
import os from "os";
import { parseTOML, stringifyTOML } from "confbox";
import {
  VIBE_API_KEY_ENV_VAR,
  applyVibe9RouterConfig,
  isValidVibeApiKey,
  isValidVibeBaseUrl,
  isValidVibeModel,
  readVibeEnvValue,
  removeVibe9RouterConfig,
  removeVibeEnvValue,
  summarizeVibeConfig,
  upsertVibeEnvValue,
} from "@/lib/cliTools/mistralVibeConfig";

export const dynamic = "force-dynamic";

const execAsync = promisify(exec);
const SECRET_MODE = 0o600;

const getVibeDir = () => path.join(os.homedir(), ".vibe");
const getConfigPath = () => path.join(getVibeDir(), "config.toml");
const getEnvPath = () => path.join(getVibeDir(), ".env");

const checkVibeInstalled = async () => {
  try {
    const isWindows = os.platform() === "win32";
    const command = isWindows ? "where vibe" : "which vibe";
    const env = isWindows
      ? { ...process.env, PATH: `${process.env.APPDATA}\\npm;${process.env.PATH}` }
      : process.env;
    await execAsync(command, { windowsHide: true, env });
    return true;
  } catch {
    try {
      await fs.access(getConfigPath());
      return true;
    } catch {
      return false;
    }
  }
};

const readText = async (file) => {
  try {
    return await fs.readFile(file, "utf-8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
};

const parseConfig = (text) => {
  if (!text) return {};
  try {
    return parseTOML(text) || {};
  } catch (error) {
    throw new Error(`Cannot parse ${getConfigPath()}: ${error.message}`);
  }
};

// GET — read-only status. Never returns the API key.
export async function GET() {
  try {
    const installed = await checkVibeInstalled();
    if (!installed) {
      return NextResponse.json({ installed: false, message: "Mistral Vibe CLI is not installed" });
    }
    const summary = summarizeVibeConfig(parseConfig(await readText(getConfigPath())));
    const envText = await readText(getEnvPath());
    return NextResponse.json({
      installed: true,
      ...summary,
      envHasKey: readVibeEnvValue(envText, VIBE_API_KEY_ENV_VAR) !== null,
      configPath: getConfigPath(),
      envPath: getEnvPath(),
    });
  } catch (error) {
    console.log("Error checking mistral-vibe settings:", error.message);
    return NextResponse.json({ error: "Failed to check Mistral Vibe settings" }, { status: 500 });
  }
}

// POST — merge the 9router provider/model into config.toml and store the key in .env
export async function POST(request) {
  try {
    const { baseUrl, apiKey, model, maxContextLength } = await request.json();

    if (!isValidVibeBaseUrl(baseUrl)) {
      return NextResponse.json({ error: "baseUrl must be an http(s) URL" }, { status: 400 });
    }
    if (!isValidVibeApiKey(apiKey)) {
      return NextResponse.json({ error: "apiKey must be 1-512 printable ASCII characters" }, { status: 400 });
    }
    if (!isValidVibeModel(model)) {
      return NextResponse.json({ error: "model is required (max 256 characters, single line)" }, { status: 400 });
    }

    await fs.mkdir(getVibeDir(), { recursive: true, mode: 0o700 });
    const configPath = getConfigPath();
    const envPath = getEnvPath();

    const merged = applyVibe9RouterConfig(parseConfig(await readText(configPath)), {
      baseUrl,
      model,
      maxContextLength,
    });
    await fs.writeFile(configPath, stringifyTOML(merged), { mode: SECRET_MODE });
    await fs.chmod(configPath, SECRET_MODE).catch(() => {});

    const envText = await readText(envPath);
    await fs.writeFile(envPath, upsertVibeEnvValue(envText, VIBE_API_KEY_ENV_VAR, apiKey), { mode: SECRET_MODE });
    await fs.chmod(envPath, SECRET_MODE).catch(() => {});

    return NextResponse.json({
      success: true,
      message: "Mistral Vibe settings applied successfully!",
      configPath,
      envPath,
    });
  } catch (error) {
    console.log("Error updating mistral-vibe settings:", error.message);
    return NextResponse.json({ error: "Failed to update Mistral Vibe settings" }, { status: 500 });
  }
}

// DELETE — remove only the 9router provider/models and its .env key
export async function DELETE() {
  try {
    const configPath = getConfigPath();
    const envPath = getEnvPath();
    const touched = [];

    const configText = await readText(configPath);
    if (configText !== null) {
      const remaining = removeVibe9RouterConfig(parseConfig(configText));
      if (remaining) {
        await fs.writeFile(configPath, stringifyTOML(remaining), { mode: SECRET_MODE });
        touched.push(configPath);
      }
    }

    const envText = await readText(envPath);
    if (envText !== null) {
      await fs.writeFile(envPath, removeVibeEnvValue(envText, VIBE_API_KEY_ENV_VAR), { mode: SECRET_MODE });
      touched.push(envPath);
    }

    return NextResponse.json({
      success: true,
      message: touched.length ? "9Router settings removed from Mistral Vibe" : "No Mistral Vibe files to reset",
      touched,
    });
  } catch (error) {
    console.log("Error resetting mistral-vibe settings:", error.message);
    return NextResponse.json({ error: "Failed to reset Mistral Vibe settings" }, { status: 500 });
  }
}
