// FreeBuff Code — drives the freebuff CLI coding agent installed on the host.
// Auth is OAuth device flow via the CLI's own `freebuff login` (pty-driven,
// see src/lib/oauth/providers/freebuffcode.js): a login URL opens, the user
// approves in the browser, the CLI stores credentials on the host and the
// connection is created. Re-auth = click Connect again. Each chat request
// opens a TUI session over a pty and closes it right after the response —
// open sessions burn wallet hours continuously.
// See open-sse/executors/freebuff-code.js and 9router-dev references/freebuff.md.
export default {
  id: "freebuffcode",
  alias: "freebuffcode",
  aliases: ["freebuffcode", "freebuff-code", "fbcode"],
  uiAlias: "fbcode",
  priority: 231,
  display: {
    name: "FreeBuff Code",
    icon: "terminal",
    color: "#10B981",
    textIcon: "FC",
    website: "https://freebuff.com/code",
    notice: {
      signupUrl: "https://freebuff.com/code",
      text: "Runs the FreeBuff Code CLI coding agent installed on this host. Click Connect to start a login — approve it in the browser and the connection is created. Re-auth anytime by clicking Connect again. Every chat request opens a CLI session and closes it right after the response; wallet hours are consumed per run.",
    },
  },
  category: "oauth",
  authModes: ["oauth"],
  hasOAuth: true,
  serviceKinds: ["llm"],
  oauth: {
    // The device flow is driven by the CLI binary (src/lib/oauth/providers/freebuffcode.js),
    // not by a static URL pair — these are informational.
    deviceUrl: "https://freebuff.com/login",
    userInfoUrl: "https://freebuff.com/api/auth/session",
  },
  transport: {
    baseUrl: "https://freebuff.com",
    format: "openai",
  },
  models: [
    { id: "freebuff-code", name: "FreeBuff Code Agent" },
  ],
};
