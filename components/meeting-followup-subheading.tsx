import { useEffect, useRef, type ReactNode } from "react";
import { captureClientAction } from "@/lib/telemetry/client";

import { cn } from "@/lib/utils";

// Both meeting tabs stay mounted. Only count a control once it enters the viewport.
export function useFollowupImpression<T extends HTMLElement>(action?: "todo_controls_seen" | "research_more_seen") {
  const ref = useRef<T>(null);
  useEffect(() => {
    if (!action || !ref.current || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      captureClientAction(action);
    });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [action]);
  return ref;
}

export function MeetingFollowupSubheading({
  id,
  title,
  count,
  countLabel,
  meta,
  className,
}: {
  id?: string;
  title: string;
  count?: number;
  countLabel?: string;
  meta?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("mb-3.5 flex flex-wrap items-center gap-x-2.5 gap-y-1", className)}>
      <h3
        id={id}
        className="scroll-mt-28 text-[0.9375rem] font-semibold leading-6 tracking-[-0.01em] text-foreground"
      >
        {title}
      </h3>
      {meta ? (
        meta
      ) : typeof count === "number" && count > 0 ? (
        <span
          aria-label={countLabel}
          className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-muted px-1.5 text-xs font-medium tabular-nums text-muted-foreground"
        >
          {count}
        </span>
      ) : null}
    </div>
  );
}

/** Quiet inline completion indicator shared by To do list and Research. */
export function MeetingFollowupProgress({
  completedCount,
  totalCount,
  label,
  segments,
  live = false,
}: {
  completedCount: number;
  totalCount: number;
  label: string;
  segments?: Array<"done" | "pending" | "cancelled">;
  live?: boolean;
}) {
  return (
    <span
      aria-live={live ? "polite" : undefined}
      className="inline-flex items-center gap-2 text-xs tabular-nums text-muted-foreground"
    >
      {segments && segments.length > 0 && segments.length <= 6 ? (
        <span aria-hidden="true" className="flex gap-0.5">
          {segments.map((state, index) => (
            <span
              key={index}
              className={cn(
                "h-1 w-3 rounded-full transition-colors",
                state === "done"
                  ? "bg-emerald-600 dark:bg-emerald-500"
                  : state === "cancelled"
                    ? "bg-muted-foreground/15"
                    : "bg-muted-foreground/25",
              )}
            />
          ))}
        </span>
      ) : null}
      {completedCount}/{totalCount} {label}
    </span>
  );
}
