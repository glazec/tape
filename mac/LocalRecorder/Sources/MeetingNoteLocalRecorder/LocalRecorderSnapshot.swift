#if DEBUG
import AppKit
import LocalRecorderCore
import SwiftUI

/// Renders the recorder window in representative states for design review.
@MainActor
enum LocalRecorderSnapshot {
    static func render(to directory: URL) {
        let app = NSApplication.shared
        app.setActivationPolicy(.regular)
        app.finishLaunching()
        app.activate(ignoringOtherApps: true)
        let iconURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .appendingPathComponent("../../Resources/AppIcon.icns")
        if let icon = NSImage(contentsOf: iconURL) {
            app.applicationIconImage = icon
        }

        StatusDot.pulsesWhileLive = false
        TapeType.register()
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let appearance = ProcessInfo.processInfo.environment["TAPE_DESKTOP_SNAPSHOT_APPEARANCE"] == "dark"
            ? NSAppearance(named: .darkAqua)
            : NSAppearance(named: .aqua)

        let captures = states().map { name, model in
            (name, capture(model: model, appearance: appearance))
        }
        for (name, image) in captures {
            write(image, to: directory.appendingPathComponent("\(name).png"))
        }
        // The review composite keeps the three primary states; the rest are written for checking.
        write(composite(captures.prefix(3).map(\.1)), to: directory.appendingPathComponent("composite.png"))

        // The picker replaces the panel content while it is open.
        let pickers = pickerStates().map { name, model in
            (name, capture(model: model, appearance: appearance))
        }
        for (name, image) in pickers {
            write(image, to: directory.appendingPathComponent("\(name).png"))
        }

        for (name, model) in windowChooserStates() {
            write(capture(model: model, appearance: appearance), to: directory.appendingPathComponent("\(name).png"))
        }

        // The menu bar panel draws its toolbar over the summary instead of a titlebar row,
        // so check that the destination card clears it in the ready and recording states.
        let byName = Dictionary(uniqueKeysWithValues: states())
        for name in ["starting-soon", "recording"] {
            guard let model = byName[name] else { continue }
            let image = capture(RecorderMenuView(model: model, showsWindowChrome: false), appearance: appearance, chrome: false)
            write(image, to: directory.appendingPathComponent("menubar-\(name).png"))
        }
    }

    /// Plain rows stand in for real windows, so these render without Screen Recording access.
    private static func windowChooserStates() -> [(String, RecorderAppModel)] {
        let granted = PermissionChecklist(
            microphone: .granted, screenCapture: .granted, accessibility: .granted,
            notifications: .granted, startAtLogin: .granted
        )
        func starting() -> RecorderAppModel {
            let model = RecorderAppModel(snapshotBearerToken: "token")
            model.permissionChecklist = granted
            model.isStartingRecording = true
            model.startingRecordingTitle = "Design sync with Northwind"
            return model
        }
        let chooser = starting()
        chooser.isChoosingWindow = true
        chooser.statusText = "Choose a window to record"
        chooser.windowChoices = [
            CaptureWindowChoice(id: 1, bundleID: "com.google.Chrome", appName: "Google Chrome", title: "Meet – Design sync with Northwind", width: 1440, height: 900),
            CaptureWindowChoice(id: 2, bundleID: "com.google.Chrome", appName: "Google Chrome", title: "Northwind roadmap – Google Docs", width: 1200, height: 800),
            CaptureWindowChoice(id: 3, bundleID: "us.zoom.xos", appName: "zoom.us", title: "Zoom Meeting", width: 1280, height: 720),
            CaptureWindowChoice(id: 4, bundleID: "com.tinyspeck.slackmacgap", appName: "Slack", title: "design-sync (Channel) - Northwind - Slack", width: 1100, height: 760),
        ]

        let empty = starting()
        empty.isChoosingWindow = true
        empty.statusText = "Choose a window to record"

        let afterChoice = starting()
        afterChoice.statusText = "Starting audio capture"

        return [("window-chooser", chooser), ("window-chooser-empty", empty), ("starting-capture", afterChoice)]
    }

