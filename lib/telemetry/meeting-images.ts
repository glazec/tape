import { captureAmplitudeClientEvent } from "@/lib/amplitude/client";

export type ImageEntry = "overview" | "inline" | "inline_more" | "navigation";

export function trackImageView(entry: ImageEntry, position: number, visitId?: string) {
  const properties = { entry, position, visit_id: visitId, view_id: crypto.randomUUID?.() };
  let opened = false;
  let since: number | null = null;

  function pause() {
    if (since === null) return;
    const duration = Math.round(performance.now() - since);
    since = null;
    captureAmplitudeClientEvent("tape_image_view_interval", {
      ...properties,
      duration_ms: duration,
    });
  }

  function update() {
    if (document.visibilityState !== "visible" || !document.hasFocus()) {
      pause();
      return;
    }
    if (since !== null) return;
    since = performance.now();
    if (!opened) {
      opened = true;
      captureAmplitudeClientEvent("tape_image_viewed", properties);
    }
  }

  document.addEventListener("visibilitychange", update);
  window.addEventListener("focus", update);
  window.addEventListener("blur", pause);
  window.addEventListener("pagehide", pause);
  window.addEventListener("pageshow", update);
  update();
  return () => {
    pause();
    document.removeEventListener("visibilitychange", update);
    window.removeEventListener("focus", update);
    window.removeEventListener("blur", pause);
    window.removeEventListener("pagehide", pause);
    window.removeEventListener("pageshow", update);
  };
}
