// One-time optimizer for bundled provider logos: cap dimensions at 96x96 and
// re-encode PNGs with palette quantization. Only replaces files that get smaller.
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "public/providers");
const files = [];
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (/\.(png|jpe?g|webp)$/i.test(e.name)) files.push(p);
  }
})(root);

let before = 0;
let after = 0;
let changed = 0;
for (const file of files) {
  const orig = fs.readFileSync(file);
  before += orig.length;
  try {
    const img = sharp(orig, { failOn: "none" }).rotate().resize(96, 96, { fit: "inside", withoutEnlargement: true });
    const ext = path.extname(file).toLowerCase();
    const out = ext === ".png"
      ? await img.png({ quality: 82, compressionLevel: 9, palette: true, effort: 8 }).toBuffer()
      : ext === ".webp"
        ? await img.webp({ quality: 82 }).toBuffer()
        : await img.jpeg({ quality: 82, mozjpeg: true }).toBuffer();
    if (out.length < orig.length) {
      fs.writeFileSync(file, out);
      after += out.length;
      changed++;
    } else {
      after += orig.length;
    }
  } catch {
    after += orig.length;
  }
}
console.log(`logos: ${files.length}, optimized: ${changed}, ${(before / 1024 / 1024).toFixed(2)}MB -> ${(after / 1024 / 1024).toFixed(2)}MB`);
