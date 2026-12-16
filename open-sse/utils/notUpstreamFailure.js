// Marks a failed handler result that must not be recorded as a failed upstream attempt
// (local request errors, errors raised after the upstream already answered successfully).
// A WeakSet keeps the marker off the result object that is returned to callers.
const marked = new WeakSet();

export function markNotUpstreamFailure(result) {
  marked.add(result);
  return result;
}

export function isNotUpstreamFailure(result) {
  return marked.has(result);
}
