use router9::open_sse::providers::{ALL, lookup, public_catalog};
use serde_json::Value;

#[test]
fn registry_matches_the_public_snapshot() {
    let snapshot: Value = serde_json::from_str(include_str!("../web/src/public-catalog.v1.json")).unwrap();
    let rows = snapshot["providers"].as_array().unwrap();
    assert_eq!(ALL.len(), rows.len());

    // JS getDefaultModel uses the first entry of each model table, including voice tables.
    for (alias, entries) in snapshot["models"].as_object().unwrap() {
        let expected = entries.as_array().unwrap().first().map(|model| model["id"].as_str().unwrap());
        let actual = router9::open_sse::providers::models(alias)
            .and_then(|models| models.first())
            .map(|model| model.id);
        assert_eq!(actual, expected, "default model for {alias}");
    }

    let xai = rows.iter().find(|row| row["id"] == "xai").unwrap();
    let tts_id = xai["ttsConfig"]["defaultModel"].as_str().unwrap();
    assert_eq!(tts_id, "grok-tts");
    let catalog = public_catalog(|provider| provider.id == "xai");
    let [provider] = catalog.as_slice() else { panic!("expected one public xai provider") };
    assert!(provider.service_kinds.contains(&"tts"));
    let model = provider.models.iter().find(|model| model.id == tts_id)
        .expect("missing public xai/grok-tts");
    assert_eq!(model.kind, "tts", "xai/{tts_id}");
    let entry = snapshot["models"]["xai"].as_array().unwrap().iter()
        .find(|model| model["id"] == tts_id)
        .expect("missing xai/grok-tts in public snapshot");
    assert_eq!(entry["kind"], "tts", "snapshot xai/{tts_id}");

    let intl = public_catalog(|provider| provider.id == "codebuddy-intl");
    let [provider] = intl.as_slice() else { panic!("expected one public codebuddy-intl provider") };
    for (id, max_output) in [("minimax-m2.7", 128_000), ("kimi-k2.6", 32_000)] {
        let model = provider.models.iter().find(|model| model.id == id)
            .unwrap_or_else(|| panic!("missing codebuddy-intl model {id}"));
        let caps = model.caps.unwrap_or_else(|| panic!("missing caps for {id}"));
        assert_eq!(caps.context_window, 1_000_000, "{id}");
        assert_eq!(caps.max_output, max_output, "{id}");
    }

    for row in rows {
        let id = row["id"].as_str().unwrap();
        let provider = lookup(id).unwrap();
        assert_eq!(provider.id, id);
        let modes = row.get("authModes").map_or(&[][..], |value| {
            value.as_array().unwrap().as_slice()
        });
        assert_eq!(provider.auth_modes.len(), modes.len(), "{id}");
        for (actual, expected) in provider.auth_modes.iter().zip(modes) {
            assert_eq!(Some(*actual), expected.as_str(), "{id}");
        }
    }
}

#[test]
fn explicit_api_key_support_is_independent_of_mode_order() {
    for (id, expected) in [
        ("clinepass", true),
        ("xai", true),
        ("gemini", true),
        ("cline", false),
        ("anthropic", false),
    ] {
        assert_eq!(lookup(id).unwrap().auth_modes.contains(&"apikey"), expected, "{id}");
    }
}
