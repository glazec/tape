import { captureAmplitudeClientEvent } from "@/lib/amplitude/client";
import { trackImageView, type ImageEntry } from "@/lib/telemetry/meeting-images";
import { appLabelClassName } from "@/components/app-label";
import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Images, LoaderCircle, X } from "kubai-icons-react/line";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { formatTimestamp, type TranscriptSegment } from "@/components/transcript-timing";

export type MeetingVisualAsset = {
  id: string;
  capturedAt: string | null;
  timestampMs: number | null;
  url: string;
};

export const INLINE_VISUAL_ASSET_LIMIT = 1;

export function formatVisualAssetTimestamp(asset: MeetingVisualAsset) {
  if (asset.timestampMs !== null) {
    return formatTimestamp(asset.timestampMs);
  }

  if (asset.capturedAt) {
    return new Date(asset.capturedAt).toLocaleTimeString([], {
      hour: "numeric",
      minute: "2-digit",
    });
  }

  return "unknown time";
}

export type VisualAssetPlacements = {
  bySegmentId: Map<string, number[]>;
  leading: number[];
};

export function getVisualAssetPlacements(
  segments: TranscriptSegment[],
  visualAssets: MeetingVisualAsset[],
): VisualAssetPlacements {
  const bySegmentId = new Map<string, number[]>();
  const leading: number[] = [];

  visualAssets.forEach((asset, assetIndex) => {
    if (asset.timestampMs === null) {
      return;
    }

    let targetSegmentId: string | null = null;

    for (const segment of segments) {
      if (segment.startMs > asset.timestampMs) {
        break;
      }

      targetSegmentId = segment.id;
    }

    if (targetSegmentId === null) {
      leading.push(assetIndex);
      return;
    }

    const existing = bySegmentId.get(targetSegmentId);

    if (existing) {
      existing.push(assetIndex);
      return;
    }

    bySegmentId.set(targetSegmentId, [assetIndex]);
  });

  return { bySegmentId, leading };
}

export function MeetingVisualTimeline({
  onOpenGallery,
  visualAssets,
}: {
  onOpenGallery: () => void;
  visualAssets: MeetingVisualAsset[];
}) {
  if (visualAssets.length === 0) {
    return null;
  }

  // Frames appear beside the moment they were captured, so the top of the
  // transcript only offers the whole gallery.
  return (
    <section aria-label="Meeting images" className="mb-6">
      <button
        aria-label="Browse all captured images"
        className="inline-flex items-center gap-1.5 rounded-sm text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        onClick={onOpenGallery}
        title="Browse all captured images"
        type="button"
      >
        <Images aria-hidden="true" className="size-3.5" />
        Meeting images
        <span className="tabular-nums text-foreground">
          {visualAssets.length} captured
        </span>
      </button>
    </section>
  );
}

