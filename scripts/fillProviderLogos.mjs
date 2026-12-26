// Fill missing /providers/v10/<id>.png logos and alias copies.
// Every output is a 96x96 1:1 PNG on a white plate; CSS applies the rounded frame.
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const v10 = path.join(root, "public/providers/v10");
const top = path.join(root, "public/providers");

function findExisting(id) {
  for (const dir of [v10, top]) {
    for (const ext of [".png", ".svg", ".webp", ".jpg"]) {
      const p = path.join(dir, id + ext);
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
}

async function toPlate(src, out) {
  const buf = fs.readFileSync(src);
  return sharp(buf, { failOn: "none" })
    .rotate()
    .flatten({ background: "#ffffff" })
    .resize(96, 96, { fit: "contain", background: "#ffffff" })
    .png({ quality: 86, compressionLevel: 9, palette: true, effort: 8 })
    .toBuffer();
}

function wordmark(text, color, sub = "") {
  const label = text.length > 9 ? text.slice(0, 9) : text;
  const size = label.length > 6 ? 24 : label.length > 4 ? 30 : 36;
  const subSvg = sub ? `<text x="48" y="74" text-anchor="middle" font-size="11" font-weight="600" font-family="DejaVu Sans, Arial, sans-serif" fill="#5c564b">${sub}</text>` : "";
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96">
    <rect width="96" height="96" fill="#ffffff"/>
    <rect x="3" y="3" width="90" height="90" rx="16" fill="#ffffff" stroke="${color}" stroke-width="3"/>
    <text x="48" y="${sub ? 56 : 59}" text-anchor="middle" font-size="${size}" font-weight="700" font-family="DejaVu Sans, Arial, sans-serif" fill="${color}">${label}</text>
    ${subSvg}
  </svg>`);
}

// 1. adcode.svg -> v10/adcode.png + v10/tagflow.png
const adcodeSrc = findExisting("adcode");
if (adcodeSrc) {
  const plate = await toPlate(adcodeSrc, path.join(v10, "adcode.png"));
  fs.writeFileSync(path.join(v10, "adcode.png"), plate);
  fs.writeFileSync(path.join(v10, "tagflow.png"), plate);
}

// 2. Brand-new marks for the three registry entries that have no art at all
const generated = [
  ["gptme", "#4f46e5", "GPT.me", "keyless"],
  ["desearch", "#0ea5e9", "DeSearch", ""],
  ["google-ai-plan", "#4285f4", "AI Ultra", "Google"],
];
for (const [id, color, label, sub] of generated) {
  const out = path.join(v10, `${id}.png`);
  if (fs.existsSync(out)) continue;
  fs.writeFileSync(out, await sharp(wordmark(label, color, sub)).png({ compressionLevel: 9 }).toBuffer());
}

// 3. Alias copies so any direct /providers/v10/<alias>.png lookup resolves
const idx = fs.readFileSync(path.join(root, "open-sse/providers/registry/index.js"), "utf8");
const files = [...idx.matchAll(/from "\.\/([^"]+)\.js"/g)].map((m) => m[1]);
let copied = 0;
for (const f of files) {
  const s = fs.readFileSync(path.join(root, "open-sse/providers/registry", f + ".js"), "utf8");
  const id = (s.match(/id:\s*"([^"]+)"/) || [])[1] || f;
  const aliases = [...(s.match(/aliases:\s*\[([^\]]*)\]/) || [])[1]?.matchAll(/"([^"]+)"/g) || []].map((m) => m[1]);
  const alias = (s.match(/\balias:\s*"([^"]+)"/) || [])[1];
  const src = findExisting(id);
  if (!src) continue;
  const plate = await toPlate(src);
  for (const key of new Set([id, alias, ...aliases].filter(Boolean))) {
    const out = path.join(v10, `${key}.png`);
    if (!fs.existsSync(out)) { fs.writeFileSync(out, plate); copied++; }
  }
}
console.log(`FILLED: adcode + tagflow, generated ${generated.length}, alias copies ${copied}`);
