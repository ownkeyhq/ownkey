mod support;

use ownkey::{Client, Error, Host};
use std::{
    env, thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use support::Adapter;

fn main() -> Result<(), Error> {
    let host = Adapter(env::var("OWNKEY_ORIGIN").expect("trusted HTTPS origin"));
    let client = Client {
        host: &host,
        product_id: &env::var("OWNKEY_PRODUCT").expect("product ID"),
        fingerprint: &env::var("OWNKEY_INSTALLATION").expect("persistent random installation ID"),
    };
    let challenge = client.start()?;
    println!(
        "Open {} and enter {}",
        challenge.verification_uri, challenge.user_code
    );
    let expiry = Adapter::unix_seconds(&challenge.expires_at).ok_or(Error::InvalidResponse)?;
    let device = loop {
        thread::sleep(Duration::from_secs(challenge.interval));
        if SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs()
            >= expiry
        {
            println!("Code expired. Start again.");
            return Ok(());
        }
        match client.poll(&challenge.device_code) {
            Err(Error::Pending) => continue,
            result => break result?,
        }
    };
    // A real app would store the Device securely. Release this sample's slot.
    let check = client.check(&device);
    client.deactivate(&device)?;
    println!("Features: {:?}", check?.access.features);
    Ok(())
}
