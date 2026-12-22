type Status = {
  updatedAt: string;
  meetingStatus: string;
  transcriptJobStatus: string | null;
  translationStatus: string | null;
  followupRevision: string | null;
};

export function pollMeetingStatus(
  meetingId: string,
  interval: number,
  changed: (status: Status) => boolean,
  refresh: () => void,
) {
  const controller = new AbortController();
  let pending = false;
  const timer = setInterval(async () => {
    if (pending || document.hidden) return;
    pending = true;
    try {
      const response = await fetch(`/api/meetings/${meetingId}/status`, {
        signal: controller.signal,
        cache: "no-store",
      });
      const revoked = [401, 403, 404].includes(response.status);
      if (revoked || (response.ok && changed(await response.json()))) {
        if (!controller.signal.aborted) refresh();
      }
    } catch {
      // A transient failure should not trigger a full page request.
    } finally {
      pending = false;
    }
  }, interval);
  return () => {
    clearInterval(timer);
    controller.abort();
  };
}
