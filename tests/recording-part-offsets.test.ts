import { describe, expect, it } from "vitest";

import {
  getAppendedRecordingPartOffsetMs,
  getRecordingPartEndOffsetMs,
  getRecordingPartOffsetMs,
  moveRecordingTimestampToAppendedTimeline,
} from "@/lib/recording-part-offsets";

const parts = [
  {
    durationMs: 420_000,
    startedAt: "2026-07-22T17:00:00.000Z",
  },
  {
    durationMs: 900_000,
    startedAt: "2026-07-22T17:20:00.000Z",
  },
];

describe("meeting recording timeline", () => {
  it("maps resumed parts onto the original meeting timeline", () => {
    expect(getRecordingPartOffsetMs(parts, 0)).toBe(0);
    expect(getRecordingPartEndOffsetMs(parts, 0)).toBe(1_200_000);
    expect(getRecordingPartOffsetMs(parts, 1)).toBe(1_200_000);
    expect(getRecordingPartEndOffsetMs(parts, 1)).toBe(
      Number.POSITIVE_INFINITY,
    );
  });

  it("falls back to prior durations when recording start times are absent", () => {
    const undatedParts = [
      { durationMs: 420_000, startedAt: null },
      { durationMs: 900_000, startedAt: null },
    ];

    expect(getRecordingPartOffsetMs(undatedParts, 1)).toBe(420_000);
  });

  it("keeps a known gap when later recording start times are missing", () => {
    const resumed = [
      { durationMs: 1000, startedAt: new Date(0).toISOString() },
      { durationMs: 1000, startedAt: new Date(2000).toISOString() },
      { durationMs: 1000, startedAt: null },
    ];

    expect(moveRecordingTimestampToAppendedTimeline(resumed, 2000)).toBe(1000);
    expect(getRecordingPartOffsetMs(resumed, 2)).toBe(3000);
    expect(moveRecordingTimestampToAppendedTimeline(resumed, 3500)).toBe(2500);
  });

  it("removes gaps when recordings are presented as one continuous timeline", () => {
    expect(getAppendedRecordingPartOffsetMs(parts, 1)).toBe(420_000);
    expect(moveRecordingTimestampToAppendedTimeline(parts, 1_201_000)).toBe(
      421_000,
    );
  });
});
