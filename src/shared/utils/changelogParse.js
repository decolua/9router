// Shared changelog markdown parsing for the Changelog page and the modal.

export const CATEGORY_META = {
  Features: { icon: "auto_awesome", tint: "rgba(155,163,177,0.14)", color: "#c8cdd6" },
  Fixes: { icon: "task_alt", tint: "rgba(155,163,177,0.12)", color: "#c8cdd6" },
  Internal: { icon: "experiment", tint: "rgba(155,163,177,0.10)", color: "#a7adb6" },
  Removed: { icon: "delete_sweep", tint: "rgba(155,163,177,0.10)", color: "#a7adb6" },
  Changed: { icon: "tune", tint: "rgba(155,163,177,0.10)", color: "#a7adb6" },
  UI: { icon: "palette", tint: "rgba(155,163,177,0.10)", color: "#a7adb6" },
  Performance: { icon: "speed", tint: "rgba(155,163,177,0.10)", color: "#a7adb6" },
  Security: { icon: "verified_user", tint: "rgba(155,163,177,0.10)", color: "#a7adb6" },
  Docs: { icon: "library_books", tint: "rgba(155,163,177,0.10)", color: "#a7adb6" },
};

export function formatHead(title) {
  const m = String(title).match(/(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return { label: title, date: "" };
  const d = new Date(`${m[1]}-${m[2]}-${m[3]}T00:00:00.000Z`);
  const date = d.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  const rest = String(title).replace(/^[\d-]+\s*·?\s*/, "").trim();
  return { label: date, date: rest };
}

export function parseChangelog(md) {
  const sections = [];
  let cur = null;
  let cat = null;
  for (const line of String(md || "").split("\n")) {
    const head = line.match(/^#\s+(.+?)\s*$/);
    const sub = line.match(/^##\s+(.+?)\s*$/);
    const bullet = line.match(/^\s*[-*]\s+(.*)$/);
    if (head) {
      cur = { title: head[1], cats: [] };
      sections.push(cur);
      cat = null;
      continue;
    }
    if (!cur) continue;
    if (sub) {
      cat = { name: sub[1], items: [] };
      cur.cats.push(cat);
      continue;
    }
    if (bullet && cat) {
      const raw = bullet[1];
      const scope = raw.match(/^\*\*(.+?)\*\*\s*:?\s*(.*)$/);
      if (scope && !line.startsWith("   ") && !line.startsWith("\t")) {
        const [, name, rest] = scope;
        const last = cat.items[cat.items.length - 1];
        if (last && last.scope === name) {
          if (rest) last.details.push(rest);
        } else {
          cat.items.push({ scope: name, text: rest || "", details: [] });
        }
      } else if (cat.items.length) {
        cat.items[cat.items.length - 1].details.push(raw);
      } else {
        cat.items.push({ scope: "", text: raw.replace(/^\*\*(.+?)\*\*\s*:?\s*/, "$1: "), details: [] });
      }
    }
  }
  return sections;
}
