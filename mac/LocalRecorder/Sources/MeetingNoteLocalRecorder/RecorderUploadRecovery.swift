import AppKit
import Foundation
import LocalRecorderCore

extension RecorderAppModel {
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

    func retryQueuedUploadsIfPossible() async {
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
                    RecorderAnalytics.track(.uploadStarted, serverURL: client.serverURL)
                    try await uploadWithRetry(client: client, payload: payload)
                    RecorderAnalytics.track(.uploaded, serverURL: client.serverURL)
                }
                updateUploadReceipt(intentID: payload.fallbackIntentId, message: "Uploaded. Open meeting for transcript.", terminal: true, client: client)
            } catch {
                RecorderAnalytics.track(.uploadFailed, serverURL: client.serverURL)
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
