import { beforeEach, expect, it, vi } from "vitest";
import { startSearchTiming, sampleSearchTraces } from "@/lib/sentry/search-timing";

const span = vi.hoisted(() => ({ end: vi.fn(), setAttribute: vi.fn(), setStatus: vi.fn() }));
const start = vi.hoisted(() => vi.fn());
vi.mock("@sentry/nextjs", () => ({ startInactiveSpan: start }));
beforeEach(() => { vi.clearAllMocks(); start.mockReturnValue(span); });

it("keeps a search open until completion and ends it only once", () => {
  const finish = startSearchTiming("intel");
  expect(span.end).not.toHaveBeenCalled();
  expect(start).toHaveBeenCalledWith(expect.objectContaining({
    name: "search.intel", op: "search", parentSpan: null,
    attributes: { "search.flow": "intel" },
  }));
  finish("complete");
  finish("cancelled");
  expect(span.end).toHaveBeenCalledTimes(1);
  expect(span.setAttribute).toHaveBeenCalledWith("search.outcome", "complete");
});

it("distinguishes abandoned searches from successful results", () => {
  startSearchTiming("meeting_library")("cancelled");
  expect(span.setAttribute).toHaveBeenCalledWith("search.outcome", "cancelled");
  expect(span.setStatus).toHaveBeenCalledWith({ code: 2, message: "cancelled" });
});

it("captures every search but preserves sampling for other browser traces", () => {
  const inheritOrSampleWith = vi.fn(() => 0.1);
  for (const name of ["search.intel", "search.meeting_library"]) {
    expect(sampleSearchTraces({ name, inheritOrSampleWith }, false)).toBe(1);
  }
  expect(inheritOrSampleWith).not.toHaveBeenCalled();
  expect(sampleSearchTraces({ name: "GET /dashboard", inheritOrSampleWith }, false)).toBe(0.1);
  expect(inheritOrSampleWith).toHaveBeenCalledWith(0.1);
});

it("increases meeting page sampling without increasing API or creation traffic", () => {
  const inheritOrSampleWith = (rate: number) => rate;
  for (const name of ["/meetings/:meetingId", "/meetings/11111111-1111-4111-8111-111111111111"]) {
    expect(sampleSearchTraces({ name, inheritOrSampleWith }, false)).toBe(0.5);
  }
  for (const name of ["/meetings/new", "/api/meetings/:meetingId/status"]) {
    expect(sampleSearchTraces({ name, inheritOrSampleWith }, false)).toBe(0.1);
  }
});
