import AppKit
import LocalRecorderCore
import OSLog
@preconcurrency import UserNotifications

private let meetingPickerLogger = Logger(
    subsystem: "tech.inevitable.meeting-note.local-recorder",
    category: "meeting-picker"
)

struct RecorderEndPrompt: Identifiable {
    enum Reason { case silence, meetingClosed, captureEnded }
    let id: String
    let sessionID: String
    let reason: Reason
    var detail: String {
        switch reason {
        case .silence: "No sound from your mic or Mac for a while. Finish this recording?"
        case .meetingClosed: "The meeting window closed. Finish this recording?"
        case .captureEnded: "The call app stopped sharing audio. Keep recording to continue with this Mac’s audio."
        }
    }
}

enum RecorderNotificationAction {
    static let missingBotCategory = "recorder.missing-bot"
    static let endCategory = "recorder.end"
    static let start = "recorder.start"
    static let stop = "recorder.stop"
    static let keep = "recorder.keep"
}

struct RecorderCaptureRecovery: Codable {
    var pendingStart: RecordingTargetRequest?
    var pendingLegacyIntent: String?
    var targets: [RecordingTarget] = []
    var sdkDrains: [SDKDrain] = []
    struct SDKDrain: Codable {
        var recordingID: String
        var target: RecordingTarget
        var needsFailure: Bool?
        /// `false` until the sidecar confirms capture; `nil` for drains saved before this existed.
        var captureStarted: Bool?
    }
}

/// Where the next recording will be saved.
enum RecordingDestination: Equatable {
    case meeting(id: String, title: String)
    case newMeeting(title: String?)
}

extension RecorderAppModel {
    /// The calendar meeting is only a sensible default while it is happening or about to start,
    /// so a recording made today never lands in tomorrow's meeting.
    var suggestedMeeting: LocalRecorderMonitoringMeeting? {
        guard let meeting = nextScheduleMeeting, !startTargetRejected, meeting.botStatus != "recording" else { return nil }
        let now = Date()
        return meeting.isOngoing(at: now) || meeting.startsAt.timeIntervalSince(now) <= 30 * 60 ? meeting : nil
    }

    var recordingDestination: RecordingDestination {
        // An unused choice goes stale; after half an hour fall back to the calendar default.
        let pending = pendingDestinationChosenAt.map { Date().timeIntervalSince($0) < 30 * 60 } == true ? pendingDestination : nil
        return pending ?? suggestedMeeting.map { .meeting(id: $0.meetingId, title: $0.title) } ?? .newMeeting(title: nil)
    }

    func clearRecordingDisplayState() {
        uploadReceipts = []
        uploadStatusText = nil
        meetingChoices = []
        meetingSearch = ""
        meetingSearchGeneration += 1
        isMeetingPickerPresented = false
        isLoadingMeetingChoices = false
        meetingPickerError = nil
        meetingPickerLoadFailed = false
        rejectedMeetingIDs = []
        lastRejectedMeetingID = nil
        recordingStartFailure = nil
    }

    var visibleUploadReceipts: [RecordingUploadReceipt] {
        uploadReceipts.filter { !$0.isTerminal || $0.needsAttention }
        + uploadReceipts.filter { $0.isTerminal && !$0.needsAttention }.suffix(1)
    }

    func updateUploadReceipt(intentID: String, target: RecordingTarget? = nil, message: String, serverURL: URL? = nil, terminal: Bool = false, failed: Bool = false, retryable: Bool = true, client: LocalRecorderAPIClient? = nil) {
        guard !bearerToken.isEmpty else { return }
        if let client, client.bearerToken != bearerToken || client.serverURL.absoluteString != serverURLText { return }
        if !uploadReceipts.contains(where: { $0.id == intentID }) {
            uploadReceipts.append(RecordingUploadReceipt(id: intentID, message: message))
        }
        guard let index = uploadReceipts.firstIndex(where: { $0.id == intentID }) else { return }
        uploadReceipts[index].update(target: target, message: message, serverURL: serverURL, terminal: terminal, failed: failed, retryable: retryable)
    }

    private var recoveryURL: URL {
        LocalRecorderFileLocations.uploadQueueDirectoryURL().deletingLastPathComponent().appendingPathComponent("capture-recovery.json")
    }

