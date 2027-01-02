import { readFileSync, readdirSync, realpathSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { defineConfig, normalizePath, transformWithEsbuild } from 'vite';
import tailwind from '@tailwindcss/vite';
import { fileURLToPath } from 'node:url';
const src = normalizePath(fileURLToPath(new URL('./src/', import.meta.url)));
const catalogDir = `${src}public-providers/`;
const snapshot = `${src}public-catalog.v1.json`;
const invalid = path => { throw new Error(`Invalid public catalog at ${path}`); };
const scalar = {
  version: value => value === 1,
  bool: value => typeof value === 'boolean',
  u32: value => scalar.uint(value) && value < 2 ** 32,
  modelGlob: value => scalar.string(value) && /^\*?(?:[a-z0-9_.-]+\*){1,3}$/.test(value),
  modelKey: value => scalar.string(value) && /^[A-Za-z0-9@_./:\[\]-]+$/.test(value),
  overrideFormat: (value, schema) => schema.overrideFormats.includes(value),
  patternFormat: (value, schema) => schema.patternFormats.includes(value),
  uint: value => Number.isSafeInteger(value) && value >= 0,
  number: value => Number.isFinite(value) && value >= 0,
  string: value => typeof value === 'string' && !/[\x00-\x1f]/.test(value),
  nullableString: value => value === null || scalar.string(value),
  slug: value => scalar.string(value) && /^[a-z0-9][a-z0-9-]*$/.test(value),
  option: value => scalar.string(value) && /^[\w.-]+$/.test(value),
  kind: (value, schema) => schema.kinds.includes(value),
  payloadShape: value => value === 'fields',
  tts: value => value === 'tts',
};

function validate(value, rule, schema, path) {
  if (typeof rule === 'string' && Object.hasOwn(schema, rule)) rule = schema[rule];
  if (typeof rule === 'string') {
    if (!Object.hasOwn(scalar, rule) || !scalar[rule](value, schema)) invalid(path);
    return;
  }
  if (Array.isArray(rule)) {
    if (!Array.isArray(value)) invalid(path);
    value.forEach((item, i) => validate(item, rule[0], schema, `${path}[${i}]`));
    return;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(path);
  const keys = new Set(Object.keys(value));
  for (const [field, child] of Object.entries(rule)) {
    const optional = field.endsWith('?');
    const key = optional ? field.slice(0, -1) : field;
    if (keys.delete(key)) validate(value[key], child, schema, `${path}.${key}`);
    else if (!optional) invalid(path);
  }
  if (keys.size) invalid(path);
}

function validateThinking(rules, schema, providers) {
  const { patterns, formats, compatible, disabledLevel, defaultLevels } = rules;
  const fail = () => invalid('thinkingRules');
  const unique = items => items.length && new Set(items).size === items.length;
  const validFormats = new Set([...schema.patternFormats, ...schema.overrideFormats]);
  if (!unique(formats.map(row => row.format)) || formats.some(row => !validFormats.has(row.format))) fail();
  if (!unique(patterns.map(row => JSON.stringify([row.provider, row.pattern.toLowerCase()])))) fail();
  for (const { provider, pattern } of patterns) {
    if ((provider && !providers.includes(provider)) || !/^\*?[A-Za-z0-9_.-]+(?:\*[A-Za-z0-9_.-]+){0,2}\*?$/.test(pattern)) fail();
  }
  if (disabledLevel !== 'none' || compatible.providerPrefix !== 'openai-compatible-'
      || !unique(compatible.modelPrefixes) || compatible.modelPrefixes.some(prefix => !/^gpt-\d+(?:\.\d+)?$/.test(prefix))) fail();
  const allowed = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'thinking']);
  for (const { levels } of [...patterns, ...formats, compatible, { levels: defaultLevels }]) {
    if (!unique(levels) || levels.some(level => !allowed.has(level))) fail();
  }
}

