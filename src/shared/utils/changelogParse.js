// Shared changelog markdown parsing for the Changelog page and the modal.

export const CATEGORY_META = {
  Features: { icon: "auto_awesome", tint: "#f6dfb2", color: "#7a3d05" },
  Fixes: { icon: "task_alt", tint: "#dbe5d3", color: "#2f5b34" },
  Internal: { icon: "experiment", tint: "#ece4cf", color: "#6b5a2a" },
  Removed: { icon: "delete_sweep", tint: "#f3d6d0", color: "#8f2d1c" },
  Changed: { icon: "tune", tint: "#efe8d6", color: "#514b3c" },
  UI: { icon: "palette", tint: "#f6dfb2", color: "#7a3d05" },
  Performance: { icon: "speed", tint: "#dbe5d3", color: "#2f5b34" },
  Security: { icon: "verified_user", tint: "#f3d6d0", color: "#8f2d1c" },
  Docs: { icon: "library_books", tint: "#ece4cf", color: "#6b5a2a" },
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

// Sections that share one release stamp are folded together, then sorted so a
// date never appears twice even when it was edited between newer releases.
export function mergeChangelog(sections) {
  const out = [];
  const byKey = new Map();
  for (const section of sections) {
    const key = section.title.replace(/·.*$/, "").trim();
    let group = byKey.get(key);
    if (!group) {
      const { label, date } = formatHead(section.title);
      group = { key, titles: [], label, rest: date, cats: [], changes: 0 };
      byKey.set(key, group);
      out.push(group);
    }
    group.titles.push(section.title);
    for (const cat of section.cats) {
      let target = group.cats.find((c) => c.name === cat.name);
      if (!target) {
        target = { name: cat.name, items: [] };
        group.cats.push(target);
      }
      target.items.push(...cat.items);
      group.changes += cat.items.length;
    }
  }
  return out.sort((a, b) => {
    const da = (a.key.match(/\d{4}-\d{2}-\d{2}/) || [""])[0];
    const db = (b.key.match(/\d{4}-\d{2}-\d{2}/) || [""])[0];
    if (da && db) return db.localeCompare(da);
    return 0;
  });
}