    func persistCaptureRecovery() throws {
        try FileManager.default.createDirectory(at: recoveryURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        try JSONEncoder().encode(recoveryState).write(to: recoveryURL, options: .atomic)
    }

    func configureRecordingWorkflow() {
        if let data = try? Data(contentsOf: recoveryURL),
           let saved = try? JSONDecoder().decode(RecorderCaptureRecovery.self, from: data) {
            recoveryState = saved
        }
        refreshPendingUploadCount()
        notificationCenter.setNotificationCategories([
            UNNotificationCategory(identifier: RecorderNotificationAction.missingBotCategory, actions: [
                UNNotificationAction(identifier: RecorderNotificationAction.start, title: "Start recording", options: [])
            ], intentIdentifiers: [], options: [.customDismissAction]),
            UNNotificationCategory(identifier: RecorderNotificationAction.endCategory, actions: [
                UNNotificationAction(identifier: RecorderNotificationAction.stop, title: "End recording", options: []),
                UNNotificationAction(identifier: RecorderNotificationAction.keep, title: "Keep recording", options: [])
            ], intentIdentifiers: [], options: [.customDismissAction])
        ])
        // No sidecar from a prior process is ours to ask; trust only what it persisted.
        for index in recoveryState.sdkDrains.indices
        where RecorderRecoveryPolicy.recoveredSDKDrainNeedsFailure(
            captureStarted: recoveryState.sdkDrains[index].captureStarted,
            needsFailure: recoveryState.sdkDrains[index].needsFailure
        ) {
            recoveryState.sdkDrains[index].needsFailure = true
        }
        try? persistCaptureRecovery()
        recallSDKController.onCaptureFailure = { [weak self] id in
            guard let self, self.captureSessionID == id, self.isRecording, !self.isFinishingRecording else { return }
            self.isFinishingRecording = true
            self.statusText = "Continuing with local audio"
            Task { await self.finishCapture(continueNatively: true) }
        }
        refreshPendingUploadCount()
        recallSDKController.onLifecycleEvent = { [weak self] id, event in
            guard let self, self.captureSessionID == id, self.isRecording, !self.isFinishingRecording else { return }
            if event == .recordingEnded {
                self.endAudioWatch()
                self.captureNaturallyEnded = true
                self.statusText = "Meeting capture ended"
                Task { await self.stopRecallSDKLevelMetering() }
                if self.endPrompt == nil { self.presentEndPrompt(reason: .captureEnded) }
            } else if self.endPromptPolicy.meetingClosed() {
                self.presentEndPrompt(reason: .meetingClosed)
            }
        }
    }

    func resumeRecordingRecovery() {
        guard isSignedIn, let client = makeClient() else { return }
        for drain in recoveryState.sdkDrains {
            startSDKDrain(client: client, target: drain.target, recordingID: drain.recordingID)
        }
        Task { try? await sealRecoveredCaptures(client: client) }
    }

    /// `displayTitle` is only what the starting screen shows until the server names the target.
    /// It is never sent, so an existing meeting keeps its own title.
    func beginRecording(meetingId: String? = nil, title: String? = nil, displayTitle: String? = nil, legacyIntent: String? = nil, nativeOnly: Bool = false) {
        guard !isStartingRecording, !isRecording, !isFinishingRecording, !isConfiguringMeetingCapture else { return }
        guard canMonitor, let client = makeClient() else { statusText = "Login and permissions are needed first"; return }
        // The picked destination's title comes first: a meeting chosen from an earlier
        // search may no longer be in `meetingChoices`, and the start must not read "New meeting".
        startingRecordingTitle = displayTitle ?? meetingId.flatMap { id in
            id == nextScheduleMeeting?.meetingId ? nextScheduleMeeting?.title : meetingChoices.first(where: { $0.meetingId == id })?.title
        } ?? title ?? "New meeting"
        isStartingRecording = true
        recordingStartFailure = nil
        isAdvancedExpanded = false
        isMeetingPickerPresented = false
        statusText = "Starting recording"
        Task {
            defer { isStartingRecording = false; isCancellingStart = false }
            do {
                // A prior process may have stopped before sealing. Preserve that
                // binding until the server acknowledges its final destination.
                try await sealRecoveredCaptures(client: client)
                let target: RecordingTarget
                if let legacy = recoveryState.pendingLegacyIntent ?? legacyIntent {
                    recoveryState.pendingLegacyIntent = legacy
                    try persistCaptureRecovery()
                    let claim = try await client.claimIntent(fallbackIntentId: legacy, explicit: true)
                    guard claim.claimed, let id = claim.meetingId else {
                        recoveryState.pendingLegacyIntent = nil
                        try persistCaptureRecovery()
                        RecorderAnalytics.track(.failed, serverURL: client.serverURL)
                        statusText = claimFailureStatus(reason: claim.reason)
                        return
                    }
                    target = RecordingTarget(fallbackIntentId: legacy, meetingId: id, meetingTitle: claim.meetingTitle ?? "Untitled meeting", startsAt: claim.startsAt, endsAt: claim.endsAt)
                } else {
                    let request = recoveryState.pendingStart ?? RecordingTargetRequest(clientRequestId: UUID().uuidString, meetingId: meetingId, title: title)
                    recoveryState.pendingStart = request
                    try persistCaptureRecovery()
                    target = try await client.setRecordingTarget(request)
                }
                recoveryState.targets.append(target)
                recoveryState.pendingStart = nil
                recoveryState.pendingLegacyIntent = nil
                try persistCaptureRecovery()
                activeTarget = target
                pendingDestination = nil
                startingRecordingTitle = target.meetingTitle
                captureSessionID = UUID().uuidString
                captureNaturallyEnded = false
                endPrompt = nil
                endPromptPolicy = RecorderEndPromptPolicy(scheduledEnd: target.endsAt)
                await startCapture(client: client, fallbackIntentId: target.fallbackIntentId, title: target.meetingTitle, nativeOnly: nativeOnly)
                if !isRecording {
                    activeTarget = nil
                    captureSessionID = nil
                    // A known failed binding can be sealed, then the next click
                    // receives a new request ID. Unknown network outcomes retain it.
                    try await sealRecoveredCaptures(client: client)
                    activeTarget = nil
                    captureSessionID = nil
                }
            } catch {
                if !isRecording { activeTarget = nil; captureSessionID = nil }
                if localRecorderTargetWasRejected(error) {
                    pendingDestination = nil
                    recoveryState.pendingStart = nil
                    try? persistCaptureRecovery()
                }
                // A cancelled start whose cleanup could not reach the server stays in
                // recovery and is sealed later; the person chose this, so no failure card.
                if isCancellingStart {
                    statusText = "Recording cancelled"
                    refreshPendingUploadCount()
                    return
                }
                RecorderAnalytics.track(.failed, serverURL: client.serverURL)
                let failure = RecorderStartFailure(error: error)
                recordingStartFailure = failure
                statusText = failure.message
            }
            refreshPendingUploadCount()
        }
    }

    func sealRecoveredCaptures(client: LocalRecorderAPIClient) async throws {
        for target in recoveryState.targets {
            guard RecorderRecoveryPolicy.shouldRecover(intentID: target.fallbackIntentId, activeTargetID: activeTarget?.fallbackIntentId, isStarting: isStartingRecording, isRecording: isRecording) else { continue }
            let status = try await client.recordingTargetStatus(fallbackIntentId: target.fallbackIntentId)
            if !status.isTerminal {
                _ = try await client.finishRecordingTarget(fallbackIntentId: target.fallbackIntentId)
            }
            recoveryState.targets.removeAll { $0.fallbackIntentId == target.fallbackIntentId }
            try persistCaptureRecovery()
        }
    }

    func finishFailedSDKAttempt(client: LocalRecorderAPIClient, target: RecordingTarget, recordingID: String) async throws {
        // SDK startup has either stopped or exited before this function runs.
        // If there was capture, preserve its webhook; never suppress that segment.
        if !recallSDKController.didCaptureStart(recordingID) {
            let status = try await client.recordingTargetStatus(fallbackIntentId: target.fallbackIntentId)
            if !status.isTerminal {
                try await client.failIntent(fallbackIntentId: target.fallbackIntentId, errorMessage: "Desktop SDK could not start capture")
            }
        }
        if recoveryState.sdkDrains.contains(where: { $0.recordingID == recordingID }) {
            startSDKDrain(client: client, target: target, recordingID: recordingID)
        }
        activeTarget = nil
        try await sealRecoveredCaptures(client: client)
    }

    func loadMeetingChoices(reset: Bool = true) {
        guard let client = makeClient() else { return }
        if !reset && isLoadingMeetingChoices { return }
        meetingSearchGeneration += 1
        let generation = meetingSearchGeneration
        let query = meetingSearch
        let offset = reset ? 0 : meetingChoices.count
        if reset { meetingChoices = []; meetingChoicesHaveMore = false }
        isLoadingMeetingChoices = true
        meetingPickerLoadFailed = false
        meetingPickerError = nil
        Task {
            do {
                let response = try await client.fetchRecordingMeetings(query: query, offset: offset)
                guard generation == meetingSearchGeneration else { return }
                meetingChoices.append(contentsOf: response.meetings)
                meetingChoicesHaveMore = response.hasMore
            } catch {
                // Decoding errors name the failing field, which a generic message hides.
                meetingPickerLogger.error("Meeting list failed: \(String(describing: error), privacy: .public)")
                guard generation == meetingSearchGeneration else { return }
                meetingPickerError = "Couldn't load meetings"
                meetingPickerLoadFailed = true
            }
            if generation == meetingSearchGeneration { isLoadingMeetingChoices = false }
        }
    }

    func selectRecordingMeeting(meetingId: String?, title: String? = nil) {
        guard isRecording, !isFinishingRecording, !isSwitchingMeeting,
              let client = activeClient, let target = activeTarget, let sessionID = captureSessionID else { return }
        isSwitchingMeeting = true
        meetingPickerLoadFailed = false
        meetingPickerError = nil
        lastRejectedMeetingID = nil
        Task {
            defer { if captureSessionID == sessionID { isSwitchingMeeting = false } }
            do {
                let updated = try await client.setRecordingTarget(RecordingTargetRequest(fallbackIntentId: target.fallbackIntentId, meetingId: meetingId, title: title))
                guard captureSessionID == sessionID, isRecording else { return }
                destinationUnconfirmed = false
                activeTarget = updated
                activeRecordingTitle = updated.meetingTitle
                recoveryState.targets.removeAll { $0.fallbackIntentId == updated.fallbackIntentId }
                recoveryState.targets.append(updated)
                try persistCaptureRecovery()
                endPromptPolicy = RecorderEndPromptPolicy(scheduledEnd: updated.endsAt)
                endPrompt = nil
                statusText = "Recording \(updated.meetingTitle)"
                isMeetingPickerPresented = false
                NSAccessibility.post(element: NSApp as Any, notification: .announcementRequested, userInfo: [
                    .announcement: "Recording will be added to \(updated.meetingTitle)",
                    .priority: NSAccessibilityPriorityLevel.medium.rawValue,
                ])
            } catch {
                guard captureSessionID == sessionID, !isFinishingRecording else { return }
                // The response may have been lost after a committed move. Keep
                // the selector open and do not claim a destination was confirmed.
                if localRecorderTargetWasRejected(error) {
                    if let meetingId { rejectedMeetingIDs.insert(meetingId); lastRejectedMeetingID = meetingId }
                    meetingPickerError = "Can't take this recording · Choose another"
                } else {
                    destinationUnconfirmed = true
                    meetingPickerError = "Couldn't confirm the meeting. Choose it again. Recording continues."
                }
            }
        }
    }

    func presentEndPrompt(reason: RecorderEndPrompt.Reason) {
        guard isRecording, !isFinishingRecording, endPrompt == nil, let sessionID = captureSessionID else { return }
        let prompt = RecorderEndPrompt(id: UUID().uuidString, sessionID: sessionID, reason: reason)
        endPrompt = prompt
        let content = UNMutableNotificationContent()
        content.title = "Meeting ended?"
        content.body = prompt.detail
        content.categoryIdentifier = RecorderNotificationAction.endCategory
        content.userInfo = ["captureSessionID": sessionID, "promptID": prompt.id]
        Task { try? await notificationCenter.add(UNNotificationRequest(identifier: prompt.id, content: content, trigger: nil)) }
    }

    func respondToEndPrompt(sessionID: String?, promptID: String?, stop: Bool) {
        guard let prompt = endPrompt, prompt.sessionID == sessionID, prompt.id == promptID,
              captureSessionID == sessionID, isRecording, !isFinishingRecording else { return }
        notificationCenter.removeDeliveredNotifications(withIdentifiers: [prompt.id])
        endPrompt = nil
        if stop { stopRecording(); return }
        endPromptPolicy.snooze()
        if captureNaturallyEnded {
            isFinishingRecording = true
            Task { await finishCapture(continueNatively: true) }
        }
    }

    func finishCapture(continueNatively: Bool = false) async {
        guard let client = activeClient, let target = activeTarget, let sessionID = captureSessionID else {
            isFinishingRecording = false
            return
        }
        endAudioWatch()
        let backend = activeRecordingBackend
        var sdkRecordingID: String?
        var sdkHadCapture = true
        var stoppedLocally = false
        if !continueNatively { statusText = "Stopping capture" }
        do {
            await stopRecallSDKLevelMetering()
            switch backend {
            case .recallDesktopSDK:
                let result = try await recallSDKController.stop()
                sdkRecordingID = result.clientRecordingId
                sdkHadCapture = result.didCaptureStart
            case .localUpload, nil:
                let payload: LocalRecordingUploadPayload
                if let retainedStoppedPayload { payload = retainedStoppedPayload }
                else {
                    if !continueNatively { statusText = "Saving audio to this Mac" }
                    let result = try await captureController.stop(gaps: audioGaps)
                    payload = result.payload
                    retainedStoppedPayload = payload
                }
                stoppedLocally = true
                // Save media and queue metadata before any network operation.
                try uploadQueue.save(payload)
                retainedStoppedPayload = nil
            }
        } catch {
            isFinishingRecording = false
            RecorderAnalytics.track(.failed, serverURL: client.serverURL)
            if stoppedLocally { captureNaturallyEnded = true }
            statusText = stoppedLocally ? "Capture stopped, but its upload queue could not be saved. Keep Tape open." : "Capture has not confirmed it stopped. Try Stop again."
            return
        }
        guard captureSessionID == sessionID else { return }
        updateUploadReceipt(intentID: target.fallbackIntentId, message: "Recording stopped. Confirming meeting…")
        isRecording = false
        captureSessionID = nil
        activeClient = nil
        activeFallbackIntentId = nil
        activeRecordingBackend = nil
        activeTarget = nil
        activeRecordingTitle = nil
        captureNaturallyEnded = false
        isSwitchingMeeting = false
        destinationUnconfirmed = false
        isMeetingPickerPresented = false
        endPrompt = nil
        resetAudioLevels()
        isFinishingRecording = false
        statusText = "Capture stopped"
        if let sdkRecordingID {
            RecorderAnalytics.track(sdkHadCapture ? .uploadStarted : .failed, serverURL: client.serverURL)
            if !sdkHadCapture {
                if let index = recoveryState.sdkDrains.firstIndex(where: { $0.recordingID == sdkRecordingID }) {
                    recoveryState.sdkDrains[index].needsFailure = true
                    try? persistCaptureRecovery()
                }
            }
            startSDKDrain(client: client, target: target, recordingID: sdkRecordingID)
        }
        refreshPendingUploadCount()

        var finalTarget = target
        do {
            finalTarget = try await client.finishRecordingTarget(fallbackIntentId: target.fallbackIntentId)
            updateUploadReceipt(intentID: target.fallbackIntentId, target: finalTarget, message: "Recording stopped. Uploading…", serverURL: client.serverURL, client: client)
            recoveryState.targets.removeAll { $0.fallbackIntentId == target.fallbackIntentId }
            try persistCaptureRecovery()
        } catch {
            uploadStatusText = "Capture stopped. Waiting to confirm its destination."
            updateUploadReceipt(intentID: target.fallbackIntentId, message: "Recording stopped. Waiting to confirm its meeting.", client: client)
        }
        if stoppedLocally { Task { await uploadQueuedRecordings(client: client) } }
        if continueNatively, !isRecording, !isStartingRecording {
            beginRecording(meetingId: finalTarget.meetingId, nativeOnly: true)
        }
    }

    func refreshPendingUploadCount() {
        pendingUploadCount = (try? uploadQueue.load().count) ?? 0
        pendingUploadCount += sdkDrainTasks.count
    }

    func startSDKDrain(client: LocalRecorderAPIClient, target: RecordingTarget, recordingID: String) {
        guard sdkDrainTasks[recordingID] == nil else { return }
        sdkDrainTasks[recordingID] = Task {
            while !Task.isCancelled {
                // An attempt that never captured has nothing to upload. It must not show
                // "Uploading" or a failed-upload card; a card already shown says so plainly.
                let drain = recoveryState.sdkDrains.first(where: { $0.recordingID == recordingID })
                let neverCaptured = drain?.needsFailure == true || drain?.captureStarted == false
                let hasReceipt = uploadReceipts.contains(where: { $0.id == target.fallbackIntentId })
                do {
                    let currentClient = makeClient() ?? client
                    if !neverCaptured, uploadReceipts.first(where: { $0.id == target.fallbackIntentId })?.target == nil,
                       let confirmed = try? await currentClient.finishRecordingTarget(fallbackIntentId: target.fallbackIntentId) {
                        updateUploadReceipt(intentID: target.fallbackIntentId, target: confirmed, message: "Uploading. Keep Tape open.", serverURL: currentClient.serverURL, client: currentClient)
                    }
                    var status = try await currentClient.recordingTargetStatus(fallbackIntentId: target.fallbackIntentId)
                    if !status.isTerminal, recoveryState.sdkDrains.first(where: { $0.recordingID == recordingID })?.needsFailure == true {
                        try await currentClient.failIntent(fallbackIntentId: target.fallbackIntentId, errorMessage: "Desktop capture was cancelled before it started")
                        status = try await currentClient.recordingTargetStatus(fallbackIntentId: target.fallbackIntentId)
                    }
                    if status.isTerminal {
                        try await recallSDKController.shutdown(clientRecordingId: recordingID)
                        recoveryState.sdkDrains.removeAll { $0.recordingID == recordingID }
                        try persistCaptureRecovery()
                        sdkDrainTasks.removeValue(forKey: recordingID)
                        refreshPendingUploadCount()
                        if neverCaptured, status.state != "completed" {
                            if let index = uploadReceipts.firstIndex(where: { $0.id == target.fallbackIntentId }) {
                                uploadReceipts[index].markNothingRecorded()
                            }
                            return
                        }
                        if status.state == "completed" {
                            RecorderAnalytics.track(.uploaded, serverURL: currentClient.serverURL)
                            uploadStatusText = "Recording received. Transcript processing continues."
                            updateUploadReceipt(intentID: target.fallbackIntentId, message: "Uploaded. Open meeting for transcript.", terminal: true, client: currentClient)
                            return
                        }
                        // SDK media never lands in Tape's upload queue, so there is no
                        // saved file to point at and nothing Retry could resend.
                        RecorderAnalytics.track(.uploadFailed, serverURL: currentClient.serverURL)
                        let message = "Upload failed. Recording has not been confirmed."
                        // Worded so the summary's generic "Saved on this Mac" upload card never matches it.
                        uploadStatusText = "The recording upload was not confirmed."
                        updateUploadReceipt(intentID: target.fallbackIntentId, message: message, terminal: true, failed: true, retryable: false, client: currentClient)
                        if let index = uploadReceipts.firstIndex(where: { $0.id == target.fallbackIntentId }) {
                            uploadReceipts[index].markUploadFailedWithoutLocalCopy(message: message)
                        }
                        return
                    }
                    if !neverCaptured {
                        uploadStatusText = "Uploading recording. Keep Tape open."
                        updateUploadReceipt(intentID: target.fallbackIntentId, message: "Uploading. Keep Tape open.")
                    }
                } catch {
                    if !neverCaptured || hasReceipt {
                        uploadStatusText = "Waiting for upload confirmation. Keep Tape open and reconnect."
                        updateUploadReceipt(intentID: target.fallbackIntentId, message: "Waiting for upload confirmation. Keep Tape open.")
                    }
                }
                try? await Task.sleep(for: .seconds(5))
            }
        }
    }
}
