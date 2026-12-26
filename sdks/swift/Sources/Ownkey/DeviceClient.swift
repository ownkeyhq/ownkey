import Foundation

public struct DeviceChallenge: Decodable, Sendable {
    public let userCode: String
    public let deviceCode: String
    public let verificationUri: URL
    public let expiresAt: Date
    public let interval: Int
}

public struct DeviceSession: Decodable, Sendable {
    public let deviceToken: String
    public let instanceId: String
}

public struct DeviceAccess: Decodable, Sendable {
    public let productId: String
    public let planId: String
    public let instanceId: String
    public let features: [String]
    public let paidUntil: Date?
    public let trial: Bool
    public let offlineLicense: String?
}

public struct DeviceDeactivation: Decodable, Sendable {
    public let deactivated: Bool
}

public enum DeviceError: Error, Equatable, Sendable {
    case http(status: Int, code: String, message: String)
    case network
    case invalidResponse
    case invalidOfflineLicense

    public var pending: Bool {
        if case .http(409, "authorization_pending", _) = self { return true }
        return false
    }
}

private struct Failure: Decodable {
    struct Details: Decodable {
        let code: String
        let message: String
    }
    let error: Details
}

func deviceDecoder() -> JSONDecoder {
    let decoder = JSONDecoder()
    decoder.keyDecodingStrategy = .convertFromSnakeCase
    decoder.dateDecodingStrategy = .custom { decoder in
        let value = try decoder.singleValueContainer().decode(String.self)
        let format = ISO8601DateFormatter()
        if value.contains(".") { format.formatOptions.insert(.withFractionalSeconds) }
        guard let date = format.date(from: value) else { throw DeviceError.invalidResponse }
        return date
    }
    return decoder
}

// A redirect must not replay a license key or device token to another host.
private final class NoRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession, task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
        completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

public struct DeviceClient: Sendable {
    private static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.urlCache = nil
        return URLSession(configuration: config, delegate: NoRedirects(), delegateQueue: nil)
    }()

    private let endpoint: URL
    private let productId: String
    private let fingerprint: String
    private let send: @Sendable (URLRequest) async throws -> (Data, URLResponse)

    public init(baseURL: URL, productId: String, fingerprint: String) throws {
        try self.init(baseURL: baseURL, productId: productId, fingerprint: fingerprint) {
            try await Self.session.data(for: $0)
        }
    }

    init(baseURL: URL, productId: String, fingerprint: String,
         send: @escaping @Sendable (URLRequest) async throws -> (Data, URLResponse)) throws {
        let products = baseURL.appendingPathComponent("v1/products")
        guard !fingerprint.isEmpty, !productId.isEmpty, productId != ".", productId != "..",
              var url = URLComponents(url: products, resolvingAgainstBaseURL: false),
              let id = productId.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-._~")))
        else { throw URLError(.badURL) }
        url.percentEncodedPath += "/\(id)/devices"
        guard let endpoint = url.url else { throw URLError(.badURL) }
        self.endpoint = endpoint
        self.productId = productId
        self.fingerprint = fingerprint
        self.send = send
    }

    public func start() async throws -> DeviceChallenge {
        let result: DeviceChallenge = try await post("start", [:])
        guard !result.userCode.isEmpty, !result.deviceCode.isEmpty, result.interval > 0 else {
            throw DeviceError.invalidResponse
        }
        return result
    }

    public func poll(deviceCode: String) async throws -> DeviceSession {
        try await exchange("poll", ["device_code": deviceCode])
    }

    public func activate(key: String) async throws -> DeviceSession {
        try await exchange("activate", ["key": key])
    }

    private func exchange(_ action: String, _ fields: [String: String]) async throws -> DeviceSession {
        let result: DeviceSession = try await post(action, fields)
        guard !result.deviceToken.isEmpty, !result.instanceId.isEmpty else { throw DeviceError.invalidResponse }
        return result
    }

    public func check(deviceToken: String) async throws -> DeviceAccess {
        let result: DeviceAccess = try await post("check", ["device_token": deviceToken])
        guard result.productId == productId, !result.instanceId.isEmpty, !result.planId.isEmpty,
              !result.features.contains(""), !result.trial || result.paidUntil != nil,
              result.offlineLicense != "" else { throw DeviceError.invalidResponse }
        return result
    }

    public func deactivate(deviceToken: String) async throws -> DeviceDeactivation {
        let result: DeviceDeactivation = try await post("deactivate", ["device_token": deviceToken])
        guard result.deactivated else { throw DeviceError.invalidResponse }
        return result
    }

    private func post<T: Decodable>(_ action: String, _ fields: [String: String]) async throws -> T {
        var request = URLRequest(url: endpoint.appendingPathComponent(action))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpShouldHandleCookies = false
        var body = fields
        body["fingerprint"] = fingerprint
        request.httpBody = try JSONEncoder().encode(body)
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await send(request)
        } catch let error as URLError where [URLError.Code.notConnectedToInternet, .timedOut,
            .networkConnectionLost, .cannotFindHost, .cannotConnectToHost, .dnsLookupFailed].contains(error.code) {
            throw DeviceError.network
        }
        guard let status = (response as? HTTPURLResponse)?.statusCode else { throw DeviceError.invalidResponse }
        let decoder = deviceDecoder()
        guard (200..<300).contains(status) else {
            let failure = try? decoder.decode(Failure.self, from: data).error
            throw DeviceError.http(status: status, code: failure?.code ?? "http_\(status)",
                                   message: failure?.message ?? "Ownkey refused the request")
        }
        guard let result = try? decoder.decode(T.self, from: data) else { throw DeviceError.invalidResponse }
        return result
    }
}
