import Foundation

public struct AudioGap: Codable, Equatable, Sendable {
    public enum Track: String, Codable, Sendable, CaseIterable {
        case microphone, computer, meeting
        public var label: String {
            switch self {
            case .microphone: "Microphone"
            case .computer: "Mac audio"
            case .meeting: "Meeting audio"
            }
        }
    }
    public let track: Track
    public let start: TimeInterval
    public let end: TimeInterval

    public var description: String {
        func time(_ seconds: TimeInterval) -> String {
            let value = Int(seconds.rounded())
            return String(format: "%02d:%02d:%02d", value / 3600, value / 60 % 60, value % 60)
        }
        return "\(track.label)  \(time(start)) to \(time(end))"
    }
}

/// One independent watchdog per track. A silent buffer is still a successful write.
public struct AudioContinuity {
    public enum Action: Equatable {
        case reconnect, warn, restored(AudioGap)
    }
    public let track: AudioGap.Track
    private var lastGood: TimeInterval = 0
    private var retryAt: TimeInterval?
    private var warned = false
    public var interrupted: Bool { retryAt != nil }
    public init(_ track: AudioGap.Track) { self.track = track }

    public mutating func check(now: TimeInterval, lastWrite: TimeInterval?) -> [Action] {
        var actions: [Action] = []
        if let lastWrite, lastWrite > lastGood {
            let previouslyInterrupted = interrupted
            let previous = lastGood
            lastGood = min(lastWrite, now)
            retryAt = nil
            warned = false
            if previouslyInterrupted {
                actions.append(.restored(AudioGap(track: track, start: previous, end: lastGood)))
            }
        }
        // A delayed poll can see a write that is already stale, so its age still decides the current state.
        let elapsed = now - lastGood
        guard elapsed >= 3 else { return actions }
        if now >= (retryAt ?? 0) {
            retryAt = now + (elapsed < 10 ? 4 : 15)
            actions.append(.reconnect)
        }
        if elapsed >= 10 && !warned {
            warned = true
            actions.append(.warn)
        }
        return actions
    }

    public func unfinishedGap(at stop: TimeInterval) -> AudioGap? {
        stop - lastGood >= 3 ? AudioGap(track: track, start: lastGood, end: stop) : nil
    }
}
