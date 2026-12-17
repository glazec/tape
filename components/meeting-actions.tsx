"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Check,
  ChevronDown,
  Copy,
  Download,
  MoreHorizontal,
  Merge as Combine,
  Link2,
  CloudUpload as UploadCloud,
  Trash as Trash2,
} from "kubai-icons-react/line";

import { MeetingLinkReplaceDialog } from "@/components/meeting-link-replace-dialog";
import { MeetingMergeDialog } from "@/components/meeting-merge-dialog";
import { MeetingRecoveryUploadPanel } from "@/components/meeting-recovery-upload-panel";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";

import { Button, buttonVariants } from "@/components/ui/button";

type MeetingActionsProps = {
  audioExportUrls?: string[];
  canDelete?: boolean;
  canReplaceAudio?: boolean;
  canReplaceLink?: boolean;
  canMerge?: boolean;
  meetingUrl?: string | null;
  meetingTitle?: string;
  hasAudio?: boolean;
  hasTranscript?: boolean;
  meetingId: string;
  imageCount?: number;
  instanceId?: string;
};

type ExportFormat = "transcript" | "mp3" | "images";

export function MeetingActions({
  audioExportUrls,
  canDelete = true,
  canReplaceAudio = false,
  canReplaceLink = false,
  canMerge = false,
  meetingUrl = null,
  meetingTitle = "This meeting",
  hasAudio = true,
  hasTranscript = true,
  meetingId,
  imageCount = 0,
  instanceId = "default",
}: MeetingActionsProps) {
  const router = useRouter();
  const actionsMenuRef = useRef<HTMLDetailsElement>(null);
  const actionsTriggerRef = useRef<HTMLElement>(null);
  const [isMergeOpen, setIsMergeOpen] = useState(false);
  const [isReplaceOpen, setIsReplaceOpen] = useState(false);
  const [isLinkOpen, setIsLinkOpen] = useState(false);
  const [isReplacing, setIsReplacing] = useState(false);
  const exportMenuRef = useRef<HTMLDivElement>(null);
  const [isExportMenuOpen, setIsExportMenuOpen] = useState(false);
  const [selectedExportFormats, setSelectedExportFormats] = useState<
    Record<ExportFormat, boolean>
  >({
    images: imageCount > 0,
    mp3: hasAudio,
    transcript: hasTranscript,
  });
  const [isDeleting, setIsDeleting] = useState(false);
  const [isCopying, setIsCopying] = useState(false);
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied">("idle");
  const [error, setError] = useState<string | null>(null);
  const encodedMeetingId = encodeURIComponent(meetingId);
  const exportMenuId = `meeting-export-menu-${instanceId}-${meetingId}`;
  const textExportUrl = `/api/meetings/${encodedMeetingId}/export?format=text`;
  const mp3ExportUrl = `/api/meetings/${encodedMeetingId}/export?format=mp3`;
  const mp3ExportUrls =
    audioExportUrls && audioExportUrls.length > 0
      ? audioExportUrls
      : [mp3ExportUrl];
  const imagesExportUrl = `/api/meetings/${encodedMeetingId}/export?format=images`;
  const includeImages = imageCount > 0 && selectedExportFormats.images;
  const hasSelectedExport =
    (hasTranscript && selectedExportFormats.transcript) ||
    (hasAudio && selectedExportFormats.mp3) ||
    includeImages;
  const hasExportableContent = hasAudio || hasTranscript || imageCount > 0;

  useEffect(() => {
    if (!isExportMenuOpen) {
      return;
    }

    function closeOnOutsideClick(event: MouseEvent) {
      if (
        event.target instanceof Node &&
        !exportMenuRef.current?.contains(event.target)
      ) {
        setIsExportMenuOpen(false);
      }
    }

    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setIsExportMenuOpen(false);
      }
    }

    document.addEventListener("mousedown", closeOnOutsideClick);
    document.addEventListener("keydown", closeOnEscape);

    return () => {
      document.removeEventListener("mousedown", closeOnOutsideClick);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [isExportMenuOpen]);

  function downloadFile(url: string) {
    const link = document.createElement("a");
    link.href = url;
    link.rel = "noopener";
    document.body.append(link);
    link.click();
    link.remove();
  }

  function toggleExportFormat(format: ExportFormat) {
    setSelectedExportFormats((current) => ({
      ...current,
      [format]: !current[format],
    }));
  }

  function exportSelected() {
    if (!hasSelectedExport) {
      return;
    }

    const urls = [
      ...(hasTranscript && selectedExportFormats.transcript
        ? [textExportUrl]
        : []),
      ...(hasAudio && selectedExportFormats.mp3 ? mp3ExportUrls : []),
      ...(includeImages ? [imagesExportUrl] : []),
    ];

    urls.forEach((url, index) => {
      window.setTimeout(() => downloadFile(url), index * 100);
    });
    setIsExportMenuOpen(false);
  }

  async function copyTranscript() {
    setIsCopying(true);
    setCopyStatus("idle");
    setError(null);

    try {
      const response = await fetch(textExportUrl);

      if (!response.ok) {
        setError("Could not copy transcript.");
        return;
      }

      await navigator.clipboard.writeText(await response.text());
      setCopyStatus("copied");
      window.setTimeout(() => setCopyStatus("idle"), 2000);
    } catch {
      setError("Could not copy transcript.");
    } finally {
      setIsCopying(false);
    }
  }

  async function deleteMeeting() {
    if (!window.confirm("Delete this meeting?")) {
      return;
    }

    setIsDeleting(true);
    setError(null);

    const response = await fetch(`/api/meetings/${encodedMeetingId}`, {
      method: "DELETE",
    });

    if (!response.ok) {
      setIsDeleting(false);
      setError("Could not delete this meeting.");
      return;
    }

    router.push("/dashboard");
    router.refresh();
  }

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-0.5">
      {hasExportableContent ? (
        <div className="relative" ref={exportMenuRef}>
          <Button
            aria-controls={isExportMenuOpen ? exportMenuId : undefined}
            aria-expanded={isExportMenuOpen}
            aria-haspopup="menu"
            className="text-muted-foreground"
            onClick={() => {
              if (actionsMenuRef.current) actionsMenuRef.current.open = false;
              setIsExportMenuOpen((current) => !current);
            }}
            type="button"
            variant="ghost"
          >
            <Download data-icon="inline-start" />
            Export
            <ChevronDown data-icon="inline-end" />
          </Button>
          <div
            aria-label="Export options"
            className="absolute right-0 z-20 mt-2 w-56 rounded-lg border bg-popover p-2 text-sm text-popover-foreground shadow-lg"
            hidden={!isExportMenuOpen}
            id={exportMenuId}
            role="menu"
          >
            {hasTranscript ? (
              <label className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-2 hover:bg-muted">
                <input
                  checked={selectedExportFormats.transcript}
                  className="size-4 rounded border-input accent-primary"
                  onChange={() => toggleExportFormat("transcript")}
                  type="checkbox"
                />
                <span className="font-medium">Transcript</span>
              </label>
            ) : null}
            {hasAudio ? (
              <label className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-2 hover:bg-muted">
                <input
                  checked={selectedExportFormats.mp3}
                  className="size-4 rounded border-input accent-primary"
                  onChange={() => toggleExportFormat("mp3")}
                  type="checkbox"
                />
                <span className="font-medium">MP3</span>
              </label>
            ) : null}
            {imageCount > 0 ? (
              <label className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-2 hover:bg-muted">
                <input
                  checked={selectedExportFormats.images}
                  className="size-4 rounded border-input accent-primary"
                  onChange={() => toggleExportFormat("images")}
                  type="checkbox"
                />
                <span className="font-medium">Images ({imageCount})</span>
              </label>
            ) : null}
            <Button
              className="mt-2 w-full"
              disabled={!hasSelectedExport}
              onClick={exportSelected}
              type="button"
            >
              <Download data-icon="inline-start" />
              Download selected
            </Button>
          </div>
        </div>
      ) : null}
      {hasTranscript ? (
        <Button
          className="text-muted-foreground"
          disabled={isCopying}
          onClick={copyTranscript}
          type="button"
          variant="ghost"
        >
          {copyStatus === "copied" ? (
            <Check data-confirm="" data-icon="inline-start" />
          ) : (
            <Copy data-icon="inline-start" />
          )}
          {copyStatus === "copied" ? "Copied" : "Copy"}
        </Button>
      ) : null}
      {canDelete || canReplaceAudio || canReplaceLink || canMerge ? (
        <details className="group relative" ref={actionsMenuRef}>
          <summary
            ref={actionsTriggerRef}
            aria-label="More meeting actions"
            onClick={() => setIsExportMenuOpen(false)}
            className={`${buttonVariants({ size: "icon", variant: "ghost" })} min-h-11 min-w-11 list-none text-muted-foreground`}
          >
            <MoreHorizontal />
            <span className="sr-only">More meeting actions</span>
          </summary>
          <div className="absolute right-0 z-20 mt-2 w-52 rounded-lg border bg-popover p-1.5 text-popover-foreground shadow-lg">
            {canMerge ? (
              <Button className="min-h-11 w-full justify-start" onClick={() => {
                if (actionsMenuRef.current) actionsMenuRef.current.open = false;
                setIsMergeOpen(true);
              }} type="button" variant="ghost">
                <Combine data-icon="inline-start" />Merge meetings
              </Button>
            ) : null}
            {canReplaceLink ? (
              <Button
                className="min-h-11 w-full justify-start"
                onClick={() => {
                  if (actionsMenuRef.current)
                    actionsMenuRef.current.open = false;
                  setIsLinkOpen(true);
                }}
                type="button"
                variant="ghost"
              >
                <Link2 data-icon="inline-start" />
                Change meeting link
              </Button>
            ) : null}
            {canReplaceAudio ? (
              <Button
                className="w-full justify-start"
                onClick={() => {
                  if (actionsMenuRef.current)
                    actionsMenuRef.current.open = false;
                  setIsReplaceOpen(true);
                }}
                type="button"
                variant="ghost"
              >
                <UploadCloud data-icon="inline-start" />
                Replace audio
              </Button>
            ) : null}
            {canDelete ? (
              <Button
                className="w-full justify-start text-destructive hover:bg-destructive/10 hover:text-destructive"
                disabled={isDeleting}
                onClick={deleteMeeting}
                type="button"
                variant="ghost"
              >
                <Trash2 data-icon="inline-start" />
                {isDeleting ? "Deleting" : "Delete meeting"}
              </Button>
            ) : null}
          </div>
        </details>
      ) : null}
      {canMerge ? <MeetingMergeDialog meetingId={meetingId} title={meetingTitle} open={isMergeOpen} onOpenChange={setIsMergeOpen} finalFocus={actionsTriggerRef} /> : null}
      {canReplaceLink ? (
        <MeetingLinkReplaceDialog
          currentMeetingUrl={meetingUrl}
          finalFocus={actionsTriggerRef}
          meetingId={meetingId}
          onOpenChange={setIsLinkOpen}
          open={isLinkOpen}
        />
      ) : null}
      {isReplaceOpen ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!isReplacing) setIsReplaceOpen(open);
          }}
        >
          <DialogContent
            className="max-h-[85dvh] overflow-y-auto"
            finalFocus={actionsTriggerRef}
          >
            <DialogTitle>Replace audio</DialogTitle>
            <DialogDescription className="mb-4">
              Upload the correct recording to replace this meeting’s audio and
              transcript. The title and sharing stay the same.
            </DialogDescription>
            <MeetingRecoveryUploadPanel
              meetingId={meetingId}
              onBusyChange={setIsReplacing}
              onComplete={() => {
                setIsReplacing(false);
                setIsReplaceOpen(false);
              }}
              replaceAudio
            />
            <Button
              className="mt-4"
              disabled={isReplacing}
              onClick={() => setIsReplaceOpen(false)}
              variant="outline"
            >
              Cancel
            </Button>
          </DialogContent>
        </Dialog>
      ) : null}
      {error ? (
        <p className="basis-full text-sm font-medium text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
