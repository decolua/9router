// Catalog responses don't publish balances. Only classify explicit provider errors.
const consoles = new Map([
  ["agnes", "https://platform.agnes-ai.com/subscribe/subscription?from=website"],
  ["longcat", "https://longcat.ai/platform/usage"],
]);

export function quotaBadge(connection) {
  const url = consoles.get(connection.provider);
  if (!url || connection.isActive === false) return null;
  const noun = connection.provider === "agnes" ? "Credits" : "Quota";
  const error = typeof connection.lastError === "string" ? connection.lastError : "";
  const code = Number(connection.errorCode || error.match(/^\[(\d{3})\]/)?.[1]);
  const exhausted = connection.testStatus === "unavailable" &&
    (code === 402 || code === 429) &&
    /no available credits remaining|insufficient[_ ](?:balance|credits)|(?:quota|credits|balance)[_ ](?:exhausted|depleted)/i.test(error);
  return {
    url,
    label: exhausted ? noun + " exhausted" : noun + " · Check",
    variant: exhausted ? "error" : "neutral",
    title: exhausted
      ? "Last request reported exhaustion. Check current usage with the provider."
      : "Open provider usage. Remaining balance unavailable in 9Router.",
  };
}
