"use client";

import { useEffect, useId, useState, type ReactNode } from "react";
import { ArrowUpRight, ChevronDown, Copy, LoaderCircle, X } from "kubai-icons-react/line";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { NoteMarkdown } from "@/components/note-markdown";

import { appLabelClassName } from "@/components/app-label";
import type { MeetingFollowup } from "@/lib/meeting-followup";

const labels = {
  queued: ["Queued", "排队中"],
  working: ["Researching", "研究中"],
  waiting: ["Waiting", "等待中"],
  completed: ["Completed", "已完成"],
  incomplete: ["Needs more information", "待补充"],
  failed: ["Research failed", "研究失败"],
  unavailable: ["Status unavailable", "状态暂不可用"],
};

type Research = { status: keyof typeof labels; answer: string | null; report: string | null };
const active = (item: Research | null) => item && ["queued", "working", "waiting"].includes(item.status);

export function useMeetingResearch(meetingId: string, sourceHash: string, enabled: boolean) {
  const url = `/api/meetings/${meetingId}/research?sourceHash=${sourceHash}`;
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<{ url: string; canStart: boolean; items: (Research | null)[] | null }>();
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
        setState({ url, items, canStart: response.headers.get("X-Research-Start") === "yes" });
        // The transcript job can still be starting when followup first renders.
        if (items.some(active) || (items.every(item => !item) && ++attempts < 4)) {
          timer = setTimeout(refresh, 20_000);
        }
      } catch {
        if (controller.signal.aborted) return;
        setState({ url, items: null, canStart: false });
        if (++attempts < 4) timer = setTimeout(refresh, 20_000);
      }
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [enabled, url, revision]);

  async function start(index: number) {
    const response = await fetch(url, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ index }),
    });
    setRevision(value => value + 1);
    if (!response.ok) throw new Error();
  }

  const current = enabled && state?.url === url ? state : undefined;
  return { items: current?.items, start: current?.canStart ? start : undefined };
}

type Question = MeetingFollowup["research"][number];

