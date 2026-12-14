import Testing
import LocalRecorderCore

@Test func silentBuffersAreHealthy() {
    var track = AudioContinuity(.computer)
    for second in 1...90 {
        #expect(track.check(now: Double(second), lastWrite: Double(second)).isEmpty)
    }
    #expect(track.unfinishedGap(at: 90) == nil)
}

@Test func restartsWithoutAssumingSuccessAndWarnsOnce() {
    var track = AudioContinuity(.microphone)
    #expect(track.check(now: 1, lastWrite: 1).isEmpty)
    #expect(track.check(now: 4, lastWrite: 1) == [.reconnect])
    #expect(track.check(now: 5, lastWrite: 1).isEmpty)
    #expect(track.check(now: 8, lastWrite: 1) == [.reconnect])
    #expect(track.check(now: 11, lastWrite: 1) == [.warn])
    #expect(track.check(now: 12, lastWrite: 1) == [.reconnect])
    #expect(track.check(now: 13, lastWrite: 1).isEmpty)
    let gap = track.unfinishedGap(at: 14)!
    #expect(gap.description == "Microphone  00:00:01 to 00:00:14")
    #expect(track.check(now: 14, lastWrite: 14) == [.restored(gap)])
    #expect(!track.interrupted)
    #expect(track.check(now: 24, lastWrite: 14) == [.reconnect, .warn])
}

@Test func missingFirstBufferAndIndependentRecovery() {
    var mic = AudioContinuity(.microphone)
    var mac = AudioContinuity(.computer)
    #expect(mic.check(now: 3, lastWrite: nil) == [.reconnect])
    #expect(mac.check(now: 3, lastWrite: 2.9).isEmpty)
    let gap = mic.unfinishedGap(at: 3.5)!
    #expect(mic.check(now: 4, lastWrite: 3.5) == [.restored(gap)])
    #expect(mic.unfinishedGap(at: 4) == nil)
    #expect(mac.check(now: 5, lastWrite: 5).isEmpty)
}
