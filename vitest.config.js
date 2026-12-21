// Root-level Vitest config.
//
// The real config and its path aliases (`@/` -> src, `open-sse` -> open-sse)
// live in tests/vitest.config.js. Running vitest from the tests/ directory
// (e.g. `npm --prefix tests test`) picks it up, but invoking the binary from
// the SOURCE ROOT (`.\\tests\\node_modules\\.bin\\vitest.cmd ...`) does not,
// so every `@/...` import fails with ERR_MODULE_NOT_FOUND.
//
// Re-exporting here makes the root invocation load the same aliases. The inner
// config resolves its own directory from import.meta.url, so the relative
// alias targets stay correct no matter which directory vitest starts in.
export { default } from "./tests/vitest.config.js";