function verifyCatalog(raw) {
  const read = key => {
    const path = `${catalogDir}${key}.json`;
    if (normalizePath(realpathSync(path)) !== path) invalid(key);
    return JSON.parse(readFileSync(path, 'utf8'));
  };
  const schema = read('schema');
  const privateKey = new RegExp(schema.patterns.privateKey);
  const privateText = new RegExp(schema.patterns.privateText, 'i');
  function checkPublic(value) {
    if (typeof value === 'string' && privateText.test(value)) invalid('private text');
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (privateKey.test(normalized) && !(key === 'usageApikey' && typeof child === 'boolean')
          && !(key === 'credentialForm' && child === 'aws' && ['bedrock', 'bedrock-xai'].includes(value.id))
          && !(key === 'credentialFallback' && typeof child === 'string')
          && !(key === 'upstreamModelId' && typeof child === 'string')
          && !(key === 'transport' && typeof child === 'string')
          && !/^accounts\/fireworks\/models\/[\w.-]+$/.test(key)) invalid('private field');
      checkPublic(key);
      checkPublic(child);
    }
  }
  const manifest = read('manifest');
  const { thinkingRules } = manifest;
  validate(manifest, 'manifest', schema, 'manifest');
  validateThinking(thinkingRules, schema, manifest.providers);
  const files = new Set(readdirSync(catalogDir).filter(name => name.endsWith('.json')));
  files.delete('manifest.json');
  files.delete('schema.json');
  const sources = new Map();
  const checked = [];
  for (const id of manifest.providers) {
    if (!files.delete(`${id}.json`)) invalid(id);
    const entry = read(id);
    validate(entry, 'source', schema, id);
    if (entry.provider.id !== id) invalid(id);
    // Only exact pinned metadata may bypass the generic secret and URL filters.
    const rest = { ...entry.provider, display: { ...entry.provider.display } };
    const metadata = {};
    for (const key of ['authHint', 'apiKeyOptionalWith', 'usageCredential']) {
      if (!Object.hasOwn(rest, key)) continue;
      metadata[key] = rest[key];
      delete rest[key];
    }
    for (const key of ['website', 'notice']) {
      if (!Object.hasOwn(rest.display, key)) continue;
      metadata[key] = rest.display[key];
      delete rest.display[key];
    }
    for (const [key, config] of Object.entries(rest)) {
      if (!config || typeof config !== 'object' || Array.isArray(config)) continue;
      const links = ['baseUrl', 'pricingUrl', 'pollUrl'].filter(field => Object.hasOwn(config, field));
      if (!links.length) continue;
      rest[key] = { ...config };
      metadata[key] = {};
      for (const field of links) {
        metadata[key][field] = config[field];
        delete rest[key][field];
      }
    }
    const pinned = Object.hasOwn(schema.publicAuth, id) ? schema.publicAuth[id] : {};
    if (!isDeepStrictEqual(metadata, pinned)) invalid(id);
    checked.push(rest);
    sources.set(id, entry);
  }
  if (files.size) invalid('manifest');
  const { providerAliases } = manifest;
  const primary = new Map([...sources].map(([id, entry]) => [entry.provider.alias, id]));
  for (const id of sources.keys()) primary.set(id, id);
  const secondary = new Set();
  for (const { alias, provider } of providerAliases) {
    if (!sources.has(provider) || secondary.has(alias) || (primary.has(alias) && primary.get(alias) !== provider)) {
      invalid('providerAliases');
    }
    secondary.add(alias);
  }
  const models = new Map(), pricing = new Map(), modelVoices = new Map();
  const { voiceLists } = manifest;
  const table = (rows, field) => {
    const entries = Object.fromEntries(rows.map(row => [row.id, row[field]]));
    if (Object.keys(entries).length !== rows.length) invalid(field);
    return entries;
  };
  for (const [id, entry] of sources) {
    const { alias } = entry.provider;
    if (entry.models || entry.modelsFrom) {
      if (models.has(alias) || (entry.models && entry.modelsFrom)) invalid(id);
      const rows = sources.get(entry.modelsFrom ?? id).models;
      if (rows.some(row => (row.kind === 'llm') !== !!row.caps)) invalid(id);
      models.set(alias, rows);
    }
    if (entry.pricing || entry.pricingFrom) {
      if (entry.pricing && entry.pricingFrom) invalid(id);
      const rates = table(sources.get(entry.pricingFrom ?? id).pricing, 'rate');
      const keys = manifest.pricing.filter(key => key === id || key === alias);
      if (!keys.length) invalid(id);
      for (const key of keys) {
        if (pricing.has(key)) invalid(id);
        pricing.set(key, rates);
      }
    }
    if (entry.tts) models.set(id, entry.tts);
    if (entry.ttsModels) models.set(`${id}-tts-models`, entry.ttsModels);
    if (entry.ttsOrder) {
      if (entry.ttsModels) invalid(id);
      const names = table(models.get(alias).filter(row => row.kind === 'tts'), 'name');
      models.set(`${id}-tts-models`, entry.ttsOrder.map(row => {
        if (!Object.hasOwn(names, row.id)) invalid(id);
        return { id: row.id, name: row.name ?? names[row.id], kind: 'tts' };
      }));
    }
    const { ttsConfig } = entry.provider;
    if (entry.ttsConfigRef) {
      if (!ttsConfig || ttsConfig.models) invalid(id);
      const ref = entry.ttsConfigRef;
      const target = ref.id ?? ttsConfig.defaultModel;
      const pool = models.get(`${id}-tts-models`) ?? models.get(alias) ?? [];
      const matches = pool.filter(row => row.kind === 'tts' && row.id === target);
      if (matches.length !== 1) invalid(id);
      ttsConfig.models = [{ id: target, name: ref.name ?? matches[0].name }];
    }
    if (ttsConfig?.models) table(ttsConfig.models, 'name');
    if ('ttsVoices' in entry) {
      if (!Object.hasOwn(voiceLists, entry.ttsVoices)) invalid(id);
      models.set(`${id}-tts-voices`, voiceLists[entry.ttsVoices]);
    }
    if (entry.modelVoices) {
      const ids = new Set(models.get(`${id}-tts-models`).map(row => row.id));
      for (const row of entry.modelVoices) {
        if (!ids.has(row.id) || (row.voices !== null && !Object.hasOwn(voiceLists, row.voices))) invalid(id);
      }
      modelVoices.set(id, table(entry.modelVoices, 'voices'));
    }
  }
  const ordered = (keys, map) => {
    if (keys.length !== map.size || new Set(keys).size !== map.size) invalid('order');
    return Object.fromEntries(keys.map(key => {
      if (!map.has(key)) invalid('order');
      return [key, map.get(key)];
    }));
  };
  const cn = 'codebuddy-cn';
  for (const [id, entry] of sources) {
    if (Object.hasOwn(entry, 'codeBuddyLookup') !== (id === cn)) invalid(id);
  }
  const regions = [cn, 'codebuddy-intl'].map(id => {
    const rows = sources.get(id).models;
    const byId = new Map(rows.map(row => [row.id, row]));
    if (byId.size !== rows.length) invalid(id);
    const overrides = new Map();
    for (const row of manifest.capabilityOverrides) {
      if (row.provider !== id) continue;
      const defaults = {
        vision: false, pdf: false, audioInput: false, videoInput: false, imageOutput: false,
        audioOutput: false, search: false, tools: true, reasoning: false, thinkingCanDisable: true,
        contextWindow: 200000, maxOutput: 64000,
      };
      overrides.set(row.model, Object.fromEntries(Object.entries(defaults).map(([key, fallback]) =>
        [key, row.caps[key] ?? fallback])));
    }
    return { byId, overrides };
  });
  const seen = new Set();
  const codeBuddyLookup = sources.get(cn).codeBuddyLookup.map(({ id, aliases, profile }) => {
    const keys = [id, ...aliases];
    if (!aliases.length || new Set(keys).size !== keys.length || keys.some(key => seen.has(key))) invalid(id);
    keys.forEach(key => seen.add(key));
    if (profile && (!aliases.includes(profile) || regions.some(region => region.byId.has(id)))) invalid(id);
    const model = regions[0].byId.get(profile ?? id);
    if (!model?.caps || !model.thinkingLevels) invalid(id);
    const { thinkingLevels } = model;
    const caps = profile ? regions[0].overrides.get(id) : model.caps;
    if (!caps) invalid(id);
    for (const { byId: region, overrides } of regions) {
      if (!profile && !region.has(id)) invalid(id);
      for (const key of keys) {
        const row = region.get(key);
        if (row && (!isDeepStrictEqual(row.caps, overrides.get(key) ?? caps) || !isDeepStrictEqual(row.thinkingLevels, thinkingLevels))) invalid(id);
      }
    }
    return { id, aliases, caps, thinkingLevels };
  });
  const { capabilityPatterns, capabilityOverrides, capabilityAliases, commandCodeTextOnly } = manifest;
  const scopes = new Set(capabilityOverrides.map(row => row.provider));
  const seenOverrides = new Set();
  if (!capabilityOverrides.length) invalid('capabilityOverrides');
  for (const { provider, model, caps } of capabilityOverrides) {
    const key = JSON.stringify([provider, model]);
    if (!Object.keys(caps).length || seenOverrides.has(key)) invalid('capabilityOverrides');
    seenOverrides.add(key);
  }
  const seenAliases = new Set();
  for (const { alias, provider } of capabilityAliases) {
    if (seenAliases.has(alias) || scopes.has(alias) || !scopes.has(provider)) invalid('capabilityAliases');
    seenAliases.add(alias);
  }
  if (!commandCodeTextOnly.length || new Set(commandCodeTextOnly).size !== commandCodeTextOnly.length) invalid('commandCodeTextOnly');
  const patterns = new Set();
  if (!capabilityPatterns.length) invalid('capabilityPatterns');
  for (const { pattern, caps } of capabilityPatterns) {
    const range = caps.thinkingRange;
    if (patterns.has(pattern) || !Object.keys(caps).length || (range && range.min > range.max)) invalid('capabilityPatterns');
    patterns.add(pattern);
  }
  const expected = {
    version: manifest.version, providers: [...sources.values()].map(entry => entry.provider),
    models: ordered([...manifest.models, ...manifest.tts], models), pricing: ordered(manifest.pricing, pricing),
    voiceLists, modelVoices: ordered(manifest.modelVoices, modelVoices), codeBuddyLookup, capabilityPatterns,
    capabilityOverrides, capabilityAliases, commandCodeTextOnly, thinkingRules, providerAliases,
  };
  checkPublic({ ...expected, providers: checked });
  if (JSON.stringify(JSON.parse(raw)) !== JSON.stringify(expected)) invalid('stale or invalid snapshot');
}