export function MeetingVisualGalleryOverview({
  onClose,
  onOpenAsset,
  visualAssets,
}: {
  onClose: () => void;
  onOpenAsset: (assetIndex: number) => void;
  visualAssets: MeetingVisualAsset[];
}) {
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const previousFocus = document.activeElement as HTMLElement | null;
    const previousOverflow = document.body.style.overflow;

    document.body.style.overflow = "hidden";
    closeButtonRef.current?.focus();

    return () => {
      document.body.style.overflow = previousOverflow;
      previousFocus?.focus();
    };
  }, []);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        onClose();
      }
    }

    document.addEventListener("keydown", handleKeyDown);

    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  return (
    <div
      aria-label="Captured image overview"
      aria-modal="true"
      className="fixed inset-0 z-50 overflow-y-auto bg-background"
      role="dialog"
    >
      <header className="sticky top-0 z-10 border-b bg-background/95 px-4 py-4 backdrop-blur md:px-8">
        <div className="mx-auto flex max-w-[1800px] items-center justify-between gap-4">
          <div>
            <p className={appLabelClassName}>
              Meeting images
            </p>
            <h2 className="mt-1 text-xl font-semibold">
              {visualAssets.length} captured
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Scroll to review every image. Select one for a focused view.
            </p>
          </div>
          <Button
            aria-label="Close image overview"
            onClick={onClose}
            ref={closeButtonRef}
            size="icon"
            title="Close image overview"
            type="button"
            variant="outline"
          >
            <X />
          </Button>
        </div>
      </header>

      <div className="mx-auto grid max-w-[1800px] gap-4 p-4 sm:grid-cols-2 md:p-8 2xl:grid-cols-3">
        {visualAssets.map((asset, assetIndex) => {
          const timestampLabel = formatVisualAssetTimestamp(asset);

          return (
            <button
              aria-label={`Open image from ${timestampLabel}`}
              className="group overflow-hidden rounded-xl border bg-background text-left outline-none transition-[translate,box-shadow] motion-safe:hover:-translate-y-0.5 hover:shadow-lg focus-visible:ring-3 focus-visible:ring-ring/50"
              key={asset.id}
              onClick={() => onOpenAsset(assetIndex)}
              type="button"
            >
              <span className="block aspect-video overflow-hidden bg-muted">
                {/* eslint-disable-next-line @next/next/no-img-element -- protected image routes need browser auth cookies */}
                <img
                  alt=""
                  className="h-full w-full object-cover transition-[scale] duration-200 motion-safe:group-hover:scale-[1.01]"
                  loading="lazy"
                  src={asset.url}
                />
              </span>
              <span className="flex items-center justify-between gap-3 px-4 py-3">
                <span className="text-sm font-semibold">
                  Image {assetIndex + 1}
                </span>
                <span className="text-sm font-medium text-muted-foreground">
                  {timestampLabel}
                </span>
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function MeetingVisualLightbox({
  assetIndex,
  entry = "inline",
  visitId,
  onClose,
  onNavigate,
  onShowInTranscript,
  visualAssets,
}: {
  assetIndex: number;
  entry?: ImageEntry;
  visitId?: string;
  onClose: () => void;
  onNavigate: (assetIndex: number) => void;
  onShowInTranscript: (asset: MeetingVisualAsset) => void;
  visualAssets: MeetingVisualAsset[];
}) {
  const asset = visualAssets[assetIndex];
  const hasPrevious = assetIndex > 0;
  const hasNext = assetIndex < visualAssets.length - 1;
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  // A newly mounted image must load again even when navigating A → B → A.
  const [image, setImage] = useState({ id: asset?.id, status: "loading" });
  if (image.id !== asset?.id) {
    setImage({ id: asset?.id, status: "loading" });
  }
  const isAssetLoading = image.status === "loading";
  const didAssetFail = image.status === "failed";

  useEffect(() => {
    if (image.status !== "loaded") return;
    return trackImageView(entry, assetIndex + 1, visitId);
  }, [image.id, image.status, assetIndex, entry, visitId]);

  useEffect(() => {
    const previousFocus = document.activeElement as HTMLElement | null;
    const previousOverflow = document.body.style.overflow;

    document.body.style.overflow = "hidden";
    closeButtonRef.current?.focus();

    return () => {
      document.body.style.overflow = previousOverflow;
      previousFocus?.focus();
    };
  }, []);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        onClose();
        return;
      }

      if (event.key === "ArrowLeft" && assetIndex > 0) {
        onNavigate(assetIndex - 1);
        return;
      }

      if (event.key === "ArrowRight" && assetIndex < visualAssets.length - 1) {
        onNavigate(assetIndex + 1);
      }
    }

    document.addEventListener("keydown", handleKeyDown);

    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [assetIndex, onClose, onNavigate, visualAssets.length]);

  if (!asset) {
    return null;
  }

  return (
    <div
      aria-label="Meeting image gallery"
      aria-modal="true"
      className="fixed inset-0 z-50 flex bg-background/95 p-3 backdrop-blur md:p-6"
      role="dialog"
    >
      <div className="flex min-h-0 w-full flex-col gap-3">
        <div className="flex min-h-10 flex-wrap items-center justify-between gap-3">
          <div>
            <p className={appLabelClassName}>
              Meeting images
            </p>
            <p className="mt-1 text-sm font-semibold">
              Image from {formatVisualAssetTimestamp(asset)}
              <span className="ml-2 font-medium text-muted-foreground">
                {assetIndex + 1} of {visualAssets.length}
              </span>
            </p>
          </div>
          <div className="flex items-center gap-2">
            {asset.timestampMs !== null ? (
              <Button
                onClick={() => {
                  captureAmplitudeClientEvent("tape_image_to_transcript", { entry, position: assetIndex + 1, visit_id: visitId });
                  onShowInTranscript(asset);
                }}
                size="sm"
                type="button"
                variant="outline"
              >
                Show in transcript
              </Button>
            ) : null}
            <Button
              aria-label="Close image gallery"
              onClick={onClose}
              ref={closeButtonRef}
              size="icon"
              title="Close image gallery"
              type="button"
              variant="outline"
            >
              <X />
            </Button>
          </div>
        </div>
        <div
          aria-busy={isAssetLoading}
          className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded-xl border bg-neutral-950 p-2 md:p-5"
        >
          {/* eslint-disable-next-line @next/next/no-img-element -- protected image routes need browser auth cookies */}
          <img
            alt=""
            className={cn(
              "h-full max-h-full w-full object-contain transition-opacity duration-150",
              isAssetLoading || didAssetFail ? "opacity-0" : "opacity-100",
            )}
            key={asset.id}
            onError={() => {
              setImage({ id: asset.id, status: "failed" });
              captureAmplitudeClientEvent("tape_image_load_failed", { entry, position: assetIndex + 1, visit_id: visitId });
            }}
            onLoad={() => {
              setImage({ id: asset.id, status: "loaded" });
            }}
            src={asset.url}
          />
          {isAssetLoading ? (
            <div
              aria-live="polite"
              className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-sm font-medium text-neutral-200"
              role="status"
            >
              <LoaderCircle aria-hidden="true" className="size-5 motion-safe:animate-spin" />
              <span>
                Loading image {assetIndex + 1} of {visualAssets.length}
              </span>
            </div>
          ) : null}
          {didAssetFail ? (
            <p
              className="absolute inset-0 flex items-center justify-center text-sm font-medium text-neutral-200"
              role="alert"
            >
              Image could not be loaded
            </p>
          ) : null}
          {hasPrevious ? (
            <Button
              aria-label="Previous image"
              className="absolute left-3 top-1/2 -translate-y-1/2 shadow-sm"
              onClick={() => onNavigate(assetIndex - 1)}
              size="icon"
              type="button"
              variant="secondary"
            >
              <ChevronLeft />
            </Button>
          ) : null}
          {hasNext ? (
            <Button
              aria-label="Next image"
              className="absolute right-3 top-1/2 -translate-y-1/2 shadow-sm"
              onClick={() => onNavigate(assetIndex + 1)}
              size="icon"
              type="button"
              variant="secondary"
            >
              <ChevronRight />
            </Button>
          ) : null}
        </div>
        <div className="flex gap-2 overflow-x-auto pb-1">
          {visualAssets.map((thumbnailAsset, thumbnailIndex) => {
            const timestampLabel = formatVisualAssetTimestamp(thumbnailAsset);

            return (
              <button
                aria-current={
                  thumbnailIndex === assetIndex ? "true" : undefined
                }
                aria-label={`View image from ${timestampLabel}`}
                className={cn(
                  "w-28 shrink-0 overflow-hidden rounded-md border-2 bg-background text-left outline-none transition-opacity focus-visible:ring-3 focus-visible:ring-ring/50",
                  thumbnailIndex === assetIndex
                    ? "border-primary opacity-100"
                    : "border-transparent opacity-60 hover:opacity-100",
                )}
                key={thumbnailAsset.id}
                onClick={() => onNavigate(thumbnailIndex)}
                type="button"
              >
                <span className="block aspect-video overflow-hidden bg-muted">
                  {/* eslint-disable-next-line @next/next/no-img-element -- protected image routes need browser auth cookies */}
                  <img
                    alt=""
                    className="h-full w-full object-cover"
                    loading="lazy"
                    src={thumbnailAsset.url}
                  />
                </span>
                <span className="block px-2 py-1 text-xs font-medium text-muted-foreground">
                  {timestampLabel}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
