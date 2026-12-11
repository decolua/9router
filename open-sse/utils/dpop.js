// DPoP (RFC 9449) proofs for OAuth token endpoints that bind refresh tokens to a device key.
// WebCrypto signs ES256 in the raw R||S form JOSE requires.

const ALGORITHM = { name: "ECDSA", namedCurve: "P-256" };
const SIGN_PARAMS = { name: "ECDSA", hash: "SHA-256" };

function b64url(value) {
  return Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");
}

export function isDpopPrivateJwk(jwk) {
  return !!jwk && jwk.kty === "EC" && jwk.crv === "P-256"
    && typeof jwk.x === "string" && typeof jwk.y === "string" && typeof jwk.d === "string";
}

// New P-256 device key as a private JWK (only the members a proof needs)
export async function generateDpopKey() {
  const pair = await crypto.subtle.generateKey(ALGORITHM, true, ["sign", "verify"]);
  const { kty, crv, x, y, d } = await crypto.subtle.exportKey("jwk", pair.privateKey);
  return { kty, crv, x, y, d };
}

export async function sha256Base64Url(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Buffer.from(digest).toString("base64url");
}

export function randomJti() {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url");
}

/**
 * Sign a DPoP proof for a POST to `url`.
 * @param {{ key: object, url: string, jti: string, iat: number, nonce?: string }} input
 */
export async function signDpopProof({ key, url, jti, iat, nonce }) {
  // Header carries only public members; servers reject d/ext/key_ops
  const jwk = { kty: key.kty, crv: key.crv, x: key.x, y: key.y };
  const target = new URL(url);
  const claims = {
    jti,
    htm: "POST",
    htu: `${target.origin}${target.pathname}`,
    iat,
    ...(nonce ? { nonce } : {}),
  };
  const signingInput = `${b64url({ typ: "dpop+jwt", alg: "ES256", jwk })}.${b64url(claims)}`;
  const signer = await crypto.subtle.importKey("jwk", { kty: key.kty, crv: key.crv, x: key.x, y: key.y, d: key.d }, ALGORITHM, false, ["sign"]);
  const signature = await crypto.subtle.sign(SIGN_PARAMS, signer, new TextEncoder().encode(signingInput));
  return `${signingInput}.${Buffer.from(signature).toString("base64url")}`;
}
