import AppKit
import ApplicationServices
import AVFoundation
import Foundation
import LocalRecorderCore
import OSLog
@preconcurrency import ScreenCaptureKit
import ServiceManagement
import Sparkle
import SwiftUI
@preconcurrency import UserNotifications

private let activationLogger = Logger(
    subsystem: "tech.inevitable.meeting-note.local-recorder",
    category: "activation"
)

private enum LocalRecorderAppIdentity {
    static let name = Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String ?? "Tape Desktop"
    static let bundleID = Bundle.main.bundleIdentifier ?? "tech.inevitable.meeting-note.local-recorder"
    static let isDevelopment = bundleID.hasSuffix(".dev")
    static let loginScheme = isDevelopment ? "meetingnote-local-recorder-dev" : "meetingnote-local-recorder"
}

private enum LocalRecorderAppVersion {
    static var current: String {
        let version = Bundle.main.object(
            forInfoDictionaryKey: "CFBundleShortVersionString"
        ) as? String ?? "development"
        let build = Bundle.main.object(
            forInfoDictionaryKey: "CFBundleVersion"
        ) as? String

        guard let build, !build.isEmpty else {
            return version
        }

        return "\(version)+\(build)"
    }
}

@MainActor
private let externalURLDispatcher = LocalRecorderExternalURLDispatcher()

@MainActor
private final class LocalRecorderUpdater {
    static let shared = LocalRecorderUpdater()

    private let controller = SPUStandardUpdaterController(
        startingUpdater: !LocalRecorderAppIdentity.isDevelopment,
        updaterDelegate: nil,
        userDriverDelegate: nil
    )

    func checkForUpdates() {
        guard !LocalRecorderAppIdentity.isDevelopment else { return }
        controller.checkForUpdates(nil)
    }
}

private final class LocalRecorderAppDelegate: NSObject, NSApplicationDelegate {
    private var recorderWindow: NSWindow?

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.regular)
        NSApp.activate(ignoringOtherApps: true)
        activationLogger.notice("Recorder launched")
        showRecorderWindow()
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard recorderAppModel.canCloseApp(allowPendingUploads: true) else { return .terminateCancel }
        Task { @MainActor in
            // Give a start cancelled at the window chooser time to fail its server intent.
            if recorderAppModel.isStartingRecording {
                await recorderAppModel.waitForCancelledStart(timeout: .seconds(5))
            }
            await recorderAppModel.waitForCredentialWrites()
            NSApp.reply(toApplicationShouldTerminate: true)
        }
        return .terminateLater
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        showRecorderWindow()
        return true
    }

    @MainActor
    private func showRecorderWindow() {
        if recorderWindow == nil {
            let controller = NSHostingController(rootView: RecorderMenuView(model: recorderAppModel, showsWindowChrome: true))
            controller.safeAreaRegions = []
            // PanelWindowFitter animates this window's height on the same curve as the
            // content, so the hosting controller must not snap the frame to the content first.
            controller.sizingOptions = []
            let window = NSWindow(contentViewController: controller)
            window.setContentSize(controller.view.fittingSize)
            window.title = LocalRecorderAppIdentity.name
            window.styleMask = [.titled, .closable, .miniaturizable]
            RecorderWindowChrome.apply(to: window)
            window.isReleasedWhenClosed = false
            window.center()
            recorderWindow = window
        }
        recorderWindow?.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        activationLogger.notice("Recorder setup window shown")
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        Task { @MainActor in
            externalURLDispatcher.openURLs(urls)
            self.showRecorderWindow()
        }
    }
}

enum ActiveRecordingBackend: Equatable {
    case recallDesktopSDK
    case localUpload
}

enum RecorderPermissionStep {
    case microphone
    case accessibility
    case screenAndSystemAudio
    case alerts

    init(_ permission: OperationalPermission) {
        switch permission {
        case .microphone:
            self = .microphone
        case .screenCapture:
            self = .screenAndSystemAudio
        case .accessibility:
            self = .accessibility
        case .notifications:
            self = .alerts
        }
    }

    var actionTitle: String {
        switch self {
        case .microphone:
            return "Allow microphone"
        case .accessibility:
            return "Allow meeting detection"
        case .screenAndSystemAudio:
            return "Allow system audio"
        case .alerts:
            return "Allow notifications"
        }
    }

    var statusTitle: String {
        switch self {
        case .microphone:
            return "Allow microphone access"
        case .accessibility:
            return "Allow meeting detection"
        case .screenAndSystemAudio:
            return "Allow screen and system audio"
        case .alerts:
            return "Allow notifications"
        }
    }

    var statusDetail: String {
        switch self {
        case .microphone:
            return "Records your voice while you press Record."
        case .accessibility:
            return "Lets Tape notice when a meeting window opens or closes."
        case .alerts:
            return "Tells you when a recording starts or needs attention."
        case .screenAndSystemAudio:
            return "Captures the other side of the call from your Mac."
        }
    }

    var systemImage: String {
        switch self {
        case .microphone:
            return "mic.badge.plus"
        case .accessibility:
            return "figure.wave"
        case .screenAndSystemAudio:
            return "speaker.wave.2"
        case .alerts:
            return "bell.badge"
        }
    }
}

@MainActor
private let recorderAppModel = RecorderAppModel()

@main
enum MeetingNoteLocalRecorderEntry {
    @MainActor
    static func main() {
        TapeType.register()
        #if DEBUG
        if let directory = ProcessInfo.processInfo.environment["TAPE_DESKTOP_SNAPSHOT_DIR"] {
            LocalRecorderSnapshot.render(to: URL(fileURLWithPath: directory))
            return
        }
        #endif
        LocalRecorderTelemetry.start(
            dsn: Bundle.main.object(forInfoDictionaryKey: "SentryDSN") as? String,
            environment: Bundle.main.object(forInfoDictionaryKey: "SentryEnvironment") as? String ?? "development",
            release: "tape-desktop@\(LocalRecorderAppVersion.current)"
        )
        MeetingNoteLocalRecorderApp.main()
    }
}

struct MeetingNoteLocalRecorderApp: App {
    @NSApplicationDelegateAdaptor(LocalRecorderAppDelegate.self) private var appDelegate
    private let model = recorderAppModel
    private let updater = LocalRecorderUpdater.shared

    var body: some Scene {
        MenuBarExtra {
            RecorderMenuView(model: model)
        } label: {
            RecorderMenuBarLabel(model: model)
        }
        .menuBarExtraStyle(.window)
    }
}

private struct RecorderMenuBarLabel: View {
    let model: RecorderAppModel
    @State private var isRecording = false
    @State private var reconnecting = false

    var body: some View {
        // Keep the app scene independent of recorder status, uploads and other panel updates.
        Label(LocalRecorderAppIdentity.name, systemImage: reconnecting ? "exclamationmark.triangle.fill" : (isRecording ? "record.circle.fill" : "waveform"))
            .labelStyle(.iconOnly)
            .onReceive(model.$audioReconnecting.removeDuplicates()) { reconnecting = $0 }
            .onReceive(model.$isRecording.removeDuplicates()) { isRecording = $0 }
    }
}

// Audio samples update meter views without invalidating the recorder panel.
@MainActor
final class RecorderMeterLevels: ObservableObject {
    @Published var microphone: Float = 0
    @Published var systemAudio: Float = 0
    var microphoneLevelAt = Date.distantPast
    var systemAudioLevelAt = Date.distantPast

    func recentAudioLevels(at date: Date) -> (microphone: Float, systemAudio: Float) {
        (
            date.timeIntervalSince(microphoneLevelAt) <= 2 ? microphone : 0,
            date.timeIntervalSince(systemAudioLevelAt) <= 2 ? systemAudio : 0
        )
    }
}

@MainActor
final class RecorderAppModel: NSObject, ObservableObject, UNUserNotificationCenterDelegate {
    private static let audioLevelSampleCount = 36

