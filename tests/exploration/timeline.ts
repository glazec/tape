import assert from "node:assert/strict";
import { test } from "node:test";
import * as hegel from "@hegeldev/hegel";
import * as g from "@hegeldev/hegel/generators";
import {
  getRecordingPartOffsetMs,
  moveRecordingTimestampToAppendedTimeline,
} from "../../lib/recording-part-offsets";

test("each resumed clip maps to its position in the gapless recording", () =>
  hegel.test((tc) => {
    const count = tc.draw(g.integers({ minValue: 2, maxValue: 12 }));
    let source = 0;
    let appended = 0;
    const positions = [];
    const parts = [];
    for (let index = 0; index < count; index++) {
      const dated = index === 0 || tc.draw(g.booleans());
      // Without a timestamp the only recoverable start is the preceding end.
      if (dated && index > 0) {
        source += tc.draw(g.integers({ minValue: 0, maxValue: 3_600_000 }));
      }
      const durationMs = tc.draw(g.integers({ minValue: 1, maxValue: 3_600_000 }));
      const within = tc.draw(g.integers({ minValue: 0, maxValue: durationMs - 1 }));
      parts.push({ durationMs, startedAt: dated ? new Date(source).toISOString() : null });
      positions.push({ source, appended, within });
      source += durationMs;
      appended += durationMs;
    }

    for (const [index, position] of positions.entries()) {
      assert.equal(getRecordingPartOffsetMs(parts, index), position.source);
      assert.equal(
        moveRecordingTimestampToAppendedTimeline(parts, position.source + position.within),
        position.appended + position.within,
      );
    }
  }, { testCases: 10_000 }));
