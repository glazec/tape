export const SPEAKER_INFERENCE_TIMEOUT_SECONDS = 75;

const genericSpeakerLabel = /^(?:speaker[\s_-]*(?:\d+|[a-z])|unknown(?: speaker)?|guest|participant)$/i;

export function isUnattributedManualTranscript(speakers: Iterable<string | null | undefined>) {
  const labels = new Set<string>();
  for (const speaker of speakers) {
    const label = speaker?.trim().toLowerCase();
    if (label) labels.add(label);
  }
  return labels.size <= 1 && [...labels].every(label => genericSpeakerLabel.test(label));
}
