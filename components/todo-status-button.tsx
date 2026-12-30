"use client";

import { useState, type ReactNode } from "react";
import { CircleCheck, Circle, CircleX, MoreHorizontal } from "kubai-icons-react/line";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import type { TodoState, TodoStatus } from "@/lib/people";
import { captureClientAction } from "@/lib/telemetry/client";
import { cn } from "@/lib/utils";

const actions = {
  todo: ["Mark done", "标为已完成", "complete"],
  done: ["Undo completion", "撤销完成", "undo"],
  cancelled: ["Reopen", "重新打开", "reopen"],
} as const;

export function TodoStatusButton({ meetingId, todoKey, text, status, chinese = false, children, onSaved }: {
  meetingId: string; todoKey: string; text: string; status: TodoStatus;
  chinese?: boolean; children: ReactNode; onSaved: (state: TodoState) => void;
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const Icon = status === "done" ? CircleCheck : status === "cancelled" ? CircleX : Circle;
  const action = actions[status][chinese ? 1 : 0];
  const event = "todo_" + actions[status][2];
  async function save(target: TodoStatus) {
    setSaving(true);
    setError("");
    try {
      const response = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/todos`, {
        method: "PATCH", headers: { "content-type": "application/json" },
        body: JSON.stringify({ todoKey, status: target }),
      });
      const state = await response.json();
      if (!response.ok || state.status !== target) throw new Error(state.error);
      onSaved(state);
      captureClientAction(target === "cancelled" ? "todo_cancel_saved" : event + "_saved");
    } catch (cause) {
      setError(cause instanceof Error && cause.message ? cause.message : chinese ? "保存失败，请重试。" : "Could not save. Try again.");
    } finally {
      setSaving(false);
    }
  }
  return <div className="-mx-3 grid max-w-[64ch] grid-cols-[auto_minmax(0,1fr)_auto] items-start">
    <button type="button" disabled={saving} onClick={() => save(status === "todo" ? "done" : "todo")} title={action}
      data-telemetry-action={event} aria-label={`${action}: ${text}`} aria-pressed={status === "done"}
      className="grid size-11 cursor-pointer place-items-center rounded-md text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60">
      <Icon aria-hidden="true" className={cn("size-5", status === "done" && "text-emerald-600 dark:text-emerald-500")} />
    </button>
    <div className="min-w-0 pt-2.5">
      {children}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
    </div>
    {status !== "cancelled" && <DropdownMenu>
      <DropdownMenuTrigger disabled={saving} aria-label={`${chinese ? "更多待办操作" : "More actions"}: ${text}`}
        className="grid size-11 cursor-pointer place-items-center rounded-md text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
        <MoreHorizontal aria-hidden="true" className="size-4" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem className="min-h-11" data-telemetry-action="todo_cancel" onClick={() => save("cancelled")}>
          {chinese ? "取消待办" : "Cancel task"}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>}
  </div>;
}
