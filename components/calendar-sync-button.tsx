"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  CircleAlert as AlertCircle,
  CalendarCheck,
  ChevronDown,
  Plus,
  RotateCw as RefreshCw,
  Sliders as Settings2,
  Unplug,
} from "kubai-icons-react/line";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

type SyncState =
  | "idle"
  | "syncing"
  | "synced"
  | "partial"
  | "account_failed"
  | "needs_connection"
  | "connecting"
  | "disconnecting"
  | "error";

type CalendarSyncButtonProps = {
  connectionId?: string;
  teamId?: string;
  autoSync?: boolean;
  connected?: boolean;
  setupMode?: boolean;
  /** Style of the Connect calendar button; parallel setup steps use outline. */
  connectVariant?: "ink" | "outline";
  size?: "default" | "sm";
  /** Several accounts: sync covers all of them and disconnect moves to settings. */
  multipleAccounts?: boolean;
};

type CalendarSyncResponse = {
  error?: string;
  failedAccounts?: { accountEmail: string | null; reconnect: boolean }[];
  failedEventCount?: number;
  reconnect?: boolean;
  syncedEventCount?: number;
  historyRepairQueued?: boolean;
};

export function getCalendarSyncPostSuccessAction(
  autoSync: boolean,
  setupMode = false,
) {
  if (setupMode) {
    return {
      href: "/dashboard?setup=1",
      type: "replace",
    } as const;
  }

  return autoSync
    ? ({ href: "/dashboard", type: "replace" } as const)
    : ({ type: "refresh" } as const);
}

export function getCalendarConnectHref(setupMode: boolean) {
  return setupMode
    ? "/api/calendar/oauth/start?setup=1"
    : "/api/calendar/oauth/start";
}

export function formatCalendarSyncMessage(result: CalendarSyncResponse) {
  const count = result.syncedEventCount ?? 0;
  const failedCount = result.failedEventCount ?? 0;
  const failures = result.failedAccounts ?? [];
  const accountMessages = failures.map(({ accountEmail, reconnect }) =>
    reconnect
      ? `Reconnect ${accountEmail || "your calendar account"}.`
      : `${accountEmail || "One calendar account"} did not sync after retry.`,
  );
  const details = accountMessages.length
    ? " " + accountMessages.join(" ")
    : result.historyRepairQueued
      ? " Checking missing meetings from the past 30 days in the background. Refresh shortly to see recovered meetings."
      : "";
  const capturedMessage =
    count === 1
      ? "Captured 1 upcoming calendar event."
      : `Captured ${count} upcoming calendar events.`;

  if (failedCount === 0) {
    return capturedMessage + details;
  }

  const reviewMessage =
    failedCount === 1
      ? "1 event needs review."
      : `${failedCount} events need review.`;

  if (count === 0) {
    return `Calendar checked. ${reviewMessage}${details}`;
  }

  return `${capturedMessage} ${reviewMessage}${details}`;
}

