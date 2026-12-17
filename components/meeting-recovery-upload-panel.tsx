"use client";

import {
  ChangeEvent,
  DragEvent,
  FormEvent,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { useRouter } from "next/navigation";
import {
  CircleAlert as AlertCircle,
  CircleCheck as CheckCircle2,
  FileAudio,
  FileText,
  CloudUpload as UploadCloud,
  X,
} from "kubai-icons-react/line";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { RecordingFilePicker } from "@/components/recording-file-picker";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  AudioBatchSignInRequiredError,
  uploadAudioBatch,
} from "@/lib/browser-audio-batch";
import {
  readMediaFileDurationMs,
  waitForRecordingDurationMs,
} from "@/lib/recording-duration";
import {
  audioUploadMediaAccept,
  getUploadMediaFromFile,
  isUploadMediaSizeAllowed,
  MAX_AUDIO_BATCH_FILES,
  transcriptUploadAccept,
  transcriptUploadFormatsLabel,
} from "@/lib/upload-media";
import { cn } from "@/lib/utils";

type RecoveryState =
  | "idle"
  | "uploading-audio"
  | "uploading-transcript"
  | "complete"
  | "error";

type RecoveryQueuedResponse = {
  redirectTo?: string;
};

type MeetingContentSource = "audio" | "transcript";

