import { v4 as uuidv4 } from "uuid";
import { makeKv } from "../helpers/kvStore.js";

const kv = makeKv("comboUserPresets");

/**
 * @typedef {Object} ComboUserPreset
 * @property {string} id
 * @property {string} name
 * @property {string[]} models
 * @property {string} [description]
 * @property {string} createdAt
 * @property {string} updatedAt
 */

/**
 * Normalize and clean models array.
 * @param {any} models
 * @returns {string[]}
 */
function normalizeModels(models) {
  if (!Array.isArray(models)) return [];
  const set = new Set();
  const res = [];
  for (const m of models) {
    if (typeof m === "string" && m.trim().length > 0) {
      const clean = m.trim();
      if (!set.has(clean)) {
        set.add(clean);
        res.push(clean);
      }
    }
  }
  return res;
}

/**
 * Get all combo user presets.
 * @returns {Promise<ComboUserPreset[]>}
 */
export async function getUserPresets() {
  const all = await kv.getAll();
  const presets = Object.values(all).filter((p) => p && typeof p === "object" && p.id && p.name);
  // Sort newest first by updatedAt, or fallback to createdAt
  return presets.sort((a, b) => {
    const timeA = new Date(a.updatedAt || a.createdAt || 0).getTime();
    const timeB = new Date(b.updatedAt || b.createdAt || 0).getTime();
    return timeB - timeA;
  });
}

/**
 * Get a single user preset by ID.
 * @param {string} id
 * @returns {Promise<ComboUserPreset|null>}
 */
export async function getUserPresetById(id) {
  if (!id) return null;
  return await kv.get(id, null);
}

/**
 * Create a new user preset.
 * @param {{ name: string, models: string[], description?: string }} data
 * @returns {Promise<ComboUserPreset>}
 */
export async function createUserPreset(data) {
  const name = typeof data.name === "string" ? data.name.trim() : "";
  if (!name) {
    throw new Error("Preset name is required");
  }

  const now = new Date().toISOString();
  const preset = {
    id: uuidv4(),
    name,
    models: normalizeModels(data.models),
    description: typeof data.description === "string" ? data.description.trim() : "",
    createdAt: now,
    updatedAt: now,
  };

  await kv.set(preset.id, preset);
  return preset;
}

/**
 * Update an existing user preset.
 * @param {string} id
 * @param {{ name?: string, models?: string[], description?: string }} data
 * @returns {Promise<ComboUserPreset|null>}
 */
export async function updateUserPreset(id, data) {
  if (!id) return null;
  const existing = await getUserPresetById(id);
  if (!existing) return null;

  const updated = {
    ...existing,
    name: typeof data.name === "string" && data.name.trim() ? data.name.trim() : existing.name,
    models: data.models !== undefined ? normalizeModels(data.models) : existing.models,
    description: data.description !== undefined ? String(data.description).trim() : existing.description,
    updatedAt: new Date().toISOString(),
  };

  await kv.set(id, updated);
  return updated;
}

/**
 * Duplicate a user preset.
 * @param {string} id
 * @returns {Promise<ComboUserPreset|null>}
 */
export async function duplicateUserPreset(id) {
  if (!id) return null;
  const existing = await getUserPresetById(id);
  if (!existing) return null;

  const now = new Date().toISOString();
  const duplicate = {
    id: uuidv4(),
    name: `${existing.name} (Copy)`,
    models: [...(existing.models || [])],
    description: existing.description || "",
    createdAt: now,
    updatedAt: now,
  };

  await kv.set(duplicate.id, duplicate);
  return duplicate;
}

/**
 * Delete a user preset by ID.
 * @param {string} id
 * @returns {Promise<boolean>}
 */
export async function deleteUserPreset(id) {
  if (!id) return false;
  const existing = await getUserPresetById(id);
  if (!existing) return false;
  await kv.remove(id);
  return true;
}

/**
 * Import a list of presets.
 * @param {Array<{ id?: string, name: string, models: string[], description?: string }>} presetsList
 * @param {{ overwrite?: boolean }} [options]
 * @returns {Promise<{ importedCount: number, skippedCount: number, presets: ComboUserPreset[] }>}
 */
export async function importUserPresets(presetsList, options = {}) {
  if (!Array.isArray(presetsList)) {
    throw new Error("presetsList must be an array");
  }

  const existingAll = await kv.getAll();
  const existingNames = new Set(Object.values(existingAll).map((p) => p?.name?.toLowerCase()).filter(Boolean));
  const imported = [];
  let skippedCount = 0;

  for (const item of presetsList) {
    if (!item || typeof item !== "object") {
      skippedCount++;
      continue;
    }
    const name = typeof item.name === "string" ? item.name.trim() : "";
    if (!name) {
      skippedCount++;
      continue;
    }

    let finalName = name;
    if (existingNames.has(name.toLowerCase()) && !options.overwrite) {
      finalName = `${name} (Imported ${new Date().toISOString().slice(0, 10)})`;
    }

    const now = new Date().toISOString();
    const preset = {
      id: uuidv4(),
      name: finalName,
      models: normalizeModels(item.models),
      description: typeof item.description === "string" ? item.description.trim() : "",
      createdAt: now,
      updatedAt: now,
    };

    await kv.set(preset.id, preset);
    existingNames.add(preset.name.toLowerCase());
    imported.push(preset);
  }

  return {
    importedCount: imported.length,
    skippedCount,
    presets: imported,
  };
}
