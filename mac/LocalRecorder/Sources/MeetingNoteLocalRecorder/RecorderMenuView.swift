import AppKit
import CoreText
import LocalRecorderCore
import SwiftUI

/// Warm paper and ink palette shared with the web workspace (see DESIGN.md).
enum TapePalette {
    static let paper = dynamic(light: 0xF9F8F6, dark: 0x1C1918)
    static let surface = dynamic(light: 0xFEFEFD, dark: 0x242020)
    static let mist = dynamic(light: 0xF2EEEB, dark: 0x2F2A28)
    static let ink = dynamic(light: 0x1D1918, dark: 0xF3EFEC)
    static let charcoal = dynamic(light: 0x2B2826, dark: 0xEDE8E5)
    static let graphite = dynamic(light: 0x5A4F4A, dark: 0xB3A8A3)
    static let ash = dynamic(light: 0x746963, dark: 0xA69B95)
    static let muted = dynamic(light: 0x786D68, dark: 0x9C918C)
    static let hairline = dynamic(light: 0xE9E4E1, dark: 0x3A3533)
    static let border = dynamic(light: 0xE4E0DC, dark: 0x403B39)
    static let coral = dynamic(light: 0xEC4F44, dark: 0xEF6157)
    static let coralInk = dynamic(light: 0xC23A30, dark: 0xF5978E)
    /// Text on an ink fill. Ink inverts in dark mode, so this follows the paper.
    static let onInk = dynamic(light: 0xF9F8F6, dark: 0x1C1918)
    static let amber = dynamic(light: 0xC98A1B, dark: 0xE0A93F)
    static let green = dynamic(light: 0x3E9B5F, dark: 0x5DBB7E)

    static var paperNSColor: NSColor { nsColor(light: 0xF9F8F6, dark: 0x1C1918) }

    private static func dynamic(light: UInt32, dark: UInt32) -> Color {
        Color(nsColor: nsColor(light: light, dark: dark))
    }

    private static func nsColor(light: UInt32, dark: UInt32) -> NSColor {
        NSColor(name: nil) { appearance in
            let isDark = appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
            let hex = isDark ? dark : light
            return NSColor(
                srgbRed: CGFloat((hex >> 16) & 0xFF) / 255,
                green: CGFloat((hex >> 8) & 0xFF) / 255,
                blue: CGFloat(hex & 0xFF) / 255,
                alpha: 1
            )
        }
    }
}

/// Brand type shared with the web workspace: Geist for interface text, Fraunces for titles,
/// IBM Plex Mono for small uppercase eyebrows.
enum TapeType {
    @MainActor private static var isRegistered = false

    @MainActor
    static func register() {
        guard !isRegistered else {
            return
        }
        isRegistered = true
        let bundled = Bundle.main.resourceURL?.appendingPathComponent("Fonts")
        let source = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .appendingPathComponent("../../Resources/Fonts")
        let directory = [bundled, source].compactMap { $0 }.first {
            FileManager.default.fileExists(atPath: $0.path)
        }
        guard
            let directory,
            let files = try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
        else {
            return
        }
        let fonts = files.filter { $0.pathExtension == "ttf" } as CFArray
        CTFontManagerRegisterFontURLs(fonts, .process, true, nil)
    }

    static func sans(_ size: CGFloat, _ weight: Font.Weight = .regular) -> Font {
        let name: String
        switch weight {
        case .medium:
            name = "Geist-Medium"
        case .semibold, .bold, .heavy, .black:
            name = "Geist-SemiBold"
        default:
            name = "Geist-Regular"
        }
        return .custom(name, fixedSize: size)
    }

    static func serif(_ size: CGFloat) -> Font {
        .custom("Fraunces-Regular", fixedSize: size)
    }

    static func mono(_ size: CGFloat) -> Font {
        .custom("IBMPlexMono-Medium", fixedSize: size)
    }

    /// Eyebrow tracking matching the web `AppLabel` (about 0.2em).
    static func eyebrowTracking(_ size: CGFloat) -> CGFloat {
        size * 0.2
    }
}

/// The interface copy is English, so dates follow it instead of mixing in the system language.
enum TapeFormat {
    static let locale = Locale(identifier: "en_US")
    static let time = Date.FormatStyle(date: .omitted, time: .shortened, locale: locale)
    static let timeRange = Date.IntervalFormatStyle.interval.hour().minute().locale(locale)
}

enum RecorderWindowChrome {
    /// Runs the paper canvas under a transparent titlebar so the window reads as one surface,
    /// keeping the native traffic lights.
    @MainActor
    static func apply(to window: NSWindow) {
        window.styleMask.insert(.fullSizeContentView)
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        window.isMovableByWindowBackground = true
        window.backgroundColor = TapePalette.paperNSColor
    }
}

