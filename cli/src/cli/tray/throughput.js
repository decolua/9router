const fs = require("fs");
const os = require("os");
const path = require("path");

const POLL_INTERVAL_MS = 1000;
const POLL_TIMEOUT_MS = 2000;

function getPrefsFile() {
  const dataDir = process.env.DATA_DIR || path.join(os.homedir(), ".9router");
  return path.join(dataDir, "tray.json");
}

function readPrefs() {
  try {
    return JSON.parse(fs.readFileSync(getPrefsFile(), "utf8")) || {};
  } catch (e) {
    return {};
  }
}

function isThroughputEnabled() {
  return readPrefs().showThroughput === true;
}

function setThroughputEnabled(enabled) {
  const file = getPrefsFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ...readPrefs(), showThroughput: enabled }, null, 2));
}

/**
 * Menu bar text for a /api/usage/live snapshot. Empty means "show the logo".
 */
function formatThroughput(snapshot) {
  if (!snapshot || !snapshot.active) return "";
  if (snapshot.waitingMs > 0) return `… ${Math.floor(snapshot.waitingMs / 1000)}s`;
  return `${Math.round(snapshot.tokensPerSecond)} t/s`;
}

/**
 * Poll the server and report the title whenever it changes.
 * An error or a server that stops answering clears the title, so a stale rate is never shown.
 * @returns {Function} stop
 */
function startThroughputPoll({ fetchLive, onTitle }) {
  let stopped = false;
  let timer = null;
  let current = "";

  const setTitle = (title) => {
    if (title === current) return;
    current = title;
    onTitle(title);
  };

  const poll = async () => {
    let timeout;
    const result = await Promise.race([
      Promise.resolve().then(fetchLive).catch(() => null),
      new Promise((resolve) => { timeout = setTimeout(() => resolve(null), POLL_TIMEOUT_MS); })
    ]);
    clearTimeout(timeout);
    if (stopped) return;
    setTitle(formatThroughput(result && result.success ? result.data : null));
    timer = setTimeout(poll, POLL_INTERVAL_MS);
  };
  poll();

  return () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    setTitle("");
  };
}

module.exports = {
  formatThroughput,
  isThroughputEnabled,
  setThroughputEnabled,
  startThroughputPoll
};
