import type { PoolClient } from "pg";
import { MeetingCompositionError } from "@/lib/meeting-composition-error";
import { z } from "zod";

import { getCurrentUser } from "@/lib/auth";
import { getOrCreateWorkspaceForSessionUser, assertCanCreateMeetings } from "@/lib/workspace";
import { MeetingBotOrganizationError, selectMeetingBotChoice } from "@/lib/meeting-bot-selection";
import { resolveBotProfileForMeeting } from "@/lib/meeting-bot-record-profile";
import {
  createScheduledMeetingBot,
  findScheduledMeetingBotCalendarCandidates,
  markMeetingBotFailed,
  markMeetingBotScheduled,
} from "@/lib/meeting-bot-records";
import {
  findActiveMeetingBot,
  shareActiveMeetingBot,
  withMeetingBotRoomLock,
  type ActiveMeetingBot,
} from "@/lib/meeting-bot-room";
import {
  MeetingBotAccessDeniedError,
  MeetingBotRoomBusyError,
  meetingBotAccessDeniedResponse,
  meetingBotRoomBusyResponse,
} from "@/lib/meeting-bot-room-errors";
import { joinScheduledMeetingBotNow } from "@/lib/meeting-bot-join";
import {
  findMeetingBotRecoveryCandidates,
  prepareMeetingBotRecovery,
} from "@/lib/meeting-bot-recovery";
import {
  buildAppUrl,
  detectBotSupportedMeetingPlatform,
  resolveMeetingJoinUrl,
} from "@/lib/meeting-links";
import {
  getMeetingBotMetadata,
  getTeamBotProfile,
  getMeetingBotRecallCreateInput,
} from "@/lib/meeting-bot-profile";
import { RecallBotSchedulingError, scheduleRecallBot } from "@/lib/vendors/recall";
import { retireScheduledRecallBot } from "@/lib/meeting-bot-retirement";
import { SharedOnlyAccessError } from "@/lib/access-errors";
import { providerCreditErrorResponse } from "@/lib/provider-credit";
import { createTelemetryErrorContext } from "@/lib/telemetry/error-context";

export const runtime = "nodejs";

const requestSchema = z
  .strictObject({
    teamId: z.uuid().optional(),
    organizationDomain: z.string().max(253).optional(),
    calendarEventId: z.uuid().optional(),
    createSeparateMeeting: z.boolean().optional(),
    showExistingBot: z.boolean().optional(),
    confirmAdditionalBotFor: z.uuid().optional(),
    meetingUrl: z.url(),
    recoveryMeetingId: z.uuid().optional(),
  })
  .refine(
    (value) =>
      [
        Boolean(value.calendarEventId),
        value.createSeparateMeeting === true,
        Boolean(value.recoveryMeetingId),
        Boolean(value.confirmAdditionalBotFor),
      ].filter(Boolean).length <= 1,
    { message: "Choose one meeting destination" },
  );

type RecallBotResponse = {
  id?: unknown;
};

export async function POST(request: Request) {
  const user = await getCurrentUser();

  if (!user) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const body = await request.json().catch(() => null);
  const result = requestSchema.safeParse(body);

  if (!result.success) {
    return Response.json({ error: "Invalid meeting link" }, { status: 400 });
  }

  const platform = detectBotSupportedMeetingPlatform(result.data.meetingUrl);

  if (!platform) {
    return Response.json(
      { error: "Unsupported meeting link" },
      { status: 400 },
    );
  }

  const meetingUrl = await resolveMeetingJoinUrl(result.data.meetingUrl);
  const isRecovery = Boolean(result.data.recoveryMeetingId);
  const hasMeetingChoice = Boolean(
    result.data.calendarEventId ||
    result.data.createSeparateMeeting ||
    result.data.recoveryMeetingId,
  );
  try {
    let workspace = await getOrCreateWorkspaceForSessionUser(user,
      result.data.recoveryMeetingId ? { meetingId: result.data.recoveryMeetingId } : { ignoreSelection: true });
    let organizationDomain: string | undefined;
    if (!isRecovery) {
      const selection = await selectMeetingBotChoice(workspace, result.data);
      if (selection.choices) {
        return Response.json({ code: "bot_organization_required", botChoices: selection.choices }, { status: 409 });
      }
      workspace = selection.workspace;
      organizationDomain = selection.organizationDomain;
    }
    await assertCanCreateMeetings(workspace);

    const room = { teamId: workspace.teamId, meetingUrl };
    const confirmation = result.data.confirmAdditionalBotFor;
    return await withMeetingBotRoomLock(room, async (client) => {
      const existingBot = await findActiveMeetingBot(client, room);
      if (existingBot) {
        const shared = await shareActiveMeetingBot(client, existingBot, {
          ...room,
          userId: workspace.userId,
        });
        if (!shared) {
          return meetingBotAccessDeniedResponse();
        }

        const canAddAnother = !existingBot.starts_later && !existingBot.hasOtherBot;
        if (confirmation !== existingBot.id || !canAddAnother) {
          if (result.data.showExistingBot || confirmation) {
            return existingMeetingBotResponse(existingBot, workspace.userId);
          }
          return Response.json({
            botId: existingBot.recall_bot_id,
            meetingId: existingBot.id,
            meetingUrl,
            platform,
            status: existingBot.starts_later ? "scheduled" : "joining",
          });
        }
      } else if (confirmation) {
        return Response.json({
          code: "existing_bot_ended",
          error: "The other bot has left this call. Select Add meeting bot again to send a new one. Your link is still filled in.",
        }, { status: 409 });
      }

      return createAndDispatchMeetingBot({
        choice: confirmation ? { meetingUrl, createSeparateMeeting: true } : result.data,
        hasMeetingChoice: Boolean(confirmation) || hasMeetingChoice,
        isRecovery,
        meetingUrl,
        organizationDomain,
        platform,
        roomClient: client,
        user,
        workspace,
      });
    });
  } catch (error) {
    return handleMeetingCreationError(error, user.id, platform);
  }
}