struct RecorderMenuView: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @ObservedObject var model: RecorderAppModel
    @FocusState private var isTitleFocused: Bool
    @State private var panelWindow = PanelWindowFitter()
    @State private var showsPermissionRecovery = false
    private static let captureStatusTransition = AnyTransition.asymmetric(
        insertion: .opacity,
        removal: .opacity.animation(.linear(duration: 0.01))
    )
    /// The setup window shares its titlebar row with the settings control;
    /// the menu bar panel has no titlebar and keeps the control beside the status line.
    var showsWindowChrome = false
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if showsWindowChrome {
                HStack(spacing: 2) {
                    Spacer()
                    // The chooser has its own refresh, and settings cannot open over it.
                    if !model.isChoosingWindow { toolbarControls }
                }
                .padding(.trailing, 6)
                .frame(height: 28)
            }

            if model.isChoosingWindow {
                // A start waiting on a window owns the panel until it is chosen or cancelled.
                RecorderWindowChooser(model: model)
                    .padding(.top, showsWindowChrome ? 0 : 8)
            } else if showsMeetingPicker {
                // A page inside the panel, not a popover: clicking into a popover
                // makes the menu bar panel resign key and close both.
                RecorderMeetingPicker(model: model)
                    .padding(.top, showsWindowChrome ? 0 : 8)
            } else {
                summary
                    .padding(.horizontal, 20)
                    .padding(.top, showsWindowChrome ? 8 : 18)
                    .padding(.bottom, 18)
            }

            if model.isAdvancedExpanded && !showsMeetingPicker && !model.isChoosingWindow {
                RecorderSettingsView(model: model, isSignedIn: isSignedIn)
                    .transition(.tapeRevealContainer(reduceMotion: reduceMotion))
            }
        }
        .animation(reduceMotion ? nil : PanelWindowFitter.animation, value: model.isAdvancedExpanded)
        .frame(width: 340)
        .fixedSize(horizontal: false, vertical: true)
        // MenuBarExtra sizes its own rounded panel from the content's ideal height.
        .background {
            if showsWindowChrome {
                HostingWindowReader { panelWindow.window = $0 }
                    .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { height in
                        panelWindow.fit(contentHeight: height)
                    }
            }
        }
        .background(TapePalette.paper.ignoresSafeArea())
        .foregroundStyle(TapePalette.ink)
    }

    // MARK: Summary

    private var summary: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                if let tone = state.tone {
                    StatusDot(tone: tone, isLive: model.isRecording)
                }
                if model.isRecording, let startedAt = model.recordingStartedAt, let stoppedAt = model.recordingStoppedAt {
                    Text("\(state.eyebrow ?? "") · \(elapsedText(from: startedAt, to: stoppedAt))")
                        .monospacedDigit()
                } else if model.isRecording, let startedAt = model.recordingStartedAt {
                    TimelineView(.periodic(from: startedAt, by: 1)) { context in
                        Text("\(state.eyebrow ?? "") · \(elapsedText(from: startedAt, to: context.date))")
                            .monospacedDigit()
                    }
                } else {
                    Text(state.eyebrow ?? "")
                }
            }
            .font(TapeType.mono(11))
            .tracking(TapeType.eyebrowTracking(11))
            .textCase(.uppercase)
            .foregroundStyle(TapePalette.ash)
            .frame(height: 14)

            if let notice = model.audioNotice {
                Text(notice)
                    .font(.callout)
                    .foregroundStyle(TapePalette.ink)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.top, 8)
            } else if !model.isRecording && !model.audioGaps.isEmpty {
                DisclosureGroup("Audio gaps in last recording (\(model.audioGaps.count))") {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 4) {
                            ForEach(model.audioGaps.indices, id: \.self) { index in
                                Text(model.audioGaps[index].description).monospacedDigit()
                            }
                        }
                    }.frame(maxHeight: 110)
                }
                .font(.caption)
                .padding(.top, 8)
            }

            if model.isRecording {
                // Full width like the ready card: the toolbar overlay ends above the card's top edge.
                RecordingDestinationCard(model: model, togglePicker: toggleMeetingPicker)
                    .focused($isTitleFocused)
                    .padding(.top, 10)

                VStack(alignment: .leading, spacing: 0) {
                    if model.isFinishingRecording {
                        SavingProgressView(
                            step: model.statusText,
                            stoppedAt: model.recordingStoppedAt ?? Date()
                        )
                        .transition(Self.captureStatusTransition)
                    } else {
                        RecordingLevelsView(
                            levels: model.meterLevels,
                            isPlaybackPreview: model.activeRecordingBackend == .recallDesktopSDK
                        )
                            .transition(Self.captureStatusTransition)
                    }
                }
                .padding(.top, 14)
                .animation(reduceMotion ? nil : .easeOut(duration: 0.15), value: model.isFinishingRecording)
            } else if showsDestinationChip {
                // Ready to record: the destination is the headline, so the title above
                // Record is always the meeting it saves to. A calendar event that is not
                // the destination stays a quiet line, never a competing title.
                DestinationCard(
                    caption: "Saves to",
                    title: destinationTitle,
                    meta: destinationMeta,
                    isPickerOpen: model.isMeetingPickerPresented,
                    help: "Choose which meeting this recording is saved to",
                    action: toggleMeetingPicker
                )
                .padding(.top, 10)

                if showsConflictNote, let meeting = model.nextScheduleMeeting {
                    Text("Tape's bot is already recording \u{201C}\(meeting.title)\u{201D}. A recording from this Mac saves as a separate new meeting.")
                        .font(TapeType.sans(11.5))
                        .foregroundStyle(TapePalette.muted)
                        .lineLimit(3)
                        .truncationMode(.tail)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.top, 8)
                } else if let next = calendarContextMeeting {
                    calendarContextLine(next)
                        .padding(.top, 8)
                }

                // Record sits right under the destination, so receipts and notices below
                // it can never be read as the meeting it saves to.
                primaryButton
                    .padding(.top, 14)
            } else if model.isStartingRecording && !model.isChoosingWindow {
                // The same card as before and during recording, so the destination does not
                // jump between a card and a bare title while capture starts.
                DestinationCard(
                    caption: "Saving to",
                    title: model.startingRecordingTitle,
                    meta: state.detail,
                    isPickerOpen: false,
                    isInteractive: false,
                    help: "Recording is starting",
                    action: {}
                )
                .padding(.top, 10)
            } else {
                Text(state.title)
                    .lineLimit(2)
                    .font(TapeType.serif(22))
                    .tracking(-0.3)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.top, 8)
                    .padding(.trailing, showsWindowChrome ? 0 : 24)

                Text(state.detail)
                    .font(TapeType.sans(12))
                    .foregroundStyle(TapePalette.muted)
                    .lineLimit(2)
                    .truncationMode(.tail)
                    .fixedSize(horizontal: false, vertical: true)
                    .help(state.detailHelp ?? "")
                    .padding(.top, 4)

                if model.nextPermissionStep != nil {
                    SetupChecklist(checklist: model.permissionChecklist)
                        .padding(.top, 12)
                    DisclosureGroup("Already enabled in Settings?", isExpanded: $showsPermissionRecovery) {
                        PermissionRecovery(
                            checklist: model.permissionChecklist,
                            restartApp: model.restartApp,
                            repairPermission: model.repairPermission,
                            showAppInFinder: model.showAppInFinder
                        )
                    }
                    .disclosureGroupStyle(TapeDisclosureStyle(staggersRows: true))
                    .font(TapeType.sans(11.5))
                    .padding(.top, 6)
                    .disabled(model.isRequestingPermissions || model.isRestarting)
                }

            }

            if let prompt = model.endPrompt {
                RecorderEndPromptView(model: model, prompt: prompt).padding(.top, 12)
            }

            uploadSection

            if let notice = statusNotice, uploadProblem == nil {
                Text(notice.text)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                .font(TapeType.sans(12, .medium))
                .foregroundStyle(notice.isProblem ? TapePalette.coralInk : TapePalette.muted)
                .padding(.top, 8)
            }

            if model.endPrompt == nil && !showsDestinationChip {
                primaryButton
                    .padding(.top, 16)
            }
        }
        // Short titles must not shrink the column: it would center in the panel
        // and slide under the toolbar overlay.
        .frame(maxWidth: .infinity, alignment: .leading)
        .onChange(of: model.isMeetingPickerPresented) { _, expanded in
            if !expanded { isTitleFocused = true }
        }
        .overlay(alignment: .topTrailing) {
            if !showsWindowChrome {
                toolbarControls
                    .offset(x: 6, y: -4)
            }
        }
    }

    private var primaryButton: some View {
        Button(action: performPrimaryAction) {
            Text(state.actionTitle)
        }
        .buttonStyle(RecorderActionButtonStyle(kind: state.actionKind))
        .disabled(state.isActionDisabled)
        .fixedSize()
    }

    /// The next calendar event when Record does not save to it. Clicking it opens the
    /// picker, which is how a later event becomes the destination before its 30 minutes.
    private func calendarContextLine(_ next: LocalRecorderMonitoringMeeting) -> some View {
        let isOngoing = next.isOngoing(at: Date())
        let when = isOngoing
            ? next.endsAt.map { "until " + timeText($0) } ?? "since " + timeText(next.startsAt)
            : "\(dayText(next.startsAt)) \(timeText(next.startsAt))"
        // The 30-minute rule only explains an event that is simply not due yet; a running
        // event the person moved away from, or one the bot records, is not waiting on it.
        let explainsTiming = !isOngoing && next.botStatus != "recording"
            && next.startsAt.timeIntervalSinceNow > 30 * 60
        return Button(action: toggleMeetingPicker) {
            HStack(spacing: 4) {
                Text(isOngoing ? "Now:" : "Up next:")
                    .foregroundStyle(TapePalette.ash)
                Text(next.title)
                    .foregroundStyle(TapePalette.muted)
                    .lineLimit(1)
                    .truncationMode(.tail)
                Text("\u{00B7} \(when)")
                    .foregroundStyle(TapePalette.ash)
                    .fixedSize()
                    .monospacedDigit()
            }
            .font(TapeType.sans(11.5))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(explainsTiming ? "Calendar meetings become the destination 30 minutes before they start. Click to record into it now." : "")
        .accessibilityHint("Opens the meeting picker to choose where this recording saves")
    }

    private var toolbarControls: some View {
        HStack(spacing: 2) {
            if isSignedIn, model.nextPermissionStep == nil, !model.isRecording, !model.isFinishingRecording {
                Button(action: model.checkNow) {
                    Group {
                        if model.isRefreshingSchedule {
                            ProgressView()
                                .controlSize(.mini)
                        } else {
                            Image(systemName: "arrow.clockwise")
                                .font(TapeType.sans(11.5))
                        }
                    }
                    .foregroundStyle(TapePalette.ash)
                    .frame(width: 22, height: 20)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(!model.canMonitor || model.isRefreshingSchedule)
                .help("Refresh schedule")
            }
            settingsToggle
        }
    }

    @ViewBuilder
    private var uploadSection: some View {
            if isSignedIn, !model.visibleUploadReceipts.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(model.visibleUploadReceipts) { receipt in
                        RecordingReceiptCard(
                            title: receipt.target?.meetingTitle ?? "Stopped recording",
                            status: receipt.message,
                            phase: receipt.needsAttention ? .failed : (receipt.isTerminal ? .done : .working),
                            meetingURL: receipt.meetingURL,
                            retry: receipt.canRetry ? { model.retryUploadsNow() } : nil,
                            showFile: receipt.hasSavedFile ? { model.showSavedRecordings() } : nil
                        )
                    }
                }
                .padding(.top, 12)
            }
            if isSignedIn, model.pendingUploadCount > 1 {
                Text("\(model.pendingUploadCount) recordings still saving")
                    .font(TapeType.sans(11)).foregroundStyle(TapePalette.muted).padding(.top, 6)
            }
            if let problem = uploadProblem {
                RecordingReceiptCard(
                    title: model.uploadReceipts.last?.target?.meetingTitle ?? "Untitled recording",
                    status: problem,
                    phase: .failed,
                    meetingURL: nil,
                    retry: { model.retryUploadsNow() },
                    showFile: { model.showSavedRecordings() }
                )
                .padding(.top, 12)
            } else if isSignedIn, model.uploadReceipts.isEmpty && (model.pendingUploadCount > 0 || model.uploadStatusText != nil) {
                Text(model.uploadStatusText ?? "Uploading recording. Keep Tape open.")
                    .font(TapeType.sans(11))
                    .foregroundStyle(TapePalette.muted)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.top, 8)
            }

            if model.uploadStatusText?.localizedCaseInsensitiveContains("reconnect") == true || model.uploadStatusText?.localizedCaseInsensitiveContains("sign in") == true {
                Button("Reconnect", action: model.signIn).font(TapeType.sans(11, .medium)).padding(.top, 4)
            }
    }

    private var showsConflictNote: Bool {
        guard model.nextScheduleMeeting?.botStatus == "recording" else { return false }
        return isNewDestination
    }

    private var isNewDestination: Bool {
        if case .newMeeting = model.recordingDestination { return true }
        return false
    }

    /// The calendar event Record saves to, when the destination is that event.
    private var destinationEvent: LocalRecorderMonitoringMeeting? {
        guard case .meeting(let id, _) = model.recordingDestination,
              let meeting = model.suggestedMeeting, meeting.meetingId == id else { return nil }
        return meeting
    }

    private var destinationTitle: String {
        switch model.recordingDestination {
        case .meeting(_, let title): title
        case .newMeeting(let title): title ?? "New meeting"
        }
    }

    /// One line on what pressing Record will do with this destination.
    private var destinationMeta: String {
        if let event = destinationEvent {
            return eventMeta(event)
        }
        switch model.recordingDestination {
        case .meeting(let id, _):
            // A calendar event picked before its 30 minutes still reads as that event.
            if let next = model.nextScheduleMeeting, next.meetingId == id { return eventMeta(next) }
            return "Adds to this meeting · Earlier recordings stay"
        case .newMeeting(let title):
            return title == nil ? "Created when recording starts" : "New meeting · Created when recording starts"
        }
    }

    private func eventMeta(_ event: LocalRecorderMonitoringMeeting) -> String {
        if event.isOngoing(at: Date()) {
            let timing = event.endsAt.map { "Until " + timeText($0) } ?? "Started at " + timeText(event.startsAt)
            return "\(timing) · \(notetakerText(event))"
        }
        return "\(dayText(event.startsAt)) \(rangeText(event)) · \(notetakerText(event))"
    }

    /// The next calendar event, shown as context only when Record does not save to it.
    private var calendarContextMeeting: LocalRecorderMonitoringMeeting? {
        guard let next = model.nextScheduleMeeting, destinationEvent?.meetingId != next.meetingId else { return nil }
        if case .meeting(let id, _) = model.recordingDestination, id == next.meetingId { return nil }
        return next
    }

    /// A failed upload gets a card with recovery actions instead of a status line.
    private var uploadProblem: String? {
        guard isSignedIn, !model.isRecording else { return nil }
        // A failed receipt card already shows this failure with the same actions.
        guard !model.visibleUploadReceipts.contains(where: \.needsAttention) else { return nil }
        let text = model.uploadStatusText ?? model.statusText
        guard text.localizedCaseInsensitiveContains("upload"),
              ["could not", "stopped", "failed"].contains(where: { text.localizedCaseInsensitiveContains($0) })
        else { return nil }
        return "Upload failed · Saved on this Mac"
    }

    /// Surfaces the model's status line when it says something the summary does not,
    /// such as a failed upload, an expired session, or a fallback to local recording.
    private var statusNotice: (text: String, isProblem: Bool)? {
        let text = (model.recordingStartFailure?.message ?? model.statusText).trimmingCharacters(in: .whitespacesAndNewlines)
        let routine: Set<String> = [
            "", "Sign in to start monitoring", "Finish access setup", "Permissions ready",
            "Screen and audio ready", "Checking your calendar", "Watching your calendar",
            "No upcoming meetings", "Monitoring", "Recording \(model.activeRecordingTitle ?? "")",
            "Signed out", "Testing audio levels", "Recording", "Capture stopped", "Starting recording",
        ]
        // While starting, the summary's detail line already shows the status; a signed-out
        // start has its own summary.
        guard !routine.contains(text), !model.isFinishingRecording, !model.isStartingRecording, !model.isRequestingPermissions,
              model.recordingStartFailure != .signInRequired else {
            return nil
        }
        if model.nextPermissionStep != nil, text.hasPrefix("Enable") {
            return nil
        }
        let problemMarkers = ["could not", "stopped", "expired", "paused", "enter a valid", "enable", "allow", "failed"]
        let isProblem = model.recordingStartFailure != nil || problemMarkers.contains { text.localizedCaseInsensitiveContains($0) }
        return (text, isProblem)
    }

    private var settingsToggle: some View {
        Button(action: { model.isAdvancedExpanded.toggle() }) {
            Image(systemName: "gearshape")
                .font(TapeType.sans(12, .regular))
                .foregroundStyle(TapePalette.ash)
                .frame(width: 20, height: 20)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(model.isAdvancedExpanded ? "Close settings" : "Settings")
    }

    // MARK: State

    private var isSignedIn: Bool {
        !model.bearerToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// Record always says where it will save, so nothing lands in a meeting the user did not see.
    private var showsDestinationChip: Bool {
        isSignedIn && model.nextPermissionStep == nil && model.endPrompt == nil
            && !model.isRecording && !model.isStartingRecording && !model.isFinishingRecording
            && !model.isRequestingPermissions && model.recordingStartFailure != .signInRequired
    }

    private var showsMeetingPicker: Bool {
        model.isMeetingPickerPresented && (model.isRecording || showsDestinationChip)
    }

    private func toggleMeetingPicker() {
        model.isMeetingPickerPresented.toggle()
        if model.isMeetingPickerPresented {
            model.meetingSearch = ""
            model.loadMeetingChoices()
        }
    }

    private var state: RecorderSummaryState {
        let title = model.destinationUnconfirmed ? "Confirm recording destination" : (model.activeRecordingTitle ?? "Untitled recording")

        if model.isRestoringSession {
            return RecorderSummaryState(
                eyebrow: "Tape for Mac",
                tone: nil,
                title: "Opening Tape",
                detail: "Checking your saved session.",
                actionTitle: "Opening…",
                actionKind: .primary,
                isActionDisabled: true
            )
        }
        if model.isRequestingPermissions && model.nextPermissionStep == nil {
            return RecorderSummaryState(
                eyebrow: "Setting up",
                tone: TapePalette.amber,
                title: "Waiting for macOS",
                detail: "Approve each permission prompt",
                actionTitle: "Requesting access",
                actionKind: .primary,
                isActionDisabled: true
            )
        }
        if model.isStartingRecording {
            // The model's status names the step that is actually running, such as
            // waiting for a window, instead of a fixed line that hides a stalled start.
            let detail = model.statusText == "Starting recording" ? "Preparing audio capture" : model.statusText
            return RecorderSummaryState(
                eyebrow: "Starting", tone: TapePalette.amber, title: model.startingRecordingTitle, detail: detail,
                actionTitle: model.isChoosingWindow ? "Cancel" : "Starting", actionKind: .quiet,
                isActionDisabled: !model.isChoosingWindow
            )
        }
        if model.isFinishingRecording {
            let isUploading = model.statusText.localizedCaseInsensitiveContains("upload")
            return RecorderSummaryState(
                eyebrow: isUploading ? "Uploading" : "Saving",
                tone: TapePalette.amber,
                title: title,
                detail: model.statusText,
                actionTitle: isUploading ? "Uploading" : "Saving",
                actionKind: .quiet,
                isActionDisabled: true
            )
        }
        if model.isRecording {
            return RecorderSummaryState(
                eyebrow: model.captureNaturallyEnded ? "Capture ended" : (model.audioReconnecting ? "Reconnecting" : "Recording"),
                tone: model.audioReconnecting ? TapePalette.amber : TapePalette.coral,
                title: title,
                detail: "",
                actionTitle: "Stop",
                actionKind: .stop,
                isActionDisabled: false
            )
        }
        if !isSignedIn {
            return RecorderSummaryState(
                eyebrow: "Tape for Mac",
                tone: nil,
                title: "Every meeting, on the record",
                detail: "Records your mic and Mac audio into your Tape workspace.",
                actionTitle: "Sign in with Google",
                actionKind: .primary,
                isActionDisabled: false
            )
        }
        if let step = model.nextPermissionStep {
            let actionTitle = switch step {
            case .alerts where model.permissionChecklist.notifications == .denied: "Open Alerts Settings"
            case .accessibility where model.hasRequestedAccessibility: "Open Accessibility Settings"
            default: step.actionTitle
            }
            return RecorderSummaryState(
                eyebrow: "Setup · \(model.permissionChecklist.grantedSetupCount + 1) of 4",
                tone: TapePalette.amber,
                title: step.statusTitle,
                detail: step.statusDetail,
                actionTitle: actionTitle,
                actionKind: .primary,
                isActionDisabled: model.isRequestingPermissions
            )
        }
        if model.recordingStartFailure == .signInRequired {
            // The destination card is hidden here: nothing can record until sign-in.
            return RecorderSummaryState(
                eyebrow: "Signed out",
                tone: TapePalette.amber,
                title: "Sign in to record",
                detail: "Your Tape session ended, so nothing was recorded.",
                actionTitle: RecorderStartFailure.signInRequired.actionTitle,
                actionKind: .primary,
                isActionDisabled: false
            )
        }
        // Ready: the eyebrow and the button follow the destination card, not the calendar,
        // so nothing above Record names a meeting it will not save to.
        let destinationAction: String
        if destinationEvent != nil {
            destinationAction = "Record this meeting"
        } else if isNewDestination {
            destinationAction = "Record new meeting"
        } else {
            destinationAction = "Record into this meeting"
        }
        let eyebrow: String
        let tone: Color?
        if model.recordingStartFailure != nil {
            // A failed start must not keep announcing the meeting as ready.
            (eyebrow, tone) = ("Couldn't start", TapePalette.amber)
        } else if showsConflictNote {
            (eyebrow, tone) = ("Bot is recording", TapePalette.green)
        } else if let event = destinationEvent {
            let isOngoing = event.isOngoing(at: Date())
            (eyebrow, tone) = (isOngoing ? "Happening now" : "Starting soon", isOngoing ? TapePalette.green : nil)
        } else {
            (eyebrow, tone) = ("Ready to record", nil)
        }
        return RecorderSummaryState(
            eyebrow: eyebrow,
            tone: tone,
            title: destinationTitle,
            detail: destinationMeta,
            detailHelp: destinationEvent?.botStatusDetail,
            actionTitle: model.recordingStartFailure?.actionTitle ?? destinationAction,
            actionKind: .primary,
            isActionDisabled: false
        )
    }

    private func performPrimaryAction() {
        if model.isFinishingRecording || model.isStartingRecording {
            if model.isChoosingWindow { model.cancelWindowChoice() }
            return
        } else if model.isRecording {
            model.stopRecording()
        } else if !isSignedIn || model.recordingStartFailure == .signInRequired {
            model.signIn()
        } else if model.nextPermissionStep != nil {
            model.requestNextPermission()
        } else {
            // The destination card already excludes rejected or bot-recorded meetings.
            model.startRecording()
        }
    }

    // MARK: Formatting

    private func timeText(_ date: Date) -> String {
        date.formatted(TapeFormat.time)
    }

    private func rangeText(_ meeting: LocalRecorderMonitoringMeeting) -> String {
        guard let endsAt = meeting.endsAt else {
            return timeText(meeting.startsAt)
        }
        // The interval style adds both full dates when a meeting crosses midnight; the day
        // is already in front of the range, so keep it to two times.
        if !Calendar.current.isDate(meeting.startsAt, inSameDayAs: endsAt) {
            return "\(timeText(meeting.startsAt)) \u{2013} \(timeText(endsAt))"
        }
        return (meeting.startsAt..<max(endsAt, meeting.startsAt)).formatted(TapeFormat.timeRange)
    }

    private func dayText(_ date: Date) -> String {
        let calendar = Calendar.current
        if calendar.isDateInToday(date) {
            return "Today"
        }
        if calendar.isDateInTomorrow(date) {
            return "Tomorrow"
        }
        return date.formatted(.dateTime.weekday(.abbreviated).locale(TapeFormat.locale))
    }

    private func notetakerText(_ meeting: LocalRecorderMonitoringMeeting) -> String {
        switch meeting.botStatus {
        case "scheduled":
            return meeting.isOngoing(at: Date()) ? "Bot hasn't joined yet" : "Bot joins at \(timeText(meeting.startsAt))"
        case "recording":
            return "Bot is recording this meeting"
        case "joined":
            return "Tape is in the call"
        case "joining", "joining_call":
            return "Bot joining"
        case "not_planned", "unavailable", "not_scheduled", "none":
            return "No meeting bot"
        case "in_meeting_room":
            return "Tape is waiting to be let in"
        default:
            return meeting.botStatusLabel == "Not planned" ? "No meeting bot" : meeting.botStatusLabel
        }
    }

    private func elapsedText(from start: Date, to now: Date) -> String {
        let seconds = max(0, Int(now.timeIntervalSince(start)))
        let hours = seconds / 3600
        let minutes = (seconds % 3600) / 60
        let remainder = seconds % 60
        return hours > 0
            ? String(format: "%d:%02d:%02d", hours, minutes, remainder)
            : String(format: "%d:%02d", minutes, remainder)
    }
}

/// Resize the standalone recorder window while keeping its top edge pinned.
@MainActor
final class PanelWindowFitter {
    weak var window: NSWindow? {
        didSet { scheduleFit() }
    }
    private var pendingHeight: CGFloat?
    private var isFitScheduled = false
    /// Height changes use a strong ease-out rather than a near-linear curve: the edge
    /// leaves quickly and settles softly. Content transitions and the window frame
    /// share these exact numbers so they move as one.
    static let duration: TimeInterval = 0.26
    static let curve = (c0x: 0.33, c0y: 1.0, c1x: 0.68, c1y: 1.0)
    static let animation = Animation.timingCurve(curve.c0x, curve.c0y, curve.c1x, curve.c1y, duration: duration)

    func fit(contentHeight: CGFloat) {
        pendingHeight = contentHeight
        scheduleFit()
    }

    private func scheduleFit() {
        guard window != nil, pendingHeight != nil, !isFitScheduled else { return }
        isFitScheduled = true
        // Geometry callbacks can run during constraint updates. Resize after that layout pass.
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            isFitScheduled = false
            guard let window, let pendingHeight else { return }
            self.pendingHeight = nil
            fitWindow(window, contentHeight: pendingHeight)
        }
    }

    private func fitWindow(_ window: NSWindow, contentHeight: CGFloat) {
        // Measure against the content view: with a full-size content view the content
        // also fills the area under the titlebar, which contentLayoutRect excludes.
        let chrome = window.frame.height - (window.contentView?.frame.height ?? window.contentLayoutRect.height)
        let height = (contentHeight + chrome).rounded()
        guard abs(window.frame.height - height) > 0.5 else { return }
        var frame = window.frame
        frame.origin.y += frame.height - height
        frame.size.height = height
        guard window.isVisible, !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else {
            window.setFrame(frame, display: true)
            return
        }
        // Match TapeDisclosureStyle's timing so the panel edge moves with the content.
        NSAnimationContext.runAnimationGroup { context in
            context.duration = Self.duration
            context.timingFunction = CAMediaTimingFunction(
                controlPoints: Float(Self.curve.c0x), Float(Self.curve.c0y),
                Float(Self.curve.c1x), Float(Self.curve.c1y)
            )
            window.animator().setFrame(frame, display: true)
        }
    }
}

