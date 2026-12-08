"use client";

import { useEffect, useState } from "react";

// Mounted once in the dashboard layout. Owns every app-styled alert and
// confirm, so no native browser dialog ever shows.
export default function DialogHost() {
  const [dialog, setDialog] = useState(null);

  useEffect(() => {
    const nativeAlert = window.alert;
    const onAlert = (e) => setDialog({ type: "alert", message: e.detail.message });
    const onConfirm = (e) => setDialog({ type: "confirm", message: e.detail.message, resolve: e.detail.resolve });
    const onPrompt = (e) => setDialog({ type: "prompt", message: e.detail.message, value: e.detail.defaultValue || "", resolve: e.detail.resolve });

    window.addEventListener("ui-alert", onAlert);
    window.addEventListener("ui-confirm", onConfirm);
    window.addEventListener("ui-prompt", onPrompt);
    window.__uiDialogHost = true;
    window.alert = (msg) => setDialog({ type: "alert", message: String(msg ?? "") });

    return () => {
      window.removeEventListener("ui-alert", onAlert);
      window.removeEventListener("ui-confirm", onConfirm);
      window.removeEventListener("ui-prompt", onPrompt);
      window.__uiDialogHost = false;
      window.alert = nativeAlert;
    };
  }, []);

  if (!dialog) return null;

  const close = (ok) => {
    if (dialog.type === "confirm" && dialog.resolve) dialog.resolve(ok);
    if (dialog.type === "prompt" && dialog.resolve) dialog.resolve(ok ? dialog.value : null);
    setDialog(null);
  };

  return (
    <div className="dlg-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) close(false); }}>
      <div className="dlg-box" role="dialog" aria-modal="true">
        <p className="dlg-message">{dialog.message}</p>
        {dialog.type === "prompt" && (
          <input
            className="dlg-input"
            autoFocus
            value={dialog.value}
            onChange={(e) => setDialog((d) => ({ ...d, value: e.target.value }))}
            onKeyDown={(e) => { if (e.key === "Enter") close(true); }}
          />
        )}
        <div className="dlg-actions">
          {dialog.type === "confirm" && (
            <button type="button" className="dlg-btn" onClick={() => close(false)}>Cancel</button>
          )}
          <button type="button" className="dlg-btn dlg-btn-primary" onClick={() => close(true)}>
            {dialog.type === "confirm" ? "Confirm" : dialog.type === "prompt" ? "Save" : "OK"}
          </button>
        </div>
      </div>
    </div>
  );
}
