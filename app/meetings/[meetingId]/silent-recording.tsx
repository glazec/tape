"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { startTranscription } from "./start-transcription";

export function SilentRecording({ meetingId, jobId }: { meetingId: string; jobId?: string }) {
  const [state, setState] = useState<"idle" | "pending" | "queued" | "error">("idle");
  const router = useRouter();
  useEffect(() => {
    if (state !== "queued") return;
    const timer = setTimeout(() => router.refresh(), 3000);
    return () => clearTimeout(timer);
  }, [router, state]);

  async function start() {
    if (!jobId) return;
    setState("pending");
    try {
      const queued = await startTranscription(meetingId, jobId);
      setState(queued ? "queued" : "error");
      router.refresh();
    } catch {
      setState("error");
    }
  }

  return (
    <div className="order-3 mt-2 flex basis-full flex-wrap items-center gap-2 text-sm text-muted-foreground">
      <span role="status">
        {state === "queued" ? "Transcription started." : state === "error"
          ? "Could not start transcription. Please try again."
          : "The recording is silent. Automatic transcription was skipped."}
      </span>
      {jobId && state !== "queued" && (
        <Button size="sm" variant="outline" disabled={state === "pending"} onClick={start}>
          {state === "pending" ? "Starting…" : "Transcribe anyway"}
        </Button>
      )}
    </div>
  );
}