const webRoot = normalizePath(fileURLToPath(new URL('./', import.meta.url)));
const backendFile = /(?:^|[/\\])backend\.v1\.json$/i;
const cleanId = id => id.split(/[?#]/, 1)[0];

function checkFile(id) {
  if (id.includes('\0')) return;
  const file = normalizePath(cleanId(id).replace(/^\/@fs\//, '/').replace(/^\/([A-Za-z]:\/)/, '$1'));
  if (backendFile.test(file)) invalid('backend import');
  if (!/^(?:\/|[A-Za-z]:\/)/.test(file)) return;
  let real;
  try {
    real = normalizePath(realpathSync(file));
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return;
    throw error;
  }
  checkRealPath(real);
}

function checkRealPath(real) {
  if (backendFile.test(real) || !`${real}/`.startsWith(webRoot)) invalid('private import');
  if (real.startsWith(catalogDir)) invalid('source import');
}

function checkPublicDir(dir) {
  if (normalizePath(realpathSync(dir)) !== dir) invalid('public symlink');
  checkRealPath(dir);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isSymbolicLink()) invalid('public symlink');
    if (entry.isDirectory()) checkPublicDir(path);
    else if (entry.isFile()) checkRealPath(path);
    else invalid('unsupported public file');
  }
}

let buildPublicDir;
const catalogGuard = {
  name: 'public-catalog', enforce: 'pre',
  configResolved(config) {
    buildPublicDir = config.command === 'build' && config.build.copyPublicDir && config.publicDir;
  },
  buildStart() {
    // Vite copies public files without running resolveId or load.
    if (buildPublicDir) checkPublicDir(buildPublicDir);
    checkFile(snapshot);
    verifyCatalog(readFileSync(snapshot, 'utf8'));
  },
  async resolveId(source, importer, options) {
    if (source.startsWith('\0')) return;
    if (backendFile.test(cleanId(source))) invalid('backend import');
    const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
    if (resolved && !resolved.external) checkFile(resolved.id);
    return resolved;
  },
  load(id) { checkFile(id); },
  configureServer(server) {
    // Static and public files can bypass the plugin loader.
    server.middlewares.use((req, res, next) => {
      try {
        const path = decodeURIComponent(cleanId(req.url ?? '')).replace(/^\/+/, '');
        if (path.startsWith('@fs/')) checkFile(`/${path}`);
        else {
          checkFile(`${webRoot}${path}`);
          if (server.config.publicDir) checkFile(`${server.config.publicDir}/${path}`);
        }
      } catch {
        res.writeHead(403).end();
        return;
      }
      next();
    });
  },
  transform(code, id) {
    const file = cleanId(id);
    if (file.startsWith(catalogDir)) invalid('source import');
    if (file === snapshot) verifyCatalog(code);
  },
};

export default defineConfig({
  envPrefix: 'ROUTER_PUBLIC_',
  server: { fs: { strict: true, allow: [webRoot] } },
  // Leave descriptor headroom for Vite and esbuild under the 256 fd cap.
  build: {
    rollupOptions: { maxParallelFileOps: 32 },
    commonjsOptions: { include: [/node_modules/, /[/]src[/]shared[/]constants[/]mitmToolHosts[.]js$/] },
  },
  resolve: { alias: { '@': src.slice(0, -1) } },
  plugins: [catalogGuard, {name:'original-jsx', enforce:'pre', transform(code,id){
    if (id.startsWith(src) && id.endsWith('.js')) return transformWithEsbuild(code,id,{loader:'jsx',jsx:'automatic'});
  }},tailwind()],
  esbuild:{jsx:'automatic'}, optimizeDeps:{esbuildOptions:{loader:{'.js':'jsx'}}},
});
