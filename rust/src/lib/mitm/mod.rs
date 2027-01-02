// Port of src/mitm/*.js: local TLS-intercepting proxy that lets CLI tools
// (Antigravity, Copilot, Kiro) keep talking to their real hostnames while
// 9Router answers on their behalf. Everything under this module runs only
// when the dashboard operator explicitly starts it (`POST /api/cli-tools/antigravity-mitm`).
pub(crate) mod cert;
pub(crate) mod config;
pub(crate) mod dns;
pub(crate) mod handlers;
pub(crate) mod logger;
pub(crate) mod priv_exec;
pub mod manager;
pub mod server;
