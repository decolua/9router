// Outbound alerts: one webhook URL, JSON body readable by Slack (`text`),
// Discord (`content`) and custom scripts (`event` + fields). Fire-and-forget:
// alerting must never throw into routing or polling.
import { getSettings } from "@/lib/localDb";
import { recordCooldownEvent } from "@/lib/db/repos/cooldownEventsRepo.js";
import { recordAlertEvent } from "@/lib/db/repos/alertEventsRepo.js";

const COMBO_ALERT_COOLDOWN_MS = 10 * 60 * 1000;
const LONG_COOLDOWN_MS = 30 * 60 * 1000;
const WEBHOOK_TIMEOUT_MS = 5000;
const MAX_TEXT = 1900; // Discord content limit is 2000

const g = (global.__alerts ??= { comboLastAlertAt: {} });

export function isValidWebhookUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

function isDiscordWebhook(url) {
  const { hostname, pathname } = new URL(url);
  return /(^|\.)discord(app)?\.com$/.test(hostname) && pathname.startsWith("/api/webhooks/");
}

// Discord gets only its own schema, with mentions disabled so an upstream error
// containing "@everyone" can't ping the server. Others get the generic body.
export function buildWebhookBody(url, event, msg, fields = {}) {
  if (isDiscordWebhook(url)) return { content: msg, allowed_mentions: { parse: [] } };
  return { text: msg, content: msg, event, ...fields, at: new Date().toISOString() };
}

// Returns { ok, status?, error? }. Used directly by the "send test" button.
export async function postWebhook(url, event, text, fields = {}) {
  if (!isValidWebhookUrl(url)) return { ok: false, error: "Invalid webhook URL" };
  const msg = `[9router] ${text}`.slice(0, MAX_TEXT);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(buildWebhookBody(url, event, msg, fields)),
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
    return { ok: res.ok, status: res.status };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// Every alert is logged (Alert log page), whether or not a webhook is configured.
export async function sendAlert(event, text, fields = {}) {
  let delivery = "no-webhook";
  try {
    const { alertWebhookUrl } = await getSettings();
    if (alertWebhookUrl) {
      const r = await postWebhook(alertWebhookUrl, event, text, fields);
      delivery = r.ok ? "sent" : `failed: ${r.error || `HTTP ${r.status}`}`;
      if (!r.ok) console.warn(`[Alerts] ${event} webhook ${delivery}`);
    }
  } catch (e) {
    delivery = `failed: ${e.message}`;
    console.warn(`[Alerts] ${event}: ${e.message}`);
  }
  await recordAlertEvent({ event, message: text, data: fields, delivery });
}

// Called from markAccountUnavailable after a Cooldown is applied.
export function onCooldown({ connectionId, connectionName, provider, model, status, reason, source, durationMs }) {
  recordCooldownEvent({ connectionId, provider, model, status, reason, source, durationMs });
  if (durationMs < LONG_COOLDOWN_MS) return;
  const mins = Math.round(durationMs / 60000);
  sendAlert(
    "cooldown",
    `${provider}/${connectionName} cooled down ${mins} min${model ? ` for ${model}` : ""} [${status}]: ${reason || "provider error"}`,
    { connectionId, provider, model, status, reason, source, durationMs },
  );
}

// Called when every target of a Combo failed. Max one alert per Combo per 10 min.
export function onComboFailed({ comboName, status, message }) {
  const now = Date.now();
  if (now - (g.comboLastAlertAt[comboName] || 0) < COMBO_ALERT_COOLDOWN_MS) return;
  g.comboLastAlertAt[comboName] = now;
  sendAlert("combo_failed", `Combo "${comboName}" failed on all targets [${status}]: ${message}`, { comboName, status, message });
}
