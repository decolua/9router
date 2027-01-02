"""Generate the web snapshot and static Rust tables offline: python3 -IB tools/registry/generate.py [--check] [--import-registry] [--import-tts] [--import-pricing] [--import-thinking] [--import-capabilities] [--import-aliases]."""
import argparse
import json
import re
import stat
from contextlib import ExitStack
from tempfile import NamedTemporaryFile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / 'open-sse'
FLAGS = 'vision pdf audioInput videoInput imageOutput audioOutput search tools reasoning thinkingCanDisable'.split()
LIMITS = ('contextWindow', 'maxOutput')
LISTS = ('params', 'capabilities', 'responseFormats', 'thinkingLevels')
NUMBERS = ('dimensions', 'contextLength', 'maxOutputTokens')
PRICE_KEYS = ('MODEL_PRICING', 'PROVIDER_PRICING', 'PATTERN_PRICING', 'FREE_MODEL_NAMESPACES', 'ZERO_PRICING')


def unique(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError('duplicate JSON key')
    return result


def load(path, versioned=True, originals=None):
    if path.resolve() != path:
        raise ValueError('unexpected link')
    raw = path.read_bytes()
    if originals is not None and originals.setdefault(path, raw) != raw:
        raise ValueError('catalog changed during generation')
    data = json.loads(raw, object_pairs_hook=unique)
    if versioned and (type(data['version']) is not int or data['version'] != 1):
        raise ValueError('unsupported catalog version')
    return data


def quote(s):
    return json.dumps(s, ensure_ascii=False)


def record(name,fields,rest=''):
    parts = [re.sub('[A-Z]',lambda m:'_'+m[0].lower(),k)+': '+v for k, v in fields.items()]
    return name+' { '+', '.join(parts+([rest] if rest else []))+' }'


def check_rate(rate, nested=False):
    fields = {'input','output','cached','reasoning','cache_creation'}
    for key, value in rate.items():
        if key == 'long_context' and not nested:
            check_rate(value,True)
        elif not (key in fields or (nested and key == 'threshold')) or type(value) not in (float,int):
            raise ValueError('unexpected pricing field')


def check_public(value, private_keys, private_text):
    if isinstance(value, dict):
        for key, child in value.items():
            normalized = re.sub('[^a-z0-9]', '', key.lower())
            if (not (key == 'usageApikey' and type(child) is bool)
                    and not (key == 'credentialForm' and child == 'aws' and value.get('id') in ('bedrock', 'bedrock-xai'))
                    and not (key == 'credentialFallback' and type(child) is str)
                    and not (key == 'upstreamModelId' and type(child) is str)
                    and not (key == 'transport' and type(child) is str)
                    and not re.fullmatch(r'accounts/fireworks/models/[\w.-]+', key)
                    and private_keys.search(normalized)):
                raise ValueError('unexpected public catalog key')
            check_public(key, private_keys, private_text)
            check_public(child, private_keys, private_text)
    elif isinstance(value, list):
        for child in value:
            check_public(child, private_keys, private_text)
    elif isinstance(value, str) and private_text.search(value):
        raise ValueError('unexpected public catalog text')


def text(value):
    if not isinstance(value, str) or any(ord(c) < 32 for c in value):
        raise ValueError('invalid string')
    return quote(value)


def strings(values):
    if not isinstance(values, list) or not all(isinstance(x, str) and re.fullmatch(r'[\w.-]+', x) for x in values):
        raise ValueError('invalid catalog option')
    return '&' + quote(values)


def number(value):
    if type(value) is not int or value < 0:
        raise ValueError('invalid number')
    return f'Some({value})'


def boolean(value):
    if type(value) is not bool:
        raise ValueError('invalid flag')
    return quote(value)


def glob_pattern(pattern):
    return re.compile(re.escape(pattern).replace(r'\*', '.*'), re.I)


def capability_lookup(capabilities, vision=None):
    overrides = {(r.get('provider'), r['model']): r['caps'] for r in capabilities['capabilityOverrides']}
    aliases = {r['alias']: r['provider'] for r in capabilities['capabilityAliases']}
    text_only = {key.rsplit('/', 1)[-1] for key in capabilities['commandCodeTextOnly']}
    patterns = [(glob_pattern(r['pattern']), r['caps']) for r in capabilities['capabilityPatterns']]

    def lookup(owner, key):
        owner = aliases.get(owner, owner)
        base = key.rsplit('/', 1)[-1]
        scoped = overrides.get((owner, key)) or overrides.get((owner, base)) or overrides.get((owner, f'{owner}/{key}'))
        if scoped:
            return scoped
        if owner == 'commandcode':
            return dict(reasoning=True, format='commandcode', vision=base.lower() not in text_only,
                        contextWindow=1000000, maxOutput=200000)
        normalized = re.sub(r'^glm-([0-9]+)-([0-9]+)(?=-|$)', r'glm-\1.\2', base, flags=re.I)
        raw = next((overrides[None, k] for k in (base, key, normalized) if (None, k) in overrides), None)
        if raw is None:
            names = (normalized, key, re.sub(r'[\s_]+', '-', normalized))
            raw = next((v for pattern, v in patterns if any(map(pattern.fullmatch, names))), {})
        if vision and not raw.get('vision') and vision(key):
            return dict(raw, vision=True)
        return raw

    return lookup


def long_decode_rule(public):
    lookup = capability_lookup(public)
    return lambda owner, model: lookup(owner, model).get('longDecode', False)


def profile_key(model, owner, long_decode):
    caps = model['caps']
    public = {k: caps[k] for k in [*FLAGS, *LIMITS]}
    if not all(type(public[k]) is bool for k in FLAGS) or not all(type(public[k]) is int and public[k] >= 0 for k in LIMITS):
        raise ValueError('invalid capabilities')
    public['longDecode'] = long_decode(owner, model['id'])
    return quote(public)


def model_slice(entries, profiles, options, owner, long_decode, redirects=()):
    targets = {}
    for redirect in redirects:
        i = redirect['index']
        if type(i) is not int or not 0 <= i < len(entries) or i in targets or not redirect['upstream']:
            raise ValueError('invalid upstream index or target')
        if any(entries[i][k] != redirect[k] for k in ('id', 'kind')):
            raise ValueError('upstream model mismatch')
        targets[i] = redirect['upstream']
    rows = []
    for i, model in enumerate(entries):
        row = {k: text(model[k]) for k in ('id', 'name', 'kind')}
        row['upstream'] = text(targets.get(i, ''))
        row['caps'] = 'None'
        if model['kind'] == 'llm':
            idx = profiles.setdefault(profile_key(model, owner, long_decode), len(profiles))
            row['caps'] = f'Some(&CAPS[{idx}])'
        opts = {}
        for k in (*LISTS[:3], *NUMBERS, 'quotaFamily', 'thinkingLevels'):
            if k not in model:
                continue
            if k in LISTS:
                opts[k] = strings(model[k])
            elif k in NUMBERS:
                opts[k] = number(model[k])
            else:
                opts[k] = 'Some(' + text(model[k]) + ')'
        row['options'] = 'Options::EMPTY'
        if opts:
            value = record('Options', opts, '..Options::EMPTY')
            idx = options.setdefault(value, len(options))
            row['options'] = f'OPTIONS_{idx}'
        rows.append('        '+record('Model',row)+',\n')
    return '&[\n'+''.join(rows)+'    ]'


def model_fetchers(public, backend):
    supported = {'openrouter-free', 'opencode-free', 'opencode-go',
                 'minimax-code', 'airforce-free', 'nous-free'}
    configs = backend['modelsFetcher']
    enabled, rows = set(), []
    for owner, config in configs.items():
        if set(config) != {'url', 'type'} or config['type'] not in supported | {'openai'}:
            raise ValueError('invalid suggestion filter')
        url, kind = config['url'], config['type']
        if kind == 'minimax-code':
            if url not in ('https://agent.minimax.cn/mavis/api/v1/models?region=cn&buildEnv=prod',
                           'https://agent.minimax.io/mavis/api/v1/models?region=en&buildEnv=prod'):
                raise ValueError('invalid MiniMax catalog')
        elif not re.fullmatch(r'https://(?:[a-z0-9-]+\.)+[a-z]{2,}/(?:[a-z0-9-]+/)*(?:models|api\.json)', url):
            raise ValueError('invalid suggestion URL')
        if kind in supported:
            enabled.add(owner)
        rows.append(f'            {text(owner)} => Some(({text(url)}, {text(kind)})),\n')
    providers = {p['id']: p for p in public['providers']}
    if configs.keys() - providers.keys() or any(p.get('modelsFetcher', False) != (k in enabled)
                                             for k, p in providers.items()):
        raise ValueError('inconsistent suggestion support')
    return ("impl Provider {\n    pub fn models_fetcher(id: &str) -> Option<(&'static str, &'static str)> {\n"
            '        match id {\n' + ''.join(rows) + '            _ => None,\n        }\n    }\n}\n')


def registry(public, backend):
    profiles = {}
    options = {}
    long_decode = long_decode_rule(public)
    field_models = []
    rows = []
    models = public['models']
    tts = backend['tts']
    aliases = {p['alias'] for p in public['providers']}
    if len(set(tts)) != len(tts) or models.keys() - aliases - set(tts):
        raise ValueError('unexpected model group')
    transports = backend['transport'].copy()
    redirects = backend['upstreams'].copy()
    seen = set()
    for p in public['providers']:
        owner, alias = p['id'], p['alias']
        if owner in seen:
            raise ValueError('duplicate provider')
        seen.add(owner)
        transport = transports.pop(owner, {})
        urls = transport.get('urls', [])
        if not isinstance(urls, list) or any(re.search(r'[?@#\s]', url) for url in urls):
            raise ValueError('invalid transport')
        for url in urls:
            text(url)
        fields = dict(id=text(owner), alias=text(alias), name=text(p['display']['name']),
                      endpoint=text(urls[0] if urls else ''), format=text(transport.get('format', '')),
                      alternates='&'+quote(urls[1:]), hidden=boolean(p.get('hidden', False)),
                      force_stream=boolean(transport.get('forceStream', False)),
                      auth_modes=strings(p.get('authModes', [])), service_kinds=strings(p.get('serviceKinds', ['llm'])),
                      hidden_kinds=strings(p.get('hiddenKinds', [])), ui_alias=text(p.get('uiAlias', alias)),
                      category=text(p['category']), media_priority=number(p['mediaPriority']) if 'mediaPriority' in p else 'None')
        fields['models'] = 'None'
        # Flat TTS groups may share a provider alias without defining provider models.
        if alias in models and alias not in tts:
            for model in models[alias]:
                if model.get('payloadShape') == 'fields':
                    if model['kind'] != 'systemone':
                        raise ValueError('unexpected payload shape for model kind')
                    field_models.append(f"({text(owner)}, {text(model['id'])})")
            fields['models'] = 'Some(' + model_slice(models[alias], profiles, options, owner, long_decode, redirects.pop(owner, [])) + ')'
        rows.append('    ' + record('Provider', fields) + ',\n')
    if transports or redirects:
        raise ValueError('unmatched backend provider')
    voice_rows = ''.join('    ('+text(k)+', '+model_slice(models[k], profiles, options, k, long_decode)+'),\n' for k in tts)
    lookups = []
    for entry in public['codeBuddyLookup']:
        keys = ' | '.join(map(text, [entry['id'], *entry['aliases']]))
        idx = profiles.setdefault(profile_key(entry, BUDDY[0], long_decode), len(profiles))
        lookups.append(f'            {keys} => Some(&CAPS[{idx}]),\n')
    option_rows = ''.join(f'const OPTIONS_{idx}: Options = {value};\n' for value, idx in options.items())
    caps_rows = ''.join('    '+record('Caps',{k:quote(v) for k, v in json.loads(raw).items()})+',\n' for raw in profiles)
    alias_rows = ''.join(f"    ({text(row['alias'])}, {text(row['provider'])}),\n"
                         for row in public['providerAliases'])
    fields = '&[' + ', '.join(field_models) + ']'
    return ('use super::{Caps, Model, Options, Provider};\nstatic CAPS: &[Caps] = &[\n'+caps_rows+
            '];\n'+option_rows+'pub static ALL: &[Provider] = &[\n'+''.join(rows)+
            '];\npub(super) static TTS: &[(&str, &[Model])] = &[\n'+voice_rows+'];\n'
            'pub(super) static PROVIDER_ALIASES: &[(&str, &str)] = &[\n'+alias_rows+'];\n'
            'impl Provider {\n    pub fn systemone_fields(&self, id: &str) -> bool {\n'
            f'        const MODELS: &[(&str, &str)] = {fields};\n'
            '        MODELS.contains(&(self.id, id))\n    }\n}\n'
            'impl Caps {\n    pub fn codebuddy(id: &str) -> Option<&\'static Self> {\n        match id {\n'
            + ''.join(lookups) + '            _ => None,\n        }\n    }\n}\n')


def prices(public, backend):
    for rates in public['pricing'].values():
        for rate in rates.values():
            check_rate(rate)
    data = {k: public['pricing'] if k == 'PROVIDER_PRICING' else backend['pricing'][k] for k in PRICE_KEYS}
    raw = json.dumps(data, indent=2, allow_nan=False)
    if '"##' in raw:
        raise ValueError('invalid pricing literal')
    return 'pub(super) const PRICES: &str = r##"'+raw+'"##;\n'


SRC = ROOT / 'web/src'
BACKEND = OUT / 'providers/registry/backend.v1.json'
PUBLIC = SRC / 'public-providers'
SNAPSHOT = SRC / 'public-catalog.v1.json'


def validate(value, rule, schema, path):
    if isinstance(rule, str) and rule in schema:
        rule = schema[rule]
    if type(rule) is list and type(value) is list:
        for i, item in enumerate(value):
            validate(item, rule[0], schema, f'{path}[{i}]')
        return
    if type(rule) is dict and type(value) is dict:
        allowed = {key.rstrip('?'): child for key, child in rule.items()}
        required = {key for key in rule if not key.endswith('?')}
        if required <= value.keys() <= allowed.keys():
            for key, item in value.items():
                validate(item, allowed[key], schema, path + '.' + key)
            return
    if type(rule) is str:
        if rule == 'bool' and type(value) is bool:
            return
        if rule == 'u32' and type(value) is int and 0 <= value < 2**32:
            return
        if rule == 'uint' and type(value) is int and 0 <= value <= 9007199254740991:
            return
        if rule == 'number' and type(value) in (int, float) and 0 <= value < float('inf'):
            return
        if rule == 'version' and type(value) is int and value == 1:
            return
        if rule == 'nullableString' and value is None:
            return
        if type(value) is str:
            text(value)
            if rule in ('string', 'nullableString') or (rule == 'tts' and value == 'tts'):
                return
            if rule == 'slug' and re.fullmatch('[a-z0-9][a-z0-9-]*', value):
                return
            if rule == 'option' and re.fullmatch('[A-Za-z0-9_.-]+', value):
                return
            if rule == 'modelGlob' and re.fullmatch(r'\*?(?:[a-z0-9_.-]+\*){1,3}', value):
                return
            if rule == 'modelKey' and re.fullmatch(r'[A-Za-z0-9@_./:\[\]-]+', value):
                return
            if rule == 'overrideFormat' and value in schema['overrideFormats']:
                return
            if rule == 'patternFormat' and value in schema['patternFormats']:
                return
            if rule == 'payloadShape' and value == 'fields':
                return
            if rule == 'kind' and value in schema['kinds']:
                return
    raise ValueError('invalid public field at ' + path)


def ordered(order, table):
    if len(order) != len(table) or set(order) != table.keys():
        raise ValueError('manifest and public tables disagree')
    return {key: table[key] for key in order}


def checked_provider(provider, schema):
    # Only exact pinned metadata may bypass the generic secret and URL filters.
    rest = dict(provider, display=provider['display'].copy())
    metadata = {key: rest.pop(key) for key in ('authHint', 'apiKeyOptionalWith', 'usageCredential') if key in rest}
    for key in ('website', 'notice'):
        if key in rest['display']:
            metadata[key] = rest['display'].pop(key)
    for key, config in rest.items():
        if not isinstance(config, dict):
            continue
        links = {field: config[field] for field in ('baseUrl', 'pricingUrl', 'pollUrl') if field in config}
        if links:
            metadata[key] = links
            rest[key] = {field: value for field, value in config.items() if field not in links}
    if metadata != schema['publicAuth'].get(provider['id'], {}):
        raise ValueError('invalid public auth metadata')
    return rest


BUDDY = ('codebuddy-cn', 'codebuddy-intl')


def public_caps(raw):
    defaults = dict.fromkeys(FLAGS, False)
    defaults.update(tools=True, thinkingCanDisable=True, contextWindow=200000, maxOutput=64000)
    return {key: raw.get(key, default) for key, default in defaults.items()}


def codebuddy_lookup(sources, overrides):
    owners = BUDDY
    scoped = {(r['provider'], r['model']): public_caps(r['caps']) for r in overrides if r.get('provider') in owners}
    if [key for key, src in sources.items() if 'codeBuddyLookup' in src] != [owners[0]]:
        raise ValueError('invalid CodeBuddy lookup owner')
    tables = [unique([(m['id'], m) for m in sources[key]['models']]) for key in owners]
    result, seen = [], set()
    for row in sources[owners[0]]['codeBuddyLookup']:
        target, aliases = row['id'], row['aliases']
        keys = [target, *aliases]
        if not aliases or len(set(keys)) != len(keys) or seen.intersection(keys):
            raise ValueError('ambiguous CodeBuddy lookup')
        seen.update(keys)
        profile = row.get('profile', target)
        if 'profile' in row and (profile not in aliases or any(target in t for t in tables)):
            raise ValueError('invalid hidden CodeBuddy profile')
        model = tables[0][profile]
        fields = {key: model[key] for key in ('caps', 'thinkingLevels') if key in model}
        if 'profile' in row:
            if (owners[0], target) not in scoped:
                raise ValueError('missing hidden CodeBuddy capabilities; import capabilities again')
            fields['caps'] = scoped[owners[0], target]
        for owner, table in zip(owners, tables):
            if 'profile' not in row and target not in table:
                raise ValueError('missing CodeBuddy target')
            for key in keys:
                expected = scoped.get((owner, key), fields['caps'])
                if key in table and (table[key]['caps'] != expected or table[key].get('thinkingLevels') != fields.get('thinkingLevels')):
                    raise ValueError('inconsistent CodeBuddy profile')
        result.append(dict(id=target, aliases=aliases, **fields))
    return result


def import_aliases(providers, directory):
    rows = []
    for owner in providers:
        path = directory / (owner + '.js')
        if path.resolve() != path or not path.is_file():
            raise ValueError('invalid provider source')
        # Accept only literal public fields at the registry object's indentation.
        found_id = found_aliases = False
        with path.open('rb') as stream:
            for line in stream:
                if re.match(rb'^  id\b', line):
                    if found_id or line.strip() != f'id: "{owner}",'.encode():
                        raise ValueError('unexpected provider identity')
                    found_id = True
                if not re.match(rb'^  aliases\b', line):
                    continue
                if found_aliases or not found_id or not line.startswith(b'  aliases: ['):
                    raise ValueError('unexpected provider aliases')
                found_aliases = True
                literal = line[len(b'  aliases: '):].strip()
                while not literal.endswith(b'],'):
                    part = next(stream, b'').strip()
                    if not re.fullmatch(rb'"[a-z0-9-]+",?|\],', part):
                        raise ValueError('invalid provider alias literal')
                    literal += part
                if not re.fullmatch(rb'\["[a-z0-9-]+"(?:, *"[a-z0-9-]+")*,?\],', literal):
                    raise ValueError('invalid provider alias list')
                rows.extend(dict(alias=name.decode('ascii'), provider=owner)
                            for name in re.findall(rb'"([a-z0-9-]+)"', literal))
        if not found_id:
            raise ValueError('missing provider identity')
    return rows


def check_provider_aliases(rows, sources):
    names = {src['provider']['alias']: owner for owner, src in sources.items()}
    names.update((owner, owner) for owner in sources)
    seen = set()
    for row in rows:
        key, owner = row['alias'], row['provider']
        if owner not in sources or key in seen or names.get(key, owner) != owner:
            raise ValueError('unknown, duplicate or conflicting provider alias')
        seen.add(key)


def read_js(name):
    path = ROOT.parent / 'open-sse' / name
    if path.resolve() != path or not path.is_file():
        raise ValueError('unexpected offline source')
    return path.read_text(encoding='utf-8')


def pricing_tables(schema):
    js = read_js('providers/pricing.js')
    # Pin the unparsed runtime so no new declaration or mutation can escape validation.
    from hashlib import sha256
    block, end, rest = js.partition('const patternRegexCache = new Map();')
    runtime_hash = 'b3f77d6c82a2753c47ed4d97dbc5257c6207e99b6fa9833aff58fcb519ef325b'
    if not end or sha256(rest.encode()).hexdigest() != runtime_hash:
        raise ValueError('unexpected pricing boundary or runtime')
    predicate = """export function isFreeModel(model) {
  if (!model) return false;
  const lower = String(model).toLowerCase();
  return FREE_MODEL_NAMESPACES.some((ns) => lower.startsWith(ns));
}"""
    tokens = re.findall(re.escape(predicate) + r'|//[^\n\u2028\u2029]*|/\*[\s\S]*?\*/|"[A-Za-z0-9_./:@*+\[\]-]+"|[A-Za-z_]\w*|(?:0|[1-9]\d*)(?:\.\d+)?|\.\.\.|\S', block, re.ASCII)
    tokens = [t for t in reversed(tokens) if not t.startswith(('//', '/*'))]
    if tokens.count(predicate) != 1:
        raise ValueError('unexpected free-model predicate')
    refs, exports = {}, set()

    def take(expected=None):
        if not tokens or (expected and tokens[-1] != expected):
            raise ValueError('unsupported pricing expression')
        return tokens.pop()

    def key(quoted=False):
        token = take()
        if quoted and token.startswith('"'):
            return json.loads(token)
        if not re.fullmatch('[a-zA-Z][a-zA-Z0-9_]*', token):
            raise ValueError('invalid pricing name')
        return token

    def value():
        token = take()
        if token in ('{', '['):
            items, close = [], '}' if token == '{' else ']'
            while tokens and tokens[-1] != close:
                if close == ']':
                    items.append(value())
                elif tokens[-1] == '...':
                    take()
                    items.extend(value().items())
                else:
                    name = key(quoted=True)
                    take(':')
                    items.append((name, value()))
                if tokens and tokens[-1] != close:
                    take(',')
            take(close)
            return unique(items) if close == '}' else items
        if token.startswith('"') or token[0].isdigit():
            return json.loads(token)
        if token not in refs:
            raise ValueError('unknown pricing reference')
        result = refs[token]
        if tokens and tokens[-1] in ('.', '['):
            op = take()
            if op == '[' and not tokens[-1].startswith('"'):
                raise ValueError('dynamic pricing reference')
            result = result[key(quoted=op == '[')]
            if op == '[':
                take(']')
        return result

    while tokens:
        if tokens[-1] == predicate:
            take()
            continue
        if tokens[-1] == 'PROVIDER_PRICING':
            table = refs[take()]
            take('.')
            name = key()
            take('=')
            if name in table or tokens[-1] != 'PROVIDER_PRICING':
                raise ValueError('invalid pricing alias')
            table[name] = value()
        else:
            exported = tokens[-1] == 'export'
            if exported:
                take()
            take('const')
            name = key()
            if name in refs or exported != (name in PRICE_KEYS) or (not exported and not name.endswith('Pricing')):
                raise ValueError('unexpected pricing declaration')
            if exported:
                exports.add(name)
            take('=')
            refs[name] = value()
        take(';')
    if exports != set(PRICE_KEYS):
        raise ValueError('missing pricing declaration')
    data = {k: refs[k] for k in PRICE_KEYS}
    for table in [data['MODEL_PRICING'], *data['PROVIDER_PRICING'].values()]:
        if not table:
            raise ValueError('empty price table')
        for model, rate in table.items():
            validate(model, 'modelKey', schema, 'model')
            validate(rate, 'rate', schema, 'price')
    patterns = data['PATTERN_PRICING']
    validate(patterns, [dict(pattern='string', pricing='rate')], schema, 'patterns')
    namespaces = data['FREE_MODEL_NAMESPACES']
    validate(namespaces, ['string'], schema, 'namespaces')
    zero = data['ZERO_PRICING']
    validate(zero, 'rate', schema, 'zero')
    if (not patterns or not namespaces or any(zero.values()) or not all(ns.endswith('/') for ns in namespaces)
            or any(not re.fullmatch(r'[A-Za-z0-9_./:*+-]+', row['pattern']) for row in patterns)):
        raise ValueError('invalid pricing defaults')
    return data


def replace_pricing(path, updated):
    raw = path.read_bytes().decode('utf-8')
    fields = list(re.finditer(r'^  "pricing": ', raw, re.M))
    if len(fields) != 1:
        raise ValueError('unexpected pricing field layout')
    start = fields[0].end()
    _, end = json.JSONDecoder().raw_decode(raw, start)
    newline = '\r\n' if '\r\n' in raw else '\n'
    prices = json.dumps(updated['pricing'], ensure_ascii=False, indent=2, allow_nan=False)
    result = raw[:start] + prices.replace('\n', newline + '  ') + raw[end:]
    if quote(json.loads(result, object_pairs_hook=unique)) != quote(updated):
        raise ValueError('unexpected pricing update')
    return result


def import_pricing(manifest, backend, read, outputs):
    data = pricing_tables(read('schema'))
    tables = data.pop('PROVIDER_PRICING')
    if list(tables) != manifest['pricing'] or data.keys() != backend['pricing'].keys():
        raise ValueError('unexpected pricing layout')
    if quote(backend['pricing']) != quote(data):
        backend['pricing'] = data
        outputs[BACKEND] = replace_pricing(BACKEND, backend)
    updates = {}
    for owner in manifest['providers']:
        src = read(owner)
        if 'pricing' not in src:
            continue
        rates = tables.get(owner, tables.get(src['provider']['alias']))
        rows = [dict(id=model, rate=rate) for model, rate in rates.items()]
        if quote(src['pricing']) == quote(rows):
            continue
        src['pricing'] = rows
        updates[owner] = src
        path = PUBLIC / (owner + '.json')
        outputs[path] = replace_pricing(path, src)
    return updates, tables


# Tokenize without interpreting skipped expressions or expanding template strings.
JS_TOKEN = re.compile(r'''\s+|//[^\n\r\u2028\u2029]*|/\*[\s\S]*?\*/|"(?:[^"\\\n\r]|\\.)*"|'(?:[^'\\\n\r]|\\.)*'|`(?:[^`\\]|\\.)*`|\.\.\.|[a-zA-Z_$][\w$]*|[0-9]+(?:\.[0-9]+)?|.''', re.ASCII)


def js_tokens(js):
    tokens = []
    for match in JS_TOKEN.finditer(js):
        t = match[0]
        if t.isspace() or t.startswith(('//', '/*')):
            continue
        if t in ('"', "'", '`', '/'):
            raise ValueError('unsupported registry token')
        tokens.append(t)
    return tokens


def members(tokens, opening):
    pairs = {'{': '}', '[': ']', '(': ')'}
    if not tokens or tokens[0] != opening or tokens[-1] != pairs[opening]:
        raise ValueError('expected registry literal')
    stack, start = [], 1
    for i in range(1, len(tokens)-1):
        t = tokens[i]
        if t in pairs:
            stack.append(pairs[t])
        elif t in pairs.values():
            if not stack or stack.pop() != t:
                raise ValueError('unbalanced registry literal')
        elif t == ',' and not stack:
            if i == start:
                raise ValueError('empty registry field')
            yield tokens[start:i]
            start = i+1
    if stack:
        raise ValueError('unfinished registry literal')
    if start < len(tokens)-1:
        yield tokens[start:-1]


def properties(tokens, key_pattern=r'[A-Za-z_][A-Za-z_0-9-]*'):
    def pair(item):
        if len(item) < 3 or item[1] != ':':
            raise ValueError('unsupported registry property')
        key = item[0]
        if key.startswith('"'):
            key = json.loads(key)
        if not re.fullmatch(key_pattern, key):
            raise ValueError('invalid registry key')
        return key, item[2:]
    return unique([pair(item) for item in members(tokens, '{')])


def project(tokens, rule, refs):
    if tuple(tokens) in refs:
        return refs[tuple(tokens)]
    if rule == 'string' and len(tokens) > 1 and len(tokens) % 2 and all(t == '+' for t in tokens[1::2]):
        return ''.join(project([t], 'string', {}) for t in tokens[::2])
    if len(tokens) == 1 and tokens[0].startswith("'") and '\\' not in tokens[0]:
        return tokens[0][1:-1]
    if isinstance(rule, dict):
        fields = properties(tokens)
        return {key: project(fields[key], child, refs) for name, child in rule.items()
                if (key := name.rstrip('?')) in fields}
    if isinstance(rule, list):
        result = []
        for item in members(tokens, '['):
            if item[0] == '...':
                result.extend(project(item[1:], rule, refs))
            else:
                result.append(project(item, rule[0], refs))
        return result
    if len(tokens) == 1 and (tokens[0].startswith('"') or tokens[0] in ('true', 'false') or tokens[0].isdigit() or re.fullmatch(r'\d+\.\d+', tokens[0])):
        return json.loads(tokens[0])
    raise ValueError('unsupported public expression')


def import_tts(manifest, read, outputs):
    import hashlib
    js = read_js('config/ttsModels.js')
    prefix, sep, helpers = js.partition('export function')
    if hashlib.sha256((sep + helpers).encode()).hexdigest() != '64467ada590adb9bcc5d1de8bc6b929071b1acdeca91130df948145c9aff55a2':
        raise ValueError('review TTS builder and fallback semantics')
    tokens = js_tokens(prefix)

    def take(expected):
        pattern = js_tokens(expected)
        if tokens[:len(pattern)] != pattern:
            raise ValueError('unexpected TTS declaration')
        del tokens[:len(pattern)]

    def declaration(name, suffix=''):
        take('const ' + name + ' =')
        end = tokens.index(';')
        value = tokens[:end]
        del tokens[:end + 1]
        if suffix:
            pattern = js_tokens(suffix)
            if value[-len(pattern):] != pattern:
                raise ValueError('unexpected TTS mapping')
            value = value[:-len(pattern)]
        return value

    def string(expr):
        value = project(expr, 'string', {})
        if not isinstance(value, str) or not value.strip():
            raise ValueError('invalid TTS string')
        return value

    def row(expr, typed=True):
        fields = properties(expr)
        if typed and string(fields.pop('type')) != 'tts' or fields.keys() != {'id', 'name'}:
            raise ValueError('unexpected TTS fields')
        return dict(id=string(fields['id']), name=string(fields['name']), kind='tts')

    def checked(rows):
        if not rows or len({r['id'] for r in rows}) != len(rows):
            raise ValueError('empty or duplicate TTS list')
        return rows

    def rows(expr, typed=True):
        return checked([row(item, typed) for item in members(expr, '[')])

    take('import { GOOGLE_TTS_LANGUAGES } from "./googleTtsLanguages.js";')
    pool = {key: row(expr, False) for key, expr in properties(declaration('VOICES')).items()}
    take('const v = (...keys) => keys.map((k) => ({ ...VOICES[k], type: "tts" }));')
    lists = {}
    for name in ('VOICES_STANDARD', 'VOICES_FULL'):
        expr = declaration(name)
        if expr[:1] != ['v']:
            raise ValueError('unsupported voice selector')
        lists[name] = checked([pool[string(item)] for item in members(expr[1:], '(')])

    def mapped(name, suffix, capitalize=False):
        ids = [string(item) for item in members(declaration(name, suffix), '[')]
        if capitalize and not all(key.isascii() for key in ids):
            raise ValueError('unsupported voice capitalization')
        lists[name] = checked([dict(id=k, name=k[0].upper()+k[1:] if capitalize else k, kind='tts') for k in ids])

    mapped('GEMINI_VOICES', '.map((id) => ({ id, name: id, type: "tts" }))')
    lists['MIMO_VOICES'] = rows(declaration('MIMO_VOICES', '.map((v) => ({ type: "tts", ...v }))'), False)
    lists['PHONON_VOICES_FULL'] = rows(declaration('PHONON_VOICES_FULL', '.map((v) => ({ ...v, type: "tts" }))'), False)
    lists['PHONON_DEFAULT_VOICE'] = rows(declaration('PHONON_DEFAULT_VOICE'))
    mapped('OPENROUTER_ELEVENLABS_VOICES', '.map(id => ({ id, name: id[0].toUpperCase() + id.slice(1), type: "tts" }))', True)
    take('export')
    configs = properties(declaration('TTS_MODELS_CONFIG'))
    if tokens or configs.keys() - set(manifest['providers']):
        raise ValueError('unexpected TTS inventory')
    tokens = js_tokens(read_js('config/googleTtsLanguages.js'))
    take('export')
    languages = rows(declaration('GOOGLE_TTS_LANGUAGES'))
    if tokens:
        raise ValueError('unexpected language declaration')
    manifest['voiceLists'] = ordered(manifest['voiceLists'], lists)

    def reference(expr):
        key, = expr
        if key not in lists:
            raise ValueError('unknown static voice list')
        return key

    updates, groups, owners = {}, [], []
    for owner, expr in configs.items():
        config = properties(expr)
        src = read(owner)
        fields = {}
        if 'models' in config:
            models = rows(config.pop('models'))
            groups.append(owner + '-tts-models')
            names = {r['id']: r['name'] for r in src.get('models', []) if r['kind'] == 'tts'}
            if names:
                fields['ttsOrder'] = [dict(id=r['id']) if names[r['id']] == r['name'] else
                                      dict(id=r['id'], name=r['name']) for r in models]
            else:
                fields['ttsModels'] = models
            if 'voices' in config:
                mapping = properties(config.pop('voices'), r'[A-Za-z0-9_./:-]+')
                if mapping.keys() != {r['id'] for r in models}:
                    raise ValueError('review partial TTS fallback')
                owners.append(owner)
                fields['modelVoices'] = [dict(id=k, voices=None if v == ['[', ']'] else reference(v))
                                         for k, v in mapping.items()]
            if 'allVoices' in config:
                fields['ttsVoices'] = reference(config.pop('allVoices'))
                groups.append(owner + '-tts-voices')
        else:
            defaults = config.pop('defaults')
            fields['tts'] = languages if defaults == ['GOOGLE_TTS_LANGUAGES'] else rows(defaults)
            groups.append(owner)
        if config:
            raise ValueError('unsupported TTS configuration')
        for key in ('tts', 'ttsModels', 'ttsOrder', 'modelVoices', 'ttsVoices'):
            if key not in fields:
                src.pop(key, None)
        src.update(fields)
        updates[owner] = src
        outputs[PUBLIC / (owner + '.json')] = json.dumps(src, ensure_ascii=False, indent=2, allow_nan=False) + '\n'
    if groups != manifest['tts'] or owners != manifest['modelVoices']:
        raise ValueError('review TTS group order')
    return updates


def registry_order():
    tokens = js_tokens(read_js('providers/registry/index.js'))
    imports = []
    while tokens[:1] == ['import']:
        _, var, keyword, path, end = tokens[:5]
        match = re.fullmatch(r'"\./([a-z0-9-]+)\.js"', path)
        if keyword != 'from' or end != ';' or not match or not re.fullmatch(r'p\d+[a-z]*', var):
            raise ValueError('unexpected registry import')
        imports.append((var, match[1]))
        tokens = tokens[5:]
    if tokens[:2] != ['export', 'default'] or tokens[-1:] != [';']:
        raise ValueError('unexpected registry index')
    table = unique(imports)
    order = [table[var] for var, in members(tokens[2:-1], '[')]
    if len(order) != len(table) or len(set(order)) != len(order):
        raise ValueError('ambiguous registry order')
    return order


def pinned_js(name, digest):
    from hashlib import sha256
    js = read_js(name)
    if sha256(js.encode()).hexdigest() != digest:
        raise ValueError('review offline helper: ' + name)
    return js


def codebuddy_snapshot():
    helper = pinned_js('providers/codebuddyCatalog.js', 'fde375ba8231d1c3593b2892816006a14d008b5d3f0badb3d763977d437d5abe')
    snapshot = js_tokens(read_js('providers/codebuddyModelData.js'))
    if snapshot[:4] != ['export','const','CODEBUDDY_MODELS_SNAPSHOT','='] or snapshot[-1] != ';':
        raise ValueError('unexpected CodeBuddy source')
    rows = json.loads(' '.join(snapshot[4:-1]), object_pairs_hook=unique)
    return helper, unique([(row['id'], row) for row in rows])


def codebuddy_models(owner, helper, snapshot):
    rows = snapshot.values()
    unavailable = json.loads(helper.split('const UNAVAILABLE_MODEL_IDS = new Set(')[1].split(');')[0])
    legacy = properties(js_tokens(helper.split('const LEGACY_PUBLISHED_MODELS = ')[1].split(';')[0]))

    def positive(value):
        return type(value) in (float, int) and 0 < value < float('inf')
    result = {}
    for row in rows:
        key = row.get('id')
        if (isinstance(key, str) and key != 'default' and key not in unavailable and row.get('supportsToolCall') is True
                and positive(row.get('maxInputTokens')) and positive(row.get('maxOutputTokens'))):
            result.setdefault(key, dict(id=key, name=row.get('name') or key))
    for row in project(legacy[owner], [{'id':'string','name':'string'}], {}):
        if row['id'] not in unavailable:
            result.setdefault(row['id'], row)
    return list(result.values())


def registry_entry(owner, schema, buddy):
    tokens = js_tokens(read_js('providers/registry/' + owner + '.js'))
    if tokens[-1] == ';':
        tokens.pop()
    starts = [i for i,t in enumerate(tokens) if t == 'export' and tokens[i+1:i+2] == ['default']]
    if len(starts) != 1:
        raise ValueError('unexpected provider export')
    prefix = tokens[:starts[0]]
    # Restrict entire initializers, including fields omitted from the public projection.
    cursor = 0
    bindings = set()
    while cursor < len(prefix):
        stop = prefix.index(';', cursor)
        statement = prefix[cursor:stop]
        cursor = stop + 1
        if statement[:2] == ['import', '{'] and statement[-3:-1] == ['}', 'from'] and statement[-1].startswith('"'):
            for name, in members(statement[1:-2], '{'):
                if not re.fullmatch(r'[a-zA-Z_$][\w$]*', name, re.ASCII):
                    raise ValueError('unsupported registry import')
            continue
        if statement[:1] == ['export']:
            statement = statement[1:]
        if (statement[:1] != ['const'] or statement[2:3] != ['='] or len(statement) < 4
                or statement[1] in bindings or not re.fullmatch(r'[a-zA-Z_]\w*', statement[1], re.ASCII)):
            raise ValueError('unexpected registry declaration')
        bindings.add(statement[1])
        initializer = statement[3:]
        if initializer[0] in ('{', '['):
            list(members(initializer, initializer[0]))
        elif len(initializer) != 1 or not initializer[0].startswith('"'):
            raise ValueError('unsupported registry initializer')
        if any(t in ('=', '(', '+', '-', 'delete', 'new') or t.startswith('`') for t in initializer):
            raise ValueError('dynamic registry initializer')
    body = tokens[starts[0]+2:]
    if bindings:
        for i, token in enumerate(body):
            if token in ('=', '(', '+', '-', 'delete', 'new'):
                raise ValueError('dynamic registry expression after declaration')
            if token.startswith('`') and (body[i-1] != ':' or re.search(r'\$\{(?![a-zA-Z_]\w*\})', token)):
                raise ValueError('dynamic registry template')
    if owner in ('nous', 'desearch', 'chatgpt') and body == [owner]:
        start = prefix.index(owner)
        if prefix[start-1:start+2] != ['const', owner, '='] or prefix[-1] != ';':
            raise ValueError('unexpected named provider')
        body = prefix[start+2:-1]
    fields = properties(body)
    refs = {}
    def constant(name, rule, source=prefix):
        start, = [i+3 for i,t in enumerate(source) if t == 'const' and source[i+1:i+3] == [name,'=']]
        return project(source[start:source.index(';',start)], rule, refs)

    if owner == 'codex':
        lite = 'GPT_6_LITE_THINKING_LEVELS'
        if lite in bindings:
            refs[(lite,)] = constant(lite, ['option'])
        if 'CODEX_PERSISTENT' in bindings:
            refs[('CODEX_PERSISTENT','.','level')] = constant('CODEX_PERSISTENT', {'level':'option'})['level']
        astra = 'GPT_6_3_ASTRA_THINKING_LEVELS'
        if astra in bindings:
            refs[(astra,)] = constant(astra, ['option'])
    elif owner == 'antigravity':
        js = pinned_js('config/models.js', 'd6e351a32348a2e26823a7408385e3650c31afc8b5a10bb9dd5b7d33040b903c')
        levels = constant('AG_HELIUM_LEVELS', ['option'], js_tokens(js))
        helium = [dict(id='gemini-helium-'+level, name='Gemini Helium (' +
            ('XHigh' if level == 'xhigh' else level.title()) + ')',
            upstreamModelId='gemini-helium-'+level+'('+level+')') for level in levels]
        refs[('AG_HELIUM_MODELS',)] = helium
        refs[('AG_HELIUM_DEFAULT', '.', 'upstreamModelId')] = next(
            row['upstreamModelId'] for row in helium if row['id'].endswith('-high'))
    elif owner == 'voyage-ai':
        refs[('voyageEmbedding', '.', 'defaultDimension')] = constant('voyageEmbedding', {'defaultDimension':'uint'})['defaultDimension']
        sizes = constant('variableSize', {'kind':'kind', 'dimensions':'uint', 'outputDimensions':['uint']})
    elif owner == 'stability-ai':
        refs[('retiredMessage',)] = constant('retiredMessage', 'string')
    elif owner == 'grok-cli':
        name = 'GROK_CLI_MODEL'
        line, = [line for line in read_js('config/grokCli.js').splitlines() if line.startswith('export const ' + name + ' = ')]
        refs[(name,)] = constant(name, 'string', js_tokens(line))
    elif owner == 'xai':
        model = constant('ttsModel', {'id':'string', 'name':'string', 'kind':'kind'})
        refs[('ttsModel',)] = model
        refs[('ttsModel','.','id')] = model['id']
    provider = {}
    for name, rule in schema['provider'].items():
        key = name.rstrip('?')
        if key not in fields:
            continue
        if owner == 'stability-ai' and key == 'imageConfig':
            if fields[key][:3] != ['{', 'retiredMessage', ',']:
                raise ValueError('review retired Stability AI transport')
            continue
        if key == 'modelsFetcher':
            if project(properties(fields[key])['type'], 'option', {}) != 'openai':
                provider[key] = True
            continue
        if owner == 'searxng' and key == 'searchConfig' and properties(fields[key]).get('baseUrl') != ['SEARXNG_URL']:
            raise ValueError('unexpected runtime search URL')
        if isinstance(rule, dict) and 'baseUrl?' in rule:
            rule = rule.copy()
            if 'baseUrl' not in schema['publicAuth'].get(owner, {}).get(key, {}):
                rule.pop('baseUrl?')
            if key == 'ttsConfig' and owner in ('edge-tts', 'google-tts', 'local-device'):
                rule.pop('models?')
        if key == 'usageCredential' and owner == 'opendesign-go':
            parts = properties(fields[key])
            provider[key] = project(fields[key], {k:v for k, v in rule.items() if k != 'fields'}, {})
            provider[key]['fields'] = [project(item, rule['fields'][0], {}) for item in members(parts['fields'], '[')]
        else:
            provider[key] = project(fields[key], rule, refs)
    if provider['id'] != owner:
        raise ValueError('unexpected registry identity')
    provider.setdefault('alias', owner)
    provider.setdefault('features', {})
    if 'models' not in fields:
        return provider, None
    models = fields['models']
    if owner in BUDDY:
        if models != ['listCodeBuddyStaticModels','(',quote(owner),')']:
            raise ValueError('unexpected CodeBuddy call')
        rows = buddy['models'][owner]
    else:
        rule = {k:v for k, v in schema['model'].items() if k != 'caps?'}
        rule['type?'] = 'kind'
        rows = []
        for item in members(models, '['):
            if item[0] == '...':
                rows.extend(project(item[1:], [rule], refs))
            elif item[0].startswith(('"', "'")):
                rows.append(dict(id=project(item, 'string', {})))
            else:
                if owner == 'voyage-ai' and item[-4:] == [',', '...', 'variableSize', '}']:
                    row = project([*item[:-4], '}'], rule, refs)
                    if row.keys() & sizes.keys() or set(sizes) != {'kind', 'dimensions', 'outputDimensions'}:
                        raise ValueError('unexpected Voyage model layout')
                    rows.append({**row, **sizes})
                else:
                    rows.append(project(item, rule, refs))
    seen = set()
    for row in rows:
        row.setdefault('kind', row.pop('type', 'llm'))
        # Gemini legitimately shares IDs between LLM and STT.
        key = row['id'], row['kind']
        if key in seen:
            raise ValueError('duplicate registry model: ' + owner)
        seen.add(key)
        if 'thinkingLevels' in row and owner not in BUDDY and (owner != 'codex' or row['kind'] != 'llm'):
            raise ValueError('unsupported explicit model levels')
        if 'name' not in row:
            row['name'] = model_name(row['id'])
    return provider, rows


def model_name(key):
    pinned_js('providers/models/namePatterns.js', '38e4b6ff4514db448793c3aa07fb3398eef76eeb4dcb09b6fdc9737f5e983884')
    for prefix,label,suffix,extra in [('kimi-k','Kimi K','-thinking',' Thinking'),
                                      ('glm-','GLM ','v','V (Vision)'), ('minimax-m','MiniMax M','','')]:
        match = re.fullmatch(prefix + r'(\d+(?:\.\d+)?)(' + suffix + ')?', key, re.I)
        if match:
            return label + match[1] + (extra if match[2] else '')
    for label in ('GPT','Gemini','Grok','DeepSeek','Qwen'):
        match = re.fullmatch(label + (r'([\d.]+.*)' if label == 'Qwen' else '-(.+)'), key, re.I)
        if match:
            return label + ' ' + ' '.join(w[:1].upper()+w[1:] for w in re.split(r'[-_\s]+',match[1]) if w)
    return key


REMOVED_PROVIDERS = frozenset({
    'gitlab', 'iflow', 'mimo-free', 'mmf', 'bluesminds', 'sambanova', 'cartesia',
    'coqui', 'playht', 'tortoise', 'perplexity-web', 'trae', 'windsurf', 'devin-cli',
})


def import_registry(manifest, read, outputs, buddy, resolve):
    schema = read('schema')
    order = [owner for owner in registry_order() if owner not in REMOVED_PROVIDERS]
    if order != manifest['providers']:
        raise ValueError('review provider inventory or order')
    entries = {owner: registry_entry(owner, schema, buddy) for owner in order}
    groups = {}
    for owner, (provider, rows) in entries.items():
        if rows is not None:
            alias = provider['alias']
            if alias in groups and entries[groups[alias]][1] != rows:
                raise ValueError('conflicting registry model groups')
            groups[alias] = owner
    if list(groups) != manifest['models']:
        raise ValueError('review model group inventory')
    updates, declared_tts = {}, {}
    for owner, (provider, rows) in entries.items():
        src = read(owner)
        if 'ttsConfigRef' in src:
            declared, = provider['ttsConfig'].pop('models')
            declared_tts[owner] = declared
        if 'modelsFrom' in src:
            if rows is None or rows != entries[src['modelsFrom']][1]:
                raise ValueError('diverging modelsFrom')
        elif rows is not None and groups[provider['alias']] == owner:
            prior_rows = unique([((m['id'], m['kind']), m) for m in src.get('models', [])])
            rows = [row.copy() for row in rows]
            if owner not in BUDDY:
                resolve(owner, rows)
            src['models'] = rows
        elif 'models' in src:
            raise ValueError('unexpected absent model list')
        if owner == BUDDY[0]:
            src['codeBuddyLookup'] = buddy['lookup']
        # Preserve field layout only; values come from the projected registry.
        def layout(value, prior):
            if isinstance(value, dict) and isinstance(prior, dict):
                return {key: layout(value[key], prior.get(key)) for key in dict.fromkeys([*prior,*value]) if key in value}
            if isinstance(value, list) and isinstance(prior, list):
                return [layout(v, prior[i] if i < len(prior) else None) for i,v in enumerate(value)]
            return value
        src['provider'] = layout(provider, src['provider'])
        if 'models' in src:
            src['models'] = [layout(row, prior_rows.get((row['id'],row['kind']))) for row in rows]
        updates[owner] = src
        outputs[PUBLIC / (owner + '.json')] = json.dumps(src, ensure_ascii=False, indent=2, allow_nan=False) + '\n'
    return updates, declared_tts


def codebuddy_catalog():
    helper, snapshot = codebuddy_snapshot()
    models = {owner: codebuddy_models(owner, helper, snapshot) for owner in BUDDY}
    published = [{m['id'] for m in rows} for rows in models.values()]

    def constants(name):
        return properties(js_tokens(helper.split('const ' + name + ' = ')[1].split(';')[0]), r'[a-z0-9.-]+')

    limits = constants('EFFECTIVE_CONTEXT_OVERRIDES')
    caps, efforts, aliases = {}, {}, {}
    for key, row in snapshot.items():
        enabled = row.get('supportsReasoning') is True
        detail = row.get('reasoning')
        detail = detail if isinstance(detail, dict) else {}
        disable = detail.get('canDisableThinking')
        if type(disable) is not bool:
            disable = row.get('onlyReasoning') is not True
        entry = dict(tools=row.get('supportsToolCall') is not False, vision=row.get('supportsImages') is True,
                     reasoning=enabled, thinkingCanDisable=not enabled or disable)
        for field, source in zip(LIMITS, ('maxInputTokens', 'maxOutputTokens')):
            value = row.get(source)
            if type(value) in (float, int) and 0 < value < float('inf'):
                entry[field] = value
        if 'contextWindow' in entry and key in limits:
            entry['contextWindow'] = project(limits[key], 'u32', {})
        if enabled:
            entry['thinkingFormat'] = 'openai'
            levels = detail.get('supportedEfforts')
            if isinstance(levels, list):
                efforts[key] = [v for v in levels if isinstance(v, str) and v.strip()]
        caps[key] = entry
        aliases[key] = key
        if isinstance(row.get('aliases'), list):
            for alias in row['aliases']:
                if isinstance(alias, str) and alias:
                    aliases[alias] = key
    for alias, tokens in constants('LEGACY_ALIASES').items():
        key = project(tokens, 'string', {})
        if key in snapshot:
            aliases[alias] = key
    groups = {}
    for alias, key in aliases.items():
        if alias not in snapshot:
            caps[alias] = caps[key]
            groups.setdefault(key, []).append(alias)
    lookup = []
    for key in snapshot:
        if key not in groups:
            continue
        row = dict(id=key, aliases=groups[key])
        if not any(key in ids for ids in published):
            row['profile'] = next((alias for alias in groups[key] if alias in published[0]), None)
            if not row['profile']:
                raise ValueError('missing public CodeBuddy alias profile')
        lookup.append(row)
    return dict(models=models, lookup=lookup, caps=caps, efforts=efforts, aliases=aliases)


def kiro_effort(model):
    key = model.lower().replace('-', '.')
    if re.search(r'(?:^|[/.])gpt[/.]5[/.]6(?:[/.]|$)', key):
        return True
    version = re.search(r'(?:^|[/.])claude(?:[/.][a-z]+)*[/.]([0-9]+)(?:[/.]([0-9]+))?(?:[/.]|$)', key)
    if not version:
        return False
    major, minor = int(version[1]), int(version[2] or 0)
    return major > 4 or (major == 4 and 5 < minor < 1000)


def model_resolver(buddy, capabilities, rules):
    pinned_js('config/kiroConstants.js', '5de146bf83e58bf6e023ebdaeaed67e1f58a2f3413af7084723e722973e46399')
    vision = pinned_js('providers/visionPatterns.js', '65c28255add349bbb9f34a389ef51e877650ff46511db7342eb34cf6c36e4ef5')

    def vision_pattern(name):
        block = vision.split('const ' + name + ' = new RegExp(')[1].split('].join')[0]
        parts = re.findall(r'[`"]([^`"]+)[`"]', block)
        return re.compile('|'.join(parts).replace('${SEP}', '[-_/:.]').replace(r'\\', '\\'), re.I)

    reject, accept = vision_pattern('NOT_VISION'), vision_pattern('VISION_NAME')
    lookup = capability_lookup(capabilities, lambda key: not reject.search(key) and accept.search(key))
    efforts = [(r.get('provider'), glob_pattern(r['pattern']), r['levels']) for r in rules['patterns']]
    formats = {r['format']: r['levels'] for r in rules['formats']}
    compatible = rules['compatible']
    special = re.compile(r'(?:^|/)(?:' + '|'.join(map(re.escape, compatible['modelPrefixes'])) + r')(?:[.-]|$)', re.I)

    def resolve(owner, rows, declarations=None):
        source = rows if declarations is None else declarations
        explicit = {r["id"]: r["thinkingLevels"] for r in source if "thinkingLevels" in r} if owner == "codex" else {}
        for row in rows:
            if row.setdefault('kind', 'llm') != 'llm':
                continue
            key = row['id']
            raw = lookup(owner, key)
            caps = row['caps'] = public_caps(raw)
            declared = row.pop('thinkingLevels', None)
            if declarations is None and declared is not None and (not caps['reasoning'] or not declared or len(set(declared)) != len(declared)):
                raise ValueError('invalid explicit thinking levels')
            if not caps['reasoning'] or (owner == 'kiro' and not kiro_effort(key)):
                continue
            base = re.sub(r'\([^()]+\)\s*$', '', key)
            levels = explicit.get(base)
            if owner in BUDDY:
                base = re.sub(r'\([^()]+\)\s*$', '', base.rsplit('/', 1)[-1]).strip()
                levels = buddy['efforts'].get(buddy['aliases'].get(base))
            levels = levels or raw.get('thinkingLevels') or next((values for scope, pattern, values in efforts
                if (scope in (None, owner) or (scope in BUDDY and owner in BUDDY)) and pattern.fullmatch(key)), None)
            if not levels and owner.startswith(compatible['providerPrefix']) and special.search(base):
                levels = compatible['levels']
            levels = levels or formats.get(raw.get('format'), rules['defaultLevels'])
            if len(set(levels)) != len(levels):
                raise ValueError('duplicate thinking levels')
            row['thinkingLevels'] = [v for v in levels if caps['thinkingCanDisable'] or v != rules['disabledLevel']]

    return resolve


def import_capabilities(schema, buddy):
    from hashlib import sha256
    js = read_js('providers/capabilities.js')
    prefix, start, rest = js.partition('const CLAUDE_5_6_CAPS =')
    body, middle, rest = rest.partition('\n/**\n * Aggregate capabilities')
    runtime, command, rest = rest.partition('const COMMANDCODE_TEXT_ONLY = new Set(')
    exclusions, end, suffix = rest.partition(']);\n')
    # Pin all executable regions, including the cmc special case and default flags.
    if ([sha256(part.encode()).hexdigest() for part in (prefix, middle+runtime, suffix)] != [
            '37a0bb8271cc82aabbffa0f9e070e158d7bb7aa82690b648853fa55f77b28091',
            'f0f3f68b896e4659f10ff8f0bac1c966bed65aef524d85dddedf4d14c37b2a73',
            '65e044cc1aad4e0944e0a88bf92fe9f1af89ef2964c5f2156acc6ced19b9e965'] or not command or not end):
        raise ValueError('review capability runtime')
    models = pinned_js('config/models.js', 'd6e351a32348a2e26823a7408385e3650c31afc8b5a10bb9dd5b7d33040b903c')
    levels = json.loads(models.split('const AG_HELIUM_LEVELS = ')[1].split(';')[0])
    helium = js_tokens('Object.fromEntries(AG_HELIUM_MODELS.map(({ id }) => [id, AG_HELIUM_CAPS]))')
    refs, tables, aliases = {}, {}, []
    buddy_scopes = []

    def literal(tokens, scope=None):
        if len(tokens) == 1 and tokens[0] in refs:
            return refs[tokens[0]]
        if tokens[0] == '[':
            return project(tokens, ['option'], {(k,): v for k, v in refs.items() if type(v) is list})
        if tokens[0] != '{':
            return project(tokens, None, {})
        result, direct = {}, set()
        for field in members(tokens, '{'):
            if field[0] == '...':
                if field[1:] == helium and scope == 'antigravity':
                    result.update({'gemini-helium-'+level: refs['AG_HELIUM_CAPS'] for level in levels})
                elif field[1:] == ['CODEBUDDY_STATIC_CAPABILITIES'] and scope in BUDDY and not result:
                    buddy_scopes.append(scope)
                    result.update(buddy['caps'])
                elif len(field) == 2 and type(refs.get(field[1])) is dict:
                    result.update(refs[field[1]])
                else:
                    raise ValueError('unsupported capability spread')
                continue
            if len(field) < 3 or field[1] != ':':
                raise ValueError('unsupported capability field')
            key = json.loads(field[0]) if field[0].startswith('"') else field[0]
            if key in direct or key in ('__proto__', 'format'):
                raise ValueError('invalid capability key')
            direct.add(key)
            result[key] = literal(field[2:], key if scope == 'providers' else None)
        return result

    def provider(tokens):
        if tokens[:2] == ['PROVIDER_CAPABILITIES','.'] and len(tokens) == 3:
            return tokens[2]
        if tokens[:2] == ['PROVIDER_CAPABILITIES','['] and len(tokens) == 4 and tokens[-1] == ']':
            return json.loads(tokens[2])
        raise ValueError('unsupported capability provider')

    source_caps = dict(schema['overrideCaps'])
    source_caps['thinkingFormat?'] = source_caps.pop('format?')
    tokens = js_tokens(start+body)
    pos = 0
    while pos < len(tokens):
        stop = tokens.index(';', pos)
        statement, pos = tokens[pos:stop], stop+1
        eq = statement.index('=')
        lhs, rhs = statement[:eq], statement[eq+1:]
        if lhs[:2] == ['export','const'] and len(lhs) == 3:
            key = lhs[2]
            if key in tables or key not in ('MODEL_CAPABILITIES','PROVIDER_CAPABILITIES','PATTERN_CAPABILITIES'):
                raise ValueError('unsupported capability table')
            if key == 'PATTERN_CAPABILITIES':
                tables[key] = [literal(item) for item in members(rhs, '[')]
            else:
                tables[key] = literal(rhs, 'providers' if key == 'PROVIDER_CAPABILITIES' else None)
        elif lhs[:1] == ['const'] and len(lhs) == 2 and lhs[1] not in refs and re.fullmatch('[A-Z0-9_]+_(CAPS|CAPABILITIES|EFFORT|MINIMAL|CHAT)', lhs[1]):
            value = literal(rhs)
            if lhs[1] == 'OPENCODE_FAST_CAPS':
                for caps in value.values():
                    validate(caps, source_caps, schema, 'capability constant')
            else:
                validate(value, ['option'] if isinstance(value, list) else source_caps, schema, 'capability constant')
            refs[lhs[1]] = value
        else:
            owner = provider(lhs)
            providers = tables['PROVIDER_CAPABILITIES']
            if owner in providers:
                raise ValueError('duplicate capability provider')
            if rhs[0] == 'PROVIDER_CAPABILITIES':
                target = provider(rhs)
                if target not in providers:
                    raise ValueError('unknown capability alias')
                aliases.append(dict(alias=owner, provider=target))
            else:
                providers[owner] = literal(rhs, owner)

    overrides = []
    if tuple(buddy_scopes) != BUDDY:
        raise ValueError('unexpected CodeBuddy capability scopes')
    for owner, entries in [(None, tables['MODEL_CAPABILITIES']), *tables['PROVIDER_CAPABILITIES'].items()]:
        if not entries:
            raise ValueError('empty capability scope')
        for model, caps in entries.items():
            row = {'provider': owner} if owner is not None else {}
            if not isinstance(caps, dict):
                raise ValueError('invalid capability literal')
            public = dict(caps)
            if 'thinkingFormat' in public:
                public['format'] = public.pop('thinkingFormat')
            overrides.append(dict(row, model=model, caps=public))
    patterns = tables['PATTERN_CAPABILITIES']
    for row in patterns:
        row['caps'] = {('format' if k == 'thinkingFormat' else k): v for k, v in row['caps'].items()}
    aliases.append(dict(alias='cmc', provider='commandcode'))
    result = dict(capabilityOverrides=overrides, capabilityAliases=aliases, capabilityPatterns=patterns,
                  commandCodeTextOnly=project(js_tokens(exclusions+']'), ['modelKey'], {}))
    for key, rows in result.items():
        validate(rows, schema['manifest'][key], schema, key)
    return result


def import_thinking():
    from hashlib import sha256
    js = read_js('providers/thinkingLevels.js')
    data_spans = []
    models = read_js('config/models.js')

    def one(regex, content=js, data=False):
        matches = list(re.finditer(regex, content, re.M))
        if len(matches) != 1:
            raise ValueError('missing or ambiguous thinking declaration')
        match = matches[0]
        if data:
            data_spans.append(match.span(1))
        return match[1] if len(match.groups()) == 1 else match.groups()

    def lines(name, left, right):
        block = one(r'^const ' + name + ' = ' + re.escape(left) + r'\n([\s\S]*?)^' + re.escape(right) + r';$', data=True)
        if '\u2028' in block or '\u2029' in block:
            raise ValueError('unsupported thinking line separator')
        for line in block.split('\n'):
            item = line.partition('//')[0].strip()
            if item:
                if not item.endswith(','):
                    raise ValueError('unsupported thinking row')
                yield item[:-1]

    refs = {'AG_HELIUM_LEVELS': json.loads(one(r'^export const AG_HELIUM_LEVELS = (\[.*\]);$', models))}
    for match in re.finditer(r'^const ([A-Z][A-Z0-9_]+) = (\[.*\]);$', js, re.M):
        name, literal = match.groups()
        data_spans.append(match.span(2))
        if name in refs:
            raise ValueError('duplicate thinking reference')
        refs[name] = json.loads(literal)

    def levels(expr):
        if expr in refs and re.fullmatch(r'(?:L\.)?[A-Za-z_][A-Za-z0-9_]*', expr):
            return refs[expr]
        spread = re.fullmatch(r'\[\.\.\.((?:L\.)?[A-Za-z_][A-Za-z0-9_]*), (.+)\]', expr)
        if spread:
            return refs[spread[1]] + json.loads('[' + spread[2] + ']')
        return json.loads(expr)

    def table(name):
        pairs = []
        for row in lines(name, '{', '}'):
            key, expr = row.split(': ', 1)
            if not key.startswith('"') and not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', key):
                raise ValueError('invalid thinking key')
            pairs.append((json.loads(key) if key.startswith('"') else key, levels(expr)))
        return unique(pairs)

    refs.update({'L.' + key: value for key, value in table('L').items()})
    formats = [dict(format=k, levels=v) for k, v in table('FORMAT_LEVELS').items()]
    patterns = []
    for row in lines('PATTERN_THINKING', '[', ']'):
        match = re.fullmatch(r'\{ (?:provider: "([a-z0-9-]+)", )?pattern: "([A-Za-z0-9_.*-]+)", +levels: (.+) \}', row)
        if not match:
            raise ValueError('unsupported thinking pattern')
        owner, pattern, expr = match.groups()
        entry = dict(pattern=pattern, levels=levels(expr))
        if owner:
            entry['provider'] = owner
        patterns.append(entry)
    # Pin only the JS skeleton outside the parsed literal values and tables.
    runtime = js
    for start, end in sorted(data_spans, reverse=True):
        runtime = runtime[:start] + runtime[end:]
    if sha256(runtime.encode()).hexdigest() != '6654aa3a68c97467ebe39393823809b409ec8d62c94d0a4e92f716f3eb57d1a6':
        raise ValueError('unsupported thinking runtime')
    for values in refs.values():
        check_levels(values)
    versions = one(r'^const OPENAI_MAX_EFFORT_MODEL = /\(\?:\^\|\\/\)([a-z0-9-]+)\(\?:([0-9.\\|]+)\)\(\?:\[\.\-\]\|\$\)/i;$')
    prefixes = [versions[0] + version.replace(r'\.', '.') for version in versions[1].split('|')]
    provider = one(r'^const isOpenAICompatibleNode = .*\.startsWith\("([a-z0-9-]+)"\);$')
    special = one(r'OPENAI_MAX_EFFORT_MODEL\.test\(baseId\) \? (\w+) : null')
    fallback = one(r'FORMAT_LEVELS\[caps\.thinkingFormat\] \|\| (L\.\w+);')
    disabled = one(r'caps\.thinkingCanDisable === false\) levels = levels\.filter\(\(l\) => l !== "(\w+)"\);')
    return dict(patterns=patterns, formats=formats, defaultLevels=refs[fallback], disabledLevel=disabled,
                compatible=dict(providerPrefix=provider, modelPrefixes=prefixes, levels=refs[special]))


def check_thinking(rules, schema, providers):
    patterns, formats, compatible = rules['patterns'], rules['formats'], rules['compatible']
    unique([((row.get('provider'), row['pattern'].lower()), row) for row in patterns])
    unique([(row['format'], row) for row in formats])
    allowed_formats = set(schema['patternFormats'] + schema['overrideFormats'])
    if not patterns or not formats or any(row['format'] not in allowed_formats for row in formats):
        raise ValueError('invalid thinking formats')
    for row in patterns:
        if (('provider' in row and row['provider'] not in providers)
                or not re.fullmatch(r'\*?[A-Za-z0-9_.-]+(?:\*[A-Za-z0-9_.-]+){0,2}\*?', row['pattern'])):
            raise ValueError('invalid thinking pattern')
    prefixes = compatible['modelPrefixes']
    if (compatible['providerPrefix'] != 'openai-compatible-' or not prefixes
            or len(set(prefixes)) != len(prefixes) or any(not re.fullmatch(r'gpt-\d+(?:\.\d+)?', p) for p in prefixes)
            or rules['disabledLevel'] != 'none'):
        raise ValueError('invalid thinking exception')
    for row in [*patterns, *formats, compatible, dict(levels=rules['defaultLevels'])]:
        check_levels(row['levels'])


def check_levels(values):
    allowed = {'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'thinking'}
    if not isinstance(values, list) or not values or len(set(values)) != len(values) or not set(values) <= allowed:
        raise ValueError('invalid thinking levels')


def rust_thinking(rules):
    special = rules['compatible']
    rows = ''.join(f"        ({text(r.get('provider', ''))}, {text(r['pattern'])}, {strings(r['levels'])}),\n"
                   for r in rules['patterns'])
    formats = ''.join(f"        ({text(r['format'])}, {strings(r['levels'])}),\n" for r in rules['formats'])
    return ("impl Provider {\n"
            "    pub const THINKING_PATTERNS: &[(&str, &str, &[&str])] = &[\n" + rows + "    ];\n"
            "    pub const THINKING_FORMATS: &[(&str, &[&str])] = &[\n" + formats + "    ];\n"
            f"    pub const THINKING_DEFAULT: &[&str] = {strings(rules['defaultLevels'])};\n"
            f"    pub const THINKING_DISABLED: &str = {text(rules['disabledLevel'])};\n"
            "    pub const THINKING_COMPATIBLE: (&str, &[&str], &[&str]) = "
            f"({text(special['providerPrefix'])}, {strings(special['modelPrefixes'])}, {strings(special['levels'])});\n}}\n")


def public_catalog(read):
    schema = read('schema')
    filters = (re.compile(schema['patterns']['privateKey']), re.compile(schema['patterns']['privateText'], re.I))
    manifest = read('manifest')
    validate(manifest, 'manifest', schema, 'manifest')
    check_public(manifest, *filters)
    check_thinking(manifest['thinkingRules'], schema, manifest['providers'])
    overrides = manifest['capabilityOverrides']
    aliases = manifest['capabilityAliases']
    text_only = manifest['commandCodeTextOnly']
    unique([((row.get('provider'), row['model']), row) for row in overrides])
    unique([(row['alias'], row['provider']) for row in aliases])
    scopes = {row.get('provider') for row in overrides}
    if not overrides or any(not row['caps'] for row in overrides):
        raise ValueError('empty capability override')
    if any(row['alias'] in scopes or row['provider'] not in scopes for row in aliases):
        raise ValueError('invalid capability alias')
    if not text_only or len(set(text_only)) != len(text_only):
        raise ValueError('invalid CommandCode exclusions')
    patterns = manifest['capabilityPatterns']
    if not patterns or len({row['pattern'] for row in patterns}) != len(patterns):
        raise ValueError('missing or duplicate capability pattern')
    for row in patterns:
        limits = row['caps'].get('thinkingRange')
        if not row['caps'] or (limits and limits['min'] > limits['max']):
            raise ValueError('invalid pattern capabilities')
    sources = unique([(key, read(key)) for key in manifest['providers']])
    groups, prices, voices, tts = {}, {}, {}, {}
    lists = manifest['voiceLists']
    checked = []
    for owner, src in sources.items():
        validate(src, 'source', schema, owner)
        checked.append(checked_provider(src['provider'], schema))
        check_public(dict(src, provider=checked[-1]), *filters)
        if src['provider']['id'] != owner:
            raise ValueError('provider filename mismatch')
    for owner, src in sources.items():
        alias = src['provider']['alias']
        for key in ('models', 'pricing'):
            if key in src and key + 'From' in src:
                raise ValueError('ambiguous table reference')
        if 'models' in src or 'modelsFrom' in src:
            if alias in groups:
                raise ValueError('duplicate alias group')
            groups[alias] = sources[src.get('modelsFrom', owner)]['models']
            if len({(row['id'], row['kind']) for row in groups[alias]}) != len(groups[alias]):
                raise ValueError('duplicate registry model: ' + owner)
            if any(('caps' in row) != (row['kind'] == 'llm') for row in groups[alias]):
                raise ValueError('invalid capabilities for model kind')
        if 'pricing' in src or 'pricingFrom' in src:
            rows = sources[src.get('pricingFrom', owner)]['pricing']
            rates = unique([(row['id'], row['rate']) for row in rows])
            for key in {owner, alias} & set(manifest['pricing']):
                if key in prices:
                    raise ValueError('ambiguous pricing alias')
                prices[key] = rates
            if owner not in prices and alias not in prices:
                raise ValueError('unlisted pricing')
        if 'tts' in src:
            tts[owner] = src['tts']
        model_key = owner + '-tts-models'
        if 'ttsModels' in src:
            tts[model_key] = src['ttsModels']
        if 'ttsOrder' in src:
            names = unique([(x['id'], x['name']) for x in groups[alias] if x['kind'] == 'tts'])
            if model_key in tts:
                raise ValueError('ambiguous TTS group')
            tts[model_key] = [dict(id=x['id'], name=x.get('name', names[x['id']]), kind='tts')
                              for x in src['ttsOrder']]
        if model_key in tts:
            rows = tts[model_key]
            if len({row['id'] for row in rows}) != len(rows):
                raise ValueError('duplicate TTS model: ' + owner)
        config = src['provider'].get('ttsConfig')
        if 'ttsConfigRef' in src:
            if config is None or 'models' in config:
                raise ValueError('invalid TTS config reference')
            ref = src['ttsConfigRef']
            target = ref.get('id', config.get('defaultModel'))
            pool = tts.get(model_key, groups.get(alias, []))
            matches = [row for row in pool if row['kind'] == 'tts' and row['id'] == target]
            if len(matches) != 1:
                raise ValueError('missing or ambiguous TTS config model')
            config['models'] = [dict(id=target, name=ref.get('name', matches[0]['name']))]
        if config and 'models' in config:
            unique([(row['id'], row['name']) for row in config['models']])
        if 'ttsVoices' in src:
            tts[owner + '-tts-voices'] = lists[src['ttsVoices']]
        if 'modelVoices' in src:
            voices[owner] = unique([(x['id'], x['voices']) for x in src['modelVoices']])
            if (voices[owner].keys() - {x['id'] for x in tts[model_key]}
                    or set(voices[owner].values()) - {None} - lists.keys()):
                raise ValueError('unknown voice reference')
    if groups.keys() & tts.keys():
        raise ValueError('duplicate TTS group')
    check_provider_aliases(manifest['providerAliases'], sources)
    models = ordered(manifest['models'], groups)
    models.update(ordered(manifest['tts'], tts))
    result = dict(version=1, providers=[src['provider'] for src in sources.values()], models=models,
                  pricing=ordered(manifest['pricing'], prices), voiceLists=lists,
                  modelVoices=ordered(manifest['modelVoices'], voices), codeBuddyLookup=codebuddy_lookup(sources, overrides),
                  capabilityPatterns=patterns, capabilityOverrides=overrides,
                  capabilityAliases=aliases, commandCodeTextOnly=text_only, thinkingRules=manifest['thinkingRules'],
                  providerAliases=manifest['providerAliases'])
    check_public(dict(result, providers=checked), *filters)
    return result


def capability_patterns(patterns):
    fields = ('vision', 'search', 'reasoning', *LIMITS)
    rows = []
    for row in patterns:
        caps = row['caps']
        profile = ', '.join(quote(caps[k]) if k in caps else f'DEFAULT.{i}' for i, k in enumerate(fields))
        fmt = 'Some(' + text(caps['format']) + ')' if 'format' in caps else 'None'
        limits = caps.get('thinkingRange')
        span = f"Some(({limits['min']}, {limits['max']}))" if limits else 'None'
        flags = ', '.join(f'({text(k)}, {boolean(v)})' for k, v in caps.items()
                          if k not in fields and k not in ('format', 'thinkingRange'))
        rows.append(f"    ({text(row['pattern'])}, Profile({profile}), ({fmt}, {span}, &[{flags}])),\n")
    return '#[rustfmt::skip]\nconst RULES: &[(&str, Profile, Metadata)] = &[\n' + ''.join(rows) + '];\n'


def output_state(path):
    if path.resolve() != path:
        raise ValueError('unexpected link')
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(info.st_mode):
        raise ValueError('invalid output file')
    return info.st_dev, info.st_ino, stat.S_IMODE(info.st_mode), path.read_bytes()


def write_outputs(outputs, originals, check):
    encoded = {path: body.encode('utf-8') for path, body in outputs.items()}
    changes = {}
    for path, data in encoded.items():
        before = output_state(path)
        raw = before[-1] if before else None
        if path in originals and raw != originals[path]:
            raise ValueError('catalog changed during generation')
        if raw != data:
            if check:
                raise ValueError(path)
            changes[path] = before

    with ExitStack() as cleanup:
        retained = set()

        def discard(temp):
            if temp not in retained:
                temp.unlink(missing_ok=True)

        def stage(path, data, mode):
            with NamedTemporaryFile(dir=path.parent, delete=False) as stream:
                temp = Path(stream.name)
                cleanup.callback(discard, temp)
                stream.write(data)
            temp.chmod(mode)
            return temp

        staged = {}
        for path, before in changes.items():
            mode = before[2] if before else 0o644
            temp = stage(path, encoded[path], mode)
            backup = stage(path, before[-1], mode) if before else None
            staged[path] = temp, output_state(temp), backup

        # Per-file replacement with best-effort rollback, not a crash-safe transaction.
        written = []
        try:
            for path, (temp, state, backup) in staged.items():
                if output_state(path) != changes[path]:
                    raise ValueError('output changed during generation')
                # Protect the original before replace can complete and then raise.
                if backup is not None:
                    retained.add(backup)
                written.append((path, state, backup))
                temp.replace(path)
        except BaseException:
            conflicts = []
            for path, state, backup in reversed(written):
                try:
                    current = output_state(path)
                    if current == changes[path]:
                        retained.discard(backup)
                        continue
                    if current != state:
                        raise ValueError('output changed before rollback')
                    if backup is None:
                        path.unlink()
                    else:
                        backup.replace(path)
                except (OSError, ValueError, RuntimeError):
                    if backup is None:
                        conflicts.append(f'{path} (new file, no backup)')
                    else:
                        conflicts.append(f'{path} (original saved at {backup})')
            if conflicts:
                raise OSError('incomplete rollback: ' + ', '.join(conflicts))
            raise
        else:
            retained.clear()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true')
    parser.add_argument('--import-registry', action='store_true', help='refresh public providers and model declarations offline')
    parser.add_argument('--import-tts', action='store_true', help='refresh static public TTS models and voices offline')
    parser.add_argument('--import-pricing', action='store_true', help='refresh prices from the adjacent offline checkout')
    parser.add_argument('--import-capabilities', action='store_true', help='refresh static rules and all LLM profiles')
    parser.add_argument('--import-thinking', action='store_true', help='refresh public rules from the adjacent offline checkout')
    parser.add_argument('--import-aliases', type=Path, metavar='REGISTRY',
                        help='refresh public aliases from an absolute offline registry directory')
    args = parser.parse_args()
    manifest_path = PUBLIC / 'manifest.json'
    originals = {}
    manifest = load(manifest_path, versioned=False, originals=originals)

    if args.import_aliases:
        validate(manifest['providers'], ['slug'], {}, 'providers')
        manifest['providerAliases'] = import_aliases(manifest['providers'], args.import_aliases)

    backend = load(BACKEND, originals=originals)
    outputs, updates = {}, {}

    def read(key):
        if key in updates:
            return updates[key]
        if key == 'manifest':
            return manifest
        return load(PUBLIC / (key + '.json'), versioned=False, originals=originals)

    refresh_caps = args.import_capabilities or args.import_registry
    buddy = codebuddy_catalog() if refresh_caps or args.import_thinking else None
    capabilities = import_capabilities(read('schema'), buddy) if refresh_caps else {}
    if buddy:
        rules = import_thinking()
        if args.import_thinking:
            manifest['thinkingRules'] = rules
        elif rules != manifest['thinkingRules']:
            raise ValueError('review thinking rules before importing models')
        check_thinking(rules, read('schema'), manifest['providers'])
        resolve = model_resolver(buddy, capabilities or manifest, rules)
        for owner, rows in buddy['models'].items():
            resolve(owner, rows)
    manifest.update(capabilities)
    if args.import_pricing:
        validate(manifest['providers'], ['slug'], {}, 'providers')
        updates, tables = import_pricing(manifest, backend, read, outputs)
    if args.import_registry:
        providers, declared_tts = import_registry(manifest, read, outputs, buddy, resolve)
        updates.update(providers)
    elif args.import_capabilities or args.import_thinking:
        validate(manifest['providers'], ['slug'], {}, 'providers')
        _, codex = registry_entry('codex', read('schema'), buddy)
        if not codex:
            raise ValueError("missing Codex declarations")
        for owner in manifest['providers']:
            src = read(owner)
            if refresh_caps and owner in BUDDY:
                src['models'] = buddy['models'][owner]
                if owner == BUDDY[0]:
                    src['codeBuddyLookup'] = buddy['lookup']
            else:
                rows = [row for row in src.get('models', []) if row['kind'] == 'llm']
                if not rows:
                    continue
                before = [row.copy() for row in rows]
                resolve(owner, rows, codex if owner == "codex" else [])
                if not refresh_caps and any(row['caps'] != prev['caps'] for row, prev in zip(rows, before)):
                    raise ValueError('review capabilities before importing thinking rules')
                if rows == before:
                    continue
            updates[owner] = src
            outputs[PUBLIC / (owner + '.json')] = json.dumps(src, ensure_ascii=False, indent=2, allow_nan=False) + '\n'
    if args.import_tts:
        validate(manifest['providers'], ['slug'], {}, 'providers')
        updates.update(import_tts(manifest, read, outputs))
    public = public_catalog(read)
    if args.import_registry:
        for provider in public['providers']:
            declared = declared_tts.get(provider['id'])
            if declared is not None:
                resolved, = provider['ttsConfig']['models']
                if declared['id'] != resolved['id'] or declared['name'] != resolved['name']:
                    raise ValueError('unexpected TTS reference')
    if args.import_pricing and quote(public['pricing']) != quote(tables):
        raise ValueError('conflicting pricing alias or pricingFrom')
    expected = {'manifest.json', 'schema.json'} | {p['id'] + '.json' for p in public['providers']}
    if expected != {p.name for p in PUBLIC.glob('*.json')}:
        raise ValueError('unexpected public provider file')
    if list(public['models'])[-len(backend['tts']):] != backend['tts']:
        raise ValueError('TTS order mismatch')
    outputs[SNAPSHOT] = quote(public) + '\n'
    if capabilities or args.import_thinking or args.import_aliases or args.import_tts:
        raw = manifest_path.read_text(encoding='utf-8')
        for key, rows in capabilities.items():
            prefix = f'  "{key}": '
            start = raw.index(prefix) + len(prefix)
            _, end = json.JSONDecoder().raw_decode(raw, start)
            block = '[\n    ' + ',\n    '.join(map(quote, rows)) + '\n  ]'
            raw = raw[:start] + block + raw[end:]
        if args.import_tts:
            start = raw.index('  "voiceLists": ') + len('  "voiceLists": ')
            _, end = json.JSONDecoder().raw_decode(raw, start)
            block = json.dumps(manifest['voiceLists'], ensure_ascii=False, indent=2)
            raw = raw[:start] + block.replace('\n', '\n  ') + raw[end:]
        # Keep the rest of the hand-maintained manifest byte-for-byte intact.
        for key, refresh in [('thinkingRules', args.import_thinking), ('providerAliases', args.import_aliases)]:
            if not refresh:
                continue
            prefix = f'  "{key}": '
            field = prefix + quote(manifest[key]) + ',\n'
            if prefix in raw:
                raw = re.sub('^' + re.escape(prefix) + r'.*?,\n', lambda _: field, raw, count=1, flags=re.M)
            else:
                raw = raw.replace('{\n', '{\n' + field, 1)
        if json.loads(raw, object_pairs_hook=unique) != manifest:
            raise ValueError('unexpected manifest layout')
        outputs[manifest_path] = raw
    tables = registry(public, backend) + model_fetchers(public, backend) + rust_thinking(public['thinkingRules'])
    for file, body in [(OUT / 'providers/registry/mod.rs', tables),
                       (OUT / 'config/prices.rs', prices(public, backend)),
                       (ROOT / 'src/api/models/capability_patterns.rs', capability_patterns(public['capabilityPatterns']))]:
        outputs[file] = '// Generated by tools/registry/generate.py.\n' + body
    write_outputs(outputs, originals, args.check)


if __name__ == '__main__':
    main()