    var audioLevels = Array(repeating: Float(0), count: audioLevelSampleCount)
    @Published var activeRecordingTitle: String?
    @Published var permissionChecklist = PermissionChecklist(
        microphone: .unknown,
        screenCapture: .unknown,
        accessibility: .unknown,
        notifications: .unknown,
        startAtLogin: .unknown
    )
    @Published private(set) var isRestoringSession = false
    @Published var statusText = "Sign in to start monitoring"
    @Published var serverURLText: String
    @Published var account: LocalRecorderAccount?
    @Published var bearerToken: String
    @Published var isRecording = false {
        didSet {
            recordingStartedAt = isRecording ? (recordingStartedAt ?? Date()) : nil
            if !isRecording { recordingStoppedAt = nil }
        }
    }
    @Published var audioReconnecting = false
    @Published var audioNotice: String?
    @Published var audioGaps: [AudioGap] = []
    var audioWatchTask: Task<Void, Never>?
    var audioTracks: [AudioContinuity] = []
    var audioNoticeUntil = Date.distantPast
    @Published var recordingStartedAt: Date?
    /// When Stop was pressed, so the clock freezes while the file is saved.
    @Published var recordingStoppedAt: Date?
    @Published var isTestingLevels = false
    @Published var isRequestingPermissions = false
    @Published var isRestarting = false
    @Published var availableMicrophones: [AudioInputDevice] = []
    @Published var selectedMicrophoneUID: String?
    let meterLevels = RecorderMeterLevels()
    @Published var isFinishingRecording = false {
        didSet {
            if isFinishingRecording, isRecording, recordingStoppedAt == nil { recordingStoppedAt = Date() }
            if !isFinishingRecording, isRecording { recordingStoppedAt = nil }
        }
    }
    @Published var isRefreshingSchedule = false
    @Published var isAdvancedExpanded = false
    @Published var nextScheduleMeeting: LocalRecorderMonitoringMeeting? {
        // A destination picked for one meeting should not carry over to the next.
        didSet { if oldValue?.meetingId != nextScheduleMeeting?.meetingId { pendingDestination = nil } }
    }
    @Published var pendingMeetings: [MissedMeeting] = []

    private static let microphoneDefaultsKey = "meeting-note-local-recorder-microphone-uid"
    private static let builtInMicrophoneUID = "BuiltInMicrophoneDevice"
    private static let pendingMeetingsDefaultsKey =
        "meeting-note-local-recorder-pending-meetings"

    let appVersion = LocalRecorderAppVersion.current
    let captureController = LocalRecordingCaptureController()
    let recallSDKController = RecallDesktopSDKRecordingController()
    private let credentialStore: LocalRecorderKeychainCredentialStore
    private let credentialWrites = DispatchQueue(label: "tape.recorder.keychain", qos: .userInitiated)
    private var credentialRevision = 0
    private var isSavingSession = false
    private let deviceIdStore = DeviceIdStore()
    lazy var notificationCenter = UNUserNotificationCenter.current()
    let uploadQueue: LocalRecordingUploadQueue
    var activeClient: LocalRecorderAPIClient?
    var activeFallbackIntentId: String?
    var activeRecordingBackend: ActiveRecordingBackend?
    var isUploadingQueuedRecordings = false
    private var queuedUploadRetryAfter: Date?
    private var appActivationObserver: NSObjectProtocol?
    private var levelTestSession: AudioLevelTestSession?
    private var levelTestTask: Task<Void, Never>?
    private var levelTestGeneration = 0
    private var levelTestTimeoutTask: Task<Void, Never>?
    private var recallSDKMeterSession: AudioLevelTestSession?
    var recallSDKMeterGeneration = 0
    private var monitoringTimer: Timer?
    private var permissionRefreshTask: Task<Void, Never>?
    private var fallbackNotificationCountsByIntentId: [String: Int] = [:]
    private var fallbackNotificationNextDatesByIntentId: [String: Date] = [:]
    var endPromptPolicy = RecorderEndPromptPolicy(scheduledEnd: nil)
    @Published var isStartingRecording = false
    /// A local start is waiting for the person to pick a window in the panel.
    @Published var isChoosingWindow = false
    @Published var windowChoices: [CaptureWindowChoice] = []
    @Published var isLoadingWindowChoices = false
    @Published var windowChooserError: String?
    /// The windows behind `windowChoices`, kept apart so the page renders plain values.
    var shareableWindows: [UInt32: SCWindow] = [:]
    var windowChoiceContinuation: CheckedContinuation<UInt32, Error>?
    var windowChoiceGeneration = 0
    /// The current start was cancelled at the window chooser and is only cleaning up.
    var isCancellingStart = false
    @Published var isConfiguringMeetingCapture = false
    @Published var meetingCaptureSetupStatus: String?

    func configureMeetingCapture(forZoom: Bool) {
        guard !isRecording, !isStartingRecording, !isFinishingRecording, !isConfiguringMeetingCapture else { return }
        isConfiguringMeetingCapture = true
        meetingCaptureSetupStatus = "Complete the macOS prompt to prepare meeting capture."
        Task {
            defer { isConfiguringMeetingCapture = false }
            do {
                let status = try await recallSDKController.configureMeetingAutomation(permission: forZoom ? "zoom-raw-media" : "browser-automation")
                switch status {
                case "granted": meetingCaptureSetupStatus = "App access is ready. Background capture also requires your workspace to support it."
                case "denied": meetingCaptureSetupStatus = "Allow this app in System Settings → Privacy & Security → Automation, then try again."
                case "not_installed": meetingCaptureSetupStatus = forZoom ? "Install Zoom before setting up meeting capture." : "Set a supported browser such as Chrome as your default browser, then try again."
                default: meetingCaptureSetupStatus = "Setup did not finish. Leave any active call, then try again."
                }
            } catch { meetingCaptureSetupStatus = error.localizedDescription }
        }
    }
    @Published var startingRecordingTitle = "New meeting"
    @Published var isSwitchingMeeting = false
    @Published var destinationUnconfirmed = false
    @Published var isMeetingPickerPresented = false
    /// A destination chosen before Record is pressed; nil follows `recordingDestination`'s default.
    @Published var pendingDestination: RecordingDestination? {
        didSet {
            pendingDestinationChosenAt = pendingDestination == nil ? nil : Date()
            if recordingStartFailure == .chooseWindow {
                recordingStartFailure = nil
                fallbackMeetingID = nil
            }
        }
    }
    var pendingDestinationChosenAt: Date?
    /// Meetings the server refused for this recording; shown as unavailable in the picker.
    @Published var rejectedMeetingIDs: Set<String> = []
    /// The most recent refusal, so its message can sit under that row.
    @Published var lastRejectedMeetingID: String?
    @Published var meetingChoices: [RecordingMeeting] = []
    @Published var meetingSearch = ""
    @Published var meetingChoicesHaveMore = false
    @Published var isLoadingMeetingChoices = false
    @Published var meetingPickerError: String?
    @Published var meetingPickerLoadFailed = false
    @Published var recordingStartFailure: RecorderStartFailure?
    var fallbackMeetingID: String?
    var startTargetRejected: Bool { recordingStartFailure == .meetingUnavailable }
    @Published var endPrompt: RecorderEndPrompt?
    @Published var pendingUploadCount = 0
    @Published var uploadStatusText: String?
    @Published var uploadReceipts: [RecordingUploadReceipt] = []
    var activeTarget: RecordingTarget?
    var captureSessionID: String?
    var captureNaturallyEnded = false
    var recoveryState = RecorderCaptureRecovery()
    var sdkDrainTasks: [String: Task<Void, Never>] = [:]
    var meetingSearchGeneration = 0
    var recordingAudioGeneration = 0
    var retainedStoppedPayload: LocalRecordingUploadPayload?


    #if DEBUG
    init(snapshotBearerToken: String) {
        self.credentialStore = LocalRecorderKeychainCredentialStore(service: "snapshot", account: "snapshot")
        self.uploadQueue = LocalRecordingUploadQueue(
            directoryURL: FileManager.default.temporaryDirectory.appendingPathComponent("tape-snapshot-queue")
        )
        self.serverURLText = "https://tape.example"
        self.bearerToken = snapshotBearerToken
        super.init()
    }
    #endif

