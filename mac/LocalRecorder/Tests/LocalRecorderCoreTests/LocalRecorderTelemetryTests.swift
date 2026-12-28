import AppKit
import Foundation
import Testing
import Sentry
@testable import LocalRecorderCore

@Test func recorderErrorsExcludePrivateDescriptionsAndMetadata() {
    let error = NSError(domain: "https://private.example/meeting", code: 42, userInfo: [
        NSLocalizedDescriptionKey: "Bearer secret /Users/person/recording.wav person@example.com",
        "uploadToken": "secret"
    ])
    let safe = LocalRecorderTelemetry.sanitizedError(error, operation: .audioMeterStart)
    #expect(safe.domain == String(reflecting: NSError.self))
    #expect(safe.code == 42)
    #expect(safe.localizedDescription == "audio.meter.start")
    #expect(safe.userInfo.count == 1)
}

// Opt in explicitly; ordinary test runs never send events.
@MainActor
@Test func recorderSentryDeliveryVerification() throws {
    let environment = ProcessInfo.processInfo.environment
    guard let dsn = environment["TAPE_SENTRY_VERIFY_DSN"],
          let run = environment["TAPE_SENTRY_VERIFY_ID"] else { return }
    LocalRecorderTelemetry.start(dsn: dsn, environment: "coverage-verification", release: "tape-desktop-verification@\(run)")
    #expect(Thread.isMainThread)
    #expect(SentrySDK.isEnabled)
    let eventId = LocalRecorderTelemetry.capture(
        NSError(domain: "verification", code: 9001, userInfo: [NSLocalizedDescriptionKey: "SECRET_MUST_NOT_BE_SENT"]),
        operation: .audioMeterStart
    )
    LocalRecorderTelemetry.flush(timeout: 10)
    let output = URL(fileURLWithPath: environment["TAPE_SENTRY_VERIFY_OUTPUT"] ?? "/tmp/tape-desktop-sentry-event.json")
    try JSONSerialization.data(withJSONObject: ["eventId": eventId ?? "", "run": run]).write(to: output)
}

@MainActor
@Test func recorderScreenshotRendersAViewAsPNG() throws {
    let view = NSView(frame: NSRect(x: 0, y: 0, width: 120, height: 90))
    view.wantsLayer = true
    view.layer?.backgroundColor = NSColor.systemOrange.cgColor
    let data = try #require(LocalRecorderScreenshot.pngData(of: view))
    #expect(data.starts(with: [0x89, 0x50, 0x4E, 0x47]))
    let image = try #require(NSBitmapImageRep(data: data))
    #expect(image.pixelsWide >= 120)
}

@MainActor
@Test func recorderScreenshotSkipsTinyAndHiddenWindows() {
    let tiny = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 20, height: 20), styleMask: [.borderless], backing: .buffered, defer: true)
    #expect(!LocalRecorderScreenshot.isCapturable(tiny))
    let hidden = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 340, height: 500), styleMask: [.titled], backing: .buffered, defer: true)
    #expect(!LocalRecorderScreenshot.isCapturable(hidden))
}

@MainActor
@Test func recorderActionsUseOnlyAnonymousProductionMetadata() throws {
    let suite = UUID().uuidString
    let defaults = try #require(UserDefaults(suiteName: suite))
    defer { defaults.removePersistentDomain(forName: suite) }
    let server = try #require(URL(string: "https://tape.inevitable.tech/private?token=secret"))
    func request(_ action: RecorderAction, _ url: URL, _ environment: String) -> URLRequest? {
        RecorderAnalytics.request(action, serverURL: url, environment: environment, version: "1.2.3", defaults: defaults)
    }
    #expect(request(.started, server, "development") == nil)
    let other = try #require(URL(string: "https://private.example.com"))
    #expect(request(.started, other, "production") == nil)
    defaults.set(true, forKey: "DisableProductAnalytics")
    #expect(request(.started, server, "production") == nil)
    #expect(defaults.string(forKey: "TapeAnonymousAnalyticsID") == nil)
    defaults.set(false, forKey: "DisableProductAnalytics")
    var ids = Set<String>()
    for action in RecorderAction.allCases {
        let req = try #require(request(action, server, "production"))
        #expect(req.httpShouldHandleCookies == false)
        let body = try #require(req.httpBody)
        let payload = try #require(JSONSerialization.jsonObject(with: body) as? [String: Any])
        let event = try #require((payload["events"] as? [[String: Any]])?.first)
        #expect(Set(event.keys) == ["device_id", "event_type", "ip", "time", "event_properties"])
        #expect(event["ip"] as? String == "0.0.0.0")
        #expect(event["event_type"] as? String == "tape_product_action")
        let id = try #require(event["device_id"] as? String)
        #expect(UUID(uuidString: id) != nil)
        ids.insert(id)
        #expect(event["event_properties"] as? [String: String] == [
            "action": action.rawValue, "client_version": "1.2.3", "environment": "production",
            "platform": "desktop", "source_domain": "tape.inevitable.tech",
        ])
    }
    #expect(ids.count == 1)
}