struct HostingWindowReader: NSViewRepresentable {
    var onWindow: (NSWindow?) -> Void

    func makeNSView(context: Context) -> NSView {
        let view = WindowReportingView()
        view.onWindow = onWindow
        return view
    }

    func updateNSView(_ view: NSView, context: Context) {}

    private final class WindowReportingView: NSView {
        var onWindow: ((NSWindow?) -> Void)?
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            onWindow?(window)
        }
    }
}

private struct RecorderSummaryState {
    var eyebrow: String?
    var tone: Color?
    var title: String
    var detail: String
    var detailNote: String? = nil
    var detailSymbol: String? = nil
    var detailHelp: String? = nil
    var actionTitle: String
    var actionKind: RecorderActionButtonStyle.Kind
    var isActionDisabled: Bool
}

/// The system disclosure only toggles from its small arrow; here the whole label row does.
struct TapeDisclosureStyle: DisclosureGroupStyle {
    /// True when the content marks its rows with `tapeRevealRow`, so they cascade in
    /// on their own and the content block itself does not animate.
    var staggersRows = false

    func makeBody(configuration: Configuration) -> some View {
        TapeDisclosure(configuration: configuration, staggersRows: staggersRows)
    }
}

private struct TapeDisclosure: View {
    let configuration: DisclosureGroupStyleConfiguration
    let staggersRows: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(reduceMotion ? nil : PanelWindowFitter.animation) {
                    configuration.isExpanded.toggle()
                }
            } label: {
                HStack(spacing: 6) {
                    configuration.label
                    Spacer(minLength: 8)
                    Image(systemName: "chevron.right")
                        .font(TapeType.sans(10, .semibold))
                        .foregroundStyle(TapePalette.muted)
                        .rotationEffect(.degrees(configuration.isExpanded ? 90 : 0))
                }
                .padding(.vertical, 4)
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(configuration.isExpanded ? "Expanded" : "Collapsed")

            if configuration.isExpanded {
                configuration.content
                    .transition(
                        staggersRows
                            ? .tapeRevealContainer(reduceMotion: reduceMotion)
                            : .tapeReveal(reduceMotion: reduceMotion)
                    )
            }
        }
    }
}