function reportParts(item: Research | null | undefined) {
  const [summary, ...sections] = (item?.report ?? "").split(/^---[ \t]*\r?$/m);
  const body = sections.join("\n---\n").trim();
  const heading = item?.status === "completed" ? body.match(/^# +([^\n]+)\n+/) : null;
  return { summary, title: heading?.[1].trim(), body: body.slice(heading?.[0].length ?? 0) };
}

export function MeetingResearchList({ questions, research, chinese, copyResearch, renderSources }: {
  questions: Question[];
  research: ReturnType<typeof useMeetingResearch>;
  chinese: boolean;
  copyResearch: (question: Question) => void;
  renderSources: (question: Question) => ReactNode;
}) {
  const id = useId();
  const loaded = Boolean(research.items);
  useEffect(() => {
    if (loaded && /^#research-\d+$/.test(location.hash)) {
      document.getElementById(location.hash.slice(1))?.scrollIntoView();
    }
  }, [loaded]);
  const [pending, setPending] = useState<number | null>(null);
  const [failed, setFailed] = useState<number | null>(null);
  const rows = questions.map((question, index) => ({ question, index, item: research.items?.[index] }));
  const started = rows.filter(row => row.item);
  const remaining = rows.filter(row => !row.item);
  const completed = started.filter(row => row.item?.status === "completed").length;
  const t = (en: string, zh: string) => chinese ? zh : en;

  function list(items: typeof rows) {
    return (
      <ul role="list" className="mt-3 space-y-4">
        {items.map(({ question, index, item }) => {
          const status = item?.status ?? "unavailable";
          const { title } = reportParts(item);
          const compact = title && title.length < question.question.length && (!chinese || /[一-鿿]/.test(title));
          const description = `${id}-research-${index}`;
          return (
            <li key={index} id={`research-${index}`} className="min-w-0 scroll-mt-28">
              <details className="group/scope">
                <summary className="flex cursor-pointer list-none items-start gap-2 rounded-sm [&::-webkit-details-marker]:hidden">
                  <h4 className="flex-1 text-pretty text-sm font-semibold leading-6 [overflow-wrap:anywhere]">{compact ? title : question.question}</h4>
                  <ChevronDown aria-hidden="true" className="mt-1 size-4 shrink-0 text-muted-foreground/70 transition-transform group-open/scope:rotate-180" />
                </summary>
                <div className="my-3 space-y-2 rounded-xl bg-muted/50 p-4 leading-6 text-muted-foreground [overflow-wrap:anywhere]">
                  {compact && <p className="font-medium text-foreground">{question.question}</p>}
                  <p>{question.context}</p>
                  <p id={description}>{question.evidenceToCollect}</p>
                </div>
              </details>
              {item?.answer && status === "completed" ? (
                <p className="mt-1 leading-6 text-foreground/75 [overflow-wrap:anywhere]">{item.answer}</p>
              ) : null}
              <div className="relative mt-1.5 flex min-h-11 flex-wrap items-center gap-x-3 pr-11 text-xs sm:min-h-7 sm:gap-x-4 text-muted-foreground">
                {!item && research.start && (
                  <button type="button" disabled={pending !== null}
                    className="inline-flex min-h-11 cursor-pointer items-center gap-1.5 font-medium text-foreground hover:underline disabled:opacity-60 sm:min-h-7"
                    onClick={async () => {
                      setPending(index);
                      setFailed(null);
                      try { await research.start?.(index); }
                      catch { setFailed(index); }
                      finally { setPending(null); }
                    }}>
                    {pending === index && <LoaderCircle aria-hidden="true" className="size-3 animate-spin" />}
                    {t("Start research", "开始研究")}
                  </button>
                )}
                {failed === index && !item && <span role="alert">{t("Couldn't start. Try again.", "启动失败，请重试。")}</span>}
                {item || research.items === null ? (
                  <span role="status" className="inline-flex min-h-11 items-center gap-1.5 sm:min-h-7">
                    {active(item ?? null) ? <LoaderCircle aria-hidden="true" className="size-3 motion-safe:animate-spin" /> :
                      <span aria-hidden="true" className={`size-1.5 rounded-full ${status === "completed" ? "bg-emerald-600" : "bg-amber-500"}`} />}
                    {labels[status][chinese ? 1 : 0]}
                  </span>
                ) : null}
                {item?.report ? <Report item={item} question={question.question} chinese={chinese} /> : null}
                <div className="flex min-w-0">{renderSources(question)}</div>
                <button
                  type="button"
                  onClick={() => copyResearch(question)}
                  aria-label={chinese ? `复制研究问题：${question.question}` : `Copy research prompt: ${question.question}`}
                  title={t("Copy question and meeting context", "复制问题和会议背景")}
                  aria-describedby={description}
                  className="absolute right-0 top-0 inline-flex size-11 cursor-pointer items-center justify-center rounded-md hover:bg-muted hover:text-foreground sm:size-7"
                >
                  <Copy aria-hidden="true" className="size-3.5" />
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    );
  }

  return (
    <section className="max-w-[60ch] text-sm" aria-labelledby="research">
      <div className="flex items-center gap-3">
        <h3 id="research" className={`scroll-mt-28 ${appLabelClassName}`}>
          {started.length ? t("Research", "研究") : t("Potential research", "待研究问题")}
        </h3>
        {started.length > 0 && (
          <span className="inline-flex items-center gap-2 text-xs tabular-nums text-muted-foreground">
            <span className="flex gap-0.5" aria-hidden="true">
              {started.length <= 6 && started.map(({ item, index }) => <span key={index} className={`h-1 w-3 rounded-full ${item?.status === "completed" ? "bg-emerald-600" : "bg-muted-foreground/25"}`} />)}
            </span>
            {completed}/{started.length} {t("complete", "已完成")}
          </span>
        )}
      </div>
      {list(started.length ? started : rows)}
      {started.length && remaining.length ? (
        <details className="group/more mt-3">
          <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
            <ChevronDown className="size-3.5 transition-transform group-open/more:rotate-180" aria-hidden="true" />
            {t(`${remaining.length} more ${remaining.length === 1 ? "question" : "questions"}`, `另有 ${remaining.length} 个待研究问题`)}
          </summary>
          {list(remaining)}
        </details>
      ) : null}
    </section>
  );
}

function Report({ item, question, chinese }: { item: Research; question: string; chinese: boolean }) {
  const [open, setOpen] = useState(false);
  const completed = item.status === "completed";
  const { summary, body, title } = reportParts(item);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <button type="button" className="inline-flex min-h-11 cursor-pointer items-center gap-1 font-medium text-foreground hover:underline hover:underline-offset-4 sm:min-h-7" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        {completed ? (chinese ? "查看全文" : "View full report") : (chinese ? "查看草稿" : "View draft")}
        <ArrowUpRight aria-hidden="true" className="size-3.5" />
      </button>
      <DialogContent className="flex max-h-[88dvh] max-w-3xl flex-col overflow-hidden rounded-2xl p-0">
        <div className="flex shrink-0 items-center justify-between border-b px-5 py-2 sm:px-8">
          <span className={appLabelClassName}>{labels[item.status][chinese ? 1 : 0]}</span>
          <DialogClose aria-label={chinese ? "关闭" : "Close"} className="flex size-11 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"><X className="size-4" /></DialogClose>
        </div>
        <article className="min-h-0 overflow-y-auto overscroll-contain px-5 py-6 sm:px-10 sm:py-8">
          <DialogTitle className="text-pretty text-xl font-semibold leading-snug [overflow-wrap:anywhere]">{title ?? question}</DialogTitle>
          {completed && body ? (
            <div className="my-6 rounded-xl bg-muted/60 px-4 py-2"><NoteMarkdown>{summary}</NoteMarkdown></div>
          ) : null}
          <NoteMarkdown>{completed && body ? body : item.report ?? ""}</NoteMarkdown>
        </article>
      </DialogContent>
    </Dialog>
  );
}
