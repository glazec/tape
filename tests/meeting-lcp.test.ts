// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { observeMeetingLcp } from "@/lib/sentry/meeting-lcp";

const setAttribute = vi.hoisted(() => vi.fn());
vi.mock("@sentry/nextjs", () => ({
  getActiveSpan: () => ({}),
  getRootSpan: () => ({ setAttribute }),
}));

afterEach(() => vi.unstubAllGlobals());

it("attributes LCP to a fixed area and tag without collecting user text or selectors", () => {
  vi.stubGlobal("location", {
    pathname: "/meetings/11111111-1111-4111-8111-111111111111",
  });
  const section = document.createElement("section");
  section.dataset.meetingContent = "";
  section.innerHTML = '<p id="private">Private meeting</p>';
  const disconnect = vi.fn();
  vi.stubGlobal(
    "PerformanceObserver",
    class {
      static supportedEntryTypes = ["largest-contentful-paint"];
      disconnect = disconnect;
      constructor(private readonly emit: (list: unknown) => void) {}
      observe() {
        this.emit({ getEntries: () => [{ element: section.firstChild }] });
      }
    },
  );
  observeMeetingLcp();
  expect(setAttribute.mock.calls).toEqual([
    ["meeting.lcp.element", "p"],
    ["meeting.lcp.area", "content"],
  ]);
  window.dispatchEvent(new Event("pagehide"));
  expect(disconnect).toHaveBeenCalledOnce();
});
