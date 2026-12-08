// App-styled dialogs over a window event bus, so any chunk can call them.
// DialogHost in the dashboard layout answers the events.
export function uiAlert(message) {
  window.dispatchEvent(new CustomEvent("ui-alert", { detail: { message: String(message ?? "") } }));
}

export function uiConfirm(message) {
  if (!window.__uiDialogHost) return Promise.resolve(false);
  return new Promise((resolve) => {
    window.dispatchEvent(
      new CustomEvent("ui-confirm", { detail: { message: String(message ?? ""), resolve } })
    );
  });
}

export function uiPrompt(message, defaultValue = "") {
  if (!window.__uiDialogHost) return Promise.resolve(null);
  return new Promise((resolve) => {
    window.dispatchEvent(
      new CustomEvent("ui-prompt", {
        detail: { message: String(message ?? ""), defaultValue: String(defaultValue ?? ""), resolve },
      })
    );
  });
}