async function createAndDispatchMeetingBot({
  choice, hasMeetingChoice, isRecovery, meetingUrl, organizationDomain, platform, roomClient, user, workspace,
}: {
  choice: z.infer<typeof requestSchema>;
  hasMeetingChoice: boolean;
  isRecovery: boolean;
  meetingUrl: string;
  organizationDomain?: string;
  platform: NonNullable<ReturnType<typeof detectBotSupportedMeetingPlatform>>;
  roomClient: PoolClient;
  user: NonNullable<Awaited<ReturnType<typeof getCurrentUser>>>;
  workspace: Awaited<ReturnType<typeof getOrCreateWorkspaceForSessionUser>>;
}) {
  let scheduledMeeting: {
    meetingId: string;
    teamId: string;
    startAt?: string;
    recallBotId?: string;
    reusedBot?: ActiveMeetingBot;
    reusedBotStatus?: "scheduled" | "joining";
    resumeRecording?: boolean;
    continued?: boolean;
  };
  let skipUnconfirmedCalendarMatch = false;
  let scheduledRecallBotId: string | null = null;

  try {
    if (!hasMeetingChoice) {
      const now = new Date();
      const [calendarMeetings, recentMeetings] = await Promise.all([
        findScheduledMeetingBotCalendarCandidates({
          now,
          sessionUser: user,
          workspace,
        }),
        findMeetingBotRecoveryCandidates({ now, sessionUser: user, workspace }),
      ]);
      const recentCalendarEventIds = new Set(
        recentMeetings.flatMap((meeting) =>
          meeting.calendarEventId ? [meeting.calendarEventId] : [],
        ),
      );
      const potentialMeetings = [
        ...recentMeetings.map((meeting) => ({
          action:
            meeting.mode === "resume" ? ("resume" as const) : ("join" as const),
          endedAt: meeting.endedAt,
          id: meeting.id,
          kind: "recent" as const,
          startedAt: meeting.startedAt,
          title: meeting.title,
        })),
        ...calendarMeetings
          .filter(
            (meeting) => !recentCalendarEventIds.has(meeting.calendarEventId),
          )
          .map((meeting) => ({
            action: meeting.action,
            endedAt: meeting.endedAt,
            id: meeting.calendarEventId,
            kind: "calendar" as const,
            startedAt: meeting.startedAt,
            title: meeting.title,
          })),
      ];
      const nearbyMeetings = selectBackToBackMeetings(potentialMeetings, now);
      skipUnconfirmedCalendarMatch = potentialMeetings.length > 0;

      if (nearbyMeetings.length > 0) {
        return Response.json(
          {
            code: "potential_meetings_detected",
            potentialMeetings: nearbyMeetings,
          },
          { status: 409 },
        );
      }
    }

    scheduledMeeting = choice.recoveryMeetingId
      ? await prepareMeetingBotRecovery({
          meetingId: choice.recoveryMeetingId,
          meetingUrl,
          platform,
          sessionUser: user,
          workspace,
        })
      : await createScheduledMeetingBot({
          ...(choice.calendarEventId
            ? { calendarEventId: choice.calendarEventId }
            : {}),
          sessionUser: user,
          workspace,
          organizationDomain,
          roomClient,
          meetingUrl,
          platform,
          ...(choice.createSeparateMeeting || skipUnconfirmedCalendarMatch
            ? { skipCalendarMatch: true }
            : {}),
        });
  } catch (error) {
    return handleMeetingCreationError(error, user.id, platform);
  }

  if (scheduledMeeting.continued) return Response.json({ meetingId: scheduledMeeting.meetingId, status: "joining", meetingUrl, platform });

  if (scheduledMeeting.reusedBotStatus) {
    // A bot found only after calendar matching is shown the same way as one
    // found by room, so the requester can open it instead of being moved.
    if (choice.showExistingBot && scheduledMeeting.reusedBot) {
      return existingMeetingBotResponse(scheduledMeeting.reusedBot, workspace.userId);
    }
    return Response.json({
      botId: scheduledMeeting.recallBotId,
      meetingId: scheduledMeeting.meetingId,
      meetingUrl,
      platform,
      status: scheduledMeeting.reusedBotStatus,
    });
  }

  if (scheduledMeeting.recallBotId) {
    try {
      const joinedMeeting = await joinScheduledMeetingBotNow({
        meetingId: scheduledMeeting.meetingId,
        sessionUser: user,
      });

      return Response.json({
        botId: joinedMeeting.botId,
        meetingId: scheduledMeeting.meetingId,
        meetingUrl,
        platform,
        status: "joining",
      });
    } catch (error) {
      console.error("meeting_link_scheduling_failure", {
        errorMessage: getErrorMessage(error),
        meetingId: scheduledMeeting.meetingId,
        phase: "join_existing_bot",
        platform,
        telemetry: createTelemetryErrorContext({
          error,
          eventName: "meeting_link_scheduling_failure",
          handled: true,
          operation: "meeting.bot.join",
          source: "server",
        }),
        userId: user.id,
      });

      const billingResponse = botBillingErrorResponse(error);
      if (billingResponse) return billingResponse;

      return Response.json(
        { error: "Meeting bot could not join" },
        { status: 502 },
      );
    }
  }

  try {
    const botProfile = isRecovery
      ? await resolveBotProfileForMeeting(scheduledMeeting.meetingId)
      : await getTeamBotProfile(scheduledMeeting.teamId, organizationDomain || undefined);
    const bot = (await scheduleRecallBot({
      meetingUrl,
      ...getMeetingBotRecallCreateInput(botProfile),
      ...(scheduledMeeting.startAt
        ? { startAt: scheduledMeeting.startAt }
        : {}),
      webhookUrl: buildAppUrl("/api/recall/webhook"),
      metadata: {
        ...getMeetingBotMetadata(botProfile),
        meetingId: scheduledMeeting.meetingId,
        ...(scheduledMeeting.resumeRecording
          ? { resumeRecording: "true" }
          : {}),
      },
    })) as RecallBotResponse;

    if (typeof bot.id !== "string") {
      throw new Error("Recall bot response missing id");
    }

    scheduledRecallBotId = bot.id;
    await markMeetingBotScheduled({
      meetingId: scheduledMeeting.meetingId,
      recallBotId: bot.id,
      botName: botProfile.botName,
    });
    scheduledRecallBotId = null;

    return Response.json({
      botId: bot.id,
      meetingId: scheduledMeeting.meetingId,
      meetingUrl,
      platform,
      status: isRecovery || !scheduledMeeting.startAt ? "joining" : "scheduled",
    });
  } catch (error) {
    if (scheduledRecallBotId) {
      await retireScheduledRecallBot(scheduledRecallBotId).catch(
        () => undefined,
      );
    }

    console.error("meeting_link_scheduling_failure", {
      errorMessage: getErrorMessage(error),
      meetingId: scheduledMeeting.meetingId,
      phase: "schedule_recall_bot",
      platform,
      telemetry: createTelemetryErrorContext({
        error,
        eventName: "meeting_link_scheduling_failure",
        handled: true,
        operation: "meeting.bot.schedule",
        source: "server",
      }),
      userId: user.id,
    });
    await markMeetingBotFailed({ meetingId: scheduledMeeting.meetingId });

    const billingResponse = botBillingErrorResponse(error);
    if (billingResponse) return billingResponse;

    return Response.json({ error: "Meeting bot unavailable" }, { status: 502 });
  }
}

