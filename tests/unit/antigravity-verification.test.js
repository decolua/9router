import { describe, it, expect } from "vitest";
import {
  extractVerificationUrl,
  isAntigravityVerificationRequired,
  isAntigravityAccountDeactivated,
  redactVerificationUrls,
  getGoogleVerificationAction,
  GOOGLE_AGE_VERIFICATION_URL,
} from "../../open-sse/services/antigravityVerification.js";
import { AntigravityExecutor } from "../../open-sse/executors/antigravity.js";

const URL1 = "https://accounts.google.com/signin/continue?sarp=1&scc=1&continue=abc";
const challenge = JSON.stringify({
  error: {
    code: 403,
    message: "Verify your account to continue.",
    status: "PERMISSION_DENIED",
    details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "VALIDATION_REQUIRED", metadata: { validation_url: URL1 } }],
  },
});
const tos = JSON.stringify({
  error: { code: 403, message: "This service has been disabled in this account for violation of Terms of Service.", status: "PERMISSION_DENIED" },
});

describe("Antigravity verification links", () => {
  it("extracts validation_url from error details", () => {
    expect(extractVerificationUrl(challenge)).toBe(URL1);
  });

  it("rejects links outside Google account and appeal hosts", () => {
    const evil = challenge.replace(URL1, "https://evil.example/phish");
    expect(extractVerificationUrl(evil)).toBeNull();
    expect(extractVerificationUrl(challenge.replace(URL1, "http://accounts.google.com/x"))).toBeNull();
  });

  it("uses the age verification page for RESTRICTED_AGE without a link", () => {
    const body = JSON.stringify({ error: { message: "denied", details: [{ reason: "RESTRICTED_AGE" }] } });
    expect(extractVerificationUrl(body)).toBe(GOOGLE_AGE_VERIFICATION_URL);
  });

  it("separates a recoverable challenge from a Terms-of-Service ban", () => {
    expect(isAntigravityVerificationRequired(challenge)).toBe(true);
    expect(isAntigravityVerificationRequired(tos)).toBe(false);
    expect(isAntigravityAccountDeactivated(tos)).toBe(true);
    expect(isAntigravityVerificationRequired(`${tos} VALIDATION_REQUIRED`)).toBe(false);
  });

  it("masks verification links before text is logged", () => {
    expect(redactVerificationUrls(`go to ${URL1} now`)).toBe("go to [verification-url] now");
  });

  it("routes My Account links through the account chooser for the connection's email", () => {
    const action = getGoogleVerificationAction({ verificationUrl: GOOGLE_AGE_VERIFICATION_URL }, "a@b.com");
    expect(action.isAgeVerification).toBe(true);
    expect(new URL(action.href).pathname).toBe("/AccountChooser");
    expect(getGoogleVerificationAction({ verificationUrl: "https://evil.example/" }, "a@b.com")).toBeNull();
  });
});

describe("AntigravityExecutor.parseError on 403", () => {
  const executor = new AntigravityExecutor();

  it("returns the link as a field, masks it in the message and parks the connection for 24h", () => {
    const parsed = executor.parseError({ status: 403 }, challenge);
    expect(parsed.verificationRequired).toBe(true);
    expect(parsed.verificationUrl).toBe(URL1);
    expect(parsed.message).not.toContain("accounts.google.com");
    expect(parsed.resetsAtMs - Date.now()).toBeGreaterThan(23 * 60 * 60 * 1000);
  });

  it("leaves a Terms-of-Service 403 on the generic path", () => {
    const parsed = executor.parseError({ status: 403 }, tos);
    expect(parsed?.verificationRequired).toBeUndefined();
  });
});
