import Foundation
import XCTest
@testable import Ownkey

private let publicKey = "l-LIz8EVkML-WamN7Bg1-BEjxhpePGuezxkDK0Am4yU"
private let license = "eyJ2IjoxLCJwcm9kdWN0X2lkIjoicHJkX2RlbW8iLCJwbGFuX2lkIjoicGxuX3RlYW0iLCJpbnN0YW5jZV9pZCI6ImQwMzBiODcyLTQyMDAtNGQ2ZC1iMjczLTI5ODFiMDNjYTkzMiIsImZlYXR1cmVzIjpbImV4cG9ydC5wZGYiLCJzeW5jIl0sInBhaWRfdW50aWwiOm51bGwsInRyaWFsIjpmYWxzZSwiZmluZ2VycHJpbnRfaGFzaCI6IjgwNjZmNTljOTFjMzk1MTMxOTlhZjQ1ZmJjODMwNDE4MGU0ZWY2ZDRlMzYwMWI0ZDY3Y2U1NTQ4ZmEwYjgyOWYiLCJpYXQiOjE3OTk5OTk0MDAsImV4cCI6MTgwMDAwMzYwMH0.CEPsIqa8x91gLv7jlj47iK3X4EzZqca2MjWaOGT-jt19PRFNr30MsW225ZZM2l64pzKmjWtGMe3KfzezNxPYAA"
private let productId = "prd_demo"
private let instanceId = "d030b872-4200-4d6d-b273-2981b03ca932"
private let fingerprint = "demo-Installation-42"

