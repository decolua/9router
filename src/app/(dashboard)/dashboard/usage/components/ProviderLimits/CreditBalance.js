"use client";

import PropTypes from "prop-types";

function symbolFor(currency) {
  const code = String(currency || "USD").toUpperCase();
  if (code === "USD" || code === "$") return "$";
  if (code === "EUR" || code === "€") return "€";
  if (code === "GBP" || code === "£") return "£";
  if (code === "JPY" || code === "¥") return "¥";
  return `${code} `;
}

/**
 * Wallet-style body for connections that report only a credit balance
 * (Refuseless, DeepSeek, …). The subscription quota table is a poor fit for
 * these: there is no window to reset, only spendable money.
 */
export default function CreditBalance({ quotas = [] }) {
  const quota = quotas.find((item) => item.isCreditBalance === true) || quotas[0];
  if (!quota) return null;

  const available = Number(quota.available ?? quota.total ?? 0);
  const balance = Number(quota.balance ?? quota.total ?? 0);
  const reserved = Number(quota.reserved ?? 0);
  const keyLimit = quota.keyLimit === null || quota.keyLimit === undefined
    ? null
    : Number(quota.keyLimit);
  const money = (value) => `${symbolFor(quota.currency)}${Number(value).toFixed(2)}`;

  return (
    <div className="flex flex-wrap items-center justify-between gap-4 px-3 py-4">
      <div className="min-w-0">
        <div className="text-[10px] font-medium uppercase tracking-wide text-text-muted">
          Available
        </div>
        <div className="mt-0.5 text-3xl font-semibold tracking-tight text-blue-600 dark:text-blue-400">
          {money(available)}
        </div>
        <div className="mt-1 text-[10px] text-text-muted">
          Available for new requests
        </div>
      </div>
      <dl className="grid grid-cols-[auto_auto] gap-x-5 gap-y-1 text-[11px] text-text-muted">
        <dt>Balance</dt>
        <dd className="text-right font-medium text-text-primary">{money(balance)}</dd>
        <dt>Reserved</dt>
        <dd className="text-right font-medium text-text-primary">{money(reserved)}</dd>
        {keyLimit !== null && Number.isFinite(keyLimit) ? (
          <>
            <dt>Key limit</dt>
            <dd className="text-right font-medium text-text-primary">{money(keyLimit)}</dd>
          </>
        ) : null}
      </dl>
    </div>
  );
}

CreditBalance.propTypes = {
  quotas: PropTypes.arrayOf(PropTypes.object),
};