    private static func pickerStates() -> [(String, RecorderAppModel)] {
        let iso = ISO8601DateFormatter()
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        let today = Calendar.current.date(bySettingHour: 14, minute: 30, second: 0, of: Date())!
        let choices = """
        [{"meetingId":"current","title":"Design sync with Northwind","status":"recording","startsAt":"\(iso.string(from: today))"},
        {"meetingId":"busy","title":"Customer research","status":"recording","startsAt":"\(iso.string(from: today.addingTimeInterval(-3_600)))","unavailableReason":"Meeting bot is recording"},
        {"meetingId":"tomorrow","title":"Weekly product review with the Northwind design team","status":"scheduled","startsAt":"\(iso.string(from: today.addingTimeInterval(86_400)))"},
        {"meetingId":"previous","title":"Design sync with Northwind","status":"completed","startsAt":"\(iso.string(from: today.addingTimeInterval(-86_400)))"},
        {"meetingId":"manual","title":"Manual recording","status":"processing","createdAt":"\(iso.string(from: today.addingTimeInterval(-200_000)))"}]
        """
        let meetings = (try? decoder.decode([RecordingMeeting].self, from: Data(choices.utf8))) ?? []

        let recording = RecorderAppModel(snapshotBearerToken: "token")
        recording.isRecording = true
        recording.activeTarget = RecordingTarget(fallbackIntentId: "snapshot", meetingId: "current", meetingTitle: "Design sync with Northwind")
        recording.meetingChoices = meetings

        let idle = RecorderAppModel(snapshotBearerToken: "token")
        idle.meetingChoices = meetings.filter { $0.meetingId != "current" }

        // A named new meeting keeps its checkmark and shows the name.
        let named = RecorderAppModel(snapshotBearerToken: "token")
        named.meetingChoices = idle.meetingChoices
        named.pendingDestination = .newMeeting(title: "Interview with Priya")

        let loading = RecorderAppModel(snapshotBearerToken: "token")
        loading.isRecording = true
        loading.isLoadingMeetingChoices = true

        let failed = RecorderAppModel(snapshotBearerToken: "token")
        failed.isRecording = true
        failed.meetingPickerLoadFailed = true
        failed.meetingPickerError = "Couldn't load meetings"

        let empty = RecorderAppModel(snapshotBearerToken: "token")
        empty.isRecording = true
        empty.meetingSearch = "board prep"

        let rejected = RecorderAppModel(snapshotBearerToken: "token")
        rejected.isRecording = true
        rejected.activeTarget = recording.activeTarget
        rejected.meetingChoices = meetings
        rejected.meetingPickerError = "Can't take this recording · Choose another"
        rejected.rejectedMeetingIDs = ["tomorrow"]
        rejected.lastRejectedMeetingID = "tomorrow"

        for model in [recording, idle, named, loading, failed, empty, rejected] {
            model.permissionChecklist = PermissionChecklist(
                microphone: .granted, screenCapture: .granted, accessibility: .granted,
                notifications: .granted, startAtLogin: .granted
            )
            model.isMeetingPickerPresented = true
        }
        return [
            ("picker-recording", recording), ("picker-before-recording", idle), ("picker-named-new-meeting", named),
            ("picker-loading", loading),
            ("picker-error", failed), ("picker-empty", empty), ("picker-rejected", rejected),
        ]
    }