function existingMeetingBotResponse(bot: ActiveMeetingBot, userId: string) {
  // A scheduled bot has not joined yet, and a room that already has more than
  // one bot should not gain another from this shortcut.
  const addAnotherUnavailable = bot.starts_later
    ? "scheduled" as const
    : bot.hasOtherBot
      ? "multiple_bots" as const
      : null;

  return Response.json({
    code: "existing_meeting_bot",
    activeBot: {
      meetingId: bot.id,
      status: bot.bot_status,
      canAddAnother: addAnotherUnavailable === null,
      access: bot.owner_user_id === userId ? "owner" : "shared",
      ...(addAnotherUnavailable ? { addAnotherUnavailable } : {}),
    },
  }, { status: 409 });
}

function handleMeetingCreationError(error: unknown, userId: string, platform: string) {
  // Expected room outcomes, not scheduling failures.
  if (error instanceof MeetingBotRoomBusyError) return meetingBotRoomBusyResponse(error);
  if (error instanceof MeetingBotAccessDeniedError) return meetingBotAccessDeniedResponse();
  console.error("meeting_link_scheduling_failure", {
    errorMessage: getErrorMessage(error),
    phase: "create_meeting",
    platform,
    telemetry: createTelemetryErrorContext({
      error,
      eventName: "meeting_link_scheduling_failure",
      handled: true,
      operation: "meeting.bot.create",
      source: "server",
    }),
    userId,
  });
  if (error instanceof MeetingCompositionError) return Response.json({ error: error.message }, { status: error.status });
  const response = handleMeetingLinkError(error);

  if (response) {
    return response;
  }

  return Response.json({ error: "Meeting unavailable" }, { status: 500 });
}

