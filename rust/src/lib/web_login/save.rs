// Persist a captured web-login credential (port of route.js save block).

use super::config::{CredentialFrom, WebLoginConfig, provider_display_name};
use crate::db;
use serde_json::{Value, json};
use sqlx::SqlitePool;

#[derive(Debug)]
pub enum SaveError {
    Conflict { existing_name: String },
    Message(String),
}

impl SaveError {
    pub fn message(&self) -> String {
        match self {
            Self::Conflict { existing_name } => format!(
                "A connection named \"{existing_name}\" already exists — edit or delete it first"
            ),
            Self::Message(message) if message.is_empty() => "Failed to save connection".to_owned(),
            Self::Message(message) => message.clone(),
        }
    }
}

fn map_save_error(error: sqlx::Error, name: &str) -> SaveError {
    if matches!(&error, sqlx::Error::Protocol(code) if code.as_str() == db::PROVIDER_NAME_CONFLICT)
    {
        return SaveError::Conflict {
            existing_name: name.to_owned(),
        };
    }
    let message = error.to_string();
    SaveError::Message(if message.trim().is_empty() {
        "Failed to save connection".to_owned()
    } else {
        message
    })
}

fn updated_at_ms(connection: &Value) -> i64 {
    connection["updatedAt"]
        .as_str()
        .and_then(|stamp| chrono::DateTime::parse_from_rfc3339(stamp).ok())
        .map(|stamp| stamp.timestamp_millis())
        .unwrap_or(0)
}

fn merge_provider_specific(existing: &Value, incoming: &Value) -> Value {
    let mut merged = existing.as_object().cloned().unwrap_or_default();
    if let Some(fields) = incoming.as_object() {
        for (key, value) in fields {
            merged.insert(key.clone(), value.clone());
        }
    }
    Value::Object(merged)
}

pub(crate) static SAVE_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub async fn save_web_login_connection(
    pool: &SqlitePool,
    provider: &str,
    credential: &str,
    email: &str,
    config: Option<&WebLoginConfig>,
) -> Result<String, SaveError> {
    let _guard = SAVE_LOCK.lock().await;
    save_web_login_connection_unlocked(pool, provider, credential, email, config).await
}

pub(crate) async fn save_web_login_connection_unlocked(
    pool: &SqlitePool,
    provider: &str,
    credential: &str,
    email: &str,
    config: Option<&WebLoginConfig>,
) -> Result<String, SaveError> {
    let provider_name = provider_display_name(provider);
    let name = if email.is_empty() {
        provider_name
    } else {
        email.to_owned()
    };
    let mut specific = serde_json::Map::new();
    specific.insert("authMethod".to_owned(), json!("web-login"));
    if config.is_some_and(|config| config.credential_from == CredentialFrom::LocalStorageValue) {
        specific.insert("tokenSource".to_owned(), json!("localStorage"));
    }
    let provider_specific_data = Value::Object(specific);

    let rows = db::get_provider_connections(pool, Some(provider), None)
        .await
        .map_err(|error| map_save_error(error, &name))?;
    let mut web_login_rows: Vec<Value> = rows
        .into_iter()
        .filter(|connection| {
            connection["providerSpecificData"]["authMethod"].as_str() == Some("web-login")
        })
        .collect();
    web_login_rows.sort_by(|left, right| updated_at_ms(right).cmp(&updated_at_ms(left)));
    let existing = if !email.is_empty() {
        web_login_rows
            .iter()
            .find(|connection| connection["email"].as_str() == Some(email))
    } else if web_login_rows.len() == 1 {
        web_login_rows.first()
    } else {
        None
    };

    if let Some(existing) = existing {
        let existing_id = existing["id"]
            .as_str()
            .ok_or_else(|| SaveError::Message("Failed to save connection".to_owned()))?
            .to_owned();
        let existing_email = existing["email"]
            .as_str()
            .filter(|email| !email.is_empty())
            .map(str::to_owned);
        let merged_specific =
            merge_provider_specific(&existing["providerSpecificData"], &provider_specific_data);
        let email_value = match existing_email {
            Some(existing_email) if email.is_empty() => json!(existing_email),
            _ if email.is_empty() => Value::Null,
            _ => json!(email),
        };
        let patch = json!({
            "apiKey": credential,
            "name": name,
            "email": email_value,
            "providerSpecificData": merged_specific,
            "testStatus": "active",
            "lastError": null,
            "lastErrorAt": null,
            "isActive": true,
        });
        let updated = db::update_provider_connection(pool, &existing_id, &patch)
            .await
            .map_err(|error| map_save_error(error, &name))?;
        let saved_id = updated
            .as_ref()
            .and_then(|connection| connection["id"].as_str())
            .filter(|id| !id.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| existing_id.clone());
        if !email.is_empty() {
            for duplicate in &web_login_rows {
                let Some(duplicate_id) = duplicate["id"].as_str() else {
                    continue;
                };
                if duplicate_id == existing_id.as_str()
                    || duplicate["email"].as_str() != Some(email)
                {
                    continue;
                }
                db::delete_provider_connection(pool, duplicate_id)
                    .await
                    .map_err(|error| map_save_error(error, &name))?;
            }
        }
        Ok(saved_id)
    } else {
        let data = json!({
            "provider": provider,
            "authType": "cookie",
            "name": name,
            "email": if email.is_empty() { Value::Null } else { json!(email) },
            "apiKey": credential,
            "priority": 1,
            "providerSpecificData": provider_specific_data,
            "isActive": true,
            "testStatus": "active",
            "allowOverwrite": false,
        });
        let connection = db::create_provider_connection(pool, &data)
            .await
            .map_err(|error| map_save_error(error, &name))?;
        connection["id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .map(str::to_owned)
            .ok_or_else(|| SaveError::Message("Failed to save connection".to_owned()))
    }
}