extension AnyTransition {
    /// Accordion content rides the expanding edge: it blurs in and settles down a few
    /// points from above, finishing before the edge does, so it reads as part of the
    /// same motion as the growing panel. Closing blurs it out quickly while the edge
    /// closes over it on the same curve.
    static func tapeReveal(reduceMotion: Bool) -> AnyTransition {
        guard !reduceMotion else { return .opacity }
        return .asymmetric(
            insertion: AnyTransition.modifier(
                active: TapeRevealModifier(progress: 0),
                identity: TapeRevealModifier(progress: 1)
            ).animation(TapeReveal.rowAnimation),
            removal: tapeConceal
        )
    }

    /// For a container whose rows reveal themselves with `tapeRevealRow`: the container
    /// itself does not animate in, so rows are not faded or blurred twice.
    static func tapeRevealContainer(reduceMotion: Bool) -> AnyTransition {
        guard !reduceMotion else { return .opacity }
        return .asymmetric(insertion: .identity, removal: tapeConceal)
    }

    private static var tapeConceal: AnyTransition {
        AnyTransition.modifier(
            active: TapeConcealModifier(progress: 0),
            identity: TapeConcealModifier(progress: 1)
        ).animation(.timingCurve(0.33, 1, 0.68, 1, duration: 0.09))
    }
}