    private static func states() -> [(String, RecorderAppModel)] {
        let granted = PermissionChecklist(
            microphone: .granted,
            screenCapture: .granted,
            accessibility: .granted,
            notifications: .granted,
            startAtLogin: .granted
        )

        let signedOut = RecorderAppModel(snapshotBearerToken: "")
        signedOut.statusText = "Sign in to start monitoring"

        let upcoming = RecorderAppModel(snapshotBearerToken: "token")
        upcoming.permissionChecklist = granted
        upcoming.statusText = "Monitoring"
        let start = Calendar.current.date(bySettingHour: 14, minute: 30, second: 0, of: Date().addingTimeInterval(86_400))!
        let iso = ISO8601DateFormatter()
        let json = """
        {"botStatus":"scheduled","botStatusDetail":"Bot will join at start","botStatusLabel":"Bot scheduled",\
        "endsAt":"\(iso.string(from: start.addingTimeInterval(45 * 60)))","meetingId":"snapshot",\
        "startsAt":"\(iso.string(from: start))","title":"Weekly product review with the Northwind design team"}
        """
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        upcoming.nextScheduleMeeting = try? decoder.decode(LocalRecorderMonitoringMeeting.self, from: Data(json.utf8))

        let recording = RecorderAppModel(snapshotBearerToken: "token")
        recording.permissionChecklist = granted
        recording.isRecording = true
        recording.recordingStartedAt = Date().addingTimeInterval(-724)
        recording.activeRecordingTitle = "Design sync with Northwind"
        recording.statusText = "Recording"
        recording.audioLevels = (0..<36).map { index in
            let wave = abs(sin(Double(index) * 0.55)) * 0.55 + abs(sin(Double(index) * 1.7)) * 0.3
            return Float(min(1, 0.08 + wave))
        }
        recording.meterLevels.microphoneLevelAt = Date()
        recording.meterLevels.systemAudioLevelAt = Date()
        recording.meterLevels.microphone = 0.55
        recording.meterLevels.systemAudio = 0.32

        let interrupted = RecorderAppModel(snapshotBearerToken: "token")
        interrupted.permissionChecklist = granted
        interrupted.isRecording = true
        interrupted.recordingStartedAt = recording.recordingStartedAt
        interrupted.activeRecordingTitle = recording.activeRecordingTitle
        interrupted.audioReconnecting = true
        interrupted.audioNotice = "Microphone interrupted. Reconnecting…"

        let gaps = RecorderAppModel(snapshotBearerToken: "token")
        gaps.permissionChecklist = granted
        var mic = AudioContinuity(.microphone)
        _ = mic.check(now: 12, lastWrite: 12)
        gaps.audioGaps = [mic.unfinishedGap(at: 22)!]

        let picker = RecorderAppModel(snapshotBearerToken: "token")
        picker.permissionChecklist = granted
        picker.isRecording = true
        picker.recordingStartedAt = recording.recordingStartedAt
        picker.activeRecordingTitle = "Design sync with Northwind"
        picker.statusText = "Recording"
        picker.audioLevels = recording.audioLevels
        picker.activeTarget = RecordingTarget(fallbackIntentId: "snapshot", meetingId: "current", meetingTitle: "Design sync with Northwind")
        let choices = """
        [{"meetingId":"current","title":"Design sync with Northwind","status":"recording","startsAt":"\(iso.string(from: Date()))"},
        {"meetingId":"previous","title":"Design sync with Northwind","status":"completed","startsAt":"\(iso.string(from: Date().addingTimeInterval(-86_400)))"},
        {"meetingId":"research","title":"Manual recording","status":"processing","createdAt":"\(iso.string(from: Date().addingTimeInterval(-100_000)))"},
        {"meetingId":"busy","title":"Customer research","status":"recording","startsAt":"\(iso.string(from: Date()))","unavailableReason":"Meeting bot is recording"}]
        """
        picker.meetingChoices = (try? decoder.decode([RecordingMeeting].self, from: Data(choices.utf8))) ?? []
        picker.meetingChoicesHaveMore = true
        picker.isMeetingPickerPresented = true

        let unconfirmed = RecorderAppModel(snapshotBearerToken: "token")
        unconfirmed.permissionChecklist = granted
        unconfirmed.isRecording = true
        unconfirmed.recordingStartedAt = recording.recordingStartedAt
        unconfirmed.activeRecordingTitle = "Customer research"
        unconfirmed.destinationUnconfirmed = true
        unconfirmed.statusText = "Recording"

        let happeningNow = RecorderAppModel(snapshotBearerToken: "token")
        happeningNow.permissionChecklist = granted
        happeningNow.statusText = "Watching your calendar"
        happeningNow.nextScheduleMeeting = upcoming.nextScheduleMeeting
        happeningNow.nextScheduleMeeting?.startsAt = Date().addingTimeInterval(-600)
        happeningNow.nextScheduleMeeting?.endsAt = Date().addingTimeInterval(1_800)

        let chosen = RecorderAppModel(snapshotBearerToken: "token")
        chosen.permissionChecklist = granted
        chosen.statusText = "Watching your calendar"
        chosen.nextScheduleMeeting = upcoming.nextScheduleMeeting
        chosen.pendingDestination = .newMeeting(title: "Interview with Priya")

        // An earlier meeting picked by hand: the card names it and the calendar stays a quiet line.
        let existing = RecorderAppModel(snapshotBearerToken: "token")
        existing.permissionChecklist = granted
        existing.statusText = "Watching your calendar"
        existing.nextScheduleMeeting = upcoming.nextScheduleMeeting
        existing.pendingDestination = .meeting(id: "previous", title: "Monthly catch up")

        // Inside the 30-minute window the calendar event becomes the default destination.
        let startingSoon = RecorderAppModel(snapshotBearerToken: "token")
        startingSoon.permissionChecklist = granted
        startingSoon.statusText = "Watching your calendar"
        startingSoon.nextScheduleMeeting = upcoming.nextScheduleMeeting
        startingSoon.nextScheduleMeeting?.startsAt = Date().addingTimeInterval(600)
        startingSoon.nextScheduleMeeting?.endsAt = Date().addingTimeInterval(600 + 45 * 60)

        // The event is running but the person chose a new meeting instead.
        let override = RecorderAppModel(snapshotBearerToken: "token")
        override.permissionChecklist = granted
        override.statusText = "Watching your calendar"
        override.nextScheduleMeeting = happeningNow.nextScheduleMeeting
        override.pendingDestination = .newMeeting(title: nil)

        let noEvents = RecorderAppModel(snapshotBearerToken: "token")
        noEvents.permissionChecklist = granted
        noEvents.statusText = "Watching your calendar"

        let prompt = RecorderAppModel(snapshotBearerToken: "token")
        prompt.permissionChecklist = granted
        prompt.isRecording = true
        prompt.recordingStartedAt = recording.recordingStartedAt
        prompt.activeRecordingTitle = "Design sync with Northwind"
        prompt.statusText = "Recording"
        prompt.captureSessionID = "snapshot-prompt"
        prompt.endPrompt = RecorderEndPrompt(id: "snapshot", sessionID: "snapshot-prompt", reason: .silence)

        let uploadIssue = RecorderAppModel(snapshotBearerToken: "token")
        uploadIssue.permissionChecklist = granted
        uploadIssue.nextScheduleMeeting = upcoming.nextScheduleMeeting
        uploadIssue.statusText = "Could not upload recording. Files kept locally."

        let receipt = RecorderAppModel(snapshotBearerToken: "token")
        receipt.permissionChecklist = granted
        receipt.nextScheduleMeeting = upcoming.nextScheduleMeeting
        receipt.statusText = "Capture stopped"
        receipt.pendingUploadCount = 1
        receipt.updateUploadReceipt(intentID: "stopped", target: RecordingTarget(fallbackIntentId: "stopped", meetingId: "previous", meetingTitle: "Design sync with Northwind"), message: "Saved on this Mac. Uploading…", serverURL: URL(string: "https://tape.example"))

        let conflict = RecorderAppModel(snapshotBearerToken: "token")
        conflict.permissionChecklist = granted
        conflict.nextScheduleMeeting = upcoming.nextScheduleMeeting
        conflict.nextScheduleMeeting?.botStatus = "recording"
        conflict.nextScheduleMeeting?.startsAt = Date().addingTimeInterval(-300)
        conflict.statusText = "Watching your calendar"

        let serverUnavailable = RecorderAppModel(snapshotBearerToken: "token")
        serverUnavailable.permissionChecklist = granted
        serverUnavailable.nextScheduleMeeting = upcoming.nextScheduleMeeting
        serverUnavailable.recordingStartFailure = .serviceUnavailable
        // A successful background refresh must not hide the failed Record action.
        serverUnavailable.statusText = "Watching your calendar"

        let signInRequired = RecorderAppModel(snapshotBearerToken: "token")
        signInRequired.permissionChecklist = granted
        signInRequired.nextScheduleMeeting = upcoming.nextScheduleMeeting
        signInRequired.recordingStartFailure = .signInRequired
        signInRequired.statusText = RecorderStartFailure.signInRequired.message

        let settings = RecorderAppModel(snapshotBearerToken: "token")
        settings.permissionChecklist = granted
        settings.statusText = "Watching your calendar"
        settings.isAdvancedExpanded = true
        settings.account = LocalRecorderAccount(email: "alex@example.com", workspaceName: "Northwind Design")

        let permissions = RecorderAppModel(snapshotBearerToken: "token")
        permissions.permissionChecklist.microphone = .granted
        permissions.statusText = "Finish access setup"
        let requestingAccess = RecorderAppModel(snapshotBearerToken: "token")
        requestingAccess.permissionChecklist = permissions.permissionChecklist
        requestingAccess.isRequestingPermissions = true
        let retryAccess = RecorderAppModel(snapshotBearerToken: "token", hasRequestedAccessibility: true)
        retryAccess.permissionChecklist = permissions.permissionChecklist
        retryAccess.permissionChecklist.accessibility = .denied
        retryAccess.statusText = "Enable accessibility in Settings"

        return [
            ("signed-out", signedOut), ("upcoming", upcoming), ("recording", recording),
            ("interrupted", interrupted), ("audio-gaps", gaps),
            ("upload-issue", uploadIssue), ("settings", settings), ("permissions", permissions),
            ("permissions-requesting", requestingAccess), ("permissions-retry", retryAccess),
            ("meeting-picker", picker), ("end-prompt", prompt),
            ("upload-receipt", receipt), ("recording-conflict", conflict),
            ("recording-unavailable", serverUnavailable),
            ("recording-unconfirmed", unconfirmed), ("happening-now", happeningNow), ("destination-chosen", chosen),
            ("destination-existing", existing), ("starting-soon", startingSoon),
            ("override-during-event", override), ("no-events", noEvents), ("sign-in-required", signInRequired),
        ]
    }

