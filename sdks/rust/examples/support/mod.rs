use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use ed25519_dalek::{Signature, VerifyingKey};
use ownkey::{Error, Host, Json};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, time::Duration};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

pub struct Adapter(pub String);
pub struct Object(Value);

impl Host for Adapter {
    type Object = Object;

    fn post(&self, path: &str, fields: &[(&str, &str)]) -> Result<(u16, Vec<u8>), Error> {
        let agent = ureq::Agent::config_builder()
            .max_redirects(0)
            .http_status_as_error(false)
            .timeout_global(Some(Duration::from_secs(15)))
            .build()
            .new_agent();
        let mut response = agent
            .post(format!("{}{}", self.0.trim_end_matches('/'), path))
            .send_json(fields.iter().copied().collect::<BTreeMap<_, _>>())
            .map_err(|e| match e {
                ureq::Error::ConnectionFailed
                | ureq::Error::HostNotFound
                | ureq::Error::Io(_)
                | ureq::Error::Timeout(_) => Error::Transport,
                _ => Error::InvalidResponse,
            })?;
        let status = response.status().as_u16();
        // A failed body read must not turn a received refusal into an outage.
        let body = response.body_mut().read_to_vec().unwrap_or_default();
        Ok((status, body))
    }

    fn json(data: &[u8]) -> Option<Object> {
        serde_json::from_slice(data).ok().map(Object)
    }

    fn decode_unpadded_base64url(value: &str) -> Option<Vec<u8>> {
        URL_SAFE_NO_PAD.decode(value).ok()
    }

    fn verify_ed25519(key: &[u8; 32], message: &[u8], sig: &[u8; 64]) -> bool {
        VerifyingKey::from_bytes(key).is_ok_and(|k| {
            k.verify_strict(message, &Signature::from_bytes(sig))
                .is_ok()
        })
    }

    fn sha256_hex(data: &[u8]) -> String {
        format!("{:x}", Sha256::digest(data))
    }

    fn unix_seconds(iso: &str) -> Option<u64> {
        OffsetDateTime::parse(iso, &Rfc3339)
            .ok()?
            .unix_timestamp()
            .try_into()
            .ok()
    }
}

impl Json for Object {
    fn text(&self, name: &str) -> Option<&str> {
        self.0[name].as_str()
    }
    fn nullable_text(&self, name: &str) -> Option<Option<String>> {
        match self.0.get(name)? {
            Value::Null => Some(None),
            value => Some(Some(value.as_str()?.into())),
        }
    }
    fn strings(&self, name: &str) -> Option<Vec<String>> {
        self.0[name]
            .as_array()?
            .iter()
            .map(|v| v.as_str().map(String::from))
            .collect()
    }
    fn boolean(&self, name: &str) -> Option<bool> {
        self.0[name].as_bool()
    }
    fn integer(&self, name: &str) -> Option<u64> {
        self.0[name].as_u64()
    }
    fn error_code(&self) -> Option<String> {
        self.0["error"]["code"].as_str().map(String::from)
    }
}
