import Foundation
import LocalRecorderCore

extension RecorderAppModel {
    func startRecallSDKCapture(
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

    func recoverFromUnexpectedRecallSDKStop() async {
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

    func offerWindowFallback(for target: RecordingTarget) {
        pendingDestination = .meeting(id: target.meetingId, title: target.meetingTitle)
        fallbackMeetingID = target.meetingId
        recordingStartFailure = .chooseWindow
        statusText = RecorderStartFailure.chooseWindow.message
    }
}
