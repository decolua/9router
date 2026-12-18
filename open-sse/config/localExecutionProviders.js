// Providers whose executor spawns a local agent process on the host running
// 9router: devin-cli runs `devin acp` with built-in fs/shell/search tools.
// Work routed to them executes on the gateway host — NOT on the caller's
// machine — so callers reaching the gateway over the network cannot work on
// their own files through them. /v1/models marks such entries `remote_only`
// (and the devin executor refuses requests whose named workspace is absent on
// the gateway host) so routers and agents send local-repo work to models that
// execute on the caller's host instead.
// Listed by provider id plus its aliases, independent of the registry import
// (upstream keeps the provider commented out in registry/index.js; serving
// builds that re-enable it keep this marking either way).
export const LOCAL_EXECUTION_PROVIDERS = new Set(["devin-cli", "dv", "devin"]);
