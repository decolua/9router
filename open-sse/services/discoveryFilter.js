// Only retain a price classification from remote catalogs, never arbitrary pricing objects.
function amount(value) {
  if (typeof value === "string" && /^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value.trim())) value = Number(value);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function priceFields(model) {
  const price = model.pricing;
  const input = amount(price?.prompt ?? price?.input ?? model.inputPrice);
  const output = amount(price?.completion ?? price?.output ?? model.outputPrice);
  if (input > 0 || output > 0) return { isFree: false };
  if (input === 0 && output === 0) return { isFree: true };
  return typeof model.isFree === "boolean" ? { isFree: model.isFree } : {};
}

export function parseFilter(value = {}) {
  const { mode = "all", marker = "", include = "", exclude = "" } = value;
  if (!["all", "free", "paid", ":free", "custom"].includes(mode) ||
      [marker, include, exclude].some(v => typeof v !== "string" || v.length > 256)) {
    throw new TypeError("Invalid discovery filter");
  }
  if (mode === "custom" && !include.trim() && !exclude.trim()) throw new TypeError("Enter an include or exclude pattern");
  return { mode, marker: marker.trim(), include: include.trim(), exclude: exclude.trim() };
}

// Anchored literal segments with '*' as the only wildcard. Never compile user regexes.
function glob(pattern) {
  const parts = pattern.split("*");
  if (parts.length === 1) return id => id === pattern;
  const first = parts.shift();
  const last = parts.pop();
  return id => {
    if (!id.startsWith(first) || !id.endsWith(last)) return false;
    let pos = first.length;
    for (const part of parts) {
      const match = id.indexOf(part, pos);
      if (match < 0) return false;
      pos = match + part.length;
    }
    return pos <= id.length - last.length;
  };
}

export function matcher(filter = {}) {
  const { mode, marker, include, exclude } = parseFilter(filter);
  const allow = include && glob(include);
  const deny = exclude && glob(exclude);
  return model => {
    const id = typeof model === "string" ? model : model.id;
    if (!id || (allow && !allow(id)) || (deny && deny(id))) return false;
    if (mode === "all" || mode === "custom") return true;
    if (mode === ":free") return id.endsWith(":free");
    const { isFree } = priceFields(model);
    if (isFree !== undefined) return isFree === (mode === "free");
    return mode === "free" && (id.endsWith(":free") || !!marker && id.includes(marker));
  };
}
