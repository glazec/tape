"use client";

import { useEffect, useState } from "react";
import { LoaderCircle } from "kubai-icons-react/line";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { NoteMarkdown } from "@/components/note-markdown";

const labels = {
  queued: ["Queued", "排队中"],
  working: ["Researching", "研究中"],
  waiting: ["Waiting", "等待中"],
  completed: ["Completed", "已完成"],
  incomplete: ["Needs more information", "待补充"],
  failed: ["Research failed", "研究失败"],
  unavailable: ["Status unavailable", "状态暂不可用"],
  idle: ["Not started", "未开始"],
};

type Research = { status: keyof typeof labels; answer: string | null; report: string | null };
const active = (item: Research | null) => item && ["queued", "working", "waiting"].includes(item.status);

export function useMeetingResearch(meetingId: string, sourceHash: string, enabled: boolean) {
  const url = `/api/meetings/${meetingId}/research?sourceHash=${sourceHash}`;
  const [state, setState] = useState<{ url: string; items: (Research | null)[] | null }>();
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let attempts = 0;
    async function refresh() {
      try {
        const response = await fetch(url, { signal: controller.signal, cache: "no-store" });
        if (!response.ok) throw new Error();
        const items: (Research | null)[] = await response.json();
        if (controller.signal.aborted) return;
        setState({ url, items });
        // The transcript job can still be starting when followup first renders.
        if (items.some(active) || (items.every(item => !item) && ++attempts < 4)) {
          timer = setTimeout(refresh, 20_000);
        }
      } catch {
        if (controller.signal.aborted) return;
        setState({ url, items: null });
        if (++attempts < 4) timer = setTimeout(refresh, 20_000);
      }
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [enabled, url]);
  return enabled && state?.url === url ? state.items : undefined;
}

export function MeetingResearch({ item, question, chinese }: {
  item: Research | null | undefined;
  question: string;
  chinese: boolean;
}) {
  const [open, setOpen] = useState(false);
  const status = item?.status ?? "idle";
  if (item === undefined) return null;
  return (
    <div className="mb-2 space-y-1.5">
      <div className="flex flex-wrap items-center gap-x-3 text-xs font-medium text-muted-foreground">
        <span role="status" className="inline-flex items-center gap-1.5">
          {active(item) ? <LoaderCircle aria-hidden="true" className="size-3 motion-safe:animate-spin" /> :
            <span aria-hidden="true" className={`size-1.5 rounded-full ${status === "completed" ? "bg-emerald-600" : status === "failed" || status === "incomplete" ? "bg-amber-500" : "bg-current"}`} />}
          {labels[status][chinese ? 1 : 0]}
        </span>
        {item?.report ? (
          <Dialog open={open} onOpenChange={setOpen}>
            <button type="button" className="min-h-7 cursor-pointer text-foreground underline underline-offset-4" aria-haspopup="dialog" onClick={() => setOpen(true)}>
              {chinese ? "查看全文" : "View full report"}
            </button>
            <DialogContent className="max-h-[85dvh] max-w-3xl overflow-y-auto sm:p-8">
              <div className="mb-5 flex items-start justify-between gap-4">
                <DialogTitle className="break-words text-lg font-semibold">{question}</DialogTitle>
                <DialogClose className="shrink-0 cursor-pointer text-sm text-muted-foreground hover:text-foreground">{chinese ? "关闭" : "Close"}</DialogClose>
              </div>
              <NoteMarkdown>{item.report.replace(/\n---\r?\n/, "\n\n---\n\n")}</NoteMarkdown>
            </DialogContent>
          </Dialog>
        ) : null}
      </div>
      {item?.answer ? <p className="break-words leading-6">{item.answer}</p> : null}
    </div>
  );
}
