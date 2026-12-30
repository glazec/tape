import { createHash } from "node:crypto";

type LiveRevisionPart = {
  id: string;
  status: string;
  botState?: string | null;
  hasRecallBot?: boolean;
  activeLocalRecorders?: Array<{ userId: string }>;
};

/**
 * Produces an opaque digest of all live capture signals across a meeting (and
 * any composed parts) so polling refreshes whenever bot state, recording
 * status, or the active set of local recorders changes.
 */
export function buildMeetingLiveRevision(parts: LiveRevisionPart[]): string {
  const normalized = [...parts]
    .sort((left, right) => left.id.localeCompare(right.id))
    .map((part) => {
      const recorderIds = [
        ...new Set(
          (part.activeLocalRecorders ?? []).map((recorder) => recorder.userId),
        ),
      ].sort();
      return [
        part.id,
        part.status,
        part.botState ?? "",
        part.hasRecallBot ? "1" : "0",
        recorderIds.join(","),
      ].join(":");
    })
    .join("|");

  return createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

export function sanitizeSharedRecorderName(name: string | null): string | null {
  const trimmed = name?.trim();
  if (!trimmed || trimmed.includes("@")) {
    return null;
  }
  return trimmed;
}