export function MeetingRecoveryUploadPanel({
  meetingId,
  replaceAudio = false,
  onBusyChange,
  onComplete,
}: {
  meetingId: string;
  replaceAudio?: boolean;
  onBusyChange?: (busy: boolean) => void;
  onComplete?: () => void;
}) {
  const router = useRouter();
  const titleId = useId();
  const audioInputId = useId();
  const transcriptInputId = useId();
  const transcriptTextId = useId();
  const audioFormId = useId();
  const transcriptFormId = useId();
  const transcriptFileInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const [isDragging, setIsDragging] = useState(false);
  const [state, setState] = useState<RecoveryState>("idle");
  const [source, setSource] = useState<MeetingContentSource | null>(
    replaceAudio ? "audio" : null,
  );
  const [message, setMessage] = useState<string | null>(null);
  const [signInRequired, setSignInRequired] = useState(false);
  const [audioFiles, setAudioFiles] = useState<File[]>([]);
  const audioDurationPromisesRef = useRef<Promise<number | undefined>[]>([]);
  const [transcriptFile, setTranscriptFile] = useState<File | null>(null);
  const [transcriptText, setTranscriptText] = useState("");

  function resetMessage() {
    setState("idle");
    setMessage(null);
    setSignInRequired(false);
  }

  function selectAudioFiles(files: File[]) {
    if (isBusy || state === "complete") return;

    setAudioFiles(files);
    audioDurationPromisesRef.current = files.map((file) =>
      readMediaFileDurationMs(file),
    );
    resetMessage();
  }

  function removeAudioFile(indexToRemove: number) {
    if (isBusy || state === "complete") return;

    setAudioFiles((current) =>
      current.filter((_, index) => index !== indexToRemove),
    );
    audioDurationPromisesRef.current = audioDurationPromisesRef.current.filter(
      (_, index) => index !== indexToRemove,
    );
    resetMessage();
  }

  function handleTranscriptFileChange(event: ChangeEvent<HTMLInputElement>) {
    selectTranscriptFile(event.currentTarget.files?.[0] ?? null);
  }

  function selectTranscriptFile(file: File | null) {
    if (isBusy) return;

    setTranscriptFile(file);
    if (file) {
      setTranscriptText("");
    }
    resetMessage();
  }

  function handleTranscriptTextChange(event: ChangeEvent<HTMLTextAreaElement>) {
    const text = event.currentTarget.value;

    setTranscriptText(text);
    if (text && transcriptFile) {
      setTranscriptFile(null);
      if (transcriptFileInputRef.current) {
        transcriptFileInputRef.current.value = "";
      }
    }
    resetMessage();
  }

  async function handleAudioSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isBusy || state === "complete") return;
    setState("uploading-audio");
    setMessage(null);
    setSignInRequired(false);

    if (audioFiles.length === 0 || audioFiles.some((file) => file.size === 0)) {
      showError("Select a recording file first");
      return;
    }

    if (audioFiles.length > MAX_AUDIO_BATCH_FILES) {
      showError(`Choose up to ${MAX_AUDIO_BATCH_FILES} audio files`);
      return;
    }

    if (audioFiles.some((file) => !isUploadMediaSizeAllowed(file.size))) {
      showError("Each recording file must be 1 GB or smaller");
      return;
    }

    const uploadMedia = audioFiles.map((file) => getUploadMediaFromFile(file));

    if (uploadMedia.some((media) => !media || media.kind !== "audio")) {
      showError("Only MP3, M4A, and WebM files are supported");
      return;
    }

    try {
      if (audioFiles.length > 1) {
        const durations = await Promise.all(audioDurationPromisesRef.current);

        if (durations.some((durationMs) => !durationMs)) {
          showError("The length of every audio file must be readable");
          return;
        }

        const queuedResult = await uploadAudioBatch({
          completePath: `/api/meetings/${encodeURIComponent(
            meetingId,
          )}/uploads/audio/batch/complete`,
          files: audioFiles.map((file, index) => ({
            durationMs: durations[index] as number,
            file,
            uploadMedia: uploadMedia[index]!,
          })),
          signPath: `/api/meetings/${encodeURIComponent(
            meetingId,
          )}/uploads/audio/batch/sign`,
          stagePath: `/api/meetings/${encodeURIComponent(
            meetingId,
          )}/uploads/audio/batch`,
          startedAt: new Date().toISOString(),
        });

        setState("complete");
        setMessage(
          `${audioFiles.length} recordings uploaded. Transcription started`,
        );
        router.replace(queuedResult.redirectTo ?? `/meetings/${meetingId}`);
        router.refresh();
        onComplete?.();
        return;
      }

      const durationMs = await waitForRecordingDurationMs(
        audioDurationPromisesRef.current[0] ?? null,
      );
      const queuedResult = await uploadRecoveryAudio({
        durationMs,
        file: audioFiles[0]!,
        meetingId,
        uploadMedia: uploadMedia[0]!,
      });

      setState("complete");
      setMessage("Recording uploaded. Transcription started");
      router.replace(queuedResult.redirectTo ?? `/meetings/${meetingId}`);
      router.refresh();
      onComplete?.();
    } catch (error) {
      if (
        error instanceof SignInRequiredError ||
        error instanceof AudioBatchSignInRequiredError
      ) {
        setSignInRequired(true);
      }

      showError("Recording upload failed");
    }
  }

  async function handleTranscriptSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isBusy || state === "complete") return;
    setState("uploading-transcript");
    setMessage(null);
    setSignInRequired(false);

    if (
      !transcriptText.trim() &&
      (!transcriptFile || transcriptFile.size === 0)
    ) {
      showError("Add transcript text or choose a transcript file");
      return;
    }

    try {
      const formData = new FormData();

      if (transcriptText.trim()) {
        formData.set("transcriptText", transcriptText.trim());
      }

      if (transcriptFile) {
        formData.set("transcript-file", transcriptFile);
      }

      const response = await fetch(
        `/api/meetings/${meetingId}/uploads/transcript`,
        {
          method: "POST",
          body: formData,
        },
      );

      if (response.status === 401) {
        throw new SignInRequiredError();
      }

      if (!response.ok) {
        throw new Error("Transcript upload failed");
      }

      setState("complete");
      setMessage("Transcript added");
      router.refresh();
      onComplete?.();
    } catch (error) {
      if (error instanceof SignInRequiredError) {
        setSignInRequired(true);
      }

      showError("Transcript upload failed");
    }
  }

  function showError(nextMessage: string) {
    setState("error");
    setMessage(nextMessage);
  }

  const audioUploading = state === "uploading-audio";
  const transcriptUploading = state === "uploading-transcript";
  const isBusy = audioUploading || transcriptUploading;
  const dropAreaProps = {
    onDragEnter(event: DragEvent<HTMLDivElement>) {
      event.preventDefault();
      if (isBusy || !event.dataTransfer.types.includes("Files")) return;
      dragDepthRef.current += 1;
      setIsDragging(true);
    },
    onDragOver(event: DragEvent<HTMLDivElement>) {
      event.preventDefault();
      event.dataTransfer.dropEffect = isBusy ? "none" : "copy";
    },
    onDragLeave(event: DragEvent<HTMLDivElement>) {
      event.preventDefault();
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) setIsDragging(false);
    },
    onDrop(event: DragEvent<HTMLDivElement>) {
      event.preventDefault();
      dragDepthRef.current = 0;
      setIsDragging(false);
      const files = Array.from(event.dataTransfer.files);
      if (isBusy || files.length === 0) return;
      if (source === "audio") {
        selectAudioFiles(files);
      } else {
        if (files.length > 1) {
          showError("Choose one transcript file at a time");
          return;
        }
        if (transcriptFileInputRef.current)
          transcriptFileInputRef.current.value = "";
        selectTranscriptFile(files[0]);
      }
    },
    className: cn(
      "flex flex-col gap-2 rounded-xl border-2 border-dashed bg-background p-3",
      isDragging ? "border-foreground/40" : "border-border",
    ),
  };

  useEffect(() => {
    onBusyChange?.(isBusy);
  }, [isBusy, onBusyChange]);

  return (
    <Card
      aria-label={replaceAudio ? "Replacement audio upload" : undefined}
      aria-labelledby={replaceAudio ? undefined : titleId}
      className={cn(
        // One tonal plate, no ring. In the replace-audio dialog the dialog is
        // already the surface, so the panel sits bare inside it.
        "shadow-none ring-0",
        replaceAudio ? "bg-transparent py-0 [--card-spacing:0px]" : "rounded-2xl bg-muted py-5",
      )}
      role="region"
      size="sm"
    >
      {!replaceAudio ? (
        <CardHeader className="px-5">
          <div className="flex items-start justify-between gap-3">
            <div>
              <CardTitle id={titleId}>Add meeting content</CardTitle>
              <CardDescription>
                Choose the source you already have.
              </CardDescription>
            </div>
            <span
              aria-hidden="true"
              className="flex size-8 items-center justify-center rounded-full bg-background text-muted-foreground"
            >
              <UploadCloud className="size-4" />
            </span>
          </div>
        </CardHeader>
      ) : null}
      <CardContent className={cn("space-y-4", !replaceAudio && "px-5")}>
        {!replaceAudio ? (
          <div
            aria-label="Meeting content source"
            className="grid grid-cols-2 gap-3"
            role="group"
          >
            <button
              aria-controls={audioFormId}
              aria-expanded={source === "audio"}
              aria-label="Audio recording"
              aria-pressed={source === "audio"}
              className={cn(
                "rounded-xl bg-background/50 p-3 text-left outline-none transition-colors hover:bg-background focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50",
                source === "audio" && "bg-background shadow-sm",
              )}
              disabled={isBusy}
              onClick={() => {
                setSource("audio");
                resetMessage();
              }}
              type="button"
            >
              <UploadCloud
                className={cn(
                  "size-4",
                  source === "audio" ? "text-foreground" : "text-muted-foreground",
                )}
              />
              <span className="mt-2 block text-sm font-semibold">
                Audio recording
              </span>
              <span className="mt-1 block text-xs leading-5 text-muted-foreground">
                Upload and transcribe automatically
              </span>
            </button>
            <button
              aria-controls={transcriptFormId}
              aria-expanded={source === "transcript"}
              aria-label="Transcript"
              aria-pressed={source === "transcript"}
              className={cn(
                "rounded-xl bg-background/50 p-3 text-left outline-none transition-colors hover:bg-background focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50",
                source === "transcript" && "bg-background shadow-sm",
              )}
              disabled={isBusy}
              onClick={() => {
                setSource("transcript");
                resetMessage();
              }}
              type="button"
            >
              <FileText
                className={cn(
                  "size-4",
                  source === "transcript"
                    ? "text-foreground"
                    : "text-muted-foreground",
                )}
              />
              <span className="mt-2 block text-sm font-semibold">
                Transcript
              </span>
              <span className="mt-1 block text-xs leading-5 text-muted-foreground">
                Paste text or upload a file
              </span>
            </button>
          </div>
        ) : null}

        {source === "audio" ? (
          <form
            className="space-y-4"
            id={audioFormId}
            onSubmit={handleAudioSubmit}
          >
            <div
              {...dropAreaProps}
              className={cn(
                "flex flex-col rounded-xl bg-background transition-colors",
                audioFiles.length > 0 && !isDragging
                  ? "gap-3 border border-border p-4 shadow-xs"
                  : "gap-2 border-2 border-dashed p-4",
                isDragging
                  ? "border-foreground/40 bg-muted/30"
                  : audioFiles.length === 0 && "border-border",
              )}
            >
              {audioFiles.length > 0 && !isDragging ? (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-xs font-medium text-muted-foreground">
                      {audioFiles.length > 1
                        ? `Selected recordings (${audioFiles.length}) · plays in order`
                        : "Selected recording"}
                    </p>
                    <RecordingFilePicker
                      accept={audioUploadMediaAccept}
                      disabled={isBusy || state === "complete"}
                      hasSelection
                      id={audioInputId}
                      label="Audio files"
                      name="meeting-recovery-audio"
                      onSelect={selectAudioFiles}
                      selectionClassName="text-muted-foreground hover:text-foreground"
                      selectionLabel={
                        audioFiles.length > 1 ? "Change files" : "Change file"
                      }
                      selectionVariant="ghost"
                    />
                  </div>
                  <ol className="space-y-2">
                    {audioFiles.map((file, index) => (
                      <li
                        className="flex items-center gap-3 rounded-lg border border-border/70 bg-muted/40 px-3 py-2.5"
                        key={`${file.name}:${file.size}:${index}`}
                      >
                        <span
                          aria-hidden="true"
                          className="flex size-8 shrink-0 items-center justify-center rounded-md bg-background text-xs font-semibold tabular-nums text-foreground shadow-2xs"
                        >
                          {audioFiles.length > 1 ? (
                            index + 1
                          ) : (
                            <FileAudio className="size-4" />
                          )}
                        </span>
                        <div className="min-w-0 flex-1">
                          <p className="break-all text-sm font-medium leading-5 text-foreground">
                            {file.name}
                          </p>
                          <p className="text-xs text-muted-foreground">
                            {formatFileSize(file.size)}
                            {getFileExtensionLabel(file.name)
                              ? ` · ${getFileExtensionLabel(file.name)}`
                              : ""}
                          </p>
                        </div>
                        <Button
                          aria-label={`Remove ${file.name}`}
                          className="size-7 shrink-0 text-muted-foreground hover:text-foreground"
                          disabled={isBusy || state === "complete"}
                          onClick={() => removeAudioFile(index)}
                          size="icon-xs"
                          type="button"
                          variant="ghost"
                        >
                          <X className="size-3.5" />
                        </Button>
                      </li>
                    ))}
                  </ol>
                </>
              ) : (
                <>
                  <p
                    className={
                      isDragging
                        ? "text-sm font-medium text-foreground"
                        : "hidden text-sm [@media(hover:hover)]:block"
                    }
                    aria-live="polite"
                  >
                    {isDragging
                      ? "Drop audio files here"
                      : "Drag and drop audio files here, or choose files below."}
                  </p>
                  <RecordingFilePicker
                    accept={audioUploadMediaAccept}
                    disabled={isBusy || state === "complete"}
                    hasSelection={false}
                    id={audioInputId}
                    label="Audio files"
                    name="meeting-recovery-audio"
                    onSelect={selectAudioFiles}
                  />
                  <p className="text-xs text-muted-foreground">
                    MP3, M4A, or WebM · 1 GB maximum per file · files play in
                    the order shown
                  </p>
                </>
              )}
            </div>
            <Button type="submit" disabled={isBusy} size="sm" variant="ink">
              <UploadCloud data-icon="inline-start" />
              {audioUploading
                ? "Uploading..."
                : replaceAudio
                  ? "Replace audio"
                  : audioFiles.length > 1
                    ? "Upload audio files"
                    : "Upload audio"}
            </Button>
          </form>
        ) : null}

        {source === "transcript" ? (
          <form
            className="space-y-4"
            id={transcriptFormId}
            onSubmit={handleTranscriptSubmit}
          >
            <div className="flex flex-col gap-2">
              <Label htmlFor={transcriptTextId}>Paste transcript</Label>
              <textarea
                className="min-h-28 w-full resize-y rounded-lg border border-input bg-background px-2.5 py-2 text-sm outline-none transition-colors placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50"
                disabled={isBusy}
                id={transcriptTextId}
                name="transcriptText"
                onChange={handleTranscriptTextChange}
                placeholder="Paste transcript text"
                rows={5}
                value={transcriptText}
              />
            </div>
            <div className="flex justify-center" aria-hidden="true">
              <span className="text-xs text-muted-foreground">or</span>
            </div>
            <div
              {...dropAreaProps}
              className={cn(
                "flex flex-col rounded-xl bg-background transition-colors",
                transcriptFile && !isDragging
                  ? "gap-3 border border-border p-4 shadow-xs"
                  : "gap-2 border-2 border-dashed p-3",
                isDragging
                  ? "border-foreground/40 bg-muted/30"
                  : !transcriptFile && "border-border",
              )}
            >
              <Label htmlFor={transcriptInputId}>Transcript file</Label>
              {transcriptFile && !isDragging ? (
                <div className="flex items-center gap-3 rounded-lg border border-border/70 bg-muted/40 px-3 py-2.5">
                  <span
                    aria-hidden="true"
                    className="flex size-8 shrink-0 items-center justify-center rounded-md bg-background text-foreground shadow-2xs"
                  >
                    <FileText className="size-4" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="break-all text-sm font-medium leading-5 text-foreground">
                      {transcriptFile.name}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {formatFileSize(transcriptFile.size)}
                      {getFileExtensionLabel(transcriptFile.name)
                        ? ` · ${getFileExtensionLabel(transcriptFile.name)}`
                        : ""}
                    </p>
                  </div>
                  <Button
                    aria-label={`Remove ${transcriptFile.name}`}
                    className="size-7 shrink-0 text-muted-foreground hover:text-foreground"
                    disabled={isBusy}
                    onClick={() => {
                      if (transcriptFileInputRef.current) {
                        transcriptFileInputRef.current.value = "";
                      }
                      selectTranscriptFile(null);
                    }}
                    size="icon-xs"
                    type="button"
                    variant="ghost"
                  >
                    <X className="size-3.5" />
                  </Button>
                </div>
              ) : (
                <p className="text-sm" aria-live="polite">
                  {isDragging
                    ? "Drop transcript file here"
                    : "Drag and drop a transcript file here, or choose a file below."}
                </p>
              )}
              <Input
                accept={transcriptUploadAccept}
                className={cn("bg-background", transcriptFile && "sr-only")}
                disabled={isBusy}
                id={transcriptInputId}
                name="transcript-file"
                onChange={handleTranscriptFileChange}
                ref={transcriptFileInputRef}
                tabIndex={transcriptFile ? -1 : undefined}
                type="file"
              />
              {transcriptFile ? (
                <Button
                  className="self-start h-8 px-2.5 text-xs text-muted-foreground hover:text-foreground"
                  disabled={isBusy}
                  onClick={() => transcriptFileInputRef.current?.click()}
                  type="button"
                  variant="ghost"
                >
                  Change file
                </Button>
              ) : (
                <p className="text-xs text-muted-foreground">
                  {transcriptUploadFormatsLabel}
                </p>
              )}
            </div>
            <Button type="submit" disabled={isBusy} size="sm" variant="ink">
              <FileText data-icon="inline-start" />
              {transcriptUploading ? "Uploading..." : "Add transcript"}
            </Button>
          </form>
        ) : null}

        {message ? (
          <Alert variant={state === "error" ? "destructive" : "default"}>
            {state === "error" ? <AlertCircle /> : <CheckCircle2 />}
            <AlertTitle>
              {state === "error" ? "Could not add content" : "Content added"}
            </AlertTitle>
            <AlertDescription>
              {message}
              {signInRequired ? (
                <>
                  {" "}
                  <a href="/auth/sign-in">Sign in</a>
                </>
              ) : null}
            </AlertDescription>
          </Alert>
        ) : null}
      </CardContent>
    </Card>
  );
}

