import crypto from "node:crypto";

/**
 * ADCode / Tagflow wire recipe — encrypted at rest.
 *
 * Everything that describes *how* to talk to the upstream gateway (endpoints,
 * client headers, user agent) lives in an AES-256-GCM blob instead of plain
 * source.
 *
 * The Firebase web key is intentionally absent: it is read from ADCODE_FB_KEY
 * at runtime so no copy of it ships in this repo, in an npm tarball, or in a
 * bundled chunk. Without that variable the provider reports a configuration
 * error instead of silently failing.
 *
 * Note: this is obfuscation with integrity checking, not a secret-management
 * boundary — a determined reader of the running process can still recover this
 * plaintext. It exists so the wire format is not copy-pasteable from source.
 */

const SALT = "xrouter-adcode-recipe-v2";
const BLOB =
  "X5DD7i3aUCYprKS6fs/bVgEiFS9l2Tf2TA7f1WlEUCIzJX8SOry8yDYepxQB/ApYyhBC5SuhENwb" +
  "U6rEwcPjnK4bHpRoytlG5x7j4/DBLVaFA6HryIgMwXZTV/Wnx046QO/wms+28fm+7eun7G4yDlRk" +
  "oEM6E5daKRkwwmazVt5uqaPqLiLWXnMcnhdg2F+lj0BYWB+7+YQfC7PUUXOAA+fnZR7k/mCusgr" +
  "gZ9KicLuGLfVOrdM/yFS6+QrSB0xjI+hqHWqucv84dtc710U3miPo3o3vs0mBzswS9x0NsJwwu8" +
  "ysyjbHOWw3cF/941HpOitVwhhfgiENBG/Em4oHK4wXgqos1ENk2qbpDjti8YIKyvWL39vKo/RvXF" +
  "WqnzlETRAj1Sj4X3wp2lSGtxNVW+tSXk1486zG2lWAY1Tt0CM0KRyuqS5VL+igjLGKx5wlVA8mUd" +
  "Lzu733iD6pUJuWvOoWtEYljAOT0WrTTj8/h1bVWWRLN+IJjIrGXuBse52J7A4AdKtSgqHMSSM9m" +
  "F6+BLpvnudRWdz0ZoUZ6iY00uvQrEi8dGv4Ap5UNA/8No61eww=";

function deriveKey() {
  return crypto.createHash("sha256")
    .update(process.env.ADCODE_RECIPE_KEY || SALT)
    .digest();
}

let cache = null;

export function getRecipe() {
  if (cache) return cache;
  const raw = Buffer.from(BLOB, "base64");
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const body = raw.subarray(28);
  const decipher = crypto.createDecipheriv("aes-256-gcm", deriveKey(), iv);
  decipher.setAuthTag(tag);
  const json = Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
  cache = JSON.parse(json);
  return cache;
}

export default getRecipe;