export function CalendarSyncButton({
  connectionId,
  teamId,
  autoSync = false,
  connected = true,
  setupMode = false,
  connectVariant = "ink",
  size = "default",
  multipleAccounts = false,
}: CalendarSyncButtonProps) {
  const router = useRouter();
  const autoSyncAttempted = useRef(false);
  const [state, setState] = useState<SyncState>("idle");
  const showAccounts = state === "account_failed";
  const [message, setMessage] = useState<string | null>(null);

  const syncCalendar = useCallback(async () => {
    setState("syncing");
    setMessage(null);

    try {
      const response = await fetch("/api/calendar/sync", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ autoJoinEnabled: true, connectionId, teamId }),
      });
      const result = (await response.json().catch(() => ({}))) as
        CalendarSyncResponse;

      if (!response.ok) {
        if (response.status === 409 && result.reconnect) {
          setState("needs_connection");
          setMessage("Calendar access expired. Connect again to keep capturing meetings.");
          return;
        }

        throw new Error(result.error ?? "Calendar sync failed");
      }

      const accountFailed = Boolean(result.failedAccounts?.length);
      setState(accountFailed ? "account_failed" : result.failedEventCount ? "partial" : "synced");
      setMessage(formatCalendarSyncMessage(result));

      const postSuccessAction = getCalendarSyncPostSuccessAction(
        autoSync,
        setupMode,
      );

      if (!accountFailed && postSuccessAction.type === "replace") {
        router.replace(postSuccessAction.href);
      } else {
        router.refresh();
      }
    } catch {
      setState("error");
      setMessage("Calendar events could not be captured. Try syncing again.");
    }
  }, [autoSync, router, setupMode, connectionId, teamId]);

  useEffect(() => {
    if (!autoSync || autoSyncAttempted.current) {
      return;
    }

    autoSyncAttempted.current = true;
    void syncCalendar();
  }, [autoSync, syncCalendar]);

  function connectCalendar() {
    setState("connecting");
    setMessage(null);
    window.location.href = getCalendarConnectHref(setupMode);
  }

  async function disconnectCalendar() {
    const confirmed = window.confirm(
      "Disconnect your calendar? Future scheduled calendar bots will be removed. Existing meeting transcripts will stay.",
    );

    if (!confirmed) {
      return;
    }

    setState("disconnecting");
    setMessage(null);

    try {
      const response = await fetch("/api/calendar/disconnect", {
        method: "POST",
        ...(connectionId ? {
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ connectionId, teamId }),
        } : {}),
      });

      if (!response.ok) {
        throw new Error("Calendar disconnect failed");
      }

      setState("needs_connection");
      setMessage("Calendar disconnected. Existing meeting transcripts were kept.");
      router.refresh();
    } catch {
      setState("error");
      setMessage("Calendar could not be disconnected.");
    }
  }

  const needsConnection = state === "needs_connection" || !connected;
  const isBusy =
    state === "syncing" ||
    state === "connecting" ||
    state === "disconnecting";
  const buttonLabel =
    state === "syncing"
      ? "Syncing..."
      : state === "connecting"
        ? "Opening Google..."
        : needsConnection
          ? "Connect calendar"
          : "Sync calendar";

  return (
    <div
      className={cn(
        "flex flex-col gap-2",
        size === "sm" ? "items-end" : "items-stretch",
      )}
    >
      <div className="flex items-center justify-end">
        {needsConnection ? (
          <Button
            type="button"
            onClick={connectCalendar}
            disabled={isBusy}
            size={size}
            variant={connectVariant}
          >
            <CalendarCheck data-icon="inline-start" />
            {buttonLabel}
          </Button>
        ) : (
          <div className="flex items-center">
            <Button
              type="button"
              onClick={syncCalendar}
              disabled={isBusy}
              size={size}
              variant="outline"
              className="rounded-r-none"
            >
              <RefreshCw data-icon="inline-start" />
              {buttonLabel}
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    aria-label="Calendar options"
                    className="-ml-px rounded-l-none px-2"
                    disabled={isBusy}
                    size={size}
                    type="button"
                    variant="outline"
                  />
                }
              >
                <ChevronDown />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-60">
                <DropdownMenuItem disabled={isBusy} onClick={connectCalendar}>
                  <Plus />
                  Connect another Google account
                </DropdownMenuItem>
                {multipleAccounts ? (
                  <DropdownMenuItem
                    onClick={() => router.push("/settings/team#connected-accounts")}
                  >
                    <Settings2 />
                    Manage accounts
                  </DropdownMenuItem>
                ) : (
                  <DropdownMenuItem
                    disabled={isBusy}
                    onClick={() => void disconnectCalendar()}
                    variant="destructive"
                  >
                    <Unplug />
                    {state === "disconnecting"
                      ? "Disconnecting..."
                      : "Disconnect calendar"}
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}
      </div>
      {message ? (
        <p
          role={showAccounts ? "alert" : "status"}
          className={cn(
            "flex items-start gap-1.5",
            size === "sm" ? "max-w-xs text-xs leading-5" : "text-sm",
            state === "error" || showAccounts ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {state === "error" || showAccounts || needsConnection ? (
            <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
          ) : (
            <CalendarCheck className="mt-0.5 size-3.5 shrink-0" />
          )}
          <span className="min-w-0 wrap-anywhere">
            {message}
            {showAccounts ? (
              <> <a className="underline" href="/settings/team#connected-accounts">Manage accounts</a></>
            ) : null}
          </span>
        </p>
      ) : null}
    </div>
  );
}
