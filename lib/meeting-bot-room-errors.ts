// Errors shared by the meeting bot room lock and its callers. This module has
// no database imports so route handlers and tests can use it directly.

export const MEETING_BOT_ROOM_BUSY_MESSAGE =
  "Another request for this call is still finishing. Try again in a few seconds.";

// Shown when a bot is already in the call but its meeting cannot be shared
// with the requester. Do not name the owner, the meeting, or why access was
// refused, and do not offer a path around an explicit removal.
export const MEETING_BOT_ACCESS_DENIED_MESSAGE =
  "This call already has a bot, but its meeting isn't shared with you. Ask the person who added the bot for access, or check that you pasted the full invite link.";

export class MeetingBotRoomBusyError extends Error {
  readonly retryAfterSeconds = 5;

  constructor(options?: { cause?: unknown }) {
    super(MEETING_BOT_ROOM_BUSY_MESSAGE, options);
    this.name = "MeetingBotRoomBusyError";
  }
}

export class MeetingBotAccessDeniedError extends Error {
  constructor() {
    super(MEETING_BOT_ACCESS_DENIED_MESSAGE);
    this.name = "MeetingBotAccessDeniedError";
  }
}

export function meetingBotRoomBusyResponse(error: MeetingBotRoomBusyError) {
  return Response.json(
    { code: "meeting_bot_busy", error: error.message, retryable: true },
    { status: 409, headers: { "Retry-After": String(error.retryAfterSeconds) } },
  );
}

export function meetingBotAccessDeniedResponse() {
  return Response.json(
    { code: "existing_meeting_bot_private", error: MEETING_BOT_ACCESS_DENIED_MESSAGE },
    { status: 409 },
  );
}