    override init() {
        let credentialStore = LocalRecorderKeychainCredentialStore(service: LocalRecorderAppIdentity.bundleID)
        self.credentialStore = credentialStore
        self.uploadQueue = LocalRecordingUploadQueue(
            directoryURL: LocalRecorderFileLocations.uploadQueueDirectoryURL()
        )
        self.serverURLText = initialLocalRecorderServerURLText(credentials: nil)
        self.bearerToken = ""
        self.isRestoringSession = true
        super.init()
        Task { @MainActor in
            await resumePermissionRepair(arguments: ProcessInfo.processInfo.arguments)
        }
        loadPersistedPendingMeetings()
        recallSDKController.onUnexpectedTermination = { [weak self] id in
            Task { @MainActor in
                guard self?.captureSessionID == id else { return }
                await self?.recoverFromUnexpectedRecallSDKStop()
            }
        }
        loadMicrophoneSelection()
        notificationCenter.delegate = self
        configureRecordingWorkflow()
        appActivationObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.didBecomeActiveNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                await self?.refreshPermissionsAndStartIfReady()
            }
        }
        Task {
            let credentials = await restoreLocalRecorderCredentials(load: credentialStore.load)
            if let credentials {
                serverURLText = credentials.serverURLText
                bearerToken = credentials.bearerToken
            }
            isRestoringSession = false
            externalURLDispatcher.setHandler { [weak self] url in
                self?.handleLoginCallback(url)
            }

            if isSignedIn {
                statusText = "Finish access setup"
                resumeSavedRecordingWork()
            }
            await refreshPermissionsAndStartIfReady()
        }
    }

    var isSignedIn: Bool {
        !bearerToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var hasAudioCapturePermissions: Bool {
        permissionChecklist.canCaptureAudio
    }

    var nextPermissionStep: RecorderPermissionStep? {
        guard isSignedIn else {
            return nil
        }

        return permissionChecklist.nextRequiredPermission.map(RecorderPermissionStep.init)
    }

    var canMonitor: Bool {
        isSignedIn && permissionChecklist.canMonitor
    }

    func signIn() {
        guard !isRestoringSession else { return }
        guard let serverURL = URL(string: serverURLText) else {
            statusText = "Enter a valid server URL"
            return
        }

        guard
            let url = makeLocalRecorderBrowserLoginURL(
                serverURL: serverURL,
                deviceId: deviceIdStore.deviceId,
                callbackScheme: LocalRecorderAppIdentity.loginScheme
            )
        else {
            statusText = "Enter a valid server URL"
            return
        }

        if NSWorkspace.shared.open(url) {
            activationLogger.notice("Browser sign in opened")
            statusText = "Complete login in your browser"
        } else {
            activationLogger.error("Browser sign in could not open")
            statusText = "Could not open your browser. Try again."
        }
    }

    func handleLoginCallback(_ url: URL) {
        guard let callback = try? LocalRecorderLoginCallback(url: url, expectedScheme: LocalRecorderAppIdentity.loginScheme) else {
            reportLoginFailure()
            return
        }
        let credentials = LocalRecorderCredentials(
            serverURLText: callback.serverURL.absoluteString,
            bearerToken: callback.token
        )
        credentialRevision += 1
        let revision = credentialRevision
        isSavingSession = true

        credentialWrites.async { [credentialStore, weak self] in
            let saved = (try? credentialStore.save(credentials)) != nil
            Task { @MainActor [weak self] in
                guard let self, revision == self.credentialRevision else { return }
                self.isSavingSession = false
                guard saved else {
                    self.reportLoginFailure()
                    self.resumeSavedRecordingWork()
                    if self.isSignedIn { self.scheduleNextMonitoringCheck(after: 5 * 60) }
                    return
                }
                self.account = nil
                self.clearRecordingDisplayState()
                self.serverURLText = credentials.serverURLText
                self.bearerToken = credentials.bearerToken
                activationLogger.notice("Sign in saved")
                self.statusText = "Finish access setup"
                self.resumeSavedRecordingWork()
                await self.refreshPermissionsAndStartIfReady()
            }
        }
    }

    private func reportLoginFailure() {
        activationLogger.error("Sign in callback could not be saved")
        statusText = "Could not finish login. Try signing in again."
    }

    private func clearSavedCredentials() {
        credentialRevision += 1
        isSavingSession = false
        credentialWrites.async { [credentialStore] in
            try? credentialStore.delete()
        }
    }

    func waitForCredentialWrites() async {
        await withCheckedContinuation { continuation in
            credentialWrites.async { continuation.resume() }
        }
    }

    func makeClient() -> LocalRecorderAPIClient? {
        guard let serverURL = URL(string: serverURLText) else {
            return nil
        }

        return LocalRecorderAPIClient(
            serverURL: serverURL,
            bearerToken: bearerToken,
            deviceId: deviceIdStore.deviceId,
            appVersion: appVersion,
            permissionReadiness: permissionReadinessReport
        )
    }

    private var permissionReadinessReport: [String: String] {
        [
            "microphone": permissionChecklist.microphone.reportValue,
            "screenCapture": permissionChecklist.screenCapture.reportValue,
            "accessibility": permissionChecklist.accessibility.reportValue,
            "notifications": permissionChecklist.notifications.reportValue,
            "startAtLogin": permissionChecklist.startAtLogin.reportValue,
        ]
    }

    /// Lets the person retry a failed upload now instead of waiting for the backoff.
    /// Every path answers the click: a spinner, a sign-in prompt, or a reason it cannot resend.
    func retryUploadsNow() {
        guard !bearerToken.isEmpty, makeClient() != nil else {
            uploadStatusText = "Upload needs sign in. Reconnect to continue."
            return
        }
        guard !isUploadingQueuedRecordings else {
            uploadStatusText = "Upload already in progress"
            return
        }

        let queuedIntentIDs: Set<String>
        do {
            queuedIntentIDs = Set(try uploadQueue.load().map(\.fallbackIntentId))
        } catch {
            uploadStatusText = "Could not read saved recordings"
            return
        }

        for index in uploadReceipts.indices where uploadReceipts[index].needsAttention {
            if queuedIntentIDs.contains(uploadReceipts[index].id) {
                uploadReceipts[index].markRetrying(message: "Retrying upload…")
            } else {
                // The server already rejected this one and its files left the queue.
                uploadReceipts[index].canRetry = false
                if uploadReceipts[index].hasSavedFile, !uploadReceipts[index].message.contains("Show file") {
                    uploadReceipts[index].message += " Tape can’t resend this recording. Use Show file to keep it."
                }
            }
        }

        guard !queuedIntentIDs.isEmpty else {
            uploadStatusText = "No recordings waiting to upload"
            return
        }

        uploadStatusText = "Retrying upload…"
        queuedUploadRetryAfter = nil
        Task { await retryQueuedUploadsIfPossible() }
    }

    func showSavedRecordings() {
        NSWorkspace.shared.activateFileViewerSelecting([uploadQueue.directoryURL])
    }

    private func resumeSavedRecordingWork() {
        guard isSignedIn, !isSavingSession else { return }
        resumeRecordingRecovery()
        Task { await retryQueuedUploadsIfPossible() }
    }

    private func retryQueuedUploadsIfPossible() async {
        guard let client = makeClient() else {
            return
        }

        await uploadQueuedRecordings(client: client)
    }

    func uploadQueuedRecordings(client: LocalRecorderAPIClient) async {
        guard !isUploadingQueuedRecordings else {
            return
        }
        if let queuedUploadRetryAfter, queuedUploadRetryAfter > Date() {
            return
        }

        let queuedPayloads: [LocalRecordingUploadPayload]
        do {
            queuedPayloads = try uploadQueue.load()
        } catch {
            uploadStatusText = "Could not read saved recordings"
            return
        }

        guard !queuedPayloads.isEmpty else {
            return
        }

        isUploadingQueuedRecordings = true
        defer {
            isUploadingQueuedRecordings = false
            refreshPendingUploadCount()
        }

        uploadStatusText = "Uploading saved recordings"
        for payload in queuedPayloads {
            let client = makeClient() ?? client
            if let index = uploadReceipts.firstIndex(where: { $0.id == payload.fallbackIntentId }),
               uploadReceipts[index].needsAttention {
                uploadReceipts[index].markRetrying(message: "Uploading…")
            }
            do {
                if let confirmed = try? await client.finishRecordingTarget(fallbackIntentId: payload.fallbackIntentId) {
                    updateUploadReceipt(intentID: payload.fallbackIntentId, target: confirmed, message: "Saved on this Mac. Uploading…", serverURL: client.serverURL, client: client)
                }
                if payload.uploadCompleted != true {
                    try await uploadWithRetry(client: client, payload: payload)
                }
                updateUploadReceipt(intentID: payload.fallbackIntentId, message: "Uploaded. Open meeting for transcript.", terminal: true, client: client)
            } catch {
                await handleUploadFailure(
                    client: client,
                    payload: payload,
                    error: error
                )
                return
            }
            do {
                try uploadQueue.completeUpload(payload)
            } catch {
                uploadStatusText = "Uploaded. Local file cleanup will retry."
                return
            }
        }

        queuedUploadRetryAfter = nil
        uploadStatusText = "Saved recordings uploaded"
    }

    func requestNextPermission() {
        requestPermission(nextPermissionStep)
    }

    func requestPermission(_ permission: OperationalPermission) {
        requestPermission(RecorderPermissionStep(permission))
    }

    func setStartAtLoginEnabled(_ isEnabled: Bool) {
        let service = SMAppService.mainApp

        do {
            if isEnabled {
                if service.status == .notRegistered || service.status == .notFound {
                    try service.register()
                }
            } else if service.status == .enabled || service.status == .requiresApproval {
                try service.unregister()
            }
        } catch {
            permissionChecklist.startAtLogin = currentStartAtLoginPermission()
            statusText = isEnabled
                ? "Could not enable start at login"
                : "Could not disable start at login"
            if service.status == .requiresApproval {
                openLoginItemsSettings()
            }
            return
        }

        permissionChecklist.startAtLogin = currentStartAtLoginPermission()
        if isEnabled, service.status == .requiresApproval {
            statusText = "Allow Tape Desktop in Login Items"
            openLoginItemsSettings()
        } else {
            statusText = isEnabled ? "Starts at login" : "Start at login off"
        }
    }

    private func requestPermission(_ requestedStep: RecorderPermissionStep?) {
        Task {
            guard !isRequestingPermissions else {
                return
            }

            isRequestingPermissions = true
            defer {
                isRequestingPermissions = false
            }

            await refreshPermissions()

            switch requestedStep ?? nextPermissionStep {
            case .microphone:
                if permissionChecklist.microphone == .denied {
                    openMicrophoneSettings()
                    statusText = "Enable microphone in Settings"
                } else {
                    let microphonePermission = await requestMicrophonePermission()
                    permissionChecklist.microphone = microphonePermission
                    statusText = microphonePermission == .granted
                        ? "Microphone ready"
                        : "Microphone access needed"
                }
            case .accessibility:
                let accessibilityPermission = requestAccessibilityPermission()
                permissionChecklist.accessibility = accessibilityPermission
                statusText = accessibilityPermission == .granted
                    ? "Accessibility ready"
                    : "Enable accessibility in Settings"
            case .screenAndSystemAudio:
                let screenCapturePermission = await requestScreenCapturePermission()
                permissionChecklist.screenCapture = screenCapturePermission
                if screenCapturePermission == .granted {
                    statusText = "Screen and audio ready"
                } else {
                    openScreenCaptureSettings()
                    statusText = "Enable screen and audio in Settings"
                }
            case .alerts:
                if permissionChecklist.notifications == .denied {
                    openNotificationSettings()
                    statusText = "Enable alerts in Settings"
                } else {
                    let notificationPermission = await requestNotificationPermission()
                    permissionChecklist.notifications = notificationPermission
                    statusText = notificationPermission == .granted
                        ? "Alerts ready"
                        : "Alerts access needed"
                }
            case nil:
                statusText = "Permissions ready"
            }

            await refreshPermissions()
            if canMonitor {
                startMonitoring()
            }
        }
    }

    func startRecording() {
        if recordingStartFailure == .chooseWindow, let meetingId = fallbackMeetingID {
            beginRecording(meetingId: meetingId, nativeOnly: true)
            return
        }
        switch recordingDestination {
        case .meeting(let id, let title):
            beginRecording(meetingId: id, displayTitle: title)
        case .newMeeting(let title):
            beginRecording(title: title, displayTitle: title)
        }
    }

    func startRecording(fallbackIntentId: String?) {
        guard let fallbackIntentId else { return }
        beginRecording(legacyIntent: fallbackIntentId)
    }

    func checkNow() {
        guard !isSavingSession, !isRefreshingSchedule else {
            return
        }

        guard isSignedIn else {
            statusText = "Sign in to connect Tape Desktop"
            return
        }

        guard let serverURL = URL(string: serverURLText) else {
            statusText = "Enter a valid server URL"
            return
        }

        isRefreshingSchedule = true
        let requestRevision = credentialRevision
        let requestToken = bearerToken
        Task {
            defer {
                isRefreshingSchedule = false
                if isSignedIn, requestToken != bearerToken { checkNow() }
            }

            do {
                let client = LocalRecorderAPIClient(
                    serverURL: serverURL,
                    bearerToken: requestToken,
                    deviceId: deviceIdStore.deviceId,
                    appVersion: appVersion,
                    permissionReadiness: permissionReadinessReport
                )
                let monitoringStatus = try await client.fetchMonitoringStatus()
                guard requestRevision == credentialRevision else { return }
                account = monitoringStatus.account
                activationLogger.info("Device connected; permissions ready: \(self.canMonitor)")
                guard canMonitor else {
                    statusText = "Finish access setup"
                    scheduleNextMonitoringCheck(after: 5 * 60)
                    return
                }
                try? await sealRecoveredCaptures(client: client)
                Task { await uploadQueuedRecordings(client: client) }
                let now = Date()
                if nextScheduleMeeting?.meetingId != monitoringStatus.nextMeeting?.meetingId, startTargetRejected {
                    recordingStartFailure = nil
                }
                nextScheduleMeeting = monitoringStatus.nextMeeting
                pendingMeetings = LocalRecorderPendingMeetingQueue.merge(
                    existing: pendingMeetings,
                    incoming: monitoringStatus.missedMeetings,
                    at: now
                )
                pruneFallbackNotificationCounts()
                let notificationsDelivered = await deliverDueFallbackNotifications(
                    client: client,
                    now: now
                )
                persistPendingMeetings()
                if notificationsDelivered {
                    statusText = nextScheduleMeeting == nil
                        ? "No upcoming meetings"
                        : "Watching your calendar"
                } else {
                    statusText = "Could not deliver a meeting notification"
                }
                scheduleNextMonitoringCheck(
                    after: LocalRecorderMonitoringPollSchedule.nextDelay(
                        now: Date(),
                        nextMeeting: monitoringStatus.nextMeeting,
                        pendingMeetings: pendingMeetings
                    )
                )
            } catch {
                guard requestRevision == credentialRevision else { return }
                if !requireSignInIfExpired(error) {
                    statusText = "Could not connect. Retrying shortly."
                    scheduleNextMonitoringCheck(after: 5 * 60)
                }
            }
        }
    }

    @discardableResult
    private func requireSignInIfExpired(_ error: Error) -> Bool {
        guard localRecorderRequiresSignIn(error) else { return false }
        clearRecordingDisplayState()
        account = nil
        bearerToken = ""
        clearSavedCredentials()
        monitoringTimer?.invalidate()
        statusText = "Session expired. Sign in to reconnect."
        activationLogger.notice("Saved session expired; sign in required")
        return true
    }

    private func startMonitoring() {
        monitoringTimer?.invalidate()
        statusText = "Checking your calendar"
        checkNow()
    }

    private func scheduleNextMonitoringCheck(after delay: TimeInterval) {
        monitoringTimer?.invalidate()
        monitoringTimer = Timer.scheduledTimer(withTimeInterval: max(1, delay), repeats: false) { [weak self] _ in
            Task { @MainActor in
                self?.checkNow()
            }
        }
    }

    private func pruneFallbackNotificationCounts() {
        let activeIntentIds = Set(pendingMeetings.map(\.fallbackIntentId))
        fallbackNotificationCountsByIntentId =
            fallbackNotificationCountsByIntentId.filter {
                activeIntentIds.contains($0.key)
            }
        fallbackNotificationNextDatesByIntentId =
            fallbackNotificationNextDatesByIntentId.filter {
                activeIntentIds.contains($0.key)
            }
    }

    private func recordFallbackNotification(for meeting: MissedMeeting) -> Int {
        let count = (fallbackNotificationCountsByIntentId[meeting.fallbackIntentId] ?? 0) + 1
        fallbackNotificationCountsByIntentId[meeting.fallbackIntentId] = count
        return count
    }

    private func deliverDueFallbackNotifications(
        client: LocalRecorderAPIClient,
        now: Date
    ) async -> Bool {
        guard !isRecording, !isStartingRecording else { return true }
        let dueMeetings = pendingMeetings.filter { meeting in
            guard let nextDate = fallbackNotificationNextDatesByIntentId[
                meeting.fallbackIntentId
            ] else {
                return true
            }

            return nextDate <= now
        }
        var removedIntentIds = Set<String>()
        var allDelivered = true

        for meeting in dueMeetings {
            do {
                let authorization = try await client.authorizeNotification(
                    fallbackIntentId: meeting.fallbackIntentId
                )

                guard authorization.allowed else {
                    removedIntentIds.insert(meeting.fallbackIntentId)
                    continue
                }

                guard !isRecording, !isStartingRecording else { return true }
                try await notify(meeting: meeting)
                let delivery = try await client.markNotificationDelivered(
                    fallbackIntentId: meeting.fallbackIntentId
                )

                guard delivery.marked else {
                    throw URLError(.badServerResponse)
                }

                let notificationCount = recordFallbackNotification(for: meeting)
                if let delay = LocalRecorderNotificationBackoffSchedule.nextDelay(
                    afterNotificationCount: notificationCount,
                    now: Date(),
                    meeting: meeting
                ) {
                    fallbackNotificationNextDatesByIntentId[
                        meeting.fallbackIntentId
                    ] = Date().addingTimeInterval(delay)
                } else {
                    removedIntentIds.insert(meeting.fallbackIntentId)
                }
            } catch {
                allDelivered = false
                fallbackNotificationNextDatesByIntentId[
                    meeting.fallbackIntentId
                ] = Date().addingTimeInterval(
                    LocalRecorderMonitoringPollSchedule.activeMeetingInterval
                )
            }
        }

        if !removedIntentIds.isEmpty {
            pendingMeetings.removeAll {
                removedIntentIds.contains($0.fallbackIntentId)
            }
        }
        pruneFallbackNotificationCounts()

        return allDelivered
    }

    private func loadPersistedPendingMeetings() {
        guard
            let data = UserDefaults.standard.data(
                forKey: Self.pendingMeetingsDefaultsKey
            ),
            let meetings = try? JSONDecoder.localRecorder.decode(
                [MissedMeeting].self,
                from: data
            )
        else {
            return
        }

        pendingMeetings = LocalRecorderPendingMeetingQueue.merge(
            existing: [],
            incoming: meetings,
            at: Date()
        )
    }

    func persistPendingMeetings() {
        guard
            let data = try? JSONEncoder.localRecorder.encode(pendingMeetings)
        else {
            return
        }

        UserDefaults.standard.set(data, forKey: Self.pendingMeetingsDefaultsKey)
    }

    func startCapture(
        client: LocalRecorderAPIClient,
        fallbackIntentId: String,
        title: String,
        nativeOnly: Bool = false
    ) async {
        stopLevelTest()
        await levelTestTask?.value
        isAdvancedExpanded = false
        let intentID = fallbackIntentId
        let confirmedTitle = title
        let clientRecordingId = captureSessionID ?? UUID().uuidString
        var startedWithRecallSDK = false
        var captureStateUnknown = false
        if !nativeOnly {
            do {
                try await startRecallSDKCapture(client: client, clientRecordingId: clientRecordingId, fallbackIntentId: intentID)
                startedWithRecallSDK = true
            } catch RecallDesktopSDKRecordingError.captureStateUnknown {
                startedWithRecallSDK = true
                captureStateUnknown = true
            } catch {
                LocalRecorderTelemetry.capture(error, operation: .sdkStart)
                guard let target = activeTarget else { return }
                do {
                    try await finishFailedSDKAttempt(client: client, target: target, recordingID: clientRecordingId)
                    offerWindowFallback(for: target)
                } catch {
                    statusText = "Could not prepare local recording. Retry to recover this meeting."
                    return
                }
                return
            }
        }
        if startedWithRecallSDK {
            activeRecordingBackend = .recallDesktopSDK
        } else {
            do {
                try await startLocalCapture(fallbackIntentId: intentID)
                activeRecordingBackend = .localUpload
            } catch is CancellationError {
                // The person backed out of the window chooser: release the intent like
                // any failed start, but it is a choice, not an error to report or show.
                try? await client.failIntent(fallbackIntentId: intentID, errorMessage: "Window choice was cancelled")
                statusText = "Recording cancelled"
                return
            } catch {
                LocalRecorderTelemetry.capture(error, operation: .recordingStart)
                try? await client.failIntent(fallbackIntentId: intentID, errorMessage: error.localizedDescription)
                statusText = "Could not start recording: \(error.localizedDescription)"
                await refreshPermissions()
                return
            }
        }
        activeClient = client
        activeFallbackIntentId = intentID
        activeRecordingTitle = confirmedTitle
        pendingMeetings.removeAll { $0.fallbackIntentId == fallbackIntentId }
        fallbackNotificationCountsByIntentId.removeValue(forKey: fallbackIntentId)
        fallbackNotificationNextDatesByIntentId.removeValue(forKey: fallbackIntentId)
        persistPendingMeetings()
        isRecording = true
        if !captureStateUnknown && !recallSDKController.activeCaptureEnded { beginAudioWatch() }
        statusText = captureStateUnknown ? "Capture state is unconfirmed. Use Stop before recording again." : "Recording \(confirmedTitle)"
        if startedWithRecallSDK && !captureStateUnknown && !recallSDKController.activeRawMedia {
            statusText = "Recording with local capture. Background shared content capture is unavailable for this call."
        }
        if activeRecordingBackend == .recallDesktopSDK && !captureStateUnknown {
            if recallSDKController.activeCaptureEnded {
                captureNaturallyEnded = true
                presentEndPrompt(reason: .captureEnded)
            } else {
                startRecallSDKLevelMetering()
            }
        }
    }

    /// The Recall Desktop SDK records in a separate process and reports no
    /// audio levels, so run a meter-only capture alongside it to keep the
    /// level bars, waveform, and silence detection alive.
    func startRecallSDKLevelMetering() {
        endPromptPolicy = RecorderEndPromptPolicy(scheduledEnd: activeTarget?.endsAt)
        audioLevels = Array(repeating: 0, count: Self.audioLevelSampleCount)

        // The session takes ~1s to spin up (SCStream). A stop or a second
        // start can land during that window, so tag this attempt with a
        // generation token and stop any prior session; if the token is stale
        // (or recording has since ended) once startup finishes, tear the new
        // session down instead of leaking a live mic tap / SCStream.
        recallSDKMeterGeneration += 1
        let generation = recallSDKMeterGeneration
        recordingAudioGeneration += 1
        let audioGeneration = recordingAudioGeneration
        let captureID = captureSessionID
        let previousSession = recallSDKMeterSession
        recallSDKMeterSession = nil

        Task {
            if let previousSession {
                await previousSession.stop()
            }

            let session = AudioLevelTestSession(
                microphoneDeviceUID: selectedMicrophoneUID,
                usesVoiceProcessing: false,
                onAudioLevel: { [weak self] source, level in
                    let observedAt = Date()
                    Task { @MainActor in
                        guard self?.captureSessionID == captureID, self?.recordingAudioGeneration == audioGeneration else { return }
                        self?.observeAudioLevel(source: source, level: level, at: observedAt)
                    }
                }
            )

            do {
                try await session.start()
            } catch {
                LocalRecorderTelemetry.capture(error, operation: .audioMeterStart)
                // Metering is best-effort; the SDK keeps recording without it.
                return
            }

            guard
                generation == recallSDKMeterGeneration,
                isRecording,
                !isFinishingRecording,
                activeRecordingBackend == .recallDesktopSDK
            else {
                await session.stop()
                return
            }

            recallSDKMeterSession = session
        }
    }

    func stopRecallSDKLevelMetering() async {
        // Invalidate any metering start still spinning up so it tears itself
        // down when it finishes instead of resurrecting a stopped session.
        recallSDKMeterGeneration += 1
        recordingAudioGeneration += 1

        guard let session = recallSDKMeterSession else {
            return
        }

        recallSDKMeterSession = nil
        await session.stop()
    }

    private func startRecallSDKCapture(
        client: LocalRecorderAPIClient,
        clientRecordingId: String,
        fallbackIntentId: String
    ) async throws {
        statusText = "Connecting recorder"
        let upload = try await client.createRecallSDKUpload(fallbackIntentId: fallbackIntentId, clientRecordingId: clientRecordingId)
        if let target = activeTarget {
            recoveryState.sdkDrains.append(.init(recordingID: clientRecordingId, target: target, captureStarted: false))
            try persistCaptureRecovery()
        }
        // Persist capture evidence however start ends, so a later process can tell a
        // drain that will upload from one that never captured anything.
        defer {
            if recallSDKController.didCaptureStart(clientRecordingId),
               let index = recoveryState.sdkDrains.firstIndex(where: { $0.recordingID == clientRecordingId }) {
                recoveryState.sdkDrains[index].captureStarted = true
                try? persistCaptureRecovery()
            }
        }
        statusText = "Finding meeting window"
        try await recallSDKController.start(upload: upload, clientRecordingId: clientRecordingId, expectedMeetingURL: activeTarget?.meetingUrl)
    }

    func startLocalCapture(fallbackIntentId: String) async throws {
        endPromptPolicy = RecorderEndPromptPolicy(scheduledEnd: activeTarget?.endsAt)
        audioLevels = Array(repeating: 0, count: Self.audioLevelSampleCount)
        recordingAudioGeneration += 1
        let audioGeneration = recordingAudioGeneration
        let captureID = captureSessionID
        try await captureController.start(
            fallbackIntentId: fallbackIntentId,
            appVersion: appVersion,
            microphoneDeviceUID: selectedMicrophoneUID,
            chooseWindow: { try await self.chooseMeetingWindow() },
            onScreenshotStatus: { [weak self] warning in
                Task { @MainActor in
                    guard self?.captureSessionID == captureID else { return }
                    if let warning { self?.statusText = warning }
                    else if self?.statusText.hasPrefix("Screenshots paused.") == true {
                        self?.statusText = "Recording \(self?.activeRecordingTitle ?? "meeting")"
                    }
                }
            },
            onAudioLevel: { [weak self] source, level in
                    let observedAt = Date()
                Task { @MainActor in
                    guard self?.captureSessionID == captureID, self?.recordingAudioGeneration == audioGeneration else { return }
                    self?.observeAudioLevel(source: source, level: level, at: observedAt)
                }
            }
        )
    }

    private func recoverFromUnexpectedRecallSDKStop() async {
        guard isRecording, !isFinishingRecording, activeRecordingBackend == .recallDesktopSDK,
              let client = activeClient, let target = activeTarget, let recordingID = captureSessionID else { return }
        isFinishingRecording = true
        _ = try? await recallSDKController.stop()
        await stopRecallSDKLevelMetering()
        endAudioWatch()
        // The SDK process is gone. Its token may already be terminal, so a
        // replacement capture always receives its own attempt on this meeting.
        startSDKDrain(client: client, target: target, recordingID: recordingID)
        isRecording = false
        captureSessionID = nil
        activeClient = nil
        activeFallbackIntentId = nil
        activeRecordingBackend = nil
        activeTarget = nil
        activeRecordingTitle = nil
        endPrompt = nil
        resetAudioLevels()
        isFinishingRecording = false
        offerWindowFallback(for: target)
    }

    private func offerWindowFallback(for target: RecordingTarget) {
        pendingDestination = .meeting(id: target.meetingId, title: target.meetingTitle)
        fallbackMeetingID = target.meetingId
        recordingStartFailure = .chooseWindow
        statusText = RecorderStartFailure.chooseWindow.message
    }

    private func observeAudioLevel(source: LocalRecorderAudioSource, level: Float, at observedAt: Date = Date()) {
        guard Date().timeIntervalSince(observedAt) <= 2 else { return }
        guard isRecording || isTestingLevels else {
            return
        }

        let scaled = max(0, min(1, level * 16))
        switch source {
        case .microphone:
            meterLevels.microphoneLevelAt = observedAt
            meterLevels.microphone = scaled
        case .computerAudio:
            meterLevels.systemAudioLevelAt = observedAt
            meterLevels.systemAudio = scaled
        }

        guard isRecording else {
            return
        }

        let levels = meterLevels.recentAudioLevels(at: Date())
        audioLevels.append(max(levels.microphone, levels.systemAudio))
        if audioLevels.count > Self.audioLevelSampleCount {
            audioLevels.removeFirst(audioLevels.count - Self.audioLevelSampleCount)
        }

        if endPromptPolicy.observe(source: source, level: level, at: observedAt) {
            showSilencePrompt()
        }
    }

    func toggleLevelTest() {
        if isTestingLevels {
            stopLevelTest()
        } else {
            startLevelTest()
        }
    }

    func refreshMicrophones() {
        availableMicrophones = AudioInputDeviceList.inputDevices()
    }

    func selectMicrophone(uid: String?) {
        guard uid != selectedMicrophoneUID else {
            return
        }

        selectedMicrophoneUID = uid
        UserDefaults.standard.set(uid ?? "", forKey: Self.microphoneDefaultsKey)

        if isTestingLevels {
            stopLevelTest()
            startLevelTest()
        }
    }

    private func loadMicrophoneSelection() {
        refreshMicrophones()

        guard let stored = UserDefaults.standard.string(forKey: Self.microphoneDefaultsKey) else {
            // First run: prefer the built-in microphone. The system default can
            // be a virtual device (remote desktop, loopback) that captures
            // nothing in a real meeting.
            if availableMicrophones.contains(where: { $0.uid == Self.builtInMicrophoneUID }) {
                selectedMicrophoneUID = Self.builtInMicrophoneUID
                UserDefaults.standard.set(Self.builtInMicrophoneUID, forKey: Self.microphoneDefaultsKey)
            }
            return
        }

        selectedMicrophoneUID = stored.isEmpty ? nil : stored
    }

    private func startLevelTest() {
        guard !isStartingRecording, !isRecording, !isFinishingRecording, !isTestingLevels else {
            return
        }

        guard hasAudioCapturePermissions else {
            statusText = "Grant permissions to test audio"
            return
        }

        let previousTask = levelTestTask
        let generation = levelTestGeneration
        let deviceUID = selectedMicrophoneUID
        isTestingLevels = true
        statusText = "Starting audio check"
        levelTestTask = Task { [self] in
            await previousTask?.value
            guard !Task.isCancelled else { return }
            do {
                let session = AudioLevelTestSession(
                    microphoneDeviceUID: deviceUID,
                    onAudioLevel: { [weak self] source, level in
                        Task { @MainActor in
                            guard self?.levelTestGeneration == generation else { return }
                            self?.observeAudioLevel(source: source, level: level)
                        }
                    }
                )
                try await session.start()
                guard !Task.isCancelled else {
                    await session.stop()
                    return
                }
                levelTestSession = session
                statusText = "Testing audio levels"
                levelTestTimeoutTask = Task { @MainActor [weak self] in
                    try? await Task.sleep(for: .seconds(30))
                    guard !Task.isCancelled else {
                        return
                    }

                    self?.stopLevelTest()
                }
            } catch {
                guard !Task.isCancelled else { return }
                isTestingLevels = false
                meterLevels.microphone = 0
                meterLevels.systemAudio = 0
                LocalRecorderTelemetry.capture(error, operation: .audioTestStart)
                statusText = "Could not test audio: \(error.localizedDescription)"
                await refreshPermissions()
            }
        }
    }

    private func stopLevelTest() {
        levelTestGeneration += 1
        levelTestTimeoutTask?.cancel()
        levelTestTimeoutTask = nil
        let previousTask = levelTestTask
        let session = levelTestSession
        guard isTestingLevels || session != nil else { return }
        previousTask?.cancel()
        levelTestSession = nil
        isTestingLevels = false
        meterLevels.microphone = 0
        meterLevels.systemAudio = 0
        if canMonitor, !isRecording, !isStartingRecording {
            statusText = "Watching your calendar"
        }
        levelTestTask = Task {
            await previousTask?.value
            await session?.stop()
        }
    }

    private func showSilencePrompt() {
        presentEndPrompt(reason: .silence)
    }

    private func notify(meeting: MissedMeeting) async throws {
        let content = UNMutableNotificationContent()
        content.title = "Bot did not join"
        content.body = "Start local recording for \(meeting.title)?"
        content.sound = .default
        content.categoryIdentifier = RecorderNotificationAction.missingBotCategory
        content.userInfo = ["fallbackIntentId": meeting.fallbackIntentId]
        let request = UNNotificationRequest(
            identifier: meeting.fallbackIntentId,
            content: content,
            trigger: nil
        )

        try await notificationCenter.add(request)
    }

    func stopRecording() {
        guard isRecording, !isFinishingRecording else { return }
        isFinishingRecording = true
        endPrompt = nil
        Task { await finishCapture() }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let action = response.actionIdentifier
        let info = response.notification.request.content.userInfo
        let intentID = info["fallbackIntentId"] as? String
        let sessionID = info["captureSessionID"] as? String
        let promptID = info["promptID"] as? String
        Task { @MainActor in
            if action == RecorderNotificationAction.start, let intentID {
                self.startRecording(fallbackIntentId: intentID)
            } else if action == RecorderNotificationAction.stop || action == RecorderNotificationAction.keep {
                self.respondToEndPrompt(sessionID: sessionID, promptID: promptID, stop: action == RecorderNotificationAction.stop)
            }
        }
        completionHandler()
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .sound])
    }

    func claimFailureStatus(reason: String?) -> String {
        switch reason {
        case "already_recording":
            return "Another user is already recording"
        case "no_longer_eligible":
            return "Bot recording is available"
        case "expired_or_missing":
            return "Recording window expired"
        default:
            return "Could not start recording"
        }
    }

    func checkForUpdates() {
        LocalRecorderUpdater.shared.checkForUpdates()
    }

    func signOut() {
        guard canCloseApp() else {
            return
        }

        clearRecordingDisplayState()
        stopLevelTest()
        monitoringTimer?.invalidate()
        monitoringTimer = nil
        permissionRefreshTask?.cancel()
        permissionRefreshTask = nil
        activeClient = nil
        activeRecordingTitle = nil
        resetAudioLevels()
        isFinishingRecording = false
        isRefreshingSchedule = false
        nextScheduleMeeting = nil
        pendingMeetings = []
        fallbackNotificationCountsByIntentId = [:]
        fallbackNotificationNextDatesByIntentId = [:]
        UserDefaults.standard.removeObject(forKey: Self.pendingMeetingsDefaultsKey)
        account = nil
        bearerToken = ""
        clearSavedCredentials()
        statusText = "Signed out"
    }

    func resetAudioLevels() {
        audioLevels = Array(repeating: 0, count: Self.audioLevelSampleCount)
        meterLevels.microphone = 0
        meterLevels.systemAudio = 0
    }

    func restartApp() {
        // Pending uploads are persisted and resume after relaunch, so Restart may
        // proceed like Quit. Otherwise a stuck upload blocks installing a fixed update.
        guard !isRestarting, canCloseApp(allowPendingUploads: true) else {
            return
        }
        isRestarting = true
        Task {
            defer { isRestarting = false }
            do {
                try await RecorderSystemActions.launchReplacement(at: Bundle.main.bundleURL)
                stopLevelTest()
                NSApp.terminate(nil)
            } catch {
                statusText = "Could not restart. Quit and reopen Tape Desktop."
            }
        }
    }

    func repairPermission(_ permission: RecorderSystemActions.RepairPermission) {
        guard !isRequestingPermissions, !isRestarting, canCloseApp(),
              let bundleIdentifier = Bundle.main.bundleIdentifier else { return }
        let alert = NSAlert()
        alert.messageText = "Repair \(permission.title) access?"
        alert.informativeText = permission.resetService == nil
            ? "This refreshes the app registration and restarts Tape Desktop. Enable notifications for this copy in System Settings. Your existing notification choice is preserved."
            : "This resets the selected permission and restarts Tape Desktop to request access again. macOS may keep the old entry visible in Settings. If it still appears enabled but access is blocked, remove that entry where available and add the app shown by Show this app in Finder."
        alert.addButton(withTitle: "Repair access")
        alert.addButton(withTitle: "Cancel")
        guard alert.runModal() == .alertFirstButtonReturn else { return }

        isRequestingPermissions = true
        Task {
            defer { isRequestingPermissions = false }
            await repairPermissionAndRelaunch(permission, bundleIdentifier: bundleIdentifier)
        }
    }

    private func repairPermissionAndRelaunch(_ permission: RecorderSystemActions.RepairPermission, bundleIdentifier: String) async {
        do {
            try await RecorderSystemActions.repairPermission(permission, bundleIdentifier: bundleIdentifier, applicationURL: Bundle.main.bundleURL)
        } catch {
            statusText = permission.resetService == nil
                ? "Repair failed. Open Notifications settings and enable Tape Desktop."
                : "Reset failed. Remove the old \(permission.title) entry, then add this app."
            switch permission {
            case .microphone: openMicrophoneSettings()
            case .notifications: openNotificationSettings()
            case .accessibility: openAccessibilitySettings()
            case .screenCapture: openScreenCaptureSettings()
            }
            return
        }

        // Request from a new process so an earlier prompt or trust decision
        // in this process cannot be reused after authorization is reset.
        switch permission {
        case .microphone: permissionChecklist.microphone = .unknown
        case .notifications: break
        case .accessibility: permissionChecklist.accessibility = .unknown
        case .screenCapture: permissionChecklist.screenCapture = .unknown
        }
        isRestarting = true
        defer { isRestarting = false }
        do {
            try await RecorderSystemActions.launchReplacement(
                at: Bundle.main.bundleURL,
                arguments: [permission.launchArgument]
            )
            stopLevelTest()
            NSApp.terminate(nil)
        } catch {
            statusText = permission.resetService == nil
                ? "Restart failed. Quit and reopen Tape Desktop, then enable notifications in Settings."
                : "Access reset, but restart failed. Quit and reopen Tape Desktop, then allow \(permission.title)."
        }
    }

    private func resumePermissionRepair(arguments: [String]) async {
        guard let permission = RecorderSystemActions.RepairPermission.allCases.first(where: {
            arguments.contains($0.launchArgument)
        }) else { return }
        switch permission {
        case .microphone:
            permissionChecklist.microphone = await requestMicrophonePermission()
            if permissionChecklist.microphone != .granted { openMicrophoneSettings() }
        case .notifications:
            permissionChecklist.notifications = await requestNotificationPermission()
            if permissionChecklist.notifications != .granted { openNotificationSettings() }
        case .accessibility:
            permissionChecklist.accessibility = requestAccessibilityPermission()
        case .screenCapture:
            permissionChecklist.screenCapture = await requestScreenCapturePermission()
            if permissionChecklist.screenCapture != .granted { openScreenCaptureSettings() }
        }
    }

    func showAppInFinder() {
        NSWorkspace.shared.activateFileViewerSelecting([Bundle.main.bundleURL])
    }

    func exitApp() {
        // The delegate also catches Cmd Q and system termination requests.
        NSApp.terminate(nil)
    }

    func canCloseApp(allowPendingUploads: Bool = false) -> Bool {
        // Nothing records until a window is chosen, so a start waiting on the chooser
        // is cancelled rather than allowed to block Quit or Restart. Its binding fails
        // its intent; a quit before that finishes is sealed on the next launch.
        if isChoosingWindow { cancelWindowChoice() }
        let cancelledTargetID = isCancellingStart ? activeTarget?.fallbackIntentId : nil
        let captureBusy = isRecording || isFinishingRecording || (isStartingRecording && !isCancellingStart)
        let pending = pendingUploadCount > 0 || recoveryState.targets.contains { $0.fallbackIntentId != cancelledTargetID }
            || recoveryState.pendingStart != nil || recoveryState.pendingLegacyIntent != nil
        guard captureBusy || pending else { return true }
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = captureBusy ? "Recording is active" : "Recordings are still saving"
        if captureBusy {
            alert.informativeText = "Stop recording before closing the recorder."
            alert.addButton(withTitle: "OK")
            alert.runModal()
            return false
        }
        alert.informativeText = "Keep Tape open while recordings finish uploading. Saved local files will remain on this Mac. If you quit now, reopen Tape to confirm the remaining uploads."
        alert.addButton(withTitle: "Keep open")
        if allowPendingUploads { alert.addButton(withTitle: "Quit anyway") }
        return alert.runModal() == .alertSecondButtonReturn && allowPendingUploads
    }

    private func refreshPermissions() async {
        permissionChecklist = PermissionChecklist(
            microphone: currentMicrophonePermission(),
            screenCapture: currentScreenCapturePermission(),
            accessibility: currentAccessibilityPermission(),
            notifications: await currentNotificationPermission(),
            startAtLogin: currentStartAtLoginPermission()
        )
    }

    private func refreshPermissionsAndStartIfReady() async {
        guard !isRestoringSession else { return }
        await refreshPermissions()
        if isSignedIn {
            startMonitoring()
        }
    }

    private func requestMicrophonePermission() async -> PermissionGrant {
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized:
            return .granted
        case .denied, .restricted:
            return .denied
        case .notDetermined:
            break
        @unknown default:
            return .denied
        }

        // AVFoundation may complete on a background queue. Its async API
        // resumes this main-actor method safely after the permission decision.
        let granted = await AVCaptureDevice.requestAccess(for: .audio)
        return granted ? .granted : .denied
    }

    private func requestNotificationPermission() async -> PermissionGrant {
        do {
            let granted = try await notificationCenter.requestAuthorization(options: [.alert, .sound])
            return granted ? .granted : .denied
        } catch {
            return .denied
        }
    }

    private func requestScreenCapturePermission() async -> PermissionGrant {
        if currentScreenCapturePermission() == .granted {
            return .granted
        }

        do {
            _ = try await SCShareableContent.excludingDesktopWindows(
                false,
                onScreenWindowsOnly: true
            )
        } catch {
            _ = CGRequestScreenCaptureAccess()
        }

        return currentScreenCapturePermission()
    }

    private func requestAccessibilityPermission() -> PermissionGrant {
        // Literal key avoids kAXTrustedCheckOptionPrompt, a global var that
        // Swift 6 strict concurrency rejects on the main actor.
        let options = ["AXTrustedCheckOptionPrompt": true] as CFDictionary

        if AXIsProcessTrustedWithOptions(options) {
            return .granted
        }

        openAccessibilitySettings()
        return .denied
    }

    private func openAccessibilitySettings() {
        openPrivacySettings(
            pane: "Privacy_Accessibility",
            until: { $0.accessibility == .granted }
        )
    }

    private func openMicrophoneSettings() {
        openPrivacySettings(
            pane: "Privacy_Microphone",
            until: { $0.microphone == .granted }
        )
    }

    private func openScreenCaptureSettings() {
        openPrivacySettings(
            pane: "Privacy_ScreenCapture",
            until: { $0.screenCapture == .granted }
        )
    }

    private func openPrivacySettings(
        pane: String,
        until isSatisfied: @escaping (PermissionChecklist) -> Bool
    ) {
        let value = "x-apple.systempreferences:com.apple.preference.security?\(pane)"
        guard let url = URL(string: value), NSWorkspace.shared.open(url) else {
            return
        }

        pollPermissionsUntil(isSatisfied)
    }

    private func openNotificationSettings() {
        let urls = [
            "x-apple.systempreferences:com.apple.Notifications-Settings.extension",
            "x-apple.systempreferences:com.apple.preference.notifications",
        ]

        for value in urls {
            guard let url = URL(string: value) else {
                continue
            }

            if NSWorkspace.shared.open(url) {
                pollPermissionsUntil { $0.notifications == .granted }
                return
            }
        }
    }

    private func openLoginItemsSettings() {
        guard let url = URL(
            string: "x-apple.systempreferences:com.apple.LoginItems-Settings.extension"
        ) else {
            return
        }

        NSWorkspace.shared.open(url)
    }

    private func pollPermissionsUntil(
        _ isSatisfied: @escaping (PermissionChecklist) -> Bool
    ) {
        permissionRefreshTask?.cancel()
        permissionRefreshTask = Task { @MainActor in
            for _ in 0..<30 {
                try? await Task.sleep(for: .seconds(1))
                guard !Task.isCancelled else {
                    return
                }

                await refreshPermissionsAndStartIfReady()
                if isSatisfied(permissionChecklist) {
                    return
                }
            }
        }
    }

    private func currentScreenCapturePermission() -> PermissionGrant {
        CGPreflightScreenCaptureAccess() ? .granted : .denied
    }

    private func currentAccessibilityPermission() -> PermissionGrant {
        AXIsProcessTrusted() ? .granted : .denied
    }

    private func currentMicrophonePermission() -> PermissionGrant {
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized:
            return .granted
        case .notDetermined:
            return .unknown
        case .denied, .restricted:
            return .denied
        @unknown default:
            return .denied
        }
    }

    private func currentNotificationPermission() async -> PermissionGrant {
        let settings = await notificationCenter.notificationSettings()

        switch settings.authorizationStatus {
        case .authorized, .provisional, .ephemeral:
            return .granted
        case .notDetermined:
            return .unknown
        case .denied:
            return .denied
        @unknown default:
            return .denied
        }
    }

    private func currentStartAtLoginPermission() -> PermissionGrant {
        switch SMAppService.mainApp.status {
        case .enabled:
            return .granted
        case .notRegistered:
            return .unknown
        case .requiresApproval, .notFound:
            return .denied
        @unknown default:
            return .denied
        }
    }

    private func uploadWithRetry(
        client: LocalRecorderAPIClient,
        payload: LocalRecordingUploadPayload
    ) async throws {
        var payload = payload
        var lastError: Error?

        for attempt in 1...3 {
            do {
                payload = try await uploadOnce(client: client, payload: payload)
                return
            } catch {
                lastError = error
                switch localRecorderUploadRetryDecision(
                    error: error,
                    attempt: attempt
                ) {
                case let .retry(afterSeconds):
                    try await Task.sleep(for: .seconds(afterSeconds))
                case .wait, .stop:
                    throw error
                }
            }
        }

        throw lastError ?? LocalRecorderAPIError.invalidResponse
    }

    private func uploadOnce(
        client: LocalRecorderAPIClient,
        payload: LocalRecordingUploadPayload
    ) async throws -> LocalRecordingUploadPayload {
        var payload = payload

        if payload.uploadAssets != nil {
            do {
                _ = try await client.completeRecordingUpload(payload: payload)
                return payload
            } catch let LocalRecorderAPIError.httpStatus(statusCode, _, _)
                where statusCode == 409 {
                payload.uploadAssets = nil
                try uploadQueue.save(payload)
            }
        }

        payload.uploadAssets = try await client.uploadResumableRecordingAssets(payload: payload)
        try uploadQueue.save(payload)

        do {
            _ = try await client.completeRecordingUpload(payload: payload)
            return payload
        } catch let LocalRecorderAPIError.httpStatus(
            statusCode,
            message,
            retryAfterSeconds
        )
            where statusCode == 409 {
            payload.uploadAssets = nil
            try uploadQueue.save(payload)
            throw LocalRecorderAPIError.httpStatus(
                statusCode,
                message: message,
                retryAfterSeconds: retryAfterSeconds
            )
        }
    }

    private func handleUploadFailure(
        client: LocalRecorderAPIClient,
        payload: LocalRecordingUploadPayload,
        error: Error
    ) async {
        LocalRecorderTelemetry.capture(error, operation: .recordingUpload)
        if localRecorderRequiresSignIn(error) {
            uploadStatusText = "Upload needs sign in. Reconnect to continue."
            updateUploadReceipt(intentID: payload.fallbackIntentId, message: "Sign in again to upload. Files kept on this Mac.", failed: true)
            return
        }
        if case let .wait(retryAfterSeconds) = localRecorderUploadRetryDecision(
            error: error,
            attempt: 1
        ) {
            queuedUploadRetryAfter = Date().addingTimeInterval(
                TimeInterval(retryAfterSeconds)
            )
            uploadStatusText = "Upload paused. Retrying later."
            updateUploadReceipt(intentID: payload.fallbackIntentId, message: "Upload paused. Retrying later.")
            return
        }

        guard isPermanentLocalRecorderUploadError(error) else {
            uploadStatusText = "Could not upload recording. Files kept locally."
            updateUploadReceipt(intentID: payload.fallbackIntentId, message: "Could not upload. Files kept on this Mac.", failed: true)
            return
        }

        let message = localRecorderUploadErrorMessage(error)
        try? await client.failIntent(
            fallbackIntentId: payload.fallbackIntentId,
            errorMessage: message
        )
        try? uploadQueue.quarantine(
            clientRecordingId: payload.clientRecordingId
        )
        uploadStatusText = "Upload stopped: \(message). Files kept locally."
        updateUploadReceipt(intentID: payload.fallbackIntentId, message: "Upload failed: \(message). Use Show file to keep the recording.", terminal: true, failed: true, retryable: false, client: client)
    }
}

struct DeviceIdStore {
    private let defaultsKey = "meeting-note-local-recorder-device-id"

    var deviceId: String {
        if let existing = UserDefaults.standard.string(forKey: defaultsKey) {
            return existing
        }

        let value = UUID().uuidString
        UserDefaults.standard.set(value, forKey: defaultsKey)
        return value
    }
}
