import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const envFile = new URL("../.env", import.meta.url);
const template = readFileSync(new URL("../.env.example", import.meta.url), "utf8");
const secret = () => randomBytes(32).toString("hex");
const dataDir = join(homedir(), ".9router-dev").replaceAll("\\", "/");
const values = {
  JWT_SECRET: secret(),
  INITIAL_PASSWORD: randomBytes(18).toString("hex"),
  DATA_DIR: `"${dataDir.replaceAll("$", "\\$")}"`,
  PORT: "20127",
  BASE_URL: "http://localhost:20127",
  NEXT_PUBLIC_BASE_URL: "http://localhost:20127",
  API_KEY_SECRET: secret(),
  MACHINE_ID_SALT: secret(),
};
const content = template.replace(/^([A-Z_]+)=.*$/gm, (line, key) => {
  if (key === "NODE_ENV") return "# NODE_ENV is set by the Next.js command.";
  return Object.hasOwn(values, key) ? `${key}=${values[key]}` : line;
});

try {
  writeFileSync(envFile, content, { flag: "wx", mode: 0o600 });
  console.log("Created .env for local development. See INITIAL_PASSWORD in .env for dashboard login.");
} catch (error) {
  if (error.code !== "EEXIST") throw error;
  console.log(".env already exists; keeping its current settings.");
}
