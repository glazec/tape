import Foundation
import LocalRecorderCore
@preconcurrency import UserNotifications

extension RecorderAppModel {
    func beginAudioWatch() {
        audioWatchTask?.cancel()
        audioGaps = []
        audioNotice = nil
        audioTracks = activeRecordingBackend == .localUpload
            ? [AudioContinuity(.microphone), AudioContinuity(.computer)]
            : [AudioContinuity(.meeting)]
        audioWatchTask = Task { [weak self] in
            while !Task.isCancelled {
                do { try await Task.sleep(for: .milliseconds(500)) } catch { return }
                guard let self, self.isRecording, !self.captureNaturallyEnded else { return }
                self.pollAudio()
            }
        }
    }

    func endAudioWatch() {
        audioWatchTask?.cancel()
        audioWatchTask = nil
        pollAudio(finishing: true)
        audioTracks = []
        audioReconnecting = false
        audioNotice = nil
        clearAudioWarning()
    }

    private func clearAudioWarning() {
        notificationCenter.removeDeliveredNotifications(withIdentifiers: ["capture-audio"])
        notificationCenter.removePendingNotificationRequests(withIdentifiers: ["capture-audio"])
    }

    private func pollAudio(finishing: Bool = false) {
        let session = captureController.activeSession
        guard let start = session?.startedAt ?? recordingStartedAt else { return }
        let date = Date()
        let now = date.timeIntervalSince(start)
        var warn = false
        var restored: AudioGap?
        for index in audioTracks.indices {
            let track = audioTracks[index].track
            let last = track == .meeting
                ? (recallSDKController.audioInterrupted ? nil : now)
                : session?.lastWrite(track)?.timeIntervalSince(start)
            for action in audioTracks[index].check(now: now, lastWrite: last) {
                switch action {
                case .reconnect:
                    guard !finishing else { continue }
                    if track == .meeting { recallSDKController.resumeAudio() }
                    else { session?.reconnect(track) }
                case .warn: warn = true
                case .restored(let gap):
                    audioGaps.append(gap)
                    restored = gap
                }
            }
            if finishing, let gap = audioTracks[index].unfinishedGap(at: now) {
                audioGaps.append(gap)
            }
        }
        guard !finishing else { return }
        let lost = audioTracks.filter(\.interrupted).map { $0.track.label }.joined(separator: " and ")
        if audioReconnecting != !lost.isEmpty { audioReconnecting = !lost.isEmpty }
        if !lost.isEmpty {
            let message = "\(lost) interrupted. Reconnecting…"
            if audioNotice != message { audioNotice = message }
            if warn {
                let content = UNMutableNotificationContent()
                content.title = "\(lost) interrupted"
                content.body = "Check your audio devices. Tape is trying to reconnect."
                content.sound = .default
                notificationCenter.add(UNNotificationRequest(identifier: "capture-audio", content: content, trigger: nil), withCompletionHandler: nil)
            }
        } else if let restored {
            clearAudioWarning()
            audioNotice = "\(restored.track.label) restored after \(Int((restored.end - restored.start).rounded())) seconds."
            audioNoticeUntil = date.addingTimeInterval(5)
        } else if audioNotice != nil && date >= audioNoticeUntil {
            audioNotice = nil
        }
    }
}