final class DeviceTests: XCTestCase {
    private func client(_ action: String, _ fields: [String: String], reply: String, status: Int = 200) throws -> DeviceClient {
        let baseURL = try XCTUnwrap(URL(string: "https://api.example.test/"))
        return try DeviceClient(baseURL: baseURL, productId: productId, fingerprint: fingerprint) { request in
            let url = try XCTUnwrap(request.url)
            XCTAssertEqual(url.absoluteString, "https://api.example.test/v1/products/prd_demo/devices/\(action)")
            XCTAssertEqual(request.httpMethod, "POST")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")
            XCTAssertNil(request.value(forHTTPHeaderField: "Authorization"))
            XCTAssertFalse(request.httpShouldHandleCookies)
            let body = try JSONDecoder().decode([String: String].self, from: XCTUnwrap(request.httpBody))
            var expected = fields
            expected["fingerprint"] = fingerprint
            XCTAssertEqual(body, expected)
            let response = try XCTUnwrap(HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil))
            return (Data(reply.utf8), response)
        }
    }

    func testRule21AllFiveRequestsAndResponses() async throws {
        let start = try client("start", [:], reply: """
            {"user_code":"SHOW-ME","device_code":"secret-code","verification_uri":"https://account.example.test/?device=1",
             "expires_at":"2027-01-01T00:00:00.000Z","interval":5}
            """)
        let challenge = try await start.start()
        XCTAssertEqual(challenge.userCode, "SHOW-ME")
        XCTAssertEqual(challenge.verificationUri.absoluteString, "https://account.example.test/?device=1")
        XCTAssertEqual(challenge.interval, 5)
        let credentials = """
            {"device_token":"secret-token","instance_id":"\(instanceId)"}
            """
        let poll = try client("poll", ["device_code": "secret-code"], reply: credentials)
        let session = try await poll.poll(deviceCode: challenge.deviceCode)
        XCTAssertEqual(session.instanceId, instanceId)
        let activate = try client("activate", ["key": "user-key"], reply: credentials)
        let keyed = try await activate.activate(key: "user-key")
        XCTAssertEqual(keyed.deviceToken, session.deviceToken)

        let token = ["device_token": "secret-token"]
        let check = try client("check", token, reply: """
            {"product_id":"prd_demo","plan_id":"pln_team","instance_id":"\(instanceId)","features":["sync"],
             "paid_until":"2027-01-01T00:00:00Z","trial":true,"offline_license":null}
            """)
        let access = try await check.check(deviceToken: session.deviceToken)
        XCTAssertTrue(access.trial)
        XCTAssertNotNil(access.paidUntil)
        XCTAssertNil(access.offlineLicense)
        XCTAssertEqual(access.features, ["sync"])
        let deactivate = try client("deactivate", token, reply: #"{"deactivated":true}"#)
        let result = try await deactivate.deactivate(deviceToken: session.deviceToken)
        XCTAssertTrue(result.deactivated)
    }

    func testRule21OnlyPendingPermitsAnotherPoll() async throws {
        for (status, code, pending) in [(409, "authorization_pending", true), (409, "conflict", false), (403, "invalid_device_code", false)] {
            let devices = try client("poll", ["device_code": "secret-code"], reply: """
                {"error":{"code":"\(code)","message":"Wait or restart"}}
                """, status: status)
            do {
                _ = try await devices.poll(deviceCode: "secret-code")
                XCTFail("Expected HTTP error")
            } catch let error as DeviceError {
                XCTAssertEqual(error, .http(status: status, code: code, message: "Wait or restart"))
                XCTAssertEqual(error.pending, pending)
            }
        }
    }

    func testRule22DenialAndBadResponsesAreNotTransportFailures() async throws {
        let cases: [(Int, String, DeviceError)] = [
            (403, #"{"error":{"code":"denied","message":"Released"}}"#, .http(status: 403, code: "denied", message: "Released")),
            (503, "Unavailable", .http(status: 503, code: "http_503", message: "Ownkey refused the request")),
            (200, "{}", .invalidResponse),
        ]
        for (status, reply, expected) in cases {
            let devices = try client("check", ["device_token": "token"], reply: reply, status: status)
            do {
                _ = try await devices.check(deviceToken: "token")
                XCTFail("Expected a failed check")
            } catch let error as DeviceError {
                XCTAssertEqual(error, expected)
            }
        }
        let devices = try DeviceClient(baseURL: XCTUnwrap(URL(string: "https://api.example.test")),
                                       productId: productId, fingerprint: fingerprint) { _ in
            throw URLError(.notConnectedToInternet)
        }
        do {
            _ = try await devices.check(deviceToken: "token")
            XCTFail("Expected a failed check")
        } catch let error as DeviceError {
            XCTAssertEqual(error, .network)
        }
    }

    private func verify(_ value: String = license, key: String = publicKey, product: String = productId,
                        instance: String = instanceId, device: String = fingerprint,
                        at seconds: TimeInterval = 1_800_000_000) throws -> OfflineLicense {
        try verifyOfflineLicense(value, publicKey: key, productId: product, instanceId: instance,
                                 fingerprint: device, now: Date(timeIntervalSince1970: seconds))
    }

    func testRule22SharedLicenseOfflineAndAtTimeBoundaries() throws {
        let claims = try verify()
        XCTAssertEqual(claims.features, ["export.pdf", "sync"])
        XCTAssertEqual(claims.planId, "pln_team")
        XCTAssertFalse(claims.trial)
        XCTAssertNil(claims.paidUntil)
        XCTAssertEqual(claims.exp, 1_800_003_600)
        XCTAssertNoThrow(try verify(at: 1_799_999_400))
        XCTAssertThrowsError(try verify(at: 1_799_999_399))
        XCTAssertThrowsError(try verify(at: 1_800_003_600))
    }

    func testRule22RejectsTamperWrongPinAndWrongContext() {
        XCTAssertThrowsError(try verify(license.replacingOccurrences(of: ".CEPs", with: ".AEPs")))
        // Replace pln_team with pln_demo without changing the signature.
        XCTAssertThrowsError(try verify(license.replacingOccurrences(of: "cGxuX3RlYW0i", with: "cGxuX2RlbW8i")))
        XCTAssertThrowsError(try verify(String(license.dropLast()) + "B"))
        XCTAssertThrowsError(try verify(license + "="))
        XCTAssertThrowsError(try verify(license + "."))
        XCTAssertThrowsError(try verify(key: "A" + String(publicKey.dropFirst())))
        XCTAssertThrowsError(try verify(product: "prd_other"))
        XCTAssertThrowsError(try verify(instance: "another"))
        XCTAssertThrowsError(try verify(device: fingerprint.lowercased()))
    }
}