enum TapeReveal {
    /// Rows settle in 0.2s, inside the edge's 0.26s, so they are sharp before it stops.
    static let rowAnimation = Animation.timingCurve(0.33, 1, 0.68, 1, duration: 0.2)
    static let rowStagger: TimeInterval = 0.025
    /// Text that changes in place morphs on the same curve, slightly longer than a row.
    static let textAnimation = Animation.timingCurve(0.33, 1, 0.68, 1, duration: 0.3)
}

private struct TapeConcealModifier: ViewModifier {
    var progress: Double

    func body(content: Content) -> some View {
        content
            .opacity(progress)
            .blur(radius: (1 - progress) * 4)
    }
}

/// Reveals one row of an opening section, top to bottom, 25ms after the row above.
private struct TapeRevealRow: ViewModifier {
    let index: Int
    @State private var shown = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        content
            .modifier(TapeRevealModifier(progress: shown || reduceMotion ? 1 : 0))
            .onAppear {
                guard !reduceMotion else { return }
                withAnimation(TapeReveal.rowAnimation.delay(Double(min(index, 4)) * TapeReveal.rowStagger)) {
                    shown = true
                }
            }
    }
}

extension View {
    func tapeRevealRow(_ index: Int) -> some View {
        modifier(TapeRevealRow(index: index))
    }
}