type PotentialMeeting = {
  action: "join" | "resume" | "schedule";
  endedAt: string | null;
  id: string;
  kind: "calendar" | "recent";
  startedAt: string;
  title: string;
};

function selectBackToBackMeetings(meetings: PotentialMeeting[], now: Date) {
  const nowMs = now.getTime();
  const candidates = meetings.flatMap((meeting) => {
    const startedAt = new Date(meeting.startedAt).getTime();
    const endedAt = meeting.endedAt
      ? new Date(meeting.endedAt).getTime()
      : startedAt + 60 * 60 * 1_000;

    return Number.isFinite(startedAt) && Number.isFinite(endedAt)
      ? [{ ...meeting, endedAtMs: endedAt, startedAtMs: startedAt }]
      : [];
  });
  const previous = candidates
    .filter((meeting) => meeting.endedAtMs <= nowMs)
    .sort((left, right) => right.endedAtMs - left.endedAtMs)[0];
  const current = candidates
    .filter(
      (meeting) => meeting.startedAtMs <= nowMs && meeting.endedAtMs > nowMs,
    )
    .sort((left, right) => right.startedAtMs - left.startedAtMs)[0];
  const next = candidates
    .filter((meeting) => meeting.startedAtMs > nowMs)
    .sort((left, right) => left.startedAtMs - right.startedAtMs)[0];
  const seen = new Set<string>();

  return [
    previous ? { ...previous, timing: "past" as const } : null,
    current ? { ...current, timing: "current" as const } : null,
    next ? { ...next, timing: "future" as const } : null,
  ].flatMap((meeting) => {
    if (!meeting || seen.has(`${meeting.kind}:${meeting.id}`)) {
      return [];
    }

    seen.add(`${meeting.kind}:${meeting.id}`);
    return [
      {
        action: meeting.action,
        endedAt: meeting.endedAt,
        id: meeting.id,
        kind: meeting.kind,
        startedAt: meeting.startedAt,
        timing: meeting.timing,
        title: meeting.title,
      },
    ];
  });
}

function botBillingErrorResponse(error: unknown) {
  if (!(error instanceof RecallBotSchedulingError) || error.status !== 402) {
    return null;
  }

  return Response.json(
    {
      code: "bot_provider_payment_required",
      error: "Tape couldn’t add the bot because the team’s recording account needs more credits. To record now, use Tape Desktop on your Mac. Ask your Tape admin to add credits.",
    },
    { status: 402 },
  );
}

function handleMeetingLinkError(error: unknown) {
  if (error instanceof MeetingBotOrganizationError) {
    return Response.json({ error: error.message }, { status: 403 });
  }
  const creditResponse = botBillingErrorResponse(error) ?? providerCreditErrorResponse(error);

  if (creditResponse) {
    return creditResponse;
  }

  if (error instanceof SharedOnlyAccessError) {
    return Response.json(
      { error: "Shared users cannot add meetings" },
      { status: 403 },
    );
  }

  return null;
}

function getErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : "Unknown meeting link error";
}
