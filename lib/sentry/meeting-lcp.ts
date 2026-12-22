import { getActiveSpan, getRootSpan } from "@sentry/nextjs";

export function observeMeetingLcp() {
  if (
    !/^\/meetings\/[\da-f-]{36}\/?$/i.test(location.pathname) ||
    !globalThis.PerformanceObserver?.supportedEntryTypes?.includes(
      "largest-contentful-paint",
    )
  )
    return;
  const active = getActiveSpan();
  if (!active) return;
  const page = getRootSpan(active);
  const observer = new PerformanceObserver((list) => {
    // Never send text, selectors, URLs or meeting IDs.
    for (const entry of list.getEntries()) {
      const element = (entry as LargestContentfulPaint).element;
      const tag = element?.tagName.toLowerCase() ?? "";
      page.setAttribute(
        "meeting.lcp.element",
        /^(h[1-6]|p|div|span|li|img|video|section|article|button|a)$/.test(tag)
          ? tag
          : "other",
      );
      page.setAttribute(
        "meeting.lcp.area",
        element?.closest("[data-meeting-content]")
          ? "content"
          : element?.closest("[data-meeting-header]")
            ? "header"
            : "shell",
      );
    }
  });
  observer.observe({ type: "largest-contentful-paint", buffered: true });
  window.addEventListener("pagehide", () => observer.disconnect(), {
    once: true,
  });
}
