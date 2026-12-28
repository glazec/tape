import { afterEach, expect, it, vi } from "vitest";
import { readQueueDepth, startQueueMonitor } from "@/lib/telemetry/queue-depth";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each([["36", 36], ["0", 0], ["1.2e+03", 1200]])("reads the aggregate gauge %s", async (value, expected) => {
  vi.stubGlobal("fetch", async () => new Response(`# HELP inngest_queue_depth total\nother_metric 90\ninngest_queue_depth ${value}\n`));
  expect(await readQueueDepth()).toBe(expected);
});

it.each(["", "other 1", "inngest_queue_depth -1", "inngest_queue_depth 3.1"])("does not invent zero for %s", async body => {
  vi.stubGlobal("fetch", async () => new Response(body));
  await expect(readQueueDepth()).rejects.toThrow();
});

it("reports sustained scrape failures once and resumes on recovery", async () => {
  vi.useFakeTimers();
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 503 }));
  vi.stubGlobal("fetch", fetch);
  const timer = startQueueMonitor();
  await vi.advanceTimersByTimeAsync(180_000);
  expect(error).toHaveBeenCalledExactlyOnceWith("worker.queue.unavailable");
  expect(info).not.toHaveBeenCalled();
  fetch.mockResolvedValueOnce(new Response("inngest_queue_depth 9"));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(info).toHaveBeenCalledWith("worker.queue.sample", expect.objectContaining({ "queue.depth": 9 }));
  clearInterval(timer);
});