    private static func capture(model: RecorderAppModel, appearance: NSAppearance?) -> NSImage {
        capture(RecorderMenuView(model: model, showsWindowChrome: true), model: model, appearance: appearance)
    }

    private static func capture<Root: View>(_ rootView: Root, model: RecorderAppModel? = nil, appearance: NSAppearance?, chrome: Bool = true) -> NSImage {
        let controller = NSHostingController(rootView: rootView)
        controller.safeAreaRegions = []
        let window = SnapshotWindow(contentViewController: controller)
        window.title = "Tape Desktop"
        window.styleMask = chrome ? [.titled, .closable, .miniaturizable] : [.borderless]
        RecorderWindowChrome.apply(to: window)
        window.appearance = appearance
        window.setFrameOrigin(NSPoint(x: -10_000, y: -10_000))
        window.makeKeyAndOrderFront(nil)
        NSApp.activate()
        let deadline = Date().addingTimeInterval(0.8)
        while Date() < deadline {
            if let event = NSApp.nextEvent(matching: .any, until: Date().addingTimeInterval(0.05), inMode: .default, dequeue: true) {
                NSApp.sendEvent(event)
            }
        }

        let frameView = window.contentView?.superview ?? controller.view
        frameView.layoutSubtreeIfNeeded()
        if frameView.bounds.isEmpty {
            window.setContentSize(controller.view.fittingSize)
            frameView.layoutSubtreeIfNeeded()
        }
        let bounds = frameView.bounds
        let rep = NSBitmapImageRep(
            bitmapDataPlanes: nil,
            pixelsWide: Int(bounds.width * 2),
            pixelsHigh: Int(bounds.height * 2),
            bitsPerSample: 8,
            samplesPerPixel: 4,
            hasAlpha: true,
            isPlanar: false,
            colorSpaceName: .deviceRGB,
            bytesPerRow: 0,
            bitsPerPixel: 0
        )!
        rep.size = bounds.size
        frameView.cacheDisplay(in: bounds, to: rep)
        if let model, model.isAdvancedExpanded {
            let expandedHeight = window.frame.height
            model.isAdvancedExpanded = false
            let resizeDeadline = Date().addingTimeInterval(0.4)
            while Date() < resizeDeadline {
                if let event = NSApp.nextEvent(matching: .any, until: Date().addingTimeInterval(0.05), inMode: .default, dequeue: true) {
                    NSApp.sendEvent(event)
                }
            }
            print("Settings window height: \(expandedHeight) expanded, \(window.frame.height) collapsed")
        }
        window.orderOut(nil)
        let image = NSImage(size: bounds.size)
        image.addRepresentation(rep)
        return image
    }