async function uploadRecoveryAudio({
  durationMs,
  file,
  meetingId,
  uploadMedia,
}: {
  durationMs?: number;
  file: File;
  meetingId: string;
  uploadMedia: { contentType: string; extension: string };
}) {
  const signResponse = await fetch("/api/upload", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      extension: uploadMedia.extension,
      contentType: uploadMedia.contentType,
      fileSize: file.size,
    }),
  });

  if (signResponse.status === 401) {
    throw new SignInRequiredError();
  }

  if (!signResponse.ok) {
    return uploadRecoveryAudioViaServer({ durationMs, file, meetingId });
  }

  const { uploadId, uploadUrl } = (await signResponse.json()) as {
    uploadId?: string;
    uploadUrl?: string;
  };

  if (!uploadId || !uploadUrl) {
    return uploadRecoveryAudioViaServer({ durationMs, file, meetingId });
  }

  const uploadedDirectly = await uploadDirectly(
    uploadUrl,
    file,
    uploadMedia.contentType,
  );

  if (!uploadedDirectly) {
    return uploadRecoveryAudioViaServer({ durationMs, file, meetingId });
  }

  const completeResponse = await fetch(
    `/api/meetings/${meetingId}/uploads/audio/complete`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        uploadId,
        extension: uploadMedia.extension,
        contentType: uploadMedia.contentType,
        ...(durationMs ? { durationMs } : {}),
      }),
    },
  );

  if (completeResponse.status === 401) {
    throw new SignInRequiredError();
  }

  if (!completeResponse.ok) {
    throw new Error("Audio upload completion failed");
  }

  return readRecoveryQueuedResponse(completeResponse);
}

