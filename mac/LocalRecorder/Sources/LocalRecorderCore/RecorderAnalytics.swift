import Foundation

public enum RecorderAction: String, CaseIterable, Sendable {
    case started = "desktop_recording_started"
    case failed = "desktop_recording_failed"
    case uploadStarted = "desktop_recording_upload_started"
    case uploaded = "desktop_recording_uploaded"
    case uploadFailed = "desktop_recording_upload_failed"
}

@MainActor
public enum RecorderAnalytics {
    private static let session = URLSession(configuration: .ephemeral)

    // No queue or retries. A telemetry outage must never delay capture or upload.
    public static func track(_ action: RecorderAction, serverURL: URL) {
        guard let request = request(
            action, serverURL: serverURL,
            environment: Bundle.main.object(forInfoDictionaryKey: "SentryEnvironment") as? String,
            version: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String,
            defaults: .standard
        ) else { return }
        session.dataTask(with: request) { _, _, _ in }.resume()
    }

    static func request(_ action: RecorderAction, serverURL: URL, environment: String?,
                        version: String?, defaults: UserDefaults) -> URLRequest? {
        guard environment == "production", serverURL.scheme == "https",
              serverURL.host == "tape.inevitable.tech", let version, !version.isEmpty,
              !defaults.bool(forKey: "DisableProductAnalytics") else { return nil }
        let key = "TapeAnonymousAnalyticsID"
        let id = defaults.string(forKey: key).flatMap(UUID.init(uuidString:)) ?? UUID()
        defaults.set(id.uuidString, forKey: key)
        let event: [String: Any] = [
            "device_id": id.uuidString, "event_type": "tape_product_action",
            "ip": "0.0.0.0", "time": Int64(Date().timeIntervalSince1970 * 1000),
            "event_properties": [
                "action": action.rawValue, "environment": "production",
                "source_domain": "tape.inevitable.tech", "platform": "desktop",
                "client_version": version,
            ],
        ]
        var request = URLRequest(url: URL(string: "https://api2.amplitude.com/2/httpapi")!, timeoutInterval: 5)
        request.httpMethod = "POST"
        request.httpShouldHandleCookies = false
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: [
            "api_key": "5836fffe3657ee0cf0058fb4c044329", "events": [event],
        ])
        return request
    }
}
