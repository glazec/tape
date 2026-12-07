import { describe, expect, it, vi } from "vitest";

vi.mock("@/db/client", () => ({ db: {} }));

import { sortComposedParts } from "@/lib/meeting-composition";

describe("sortComposedParts", () => {
  it("falls back to startedAt and id when no explicit sort order is stored", () => {
    const parts = [
      { id: "3bc77c58", startedAt: "2026-12-07T18:00:00.000Z" },
      { id: "22510722", startedAt: "2026-12-07T18:00:00.000Z" },
    ];
    expect(
      sortComposedParts("22510722", parts, new Map([["3bc77c58", null]])).map(
        (p) => p.id,
      ),
    ).toEqual(["22510722", "3bc77c58"]);
  });

  it("places a source with negative sortOrder before the primary meeting", () => {
    const parts = [
      { id: "22510722", startedAt: "2026-12-07T18:00:00.000Z" },
      { id: "3bc77c58", startedAt: "2026-12-07T18:00:00.000Z" },
    ];
    expect(
      sortComposedParts("22510722", parts, new Map([["3bc77c58", -1]])).map(
        (p) => p.id,
      ),
    ).toEqual(["3bc77c58", "22510722"]);
  });

  it("orders multiple parts around the primary meeting using relative sortOrder", () => {
    const parts = [
      { id: "primary", startedAt: "2026-12-07T18:00:00.000Z" },
      { id: "first", startedAt: "2026-12-07T19:00:00.000Z" },
      { id: "last", startedAt: "2026-12-07T17:00:00.000Z" },
      { id: "unordered", startedAt: "2026-12-07T16:00:00.000Z" },
    ];
    expect(
      sortComposedParts(
        "primary",
        parts,
        new Map([
          ["first", -1],
          ["last", 1],
          ["unordered", null],
        ]),
      ).map((p) => p.id),
    ).toEqual(["first", "primary", "last", "unordered"]);
  });
});