private struct TapeRevealModifier: ViewModifier {
    var progress: Double

    func body(content: Content) -> some View {
        content
            .opacity(progress)
            .blur(radius: (1 - progress) * 6)
            .offset(y: (1 - progress) * -4)
    }
}

struct RecorderActionButtonStyle: ButtonStyle {
    enum Kind {
        case primary
        /// Quiet capsule with a coral square: the recording itself is the focus, not the button.
        case stop
        case quiet
    }

    var kind: Kind
    var height: CGFloat = 30
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        let isQuiet = kind != .primary
        HStack(spacing: 7) {
            if kind == .stop {
                RoundedRectangle(cornerRadius: 1.5, style: .continuous)
                    .fill(TapePalette.coral)
                    .frame(width: 8, height: 8)
            }
            configuration.label
        }
        .font(TapeType.sans(height < 30 ? 12 : 13, .medium))
        .foregroundStyle(isQuiet ? TapePalette.ink : TapePalette.onInk)
        .padding(.horizontal, height < 30 ? 11 : 14)
        .frame(height: height)
        .background(
            // Primary actions are ink pills, as on the web; coral stays on the Stop square.
            Capsule().fill(isQuiet ? TapePalette.surface : TapePalette.ink)
        )
        .overlay(
            Capsule().inset(by: 0.5).stroke(isQuiet ? TapePalette.border : Color.clear, lineWidth: 1)
        )
        .opacity(configuration.isPressed ? 0.8 : (isEnabled ? 1 : 0.55))
        .scaleEffect(configuration.isPressed && !reduceMotion ? 0.98 : 1)
        .animation(configuration.isPressed || reduceMotion ? nil : .easeOut(duration: 0.14), value: configuration.isPressed)
        .contentShape(Capsule())
    }
}

/// Three coral dots that breathe in sequence while audio is being captured.
struct LiveDots: View {
    var body: some View {
        TimelineView(.animation(minimumInterval: 0.1, paused: !StatusDot.pulsesWhileLive)) { context in
            let phase = context.date.timeIntervalSinceReferenceDate * 2.4
            HStack(spacing: 3) {
                ForEach(0..<3, id: \.self) { index in
                    Circle()
                        .fill(TapePalette.coral)
                        .frame(width: 4, height: 4)
                        .opacity(StatusDot.pulsesWhileLive ? 0.35 + 0.65 * max(0, sin(phase - Double(index) * 0.8)) : 1)
                }
            }
        }
        .accessibilityLabel("Recording")
    }
}

struct LiveLevelMeter: View {
    var samples: [Float]

    var body: some View {
        GeometryReader { proxy in
            HStack(alignment: .center, spacing: 2) {
                ForEach(Array(samples.enumerated()), id: \.offset) { _, sample in
                    Rectangle()
                        .fill(TapePalette.coral.opacity(0.7))
                        .frame(height: max(2, proxy.size.height * CGFloat(min(1, sample))))
                }
            }
            .frame(maxHeight: .infinity, alignment: .center)
        }
        .animation(.linear(duration: 0.1), value: samples)
        .accessibilityLabel("Audio level")
    }
}

/// Where a recording saves: the meeting title as the card's headline, a caption that
/// says whether it is about to save or already saving, and one line on what that means.
/// The whole card opens the meeting picker. Used before and during recording so the
/// destination reads the same way at both moments.
struct DestinationCard: View {
    var caption: String
    var title: String
    var meta: String?
    var metaIsProblem = false
    var isPickerOpen: Bool
    /// False while a start is in flight: the destination is settled, so no picker and no chevron.
    var isInteractive = true
    var help: String
    var action: () -> Void
    @State private var isHovering = false

    private var isHighlighted: Bool { isInteractive && (isHovering || isPickerOpen) }

    var body: some View {
        Button(action: action) {
            VStack(alignment: .leading, spacing: 4) {
                Text(caption)
                    .font(TapeType.sans(11, .medium))
                    .foregroundStyle(TapePalette.muted)

                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(title)
                        .font(TapeType.serif(18))
                        .tracking(-0.2)
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                        .contentTransition(.interpolate)
                        .animation(TapeReveal.textAnimation, value: title)
                    Spacer(minLength: 0)
                    if isInteractive {
                        Image(systemName: "chevron.up.chevron.down")
                            .font(TapeType.sans(11, .medium))
                            .foregroundStyle(TapePalette.ash)
                    }
                }
                .foregroundStyle(TapePalette.ink)

                if let meta {
                    HStack(spacing: 5) {
                        if metaIsProblem {
                            Circle().fill(TapePalette.amber).frame(width: 5, height: 5)
                        }
                        Text(meta)
                            .foregroundStyle(metaIsProblem ? TapePalette.coralInk : TapePalette.muted)
                            .lineLimit(2)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .font(TapeType.sans(11.5, metaIsProblem ? .medium : .regular))
                    .monospacedDigit()
                }
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background {
                RoundedRectangle(cornerRadius: 8)
                    .fill(isHighlighted ? TapePalette.mist : TapePalette.surface)
                    .animation(.easeOut(duration: 0.12), value: isHighlighted)
            }
            .overlay(RoundedRectangle(cornerRadius: 8).stroke(TapePalette.border, lineWidth: 1))
            .contentShape(RoundedRectangle(cornerRadius: 8))
        }
        .buttonStyle(.plain)
        // Disabled, but drawn at full strength: the card is information, not a dimmed control.
        .allowsHitTesting(isInteractive)
        .accessibilityRemoveTraits(isInteractive ? [] : .isButton)
        .onHover { isHovering = $0 }
        .help(help)
        .accessibilityLabel("\(caption) \(title)")
        .accessibilityHint(isInteractive ? help : "")
        .accessibilityValue(meta ?? "")
    }
}

/// Where the current recording is saved.
struct RecordingDestinationCard: View {
    @ObservedObject var model: RecorderAppModel
    var togglePicker: () -> Void

    var body: some View {
        DestinationCard(
            caption: "Saving to",
            title: model.activeRecordingTitle ?? "Untitled recording",
            meta: model.destinationUnconfirmed ? "Couldn't move this recording · Choose again" : meta,
            metaIsProblem: model.destinationUnconfirmed,
            isPickerOpen: model.isMeetingPickerPresented,
            help: "Change which meeting this recording is saved to",
            action: togglePicker
        )
    }

