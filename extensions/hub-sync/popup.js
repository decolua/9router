const statusEl = document.getElementById("status");
const copyBtn = document.getElementById("copy-btn");

function setStatus(msg, isError = false) {
  statusEl.textContent = msg;
  statusEl.style.color = isError ? "#f87171" : "#00f5d4";
}

copyBtn.addEventListener("click", async () => {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.url?.startsWith("https://chat.deepseek.com")) {
      setStatus("Please open https://chat.deepseek.com first.", true);
      return;
    }

    const [{ result: token }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        try {
          const raw = localStorage.getItem("userToken");
          if (!raw) return "";
          const parsed = JSON.parse(raw);
          return parsed?.value || raw;
        } catch {
          return localStorage.getItem("userToken") || "";
        }
      },
    });

    if (token) {
      await navigator.clipboard.writeText(token);
      setStatus("Session token copied! Paste it into hub.agentopia.ai.id.");
      return;
    }

    // Fallback: copy cookies for chat.deepseek.com
    const cookies = await chrome.cookies.getAll({ domain: "chat.deepseek.com" });
    if (!cookies.length) {
      setStatus("No active session found. Please log in to chat.deepseek.com.", true);
      return;
    }
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    await navigator.clipboard.writeText(cookieHeader);
    setStatus("Session cookies copied! Paste them into hub.agentopia.ai.id.");
  } catch (err) {
    setStatus(`Error: ${err.message || err}`, true);
  }
});
