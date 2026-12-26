#[path = "../examples/support/mod.rs"]
mod support;

use ownkey::{Client, Error};
use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    thread,
};
use support::Adapter;

const PIN: &str = "l-LIz8EVkML-WamN7Bg1-BEjxhpePGuezxkDK0Am4yU";
const LICENSE: &str = "eyJ2IjoxLCJwcm9kdWN0X2lkIjoicHJkX2RlbW8iLCJwbGFuX2lkIjoicGxuX3RlYW0iLCJpbnN0YW5jZV9pZCI6ImQwMzBiODcyLTQyMDAtNGQ2ZC1iMjczLTI5ODFiMDNjYTkzMiIsImZlYXR1cmVzIjpbImV4cG9ydC5wZGYiLCJzeW5jIl0sInBhaWRfdW50aWwiOm51bGwsInRyaWFsIjpmYWxzZSwiZmluZ2VycHJpbnRfaGFzaCI6IjgwNjZmNTljOTFjMzk1MTMxOTlhZjQ1ZmJjODMwNDE4MGU0ZWY2ZDRlMzYwMWI0ZDY3Y2U1NTQ4ZmEwYjgyOWYiLCJpYXQiOjE3OTk5OTk0MDAsImV4cCI6MTgwMDAwMzYwMH0.CEPsIqa8x91gLv7jlj47iK3X4EzZqca2MjWaOGT-jt19PRFNr30MsW225ZZM2l64pzKmjWtGMe3KfzezNxPYAA";
const INSTANCE: &str = "d030b872-4200-4d6d-b273-2981b03ca932";
const FP: &str = "demo-Installation-42";
const PRODUCT: &str = "prd_demo";
const NOW: u64 = 1800000000;

#[test]
fn disconnected_launch() {
    let mut c = Client {
        host: &Adapter(String::new()),
        product_id: PRODUCT,
        fingerprint: FP,
    };
    for t in [1799999400, NOW, 1800003599] {
        let access = c.verify_offline(PIN, LICENSE, INSTANCE, t).unwrap();
        assert_eq!(access.features, ["export.pdf", "sync"]);
        assert_eq!(access.plan_id, "pln_team");
    }
    for t in [1799999399, 1800003600] {
        assert!(c.verify_offline(PIN, LICENSE, INSTANCE, t).is_none());
    }
    let bad_pin = PIN.replacen('l', "a", 1);
    let tampered = LICENSE.replace(".C", ".D");
    assert!(c.verify_offline(&bad_pin, LICENSE, INSTANCE, NOW).is_none());
    assert!(c.verify_offline(PIN, &tampered, INSTANCE, NOW).is_none());
    assert!(c.verify_offline(PIN, "bad.token", INSTANCE, NOW).is_none());
    assert!(c.verify_offline(PIN, LICENSE, "other", NOW).is_none());
    c.product_id = "other";
    assert!(c.verify_offline(PIN, LICENSE, INSTANCE, NOW).is_none());
    c.product_id = PRODUCT;
    c.fingerprint = "demo-installation-42";
    assert!(c.verify_offline(PIN, LICENSE, INSTANCE, NOW).is_none());
}

#[test]
fn device_flow() {
    let server = TcpListener::bind("127.0.0.1:0").unwrap();
    let host = Adapter(format!("http://{}", server.local_addr().unwrap()));
    let c = Client {
        host: &host,
        product_id: PRODUCT,
        fingerprint: FP,
    };
    let handle = thread::spawn(move || {
        let device = json!({"device_token":"token","instance_id":INSTANCE});
        for (action, mut expected, status, response) in [
            (
                "start",
                json!({}),
                200,
                json!({"user_code":"ABC","device_code":"secret","verification_uri":"https://example.org","interval":5,"expires_at":"2027-01-01T00:00:00Z"}),
            ),
            (
                "poll",
                json!({"device_code":"secret"}),
                409,
                json!({"error":{"code":"authorization_pending"}}),
            ),
            ("poll", json!({"device_code":"secret"}), 200, device.clone()),
            ("activate", json!({"key":"test"}), 200, device),
            (
                "check",
                json!({"device_token":"token"}),
                200,
                json!({"product_id":PRODUCT,"plan_id":"p","features":[],"trial":true,"paid_until":"2027-02-01T00:00:00Z","instance_id":INSTANCE,"offline_license":LICENSE}),
            ),
            (
                "check",
                json!({"device_token":"token"}),
                200,
                json!({"product_id":PRODUCT,"plan_id":"p","features":[],"trial":true,"paid_until":null,"instance_id":INSTANCE,"offline_license":LICENSE}),
            ),
            (
                "deactivate",
                json!({"device_token":"token"}),
                200,
                json!({"deactivated":true}),
            ),
            (
                "check",
                json!({"device_token":"token"}),
                403,
                json!({"error":{"code":"invalid_device"}}),
            ),
        ] {
            let (mut socket, _) = server.accept().unwrap();
            let mut request = BufReader::new(&socket);
            let mut lines = request.by_ref().lines().map(Result::unwrap);
            assert_eq!(
                lines.next().unwrap(),
                format!("POST /v1/products/{PRODUCT}/devices/{action} HTTP/1.1")
            );
            let mut length = 0;
            for line in lines.take_while(|s| !s.is_empty()) {
                let header = line.to_lowercase();
                assert!(!header.starts_with("authorization:"));
                if let Some(n) = header.strip_prefix("content-length:") {
                    length = n.trim().parse().unwrap();
                }
            }
            let mut bytes = vec![0; length];
            request.read_exact(&mut bytes).unwrap();
            expected["fingerprint"] = json!(FP);
            assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap(), expected);
            write!(socket,"HTTP/1.1 {status} Test\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{response}",response.to_string().len()).unwrap();
        }
    });
    let ch = c.start().unwrap();
    assert_eq!(ch.interval, 5);
    assert!(matches!(c.poll(&ch.device_code), Err(Error::Pending)));
    let device = c.poll(&ch.device_code).unwrap();
    assert_eq!(c.activate("test").unwrap().instance_id, device.instance_id);
    let check = c.check(&device).unwrap();
    assert!(check.access.trial);
    assert_eq!(check.offline_license.as_deref(), Some(LICENSE));
    assert!(matches!(c.check(&device), Err(Error::InvalidResponse)));
    c.deactivate(&device).unwrap();
    assert_eq!(
        c.check(&device).err(),
        Some(Error::Api {
            status: 403,
            code: Some("invalid_device".into())
        })
    );
    handle.join().unwrap();
    assert_eq!(c.check(&device).err(), Some(Error::Transport));
}
