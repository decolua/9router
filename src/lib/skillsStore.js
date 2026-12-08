// Skills registry: named instruction packs bound to one or more routed models.
// Stored in the _meta table as JSON so it survives restarts without a new table.
import { getMeta, setMeta } from "@/lib/db/helpers/metaStore.js";

const KEY = "skills";

export async function listSkills() {
  try {
    const raw = await getMeta(KEY, "[]");
    const arr = JSON.parse(raw || "[]");
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

async function saveAll(skills) {
  await setMeta(KEY, JSON.stringify(skills));
  return skills;
}

export async function addSkill({ name, content, models = [], sourceType = "text", sourceUrl = "" }) {
  const skills = await listSkills();
  const skill = {
    id: `sk_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`,
    name: String(name || "").trim(),
    content: String(content || ""),
    models: [...new Set((models || []).map((m) => String(m).trim()).filter(Boolean))],
    sourceType,
    sourceUrl: String(sourceUrl || ""),
    createdAt: new Date().toISOString(),
  };
  skills.push(skill);
  await saveAll(skills);
  return skill;
}

export async function updateSkill(id, patch) {
  const skills = await listSkills();
  const i = skills.findIndex((s) => s.id === id);
  if (i === -1) return null;
  skills[i] = { ...skills[i], ...patch, id };
  await saveAll(skills);
  return skills[i];
}

export async function deleteSkill(id) {
  const skills = await listSkills();
  const next = skills.filter((s) => s.id !== id);
  await saveAll(next);
  return next.length !== skills.length;
}

// callName -> skill names, for badges in Model Studio.
export async function skillMapByModel() {
  const skills = await listSkills();
  const map = {};
  for (const s of skills) {
    for (const m of s.models || []) {
      (map[m] ||= []).push(s.name);
    }
  }
  return map;
}

function matches(skillModel, candidates) {
  const sm = String(skillModel || "").toLowerCase();
  if (!sm) return false;
  return candidates.some((c) => {
    const v = String(c || "").toLowerCase();
    if (v === sm) return true;
    // provider wildcard: `provider/*` covers every model of that provider, so
    // new models show up without touching the skill again.
    if (sm.endsWith("/*") || sm.endsWith("*")) return v.startsWith(sm.slice(0, -1));
    if (sm.startsWith("*")) return v.endsWith(sm.slice(1));
    return v.endsWith(`/${sm}`) || v.endsWith(`/${sm}:free`);
  });
}

// Build the system-prompt block for a call, if any skill is bound to it.
export async function skillPromptFor(candidates = []) {
  const skills = await listSkills();
  const hit = skills.filter((s) => (s.models || []).some((m) => matches(m, candidates)));
  if (!hit.length) return "";
  return hit
    .map((s) => `## Skill: ${s.name}\nFollow these instructions for this conversation.\n\n${s.content}`)
    .join("\n\n");
}
