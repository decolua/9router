//! Reads the login of the locally installed Cursor IDE.
use cbc::cipher::{BlockModeDecrypt, KeyIvInit, block_padding::Pkcs7};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use sqlx::sqlite::{SqliteConnectOptions, SqliteConnection};
use sqlx::{Connection, Row};
use std::path::{Path, PathBuf};
use std::time::Duration;

const ENCRYPTED: &str = "cursor-safe-storage:v1:";
const SALT: &[u8] = b"saltysalt";
const ITERATIONS: u32 = 1003;
const KEYCHAIN_TIMEOUT: Duration = Duration::from_secs(20);
const ACCESS_KEYS: [&str; 2] = ["cursorAuth/accessToken", "cursorAuth/token"];
const MACHINE_KEYS: [&str; 3] = ["storage.serviceMachineId", "storage.machineId", "telemetry.machineId"];

fn databases() -> Vec<PathBuf> {
    let Some(home) = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from)
    else {
        return Vec::new();
    };
    let roots: Vec<PathBuf> = if cfg!(target_os = "macos") {
        ["Cursor", "Cursor - Insiders"].map(|app| home.join("Library/Application Support").join(app)).into()
    } else if cfg!(windows) {
        let dir = |name: &str, fallback: &str| {
            std::env::var_os(name).map(PathBuf::from).unwrap_or_else(|| home.join(fallback))
        };
        let roaming = dir("APPDATA", "AppData/Roaming");
        let local = dir("LOCALAPPDATA", "AppData/Local");
        vec![roaming.join("Cursor"), roaming.join("Cursor - Insiders"), local.join("Cursor"), local.join("Programs/Cursor")]
    } else {
        vec![home.join(".config/Cursor"), home.join(".config/cursor")]
    };
    roots.into_iter().map(|root| root.join("User/globalStorage/state.vscdb")).collect()
}

async fn item(db: &mut SqliteConnection, key: &str) -> Result<Option<String>, sqlx::Error> {
    let row = sqlx::query("SELECT CAST(value AS TEXT) FROM itemTable WHERE key=? LIMIT 1")
        .bind(key)
        .fetch_optional(db)
        .await?;
    Ok(row.and_then(|r| r.try_get::<Option<String>, _>(0).ok().flatten()).filter(|v| !v.is_empty()))
}

// Cursor stores some values as JSON strings.
fn unquote(value: String) -> String {
    serde_json::from_str::<String>(&value).unwrap_or(value)
}

async fn session(path: &Path) -> Result<Option<Value>, sqlx::Error> {
    let options = SqliteConnectOptions::new().filename(path).read_only(true);
    let mut db = SqliteConnection::connect_with(&options).await?;
    let mut access = None;
    for key in ACCESS_KEYS {
        if access.is_none() {
            access = item(&mut db, key).await?;
        }
    }
    let mut machine = None;
    for key in MACHINE_KEYS {
        if machine.is_none() {
            machine = item(&mut db, key).await?;
        }
    }
    let refresh = item(&mut db, "cursorAuth/refreshToken").await?;
    let dpop = item(&mut db, "cursorAuth/dpopKey").await?;
    db.close().await?;
    let (Some(access), Some(machine)) = (access, machine) else { return Ok(None) };
    Ok(Some(json!({"accessToken":unquote(access), "machineId":unquote(machine),
        "refreshToken":refresh.map(unquote), "dpopKey":dpop})))
}

/// The stored session, still encrypted when Cursor encrypted it.
pub(crate) async fn read() -> Result<Option<Value>, ()> {
    for path in databases() {
        if path.is_file() {
            return session(&path).await.map_err(|_| ());
        }
    }
    Ok(None)
}

fn decrypt(blob: &[u8], password: &str) -> Option<String> {
    let body = blob.strip_prefix(b"v10").or_else(|| blob.strip_prefix(b"v11"))?;
    let mut key = [0; 16];
    ring::pbkdf2::derive(
        ring::pbkdf2::PBKDF2_HMAC_SHA1,
        std::num::NonZeroU32::new(ITERATIONS)?,
        SALT,
        password.as_bytes(),
        &mut key,
    );
    let mut buffer = body.to_vec();
    let plain = cbc::Decryptor::<aes::Aes128>::new(&key.into(), &[b' '; 16].into())
        .decrypt_padded::<Pkcs7>(&mut buffer)
        .ok()?;
    std::str::from_utf8(plain).ok().map(str::to_owned)
}

// Electron stores an encrypted DPoP key as a serialized byte buffer.
fn buffer(value: &Value) -> Option<Vec<u8>> {
    if value["type"] != "Buffer" {
        return None;
    }
    value["data"].as_array()?.iter().map(|b| b.as_u64().and_then(|n| u8::try_from(n).ok())).collect()
}

fn dpop(raw: &str, password: Option<&str>) -> Option<Value> {
    let mut value: Value = serde_json::from_str(raw).ok()?;
    if let Some(bytes) = buffer(&value) {
        value = serde_json::from_str(&decrypt(&bytes, password?)?).ok()?;
    }
    let (public, d) = if value["kind"] == "webcrypto-p256" {
        (&value["publicJwk"], &value["privateKeyD"])
    } else {
        (&value, &value["d"])
    };
    let jwk = json!({"kty":public["kty"], "crv":public["crv"], "x":public["x"], "y":public["y"], "d":d});
    jwk.as_object()?.values().all(Value::is_string).then_some(jwk)
}

fn unwrap(data: &Value, password: Option<&str>) -> Result<Value, ()> {
    let secret = |value: &Value| -> Result<Value, ()> {
        let Some(wrapped) = value.as_str().and_then(|s| s.strip_prefix(ENCRYPTED)) else {
            return Ok(value.clone());
        };
        let blob = STANDARD.decode(wrapped).map_err(|_| ())?;
        decrypt(&blob, password.ok_or(())?).map(Value::from).ok_or(())
    };
    let mut out = json!({"accessToken":secret(&data["accessToken"])?, "machineId":data["machineId"]});
    let refresh = secret(&data["refreshToken"])?;
    if !refresh.is_null() {
        out["refreshToken"] = refresh;
    }
    if let Some(jwk) = data["dpopKey"].as_str().and_then(|raw| dpop(raw, password)) {
        out["dpopJwk"] = jwk;
    }
    Ok(out)
}

async fn keychain_password() -> Result<String, ()> {
    let output = tokio::process::Command::new("/usr/bin/security")
        .args(["find-generic-password", "-s", "Cursor Safe Storage", "-a", "Cursor", "-w"])
        .kill_on_drop(true)
        .output();
    let output = tokio::time::timeout(KEYCHAIN_TIMEOUT, output).await.map_err(|_| ())?.map_err(|_| ())?;
    let password = String::from_utf8(output.stdout).map_err(|_| ())?.trim().to_owned();
    (output.status.success() && !password.is_empty()).then_some(password).ok_or(())
}

/// Decrypts a session from [`read`] into import fields. Other input passes through.
pub(crate) async fn reveal(data: Value) -> Result<Value, ()> {
    if data.get("dpopKey").is_none() {
        return Ok(data);
    }
    let encrypted = ["accessToken", "refreshToken"]
        .iter()
        .any(|key| data[key].as_str().is_some_and(|v| v.starts_with(ENCRYPTED)));
    let password = if encrypted {
        if !cfg!(target_os = "macos") {
            return Err(());
        }
        Some(keychain_password().await?)
    } else {
        None
    };
    unwrap(&data, password.as_deref())
}