    private static func composite(_ images: [NSImage]) -> NSImage {
        let gutter: CGFloat = 48
        let width = images.reduce(gutter) { $0 + $1.size.width + gutter }
        let height = (images.map(\.size.height).max() ?? 0) + gutter * 2
        let canvasRep = NSBitmapImageRep(
            bitmapDataPlanes: nil,
            pixelsWide: Int(width * 2),
            pixelsHigh: Int(height * 2),
            bitsPerSample: 8,
            samplesPerPixel: 4,
            hasAlpha: true,
            isPlanar: false,
            colorSpaceName: .deviceRGB,
            bytesPerRow: 0,
            bitsPerPixel: 0
        )!
        canvasRep.size = NSSize(width: width, height: height)
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: canvasRep)
        NSColor(calibratedWhite: 0.86, alpha: 1).setFill()
        NSRect(x: 0, y: 0, width: width, height: height).fill()
        var x = gutter
        for image in images {
            let y = height - gutter - image.size.height
            let shadow = NSShadow()
            shadow.shadowBlurRadius = 10
            shadow.shadowOffset = NSSize(width: 0, height: -3)
            shadow.shadowColor = NSColor.black.withAlphaComponent(0.09)
            NSGraphicsContext.saveGraphicsState()
            shadow.set()
            NSBezierPath(roundedRect: NSRect(x: x, y: y, width: image.size.width, height: image.size.height), xRadius: 10, yRadius: 10).fill()
            NSGraphicsContext.restoreGraphicsState()
            NSGraphicsContext.saveGraphicsState()
            NSBezierPath(roundedRect: NSRect(x: x, y: y, width: image.size.width, height: image.size.height), xRadius: 10, yRadius: 10).addClip()
            image.draw(at: NSPoint(x: x, y: y), from: .zero, operation: .sourceOver, fraction: 1)
            NSGraphicsContext.restoreGraphicsState()
            // macOS draws a hairline window border that offscreen caching omits.
            let border = NSBezierPath(roundedRect: NSRect(x: x + 0.25, y: y + 0.25, width: image.size.width - 0.5, height: image.size.height - 0.5), xRadius: 10, yRadius: 10)
            border.lineWidth = 0.5
            NSColor.black.withAlphaComponent(0.2).setStroke()
            border.stroke()
            x += image.size.width + gutter
        }
        NSGraphicsContext.restoreGraphicsState()
        let canvas = NSImage(size: canvasRep.size)
        canvas.addRepresentation(canvasRep)
        return canvas
    }

    /// Reports itself as key so the traffic lights render in their focused colors offscreen.
    private final class SnapshotWindow: NSWindow {
        override var isKeyWindow: Bool { true }
        override var isMainWindow: Bool { true }
    }

    private static func write(_ image: NSImage, to url: URL) {
        guard
            let rep = image.representations.compactMap({ $0 as? NSBitmapImageRep }).first,
            let data = rep.representation(using: .png, properties: [:])
        else {
            return
        }
        try? data.write(to: url)
    }
}
#endif