    private var meta: String? {
        guard let start = model.activeTarget?.startsAt else { return nil }
        let calendar = Calendar.current
        let day = calendar.isDateInToday(start) ? "Today"
            : calendar.isDateInYesterday(start) ? "Yesterday"
            : start.formatted(.dateTime.weekday(.abbreviated).month(.abbreviated).day().locale(TapeFormat.locale))
        guard let end = model.activeTarget?.endsAt, end > start else {
            return "\(day) · \(start.formatted(TapeFormat.time))"
        }
        return "\(day) · \((start..<end).formatted(TapeFormat.timeRange))"
    }
}

/// Levels from the native recording tracks, or a playback preview for SDK recordings.
struct RecordingLevelsView: View {
    @ObservedObject var levels: RecorderMeterLevels
    var isPlaybackPreview: Bool
    @State private var lastHeard = Date()

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            let recent = levels.recentAudioLevels(at: context.date)
            HStack(spacing: 14) {
                if !isPlaybackPreview {
                    SourceLevel(title: "Mic", level: recent.microphone)
                }
                SourceLevel(title: "Mac sound", level: recent.systemAudio)
                Spacer(minLength: 0)
                if isPlaybackPreview {
                    Text("Playback preview")
                        .font(TapeType.sans(11))
                        .foregroundStyle(TapePalette.ash)
                        .fixedSize()
                        .help("Shows Mac playback volume. Recall captures the meeting microphone.")
                } else {
                    silenceIndicator
                }
            }
            .onChange(of: max(recent.microphone, recent.systemAudio)) { _, level in
                if level > 0.02 { lastHeard = Date() }
            }
        }
    }

    private var silenceIndicator: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            let isSilent = context.date.timeIntervalSince(lastHeard) > 10
            Text("No sound yet")
                .font(TapeType.sans(11))
                .foregroundStyle(TapePalette.ash)
                .lineLimit(1)
                .fixedSize()
                .opacity(isSilent ? 1 : 0)
                .accessibilityHidden(!isSilent)
        }
    }
}

/// Shown in place of the live meters after Stop: capture is over, so the row
/// reports which save step is running and how long it has taken.
struct SavingProgressView: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var step: String
    var stoppedAt: Date

    private static let steps = ["Stopping capture", "Saving audio to this Mac"]

    private var stepNumber: Int? {
        Self.steps.firstIndex(of: step).map { $0 + 1 }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                if reduceMotion {
                    Image(systemName: "hourglass")
                        .foregroundStyle(TapePalette.muted)
                        .accessibilityHidden(true)
                } else {
                    ProgressView().controlSize(.small)
                }
                Text(step.isEmpty ? "Saving recording" : step)
                    .font(TapeType.sans(12, .medium))
                    .foregroundStyle(TapePalette.ink)
                    .lineLimit(1)
                    .contentTransition(.interpolate)
                    .animation(TapeReveal.textAnimation, value: step)
                Spacer(minLength: 8)
                TimelineView(.periodic(from: stoppedAt, by: 1)) { context in
                    Text(savingText(context.date))
                        .font(TapeType.mono(11))
                        .monospacedDigit()
                        .foregroundStyle(TapePalette.ash)
                        .lineLimit(1)
                        .fixedSize()
                }
            }
            ProgressView(value: stepNumber.map { Double($0 - 1) + 0.5 } ?? 1, total: Double(Self.steps.count + 1))
                .progressViewStyle(.linear)
                .tint(TapePalette.ink.opacity(0.65))
                .animation(reduceMotion ? nil : .easeOut(duration: 0.18), value: stepNumber)
            Text("Upload starts as soon as the file is saved. Keep Tape open.")
                .font(TapeType.sans(11))
                .foregroundStyle(TapePalette.muted)
                .fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityElement(children: .combine)
    }

    private func savingText(_ now: Date) -> String {
        let seconds = max(0, Int(now.timeIntervalSince(stoppedAt)))
        let prefix = stepNumber.map { "Step \($0) of \(Self.steps.count + 1) · " } ?? ""
        return prefix + String(format: "%d:%02d", seconds / 60, seconds % 60)
    }
}

struct SourceLevel: View {
    var title: String
    var level: Float

    var body: some View {
        HStack(spacing: 7) {
            Text(title)
                .font(TapeType.sans(11.5))
                .foregroundStyle(TapePalette.muted)
                .lineLimit(1)
                .fixedSize()
            AudioLevelBar(level: level, inkOpacity: 0.65, height: 6)
                .frame(minWidth: 32, maxWidth: 64)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(title) level")
        .accessibilityValue("\(Int(min(1, max(0, level)) * 100)) percent")
    }
}

struct AudioLevelBar: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var level: Float
    var inkOpacity: Double
    var height: CGFloat = 4

    var body: some View {
        GeometryReader { proxy in
            ZStack(alignment: .leading) {
                Capsule().fill(TapePalette.hairline)
                Capsule()
                    .fill(level > 0.9 ? TapePalette.amber : TapePalette.ink.opacity(inkOpacity))
                    .frame(width: proxy.size.width * CGFloat(min(1, max(0, level))))
            }
        }
        .frame(height: height)
        .animation(reduceMotion ? nil : .linear(duration: 0.1), value: level)
    }
}

struct StatusDot: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// Snapshot rendering turns this off so captures show the dot at rest.
    @MainActor static var pulsesWhileLive = true

    /// No tone means nothing needs attention: a quiet ring instead of a filled dot.
    var tone: Color?
    var isLive: Bool

    var body: some View {
        Group {
            if let tone {
                Image(systemName: "circle.fill")
                    .font(TapeType.sans(6))
                    .foregroundStyle(tone)
                    .symbolEffect(.pulse, options: .repeating, isActive: isLive && Self.pulsesWhileLive && !reduceMotion)
            } else {
                Circle()
                    .strokeBorder(TapePalette.ash, lineWidth: 1)
                    .frame(width: 6, height: 6)
            }
        }
        .frame(width: 8, height: 8)
        .accessibilityHidden(true)
    }
}

// MARK: Settings

struct RecorderSettingsView: View {
    @ObservedObject var model: RecorderAppModel
    var isSignedIn: Bool
    @State private var showsAudioCheck = false
    @State private var showsPermissions = false
    @State private var showsMeetingCapture = false
#if DEBUG
    @State private var showsDevelopmentServer = false
#endif

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            section("Permissions") {
                if model.permissionChecklist.allSetupGranted {
                    // Nothing to act on: one line, with the details a click away.
                    DisclosureGroup(isExpanded: $showsPermissions) {
                        permissionList.padding(.top, 8)
                    } label: {
                        HStack(spacing: 6) {
                            Text("All allowed")
                            Image(systemName: "checkmark")
                                .font(TapeType.sans(11, .semibold))
                                .foregroundStyle(TapePalette.green)
                        }
                    }
                } else {
                    permissionList
                }
            }
            .tapeRevealRow(0)

            if model.hasAudioCapturePermissions {
                DisclosureGroup("Audio check", isExpanded: $showsAudioCheck) {
                    audioCheck.padding(.top, 8)
                }
                .tapeRevealRow(1)
            }

