import PropTypes from "prop-types";
import Button from "./Button";

/**
 * `latestVersion` arrives already tagged: updateCheck reads the changelog
 * heading, so it is "v0.5.165" (or "git-abc1234" when the changelog has no
 * release yet). Prefixing another "v" here printed "vv0.5.165" in the banner.
 * Strip at most one leading "v" so the text reads exactly once, and leave a
 * tagless value alone rather than half-mangling it.
 */
function versionLabel(version) {
  if (typeof version !== "string" || !version) return "";
  return version.startsWith("v") ? version : `v${version}`;
}

/**
 * Full-screen panel shown after "Update now": copies the install command,
 * counts down, then shuts the server down so the operator can paste the
 * command into a terminal.
 *
 * Printed sheet, not a floating dialog: paper card, ink outline, hard offset
 * shadow and a masthead strip, matching the banner that opened it. The command
 * itself sits on plain paper so it stays the highest-contrast thing on screen.
 */
export default function ManualUpdatePanel({ latestVersion, installCmd, copied, onCopyAndShutdown, onCancel, countdown, isDisconnected }) {
  const isCountingDown = countdown > 0;
  return (
    <div className="w-full max-w-lg overflow-hidden rounded-[3px] border-2 border-text-main bg-[var(--md-surface-container-lowest)] text-text-main shadow-[8px_8px_0_var(--neo-ink)]">
      <div className="flex items-center gap-2 border-b-2 border-text-main bg-[var(--md-warning-container)] px-3 py-2">
        <span className="flex size-7 shrink-0 items-center justify-center rounded-[2px] border-2 border-text-main bg-text-main text-[var(--md-warning-container)]">
          <span className="material-symbols-outlined text-[16px] leading-none">terminal</span>
        </span>
        <p className="font-mono text-[10px] font-black uppercase leading-none tracking-[0.18em] text-text-main">
          Manual update
        </p>
        {latestVersion ? (
          <span className="ml-auto shrink-0 rounded-[2px] border-2 border-text-main bg-[var(--md-surface-container-lowest)] px-1.5 py-0.5 font-mono text-[10px] font-black uppercase leading-none tracking-[0.1em] text-text-main">
            {versionLabel(latestVersion)}
          </span>
        ) : null}
      </div>

      <div className="px-4 py-4">
        <p className="text-[12.5px] font-semibold leading-snug text-[var(--md-on-surface-variant)]">
          {isDisconnected
            ? "The server has stopped. Paste this into a terminal to finish the install."
            : isCountingDown
              ? `Command copied. The server stops in ${countdown}s.`
              : "Copy the install command, then run it in a terminal."}
        </p>

        <p className="mt-3.5 font-mono text-[10px] font-black uppercase tracking-[0.14em] text-[var(--md-on-surface-variant)]">
          Install command
        </p>
        <div className="mt-1.5 overflow-x-auto rounded-[2px] border-2 border-text-main bg-[#f4ece0] px-3 py-2">
          <code className="block whitespace-pre font-mono text-[11.5px] font-bold leading-relaxed text-text-main">
            {installCmd}
          </code>
        </div>

        <ol className="mt-3.5 space-y-1.5 text-[12.5px] font-semibold leading-snug text-[var(--md-on-surface-variant)]">
          <li className="flex gap-2">
            <span aria-hidden="true" className="mt-[5px] size-1.5 shrink-0 border border-text-main bg-[var(--md-warning-container)]" />
            <span>
              Press <strong className="font-black text-text-main">Copy and shutdown</strong> below.
            </span>
          </li>
          <li className="flex gap-2">
            <span aria-hidden="true" className="mt-[5px] size-1.5 shrink-0 border border-text-main bg-[var(--md-warning-container)]" />
            <span>Paste it into a terminal and press Enter.</span>
          </li>
          <li className="flex gap-2">
            <span aria-hidden="true" className="mt-[5px] size-1.5 shrink-0 border border-text-main bg-[var(--md-warning-container)]" />
            <span>
              Start it again with{" "}
              <code className="border border-text-main bg-[#fff1bf] px-1 font-mono text-[11px] font-bold text-text-main">9router</code>.
            </span>
          </li>
        </ol>

        <div className="mt-4 border-t-2 border-dashed border-[var(--md-on-surface-variant)]/25 pt-3">
          {isDisconnected ? (
            <Button
              variant="primary"
              fullWidth
              className="min-h-11 rounded-[2px]"
              onClick={() => globalThis.location.reload()}
            >
              Reload page
            </Button>
          ) : (
            <div className="flex flex-col gap-2 sm:flex-row">
              <Button variant="secondary" className="min-h-11 rounded-[2px] sm:w-auto" onClick={onCancel} disabled={isCountingDown}>
                Cancel
              </Button>
              <Button variant="primary" fullWidth className="min-h-11 rounded-[2px]" onClick={onCopyAndShutdown} disabled={isCountingDown}>
                {copied ? "Copied. Shutting down" : isCountingDown ? `Shutting down in ${countdown}s` : "Copy and shutdown"}
              </Button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

ManualUpdatePanel.propTypes = {
  latestVersion: PropTypes.string,
  installCmd: PropTypes.string.isRequired,
  copied: PropTypes.bool,
  onCopyAndShutdown: PropTypes.func.isRequired,
  onCancel: PropTypes.func.isRequired,
  countdown: PropTypes.number,
  isDisconnected: PropTypes.bool,
};
