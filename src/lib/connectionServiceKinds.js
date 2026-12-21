// A connection may serve only part of its provider's serviceKinds (e.g. a Perplexity key that is
// valid for Search but not for chat). No scope means the connection serves every kind.
export function connectionServesKind(connection, kind) {
  const scope = connection?.providerSpecificData?.serviceKinds;
  if (!Array.isArray(scope) || scope.length === 0) return true;
  return scope.includes(kind);
}

export function normalizeServiceKinds(value, providerKinds = []) {
  if (!Array.isArray(value)) return { error: "serviceKinds must be an array" };
  const unknown = value.filter((kind) => !providerKinds.includes(kind));
  if (unknown.length > 0) return { error: `Unknown service kinds for this provider: ${unknown.join(", ")}` };
  const kinds = providerKinds.filter((kind) => value.includes(kind));
  return { kinds: kinds.length === providerKinds.length ? [] : kinds };
}

// An empty selection means every kind; at least one kind always stays selected.
export function toggleServiceKind(selected, kind, allKinds) {
  const current = selected.length > 0 ? selected : allKinds;
  const next = current.includes(kind) ? current.filter((k) => k !== kind) : [...current, kind];
  if (next.length === 0) return selected;
  if (allKinds.every((k) => next.includes(k))) return [];
  return allKinds.filter((k) => next.includes(k));
}

// Kinds the active connections of one provider serve together: null when any connection is unscoped.
export function servedKindsByProvider(connections) {
  const served = new Map();
  for (const connection of connections) {
    if (served.get(connection.provider) === null) continue;
    const scope = connection?.providerSpecificData?.serviceKinds;
    if (!Array.isArray(scope) || scope.length === 0) {
      served.set(connection.provider, null);
      continue;
    }
    const kinds = served.get(connection.provider) || new Set();
    for (const kind of scope) kinds.add(kind);
    served.set(connection.provider, kinds);
  }
  return served;
}
