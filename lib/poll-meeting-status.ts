type Status = {
  updatedAt: string;
  meetingStatus: string;
  botState?: string | null;
  liveRevision?: string | null;
  transcriptJobStatus: string | null;
  translationStatus: string | null;
  followupRevision: string | null;
};

export function pollMeetingStatus(
  meetingId: string,
  interval: number,
  changed: (status: Status) => boolean,
  refresh: () => void,
  watchUntil?: number,
) {
  const timeout = 15_000;
  let pending: AbortController | undefined;
  let lastCheck = Date.now();
  const timer = setInterval(async () => {
    if (document.hidden) return;
    // Old meetings can still be selected from the desktop recorder.
    const now = Date.now();
    // The interval can run before the deadline callback at the same instant.
    if (pending && now - lastCheck < timeout) return;
    pending?.abort();
    if (watchUntil !== undefined && now >= watchUntil && now - lastCheck < 60_000) return;
    lastCheck = now;
    const request = new AbortController();
    pending = request;
    // Release the slot even if the transport ignores abort or stalls reading JSON.
    const deadline = setTimeout(() => request.abort(), timeout);
    request.signal.addEventListener("abort", () => {
      clearTimeout(deadline);
      if (pending === request) pending = undefined;
    }, { once: true });
    try {
      const response = await fetch(`/api/meetings/${meetingId}/status`, {
        signal: request.signal,
        cache: "no-store",
      });
      if (request.signal.aborted) return;
      const revoked = [401, 403, 404].includes(response.status);
      if (revoked || (response.ok && changed(await response.json()))) {
        if (!request.signal.aborted) refresh();
      }
    } catch {
      // A transient failure should not trigger a full page request.
    } finally {
      clearTimeout(deadline);
      if (pending === request) pending = undefined;
    }
  }, interval);
  return () => {
    clearInterval(timer);
    pending?.abort();
  };
}
