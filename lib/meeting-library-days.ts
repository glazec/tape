export const MEETING_LIBRARY_TIME_ZONE_COOKIE = "meeting-library-time-zone";

export function orderMeetingLibraryDays<T extends { startedAt: string }>(
  meetings: T[],
  now: Date,
  timeZone?: string,
): T[] {
  const options: Intl.DateTimeFormatOptions = {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    timeZone,
  };
  let formatDay: Intl.DateTimeFormat["format"];
  try {
    formatDay = new Intl.DateTimeFormat("sv-SE", options).format;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    formatDay = new Intl.DateTimeFormat("sv-SE", { ...options, timeZone: "UTC" }).format;
  }

  const today = formatDay(now);
  return meetings
    .map((meeting) => ({ meeting, day: formatDay(new Date(meeting.startedAt)) }))
    .sort((left, right) => {
      // Today and future days ascend. Past days follow, most recent first.
      const leftPast = left.day < today;
      const rightPast = right.day < today;
      if (leftPast !== rightPast) return leftPast ? 1 : -1;
      return leftPast
        ? right.day.localeCompare(left.day)
        : left.day.localeCompare(right.day);
    })
    .map(({ meeting }) => meeting);
}