            DisclosureGroup("Background meeting capture", isExpanded: $showsMeetingCapture) {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Set up before joining a call. macOS may ask for app control, and your browser or Zoom may restart once. Browser tabs are restored. Your workspace must also support background capture.")
                        .fixedSize(horizontal: false, vertical: true)
                        .tapeRevealRow(0)
                    Button("Enable Google Meet recording") { model.configureMeetingCapture(forZoom: false) }
                        .tapeRevealRow(1)
                    Button("Enable Zoom recording") { model.configureMeetingCapture(forZoom: true) }
                        .tapeRevealRow(2)
                    if let status = model.meetingCaptureSetupStatus {
                        Text(status).fixedSize(horizontal: false, vertical: true)
                            .tapeRevealRow(3)
                    }
                }
                .disabled(model.isRecording || model.isStartingRecording || model.isFinishingRecording || model.isConfiguringMeetingCapture)
                .padding(.top, 8)
            }
            .disclosureGroupStyle(TapeDisclosureStyle(staggersRows: true))
            .tapeRevealRow(2)

            if isSignedIn, let account = model.account {
                section("Account") {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(account.email)
                        Text(account.workspaceName)
                            .foregroundStyle(TapePalette.muted)
                    }
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                }
                .tapeRevealRow(3)
            }

#if DEBUG
            if !isSignedIn, !model.isRestoringSession {
                DisclosureGroup("Development server", isExpanded: $showsDevelopmentServer) {
                    TextField("Server", text: $model.serverURLText)
                        .textFieldStyle(.roundedBorder)
                        .controlSize(.small)
                        .padding(.top, 8)
                }
                .tapeRevealRow(4)
            }
#endif

            HStack(spacing: 14) {
                if isSignedIn {
                    textButton("Sign out", isDestructive: true, action: model.signOut)
                }
                if Bundle.main.bundleIdentifier?.hasSuffix(".dev") != true {
                    textButton("Check for updates", action: model.checkForUpdates)
                }
                // macOS applies some grants only after a relaunch.
                textButton(model.isRestarting ? "Restarting…" : "Restart", action: model.restartApp)
                    .disabled(model.isRestarting || model.isRequestingPermissions)
                Spacer()
                textButton("Quit", isDestructive: true, action: model.exitApp)
            }
            .tapeRevealRow(5)
        }
        .font(TapeType.sans(12))
        .tint(TapePalette.graphite)
        .disclosureGroupStyle(TapeDisclosureStyle())
        .padding(.horizontal, 20)
        .padding(.bottom, 16)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var permissionList: some View {
        PermissionList(
            checklist: model.permissionChecklist,
            requestPermission: model.requestPermission,
            setStartAtLoginEnabled: model.setStartAtLoginEnabled,
            restartApp: model.restartApp,
            repairPermission: model.repairPermission,
            showAppInFinder: model.showAppInFinder,
            isBusy: model.isRequestingPermissions || model.isRestarting || model.isRecording || model.isFinishingRecording
        )
    }

    private var audioCheck: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Picker(
                    "Mic input",
                    selection: Binding(
                        get: { model.selectedMicrophoneUID },
                        set: { model.selectMicrophone(uid: $0) }
                    )
                ) {
                    Text("System default").tag(String?.none)
                    ForEach(model.availableMicrophones) { device in
                        Text(device.name).tag(String?.some(device.uid))
                    }
                }
                .controlSize(.small)
                .disabled(model.isRecording || model.isStartingRecording)
                .onAppear(perform: model.refreshMicrophones)

                if !model.isRecording {
                    textButton(model.isTestingLevels ? "Stop test" : "Test levels", action: model.toggleLevelTest)
                        .disabled(!model.hasAudioCapturePermissions || model.isStartingRecording || model.isFinishingRecording)
                }
            }

            AudioCheckMeters(levels: model.meterLevels)

            Text(
                model.isTestingLevels
                    ? "Speak and play any sound. Both bars should move."
                    : "Tests the mic selected for local recording."
            )
            .font(TapeType.sans(11.5))
            .foregroundStyle(TapePalette.ash)
        }
    }

    private func section<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title)
                .font(TapeType.mono(11))
                .tracking(TapeType.eyebrowTracking(11))
                .textCase(.uppercase)
                .foregroundStyle(TapePalette.ash)
            content()
        }
    }

    private func textButton(_ title: String, isDestructive: Bool = false, action: @escaping () -> Void) -> some View {
        Button(role: isDestructive ? .destructive : nil, action: action) {
            Text(title).contentTransition(.interpolate)
        }
            .buttonStyle(.plain)
            .animation(TapeReveal.textAnimation, value: title)
            .font(TapeType.sans(12, .medium))
            .foregroundStyle(isDestructive ? TapePalette.coralInk : TapePalette.graphite)
    }
}

private struct AudioCheckMeters: View {
    @ObservedObject var levels: RecorderMeterLevels

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            let recent = levels.recentAudioLevels(at: context.date)
            VStack(alignment: .leading, spacing: 10) {
                AudioLevelMeterRow(title: "Microphone", level: recent.microphone)
                AudioLevelMeterRow(title: "Mac sound", level: recent.systemAudio)
            }
        }
    }
}

struct AudioLevelMeterRow: View {
    var title: String
    var level: Float

    var body: some View {
        HStack(spacing: 10) {
            Text(title)
                .font(TapeType.sans(12))
                .foregroundStyle(TapePalette.graphite)
                .frame(width: 76, alignment: .leading)

            AudioLevelBar(level: level, inkOpacity: 0.7)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(title) level")
        .accessibilityValue("\(Int(min(1, max(0, level)) * 100)) percent")
    }
}

/// The outcome of one stopped recording, with the action that recovers it.
struct RecordingReceiptCard: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    enum Phase { case working, done, failed }
    var title: String
    var status: String
    var phase: Phase
    var meetingURL: URL?
    /// Offered only when the upload failed and resending can still succeed.
    var retry: (() -> Void)?
    /// Nil when nothing was captured, so there is no file on this Mac to show.
    var showFile: (() -> Void)?

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Last recording")
                .font(TapeType.mono(11))
                .tracking(TapeType.eyebrowTracking(11))
                .textCase(.uppercase)
                .foregroundStyle(TapePalette.ash)
            Text(title)
                .font(TapeType.sans(13, .medium))
                .foregroundStyle(TapePalette.ink)
                .lineLimit(2)
                .fixedSize(horizontal: false, vertical: true)
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                switch phase {
                case .working:
                    if reduceMotion {
                        Image(systemName: "hourglass")
                            .foregroundStyle(TapePalette.muted)
                            .accessibilityHidden(true)
                    } else {
                        ProgressView().controlSize(.mini)
                    }
                case .done:
                    Image(systemName: "checkmark")
                        .font(TapeType.sans(11, .semibold))
                        .foregroundStyle(TapePalette.green)
                case .failed:
                    EmptyView()
                }
                Text(status)
                    .contentTransition(.interpolate)
                    .animation(TapeReveal.textAnimation, value: status)
                    .font(TapeType.sans(12))
                    .foregroundStyle(phase == .failed ? TapePalette.coralInk : TapePalette.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if phase == .failed, retry != nil || showFile != nil {
                HStack(spacing: 8) {
                    if let retry {
                        Button("Retry upload", action: retry)
                            .help("Tape also retries on its own")
                    }
                    if let showFile {
                        Button("Show file", action: showFile)
                    }
                }
                .buttonStyle(RecorderActionButtonStyle(kind: .quiet, height: 26))
                .padding(.top, 4)
            } else if let meetingURL {
                Link(destination: meetingURL) { Text("Open meeting") }
                    .buttonStyle(RecorderActionButtonStyle(kind: .quiet, height: 26))
                    .padding(.top, 4)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(TapePalette.surface, in: RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).stroke(TapePalette.border, lineWidth: 1))
    }
}
