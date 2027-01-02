mod prices;
use serde_json::Value;
use std::{
    path::{Path, PathBuf},
    sync::LazyLock,
    time::{Duration, Instant, SystemTime},
};
use tokio::{fs, sync::Mutex};

static TABLES: LazyLock<Value> =
    LazyLock::new(|| serde_json::from_str(prices::PRICES).expect("invalid generated prices"));

pub fn default_pricing() -> &'static Value {
    &TABLES["PROVIDER_PRICING"]
}

fn matches_pattern(pattern: &str, model: &str) -> bool {
    let Some((prefix, rest)) = pattern.split_once('*') else {
        return pattern == model;
    };
    // JavaScript's .* cannot span line terminators in a model ID.
    if model.contains(['\n', '\r', '\u{2028}', '\u{2029}']) {
        return false;
    }
    let Some(mut tail) = model.strip_prefix(prefix) else {
        return false;
    };
    let mut chunks = rest.split('*').peekable();
    while let Some(chunk) = chunks.next() {
        if chunks.peek().is_none() {
            return tail.ends_with(chunk);
        }
        let Some((_, remaining)) = tail.split_once(chunk) else {
            return false;
        };
        tail = remaining;
    }
    false
}

pub fn pricing(provider: &str, model: &str) -> Option<&'static Value> {
    resolve(provider, model, None)
}

fn resolve<'a>(provider: &str, model: &str, synced: Option<&'a Value>) -> Option<&'a Value> {
    if model.is_empty() {
        return None;
    }
    if let Some(rate) = fixed_rate(provider, model) {
        return Some(rate);
    }
    if synced.is_some() {
        return synced;
    }
    let base = model.rsplit('/').next()?;
    let rates = &TABLES["MODEL_PRICING"];
    if let Some(rate) = rates.get(base).or_else(|| rates.get(model)) {
        return Some(rate);
    }
    let lower = model.to_ascii_lowercase();
    let short = lower.rsplit('/').next()?;
    for row in TABLES["PATTERN_PRICING"].as_array()? {
        let pattern = row["pattern"].as_str()?.to_ascii_lowercase();
        if matches_pattern(&pattern, short) || matches_pattern(&pattern, &lower) {
            return row.get("pricing");
        }
    }
    None
}

fn fixed_rate(provider: &str, model: &str) -> Option<&'static Value> {
    if let Some(rate) = default_pricing().get(provider).and_then(|p| p.get(model)) {
        return Some(rate);
    }
    let lower = model.to_ascii_lowercase();
    if TABLES["FREE_MODEL_NAMESPACES"]
        .as_array()?
        .iter()
        .filter_map(Value::as_str)
        .any(|namespace| lower.starts_with(namespace))
    {
        return Some(&TABLES["ZERO_PRICING"]);
    }
    None
}

const STAT_TTL: Duration = Duration::from_secs(5);

#[derive(Default)]
struct Catalog {
    path: PathBuf,
    checked: Option<Instant>,
    modified: Option<SystemTime>,
    prices: Value,
}

static CATALOG: LazyLock<Mutex<Catalog>> = LazyLock::new(|| Mutex::new(Catalog::default()));

// Called from the blocking catalog writer after the atomic replacement.
pub(crate) fn invalidate_catalog_prices(file: &Path) {
    let mut catalog = CATALOG.blocking_lock();
    if catalog.path == file
        || (!catalog.path.as_os_str().is_empty()
            && file.canonicalize().is_ok_and(|path| path == catalog.path))
    {
        *catalog = Catalog::default();
    }
}

fn catalog_key(provider: &str, model: &str) -> String {
    let short = model.rsplit('/').next().unwrap_or_default();
    let base = short.split(':').next().unwrap_or_default().to_lowercase();
    format!("{provider}:{base}")
}

impl Catalog {
    async fn refresh(&mut self, path: PathBuf) {
        let same = self.path == path;
        if same && self.checked.is_some_and(|at| at.elapsed() < STAT_TTL) {
            return;
        }
        let modified = fs::symlink_metadata(&path)
            .await
            .ok()
            .filter(|m| m.is_file())
            .and_then(|m| m.modified().ok());
        if !same || self.modified != modified {
            let prices = if modified.is_some() {
                fs::read(&path)
                    .await
                    .ok()
                    .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
                    .and_then(|mut doc| doc.get_mut("prices").map(Value::take))
                    .unwrap_or_default()
            } else {
                Value::Null
            };
            self.path = path;
            self.modified = modified;
            self.prices = prices;
        }
        self.checked = Some(Instant::now());
    }
}

pub(crate) async fn usage_pricing(dir: &Path, provider: &str, model: &str) -> Option<Value> {
    if provider.is_empty() || model.is_empty() {
        return None;
    }
    if let Some(rate) = fixed_rate(provider, model) {
        return Some(rate.clone());
    }
    let mut catalog = CATALOG.lock().await;
    catalog.refresh(dir.join("model-catalog.json")).await;
    let synced = catalog
        .prices
        .get(catalog_key(provider, model))
        .filter(|v| v.is_object());
    resolve(provider, model, synced).cloned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn synced_precedes_defaults_but_not_gateway_or_free_rates() {
        assert_eq!(catalog_key("zai", "zai-org/GLM-4.6V:free"), "zai:glm-4.6v");
        let rate = &default_pricing()["gemini"]["gemini-4-carbon"];
        assert!(rate.is_object());
        for model in ["claude-opus-4-6", "claude-opus-new"] {
            assert_ne!(pricing("gemini", model), Some(rate));
            assert_eq!(resolve("gemini", model, Some(rate)), Some(rate));
        }
        let zero = &TABLES["ZERO_PRICING"];
        assert_eq!(resolve("gemini", "gemini-4-carbon", Some(zero)), Some(rate));
        assert_eq!(
            resolve("gemini", "CLINE-FREE/claude-opus-new", Some(rate)),
            Some(zero)
        );
    }

    #[test]
    fn public_price_aliases_match_provider_rates() {
        let prices = default_pricing();
        for (alias, id) in [("gh", "github"), ("kgw", "kilo-gateway"), ("mmg", "minimax-code-global")] {
            assert!(prices[id].is_object());
            assert_eq!(prices[alias], prices[id]);
        }
    }

    #[test]
    fn free_before_vendor_and_glob() {
        assert_eq!(
            pricing("", "CLINE-FREE/claude-opus-new").unwrap()["input"],
            0
        );
        assert_eq!(pricing("", "vendor/CLAUDE-OPUS-new").unwrap()["input"], 5.0);
        assert!(pricing("", "").is_none());
        assert!(matches_pattern("*-codex-mini-*", "abc-codex-mini-test"));
    }
}
