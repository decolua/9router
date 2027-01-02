use serde_json::Value;

pub(super) fn kind(value: &Value) -> bool {
    matches!(
        value.as_str(),
        Some("fallback" | "round-robin" | "smart" | "fusion")
    )
}

fn tuning(value: &Value) -> bool {
    value.as_object().is_some_and(|fields| {
        fields.iter().all(|(field, v)| match field.as_str() {
            "minPanel" => super::positive(v),
            "stragglerGraceMs" | "panelHardTimeoutMs" => v
                .as_u64()
                .is_some_and(|n| n <= i32::MAX as u64 && (field == "stragglerGraceMs" || n > 0)),
            _ => false,
        })
    })
}

pub(super) fn normalize_legacy_models(entry: &mut Value) {
    for key in ["routerModel", "judgeModel"] {
        if entry.get(key).is_some_and(Value::is_null) {
            entry[key] = Value::String(String::new());
        } else if let Some(Value::String(model)) = entry.get_mut(key) {
            *model = model.trim().to_owned();
        }
    }
    let Some(tuning) = entry.get_mut("fusionTuning") else {
        return;
    };
    for key in ["minPanel", "panelHardTimeoutMs", "stragglerGraceMs"] {
        if let Some(value @ Value::String(_)) = tuning.get_mut(key) {
            if let Some(number) = value.as_str().and_then(|s| s.trim().parse::<u64>().ok()) {
                *value = Value::from(number);
            }
        }
    }
}

pub(super) fn valid(entry: &Value) -> bool {
    let Some(fields) = entry.as_object() else {
        return false;
    };
    // Options can inherit the global combo strategy or survive a strategy switch.
    fields.iter().all(|(field, v)| match field.as_str() {
        "fallbackStrategy" => v.is_null() || kind(v),
        "routerModel" | "judgeModel" => v.as_str().is_some_and(|model| {
            model.is_empty() || (super::identifier(model) && model == model.trim())
        }),
        "smartPolicy" => matches!(
            v.as_str(),
            Some(
                "smart"
                    | "strict"
                    | "per-turn"
                    | "custom"
                    | "smart-switch"
                    | "smart-switch-70"
                    | "smart-switch-80"
                    | "smart-switch-90"
            )
        ),
        "sessionSticky" => v.is_boolean(),
        "confidenceThreshold" => v.as_f64().is_some_and(|n| (0.0..=1.0).contains(&n)),
        "fusionTuning" => tuning(v),
        _ => false,
    })
}
