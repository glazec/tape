/** Comparable form of a speaker or person name; mirrors app_private.person_name_key. */
export function personNameKey(label: string | null | undefined) {
  const value = label?.trim();
  if (!value || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return null;
  if (/^(speaker\s*\d+|speaker [a-z]( · ai inferred)?|unknown speaker|unknown|guest|participant)$/i.test(value)) return null;
  return value.toLowerCase().replace(/[._-]+/g, " ").replace(/\s+/g, " ").trim() || null;
}

export function inferredSpeakerName(label: string | null | undefined) {
  return label?.match(/^(Speaker [A-Z]) · AI inferred$/)?.[1] ?? null;
}