async function uploadRecoveryAudioViaServer({
  durationMs,
  file,
  meetingId,
}: {
  durationMs?: number;
  file: File;
  meetingId: string;
}) {
  const formData = new FormData();
  formData.set("meeting-audio", file);
  if (durationMs) {
    formData.set("durationMs", String(durationMs));
  }

  const response = await fetch(`/api/meetings/${meetingId}/uploads/audio`, {
    method: "POST",
    body: formData,
  });

  if (response.status === 401) {
    throw new SignInRequiredError();
  }

  if (!response.ok) {
    throw new Error("Audio upload failed");
  }

  return readRecoveryQueuedResponse(response);
}

async function uploadDirectly(
  uploadUrl: string,
  file: File,
  contentType: string,
) {
  try {
    const uploadResponse = await fetch(uploadUrl, {
      method: "PUT",
      headers: { "content-type": contentType },
      body: file,
    });

    return uploadResponse.ok;
  } catch {
    return false;
  }
}

async function readRecoveryQueuedResponse(response: Response) {
  return (await response.json().catch(() => ({}))) as RecoveryQueuedResponse;
}

function formatFileSize(bytes: number) {
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${Math.round(bytes / 1024)} KB`;
  }
  return `${bytes} B`;
}

function getFileExtensionLabel(fileName: string) {
  const match = fileName.match(/\.([a-z0-9]{1,8})$/i);
  return match ? match[1].toUpperCase() : null;
}

class SignInRequiredError extends Error {}
