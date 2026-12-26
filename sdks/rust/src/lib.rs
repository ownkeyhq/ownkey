//! Desktop licensing without a runtime or crate dependencies. See examples/support
//! for a blocking HTTPS, JSON and Ed25519 host implementation.

#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    Pending,
    Api { status: u16, code: Option<String> },
    Transport,
    InvalidInput,
    InvalidResponse,
}

pub struct Challenge {
    pub user_code: String,
    pub device_code: String,
    pub verification_uri: String,
    pub expires_at: String,
    pub interval: u64,
}

pub struct Device {
    pub device_token: String,
    pub instance_id: String,
}

pub struct Access {
    pub product_id: String,
    pub plan_id: String,
    pub instance_id: String,
    pub features: Vec<String>,
    pub paid_until: Option<String>,
    pub trial: bool,
}

pub struct CheckResult {
    pub access: Access,
    pub offline_license: Option<String>,
}

/// Typed JSON field access. Missing or malformed fields return None.
pub trait Json {
    fn text(&self, name: &str) -> Option<&str>;
    fn nullable_text(&self, name: &str) -> Option<Option<String>>;
    fn strings(&self, name: &str) -> Option<Vec<String>>;
    fn boolean(&self, name: &str) -> Option<bool>;
    fn integer(&self, name: &str) -> Option<u64>;
    fn error_code(&self) -> Option<String>;
}

/// Use a trusted HTTPS origin without redirects or seller credentials. Preserve
/// all HTTP statuses, including 4xx and 5xx. Transport means no HTTP response.
pub trait Host {
    type Object: Json;
    fn post(&self, path: &str, fields: &[(&str, &str)]) -> Result<(u16, Vec<u8>), Error>;
    fn json(data: &[u8]) -> Option<Self::Object>;
    fn decode_unpadded_base64url(value: &str) -> Option<Vec<u8>>;
    fn verify_ed25519(key: &[u8; 32], message: &[u8], signature: &[u8; 64]) -> bool;
    fn sha256_hex(data: &[u8]) -> String;
    fn unix_seconds(iso: &str) -> Option<u64>;
}

pub struct Client<'a, H> {
    pub host: &'a H,
    pub product_id: &'a str,
    pub fingerprint: &'a str,
}

impl<H: Host> Client<'_, H> {
    fn valid_context(&self) -> bool {
        !self.fingerprint.is_empty()
            && !self.product_id.is_empty()
            && self
                .product_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    }

    fn post(&self, action: &str, extra: Option<(&str, &str)>) -> Result<H::Object, Error> {
        if !self.valid_context() {
            return Err(Error::InvalidInput);
        }
        let path = format!("/v1/products/{}/devices/{action}", self.product_id);
        let mut fields = vec![("fingerprint", self.fingerprint)];
        fields.extend(extra);
        let (status, data) = self.host.post(&path, &fields)?;
        let body = H::json(&data);
        if status != 200 {
            let code = body.and_then(|value| value.error_code());
            if action == "poll" && status == 409 && code.as_deref() == Some("authorization_pending")
            {
                return Err(Error::Pending);
            }
            return Err(Error::Api { status, code });
        }
        body.ok_or(Error::InvalidResponse)
    }

    pub fn start(&self) -> Result<Challenge, Error> {
        let j = self.post("start", None)?;
        let field = |name| {
            j.text(name)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .ok_or(Error::InvalidResponse)
        };
        let expires_at = field("expires_at")?;
        H::unix_seconds(&expires_at).ok_or(Error::InvalidResponse)?;
        Ok(Challenge {
            user_code: field("user_code")?,
            device_code: field("device_code")?,
            verification_uri: field("verification_uri")?,
            expires_at,
            interval: j
                .integer("interval")
                .filter(|&n| n > 0)
                .ok_or(Error::InvalidResponse)?,
        })
    }

    fn claim(&self, action: &str, field: (&str, &str)) -> Result<Device, Error> {
        let j = self.post(action, Some(field))?;
        Ok(Device {
            device_token: j
                .text("device_token")
                .filter(|s| !s.is_empty())
                .ok_or(Error::InvalidResponse)?
                .into(),
            instance_id: j
                .text("instance_id")
                .filter(|s| !s.is_empty())
                .ok_or(Error::InvalidResponse)?
                .into(),
        })
    }

    /// One attempt. Retry only Pending, after the challenge interval in seconds.
    pub fn poll(&self, device_code: &str) -> Result<Device, Error> {
        self.claim("poll", ("device_code", device_code))
    }

    pub fn activate(&self, key: &str) -> Result<Device, Error> {
        self.claim("activate", ("key", key))
    }

    fn access(&self, j: &H::Object, instance_id: &str, expiry: Option<u64>) -> Option<Access> {
        let trial = j.boolean("trial")?;
        let paid_until = j.nullable_text("paid_until")?;
        let features = j.strings("features")?;
        if instance_id.is_empty()
            || j.text("product_id")? != self.product_id
            || j.text("instance_id")? != instance_id
            || features.iter().any(String::is_empty)
            || (trial && paid_until.is_none())
        {
            return None;
        }
        if let Some(until) = &paid_until {
            let end = H::unix_seconds(until)?;
            if expiry.is_some_and(|exp| exp > end) {
                return None;
            }
        }
        Some(Access {
            product_id: self.product_id.into(),
            plan_id: j.text("plan_id").filter(|s| !s.is_empty())?.into(),
            instance_id: instance_id.into(),
            features,
            paid_until,
            trial,
        })
    }

    pub fn check(&self, device: &Device) -> Result<CheckResult, Error> {
        let j = self.post("check", Some(("device_token", &device.device_token)))?;
        let offline_license = j
            .nullable_text("offline_license")
            .ok_or(Error::InvalidResponse)?;
        if offline_license.as_deref() == Some("") {
            return Err(Error::InvalidResponse);
        }
        Ok(CheckResult {
            access: self
                .access(&j, &device.instance_id, None)
                .ok_or(Error::InvalidResponse)?,
            offline_license,
        })
    }

    pub fn deactivate(&self, device: &Device) -> Result<(), Error> {
        let j = self.post("deactivate", Some(("device_token", &device.device_token)))?;
        if j.boolean("deactivated") != Some(true) {
            return Err(Error::InvalidResponse);
        }
        Ok(())
    }

    /// Verify locally with the application's pinned key and current Unix seconds.
    pub fn verify_offline(
        &self,
        public_key: &str,
        license: &str,
        instance_id: &str,
        now: u64,
    ) -> Option<Access> {
        let (payload, signature) = license.split_once('.')?;
        if !self.valid_context() || signature.len() != 86 || public_key.len() != 43 {
            return None;
        }
        let key = H::decode_unpadded_base64url(public_key)?.try_into().ok()?;
        let sig = H::decode_unpadded_base64url(signature)?.try_into().ok()?;
        if !H::verify_ed25519(&key, payload.as_bytes(), &sig) {
            return None;
        }

        let j = H::json(&H::decode_unpadded_base64url(payload)?)?;
        let hash = H::sha256_hex(format!("{instance_id}:{}", self.fingerprint).as_bytes());
        let iat = j.integer("iat")?;
        let exp = j.integer("exp")?;
        if j.integer("v")? != 1
            || j.text("fingerprint_hash")? != hash
            || iat == 0
            || now < iat
            || now >= exp
            || exp - iat > 30 * 86400
        {
            return None;
        }
        self.access(&j, instance_id, Some(exp))
    }
}
