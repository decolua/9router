"use server";

import { NextResponse } from "next/server";
import { resolveCliApiKey } from "../resolveApiKey.js";
import { exec } from "child_process";
import { promisify } from "util";
import fs from "fs/promises";
import path from "path";
import os from "os";

const execAsync = promisify(exec);

const PROVIDER_NAME = "9router";

const getDeepSeekDir = () => path.join(os.homedir(), ".deepseek");
const getDeepSeekConfigPath = () => path.join(getDeepSeekDir(), "config.toml");

const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const isSingleLine = (value) => typeof value === "string" && !/[\p{Cc}\u2028\u2029]/u.test(value);
const isBaseUrl = (value) => isSingleLine(value) && /^https?:\/\/[^\s"\\]+$/i.test(value) && URL.canParse(value);

// Keep section names as flat keys and never traverse inherited properties.
const parseToml = (content) => {
    const result = Object.create(null);
    let currentSection = result;

    for (const line of content.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;

        if (trimmed.startsWith("[")) {
            const name = trimmed.match(/^\[([\w.-]+)\]\s*(?:#.*)?$/)?.[1];
            currentSection = null;
            if (!name || name.split(".").some((key) => RESERVED_KEYS.has(key))) continue;
            if (typeof result[name] !== "object") result[name] = Object.create(null);
            currentSection = result[name];
            continue;
        }

        if (!currentSection) continue;
        const match = trimmed.match(/^([\w-]+)\s*=\s*(.+)$/);
        if (!match || RESERVED_KEYS.has(match[1])) continue;
        const [, key, value] = match;
        if (!value.startsWith('"')) {
            currentSection[key] = value;
            continue;
        }

        const quoted = value.match(/^"(?:[^"\\]|\\.)*"(?=\s*(?:#.*)?$)/)?.[0];
        if (!quoted) continue;
        try {
            currentSection[key] = JSON.parse(quoted);
        } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
            // Ignore unsupported strings without discarding the rest of the file.
            continue;
        }
    }

    return result;
};

// Build TOML config for 9Router (openai provider mode)
const build9RouterConfig = (baseUrl, apiKey, model) => {
    const normalizedBaseUrl = baseUrl.endsWith("/v1") ? baseUrl : `${baseUrl}/v1`;
    return `provider = "openai"

[providers.openai]
base_url = ${JSON.stringify(normalizedBaseUrl)}
api_key = ${JSON.stringify(apiKey)}
model = ${JSON.stringify(model)}
`;
};

// Default DeepSeek config (reset state)
const DEFAULT_CONFIG = `provider = "deepseek"
`;

const checkDeepSeekInstalled = async () => {
    try {
        const isWindows = os.platform() === "win32";
        const command = isWindows ? "where deepseek" : "which deepseek";
        await execAsync(command, { windowsHide: true });
        return true;
    } catch {
        try {
            await fs.access(getDeepSeekConfigPath());
            return true;
        } catch {
            return false;
        }
    }
};

const readConfigToml = async () => {
    try {
        return await fs.readFile(getDeepSeekConfigPath(), "utf-8");
    } catch (error) {
        if (error.code === "ENOENT") return "";
        throw error;
    }
};

// Detect 9Router by checking if provider is "openai" and base_url points to localhost/127.0.0.1
const has9RouterConfig = (config) => {
    if (!config) return false;
    const provider = config.provider;
    if (provider !== "openai") return false;
    const openaiSection = config["providers.openai"];
    if (!openaiSection?.base_url) return false;
    return /localhost|127\.0\.0\.1|0\.0\.0\.0/.test(openaiSection.base_url);
};

export async function GET() {
    try {
        const installed = await checkDeepSeekInstalled();
        if (!installed) {
            return NextResponse.json({ installed: false, settings: null, message: "DeepSeek TUI is not installed" });
        }
        const toml = await readConfigToml();
        const config = parseToml(toml);
        return NextResponse.json({
            installed: true,
            settings: config,
            has9Router: has9RouterConfig(config),
            configPath: getDeepSeekConfigPath(),
        });
    } catch (error) {
        console.log("Error checking deepseek-tui settings:", error);
        return NextResponse.json({ error: "Failed to check deepseek-tui settings" }, { status: 500 });
    }
}

export async function POST(request) {
    try {
        const { baseUrl, apiKey, model } = (await request.json()) ?? {};
        if (!isBaseUrl(baseUrl) || !isSingleLine(model) || !model.trim()) {
            return NextResponse.json({ error: "A valid HTTP(S) baseUrl and model are required" }, { status: 400 });
        }
        if (apiKey != null && !isSingleLine(apiKey)) {
            return NextResponse.json({ error: "Invalid API key" }, { status: 400 });
        }

        const resolvedKey = await resolveCliApiKey(apiKey);
        if (!isSingleLine(resolvedKey)) {
            return NextResponse.json({ error: "Invalid configured API key" }, { status: 400 });
        }

        const newConfig = build9RouterConfig(baseUrl, resolvedKey, model);
        await fs.mkdir(getDeepSeekDir(), { recursive: true });
        await fs.writeFile(getDeepSeekConfigPath(), newConfig, { mode: 0o600 });

        return NextResponse.json({
            success: true,
            message: "DeepSeek TUI settings applied successfully!",
            configPath: getDeepSeekConfigPath(),
        });
    } catch (error) {
        if (error instanceof SyntaxError) {
            return NextResponse.json({ error: "Invalid settings" }, { status: 400 });
        }
        console.error("Error updating deepseek-tui settings:", error.code);
        return NextResponse.json({ error: "Failed to update deepseek-tui settings" }, { status: 500 });
    }
}

export async function DELETE() {
    try {
        const configPath = getDeepSeekConfigPath();
        try {
            await fs.access(configPath);
        } catch {
            return NextResponse.json({ success: true, message: "No config file to reset" });
        }

        await fs.writeFile(configPath, DEFAULT_CONFIG, { mode: 0o600 });
        return NextResponse.json({ success: true, message: `${PROVIDER_NAME} config reset to DeepSeek defaults` });
    } catch (error) {
        console.log("Error resetting deepseek-tui settings:", error);
        return NextResponse.json({ error: "Failed to reset deepseek-tui settings" }, { status: 500 });
    }
}