import { AsyncLocalStorage } from "node:async_hooks";
import { Suspense } from "react";
import * as Sentry from "@sentry/nextjs";
import type { WorkspaceContext } from "@/lib/workspace";
import { SilentRecording } from "./silent-recording";
import Link from "next/link";
import { PersonLink } from "@/components/person-link";
import { findPeopleByEmail, getMeetingTodoControls, isMeetingWorkspaceMember } from "@/lib/people";
import { MeetingComposedTranscripts } from "@/components/meeting-composed-transcripts";
import { getMeetingCompositionForWorkspace, composeMeetingForFollowup } from "@/lib/meeting-composition";
import { listShareRecipientSuggestions } from "@/lib/share-recipient-suggestions";
import { notFound } from "next/navigation";

import { AppShell } from "@/components/app-shell";
import { MeetingAutoRefresh } from "@/components/meeting-auto-refresh";
import { MeetingBotRecoveryPanel } from "@/components/meeting-bot-recovery-panel";
import { MeetingActions } from "@/components/meeting-actions";
import { canReplaceMeetingLink } from "@/lib/meeting-link-replacement-policy";
import { MeetingEntityLinks } from "@/components/meeting-entity-links";
import { MeetingHeaderMetadata } from "@/components/meeting-header-metadata";
import {
  getMeetingLiveState,
  MeetingLiveIndicator,
} from "@/components/meeting-live-indicator";
import { MeetingNotes } from "@/components/meeting-notes";
import { applyPreferredTranscriptLanguage } from "@/lib/preferred-transcript-language";
import { getUserLanguage } from "@/lib/user-language";
import { storedFollowupSchema, resolveTranslatedFollowupSubjects } from "@/lib/meeting-followup-source";
import { MeetingFollowup } from "@/components/meeting-followup";
import { MeetingRecoveryUploadPanel } from "@/components/meeting-recovery-upload-panel";
import { MeetingRecordingResume } from "@/components/meeting-recording-resume";
import { MeetingTitleEditor } from "@/components/meeting-title-editor";
import { MeetingViewTabs } from "@/components/meeting-view-tabs";
import { RelatedMeetingsCard } from "@/components/related-meetings-card";
import { MeetingShareButton } from "@/components/share-dialog";
import { TranscriptViewer } from "@/components/transcript-viewer";
import { requireCurrentUser } from "@/lib/auth-guards";
import {
  getCurrentMeetingFollowup,
  getConnectionsRevision,
  getCurrentMeetingConnectionIds,
  getCurrentMeetingConnections,
  getFollowupSourceHash,
  getFollowupSource,
  isFollowupReady,
} from "@/lib/meeting-followup-source";
import { getMeetingDisplayStatus, needsMoreSpeakerLabels } from "@/lib/meeting-display-status";
import { buildMeetingLiveRevision } from "@/lib/meeting-live-revision";
import {
  isMeetingBotRecoveryEligible,
} from "@/lib/meeting-bot-recovery-policy";
import { listActiveMeetingShares } from "@/lib/meeting-share-service";
import { getTranscriptViewerRenderKey } from "@/lib/meeting-transcript-render-key";
import {
  listMeetingDetailRelatedMeetingsForWorkspace,
} from "@/lib/meeting-queries";
import { canEditMeetingRelations } from "@/lib/meeting-relations";
import { moveRecordingTimestampToAppendedTimeline } from "@/lib/recording-part-offsets";
import { getOrganizationBotSettings } from "@/lib/organization-workspaces";
import { getTeamConfiguration } from "@/lib/team-configuration";
import { getOrCreateWorkspaceForSessionUser } from "@/lib/workspace";

export const dynamic = "force-dynamic";

export default async function MeetingPage({
  params,
  searchParams,
}: {
  params: Promise<{ meetingId: string }>;
  searchParams?: Promise<{ view?: string | string[] }>;
}) {
  const [user, { meetingId }, query] = await Promise.all([
    requireCurrentUser(),
    params,
    searchParams ?? Promise.resolve<{ view?: string | string[] }>({}),
  ]);
  const initialView = query.view === "transcript" ? "transcript" : "notes";
  const workspace = await getOrCreateWorkspaceForSessionUser(user, { meetingId });
  const composition = await getMeetingCompositionForWorkspace(workspace, meetingId);

  if (!composition) {
    notFound();
  }

  const meeting = composition.primary;
  const parts = composition.parts;
  const isComposed = parts.length > 1;
  const followupMeeting = composeMeetingForFollowup(composition);
  const latestPart = [...parts].sort((a,b) => Date.parse(b.lastRecordingEndedAt ?? "1970-01-01") - Date.parse(a.lastRecordingEndedAt ?? "1970-01-01"))[0];
  const hasActivePart = parts.some(part => ["scheduled", "recording"].includes(part.status));
  const canManage = meeting.canManage;
  const invitees = [...new Map(parts.flatMap(part => part.speakerSuggestions)
    .map(person => [person.email.trim().toLowerCase(), person])).values()];

  const followupSource = getFollowupSource(followupMeeting);
  const followupResult = getCurrentMeetingFollowup(followupMeeting);
  const followupSourceHash = getFollowupSourceHash(followupMeeting);
  // The transcript-complete job generates the followup shortly after a recording ends; give it
  // time before the page generates its own. Edits bump updatedAt, so key off the recording end.
  const recordingEndedAt = Date.parse(latestPart?.lastRecordingEndedAt ?? meeting.endedAt ?? "");
  const followupJobMayBeRunning = Number.isFinite(recordingEndedAt) && recordingEndedAt > new Date().getTime() - 20 * 60_000;
  const canShare = parts.some(part => part.segments.length > 0);
  const [{ domains: organizationDomains }, canOpenPeople] = await Promise.all([
    getOrganizationBotSettings(workspace.teamId),
    isMeetingWorkspaceMember(meetingId),
  ]);
  const participantPeople = canOpenPeople
    ? await findPeopleByEmail(workspace.teamId, invitees.map(person => person.email.trim()))
    : new Map<string, string>();
  const roster = new Map<string, MeetingParticipant>();
  for (const invitee of invitees) {
    const email = invitee.email.trim().toLowerCase();
    const personId = participantPeople.get(email) ?? null;
    roster.set(personId ?? email, { ...invitee, personId });
  }
  for (const part of parts) {
    for (const { personId, speaker } of part.segments) {
      if (!personId || !speaker) continue;
      const existing = roster.get(personId);
      if (existing?.name === speaker) continue;
      roster.set(personId, { personId, name: speaker, email: existing?.email ?? null });
    }
  }
  const participants = [...roster.values()];
  const [shareRecipients, activeShares, teamConfiguration] = canShare
    ? await Promise.all([
        listShareRecipientSuggestions(workspace),
        listActiveMeetingShares(meetingId),
        getTeamConfiguration(workspace.teamId),
      ])
    : [[], [], null];
  const preferredLanguage = await getUserLanguage(workspace.userId, teamConfiguration?.translationLanguage);
  const savedFollowup = storedFollowupSchema.safeParse(followupMeeting.aiFollowup);
  const todoControls = followupResult && savedFollowup.success && canOpenPeople
    ? await getMeetingTodoControls(meetingId, savedFollowup.data.result.todos) : [];
  const cachedFollowup = followupResult && savedFollowup.success ? savedFollowup.data.translations?.[preferredLanguage] : undefined;
  const translatedFollowup = cachedFollowup && followupResult ? resolveTranslatedFollowupSubjects(cachedFollowup, followupResult) : undefined;
  for (const part of parts) applyPreferredTranscriptLanguage(part, preferredLanguage);
  const primaryDisplayStatus = getMeetingDisplayStatus({
    botState: meeting.botState,
    needsSpeakerLabel: needsMoreSpeakerLabels(parts.map(part => part.speakerLabelCounts)),
    meetingStatus: meeting.status,
    transcriptJobStatus: meeting.transcriptJobStatus,
  });
  const liveState = getMeetingLiveState(parts);
  const liveRevision = buildMeetingLiveRevision(parts);
  const displayStatus = liveState?.kind === "recording" ? "recording"
    : liveState?.kind === "waiting_room" ? "waiting_room"
    : liveState || hasActivePart ? "scheduled"
    : !isComposed ? primaryDisplayStatus
    : parts.some(part => ["queued", "running"].includes(part.transcriptJobStatus ?? "") || part.status === "processing") ? "processing"
    : parts.some(part => part.status === "failed") ? "failed"
    : primaryDisplayStatus;
  const displayParts = parts.map(part => {
    const state = getMeetingLiveState([part]);
    if (!state) return part;
    const status: typeof part.status = state.kind === "recording" ? "recording" : "scheduled";
    return { ...part, status };
  });
  const recordingParts = meeting.recordingParts ?? [];
  const silentPart = liveState === null && parts.find(part => part.silentJobId);
  const headerStatus = silentPart && displayStatus === "failed" ? "Transcription paused" :
    displayStatus === "scheduled" && composition.sources.some(source => source.kind === "continuation" && source.status === "scheduled")
      ? "Waiting to join"
      : !isComposed && displayStatus === "processing" && !meeting.audioUrl && recordingParts.length < 2
        ? "Preparing recording"
        : formatStatus(displayStatus);
  const continuousVisualAssets =
    recordingParts.length > 1
      ? meeting.visualAssets.map((asset) => ({
          ...asset,
          timestampMs:
            asset.timestampMs === null
              ? null
              : moveRecordingTimestampToAppendedTimeline(
                  recordingParts,
                  asset.timestampMs,
                ),
        }))
      : meeting.visualAssets;
  const shouldOfferBotRecovery = liveState === null && !meeting.lastRecordingEndedAt && isMeetingBotRecoveryEligible({
    canManage,
    endedAt: meeting.endedAt,
    platform: meeting.platform,
    segmentCount: meeting.segments.length,
    startedAt: meeting.startedAt,
    status: primaryDisplayStatus,
    updatedAt: meeting.updatedAt,
  });
  // Keep the component mounted when its deadline passes so an open dialog can
  // explain expiry. The client hides its trigger and the API enforces the cutoff.
  const shouldOfferRecordingResume = liveState === null && canManage && !composition.parent && !hasActivePart
    && ["processing", "ready", "failed"].includes(meeting.status)
    && ["google_meet", "zoom"].includes(latestPart.platform)
    && Boolean(latestPart.lastRecordingEndedAt);
  const shouldOfferLocalRecorderGuidance =
    liveState === null &&
    canManage &&
    meeting.platform === "microsoft_teams" &&
    displayStatus === "scheduled";
  const canAddMeetingSource =
    liveState === null && (
      primaryDisplayStatus === "failed" ||
      primaryDisplayStatus === "missed" ||
      (meeting.platform === "in_person" && displayStatus === "scheduled") ||
      shouldOfferLocalRecorderGuidance
    );
  const latestActivityMs = Math.max(0, ...parts
    .filter(part => part.status !== "cancelled")
    .flatMap(part => [
      part.startedAt, part.endedAt, part.updatedAt, part.lastRecordingEndedAt,
      part.scheduledStartedAt, part.scheduledEndedAt,
    ].map(value => Date.parse(value ?? "") || 0)));
  const watchLiveRecordingUntil = latestActivityMs + 6 * 60 * 60_000;
  const shouldCenterMeetingSource =
    !isComposed && canManage &&
    liveState === null &&
    (canAddMeetingSource || shouldOfferBotRecovery) &&
    meeting.segments.length === 0 && meeting.visualAssets.length === 0;
  const renderShareButton = (instanceId: string) =>
    canShare ? (
      <MeetingShareButton
        allowRelated={canManage}
        canRemoveAccess={canManage}
        customAudience={
          teamConfiguration?.shareAudience
            ? {
                memberCount: teamConfiguration.shareAudience.emails.length,
                name: teamConfiguration.shareAudience.name,
              }
            : null
        }
        initialAccessPeople={meeting.accessPeople}
        initialShares={activeShares}
        instanceId={instanceId}
        meetingId={meetingId}
        note={
          isComposed
            ? "Sharing applies to this meeting. Recipients also need access to each original recording."
            : undefined
        }
        teamMembers={shareRecipients}
      />
    ) : null;
  const notesContent = (
    <>
      <MeetingNotes
        key={`${workspace.userId}:${meetingId}`}
        meetingId={meetingId}
        userId={workspace.userId}
        momentSources={displayParts.map(source => ({
          id: source.id,
          durationMs: source.durationMs,
          recordings: source.recordingParts ?? [],
          hasTranscript: source.segments.length > 0,
          recording: source.status === "recording",
        }))}
      />
      {isFollowupReady(followupMeeting) ? (
        <MeetingFollowup
          followupRevision={meeting.followupRevision}
          autoGenerate
          lastSpeakerEditMs={followupMeeting.lastSpeakerEditMs}
          waitForBackground={followupJobMayBeRunning}
          canGenerate={canManage}
          todoControls={todoControls}
          initialResult={translatedFollowup ?? followupResult}
          needsTranslation={!!followupResult && preferredLanguage !== "en" && !translatedFollowup}
          preferredLanguage={preferredLanguage}
          initialConnections={getCurrentMeetingConnections(followupMeeting)}
          initialConnectionsRevision={getConnectionsRevision(followupMeeting)}
          initialConnectionIds={getCurrentMeetingConnectionIds(followupMeeting)}
          organizationDomains={organizationDomains}
          participants={invitees}
          key={`${workspace.userId}:${meetingId}:${canManage}`}
          meetingId={meetingId}
          meetingTitle={followupMeeting.title}
          meetingStartedAt={followupSource.startedAt}
          segments={followupMeeting.segments.map(({ id, startMs, speaker, text, meetingSpeakerId, personId }) => ({ id, startMs, speaker, text, meetingSpeakerId, personId }))}
          sourceHash={followupSourceHash}
        />
      ) : null}
    </>
  );
  const transcriptContent = (
    <>
      {isComposed ? <>
        <p className="mb-5 text-sm text-muted-foreground">{parts.length} recordings. Each part keeps its original audio and sharing.</p>
        <MeetingComposedTranscripts meetings={displayParts} primaryMeetingId={meetingId} preferredTranslationLanguage={preferredLanguage} />
      </> : <TranscriptViewer
        audioParts={
          recordingParts.length > 1 ? recordingParts : undefined
        }
        audioUrl={meeting.audioUrl}
        meetingStatus={displayStatus}
        key={getTranscriptViewerRenderKey({
          displayStatus: primaryDisplayStatus,
          meetingId,
        })}
        meetingId={canManage ? meetingId : null}
        canOpenPeople={canOpenPeople}
        navigationMeetingId={meetingId}
        hideHeading
        afterSpeakers={
          <MeetingEntityLinks entities={meeting.entities} />
        }
        preferredTranslationLanguage={preferredLanguage}
        segments={meeting.segments}
        speakerAliases={meeting.speakerAliases}
        speakerSuggestions={meeting.speakerSuggestions}
        translationMeetingId={meetingId}
        translationLanguage={meeting.translationLanguage}
        translationSummary={meeting.translationSummary}
        visualAssets={continuousVisualAssets}
      />}

      {isComposed ? (
        <div className="mt-8">
          <MeetingEntityLinks entities={meeting.entities} />
        </div>
      ) : null}
    </>
  );
  return (
    <AppShell
      activeHref="/dashboard"
      amplitudeTeamId={workspace.teamId}
      canCreateMeetings={workspace.canCreateMeetings !== false}
      oneSignalExternalId={workspace.userId}
    >
      <div className="flex w-full min-w-0 flex-col gap-10 has-[[data-persistent-player]]:pb-48">
        <section data-meeting-header className="flex min-w-0 flex-wrap items-start gap-x-6">
          <MeetingAutoRefresh
            botState={meeting.botState}
            hasLiveActivity={liveState !== null || hasActivePart}
            liveRevision={liveRevision}
            meetingId={meeting.id}
            updatedAt={meeting.updatedAt}
            meetingStatus={meeting.status}
            segmentCount={meeting.segments.length}
            transcriptJobStatus={meeting.transcriptJobStatus}
            translationStatus={meeting.translationSummary.status}
            watchLiveRecordingUntil={watchLiveRecordingUntil}
          />
          <div className="order-2 ml-auto flex flex-wrap items-center justify-end gap-1 pt-1">
            {shouldCenterMeetingSource
              ? null
              : renderShareButton("meeting-sharing")}
            <MeetingActions
              audioExportUrls={
                isComposed ? parts.flatMap(part => part.recordingParts.length > 1
                  ? part.recordingParts.map(recording => `/api/meetings/${part.id}/audio?recording=${recording.id}&download=1`)
                  : part.audioUrl ? [`/api/meetings/${part.id}/audio?download=1`] : []) : recordingParts.length > 1
                  ? recordingParts.map(
                      (part) =>
                        `/api/meetings/${encodeURIComponent(
                          meetingId,
                        )}/audio?recording=${encodeURIComponent(
                          part.id,
                        )}&download=1`,
                    )
                  : undefined
              }
              canMerge={canManage && !composition.parent}
              meetingTitle={meeting.title}
              canDelete={meeting.canDelete}
              canReplaceAudio={!isComposed && canManage && meeting.status === "ready"}
              canReplaceLink={!isComposed && canManage && canReplaceMeetingLink(meeting)}
              meetingUrl={meeting.meetingUrl}
              hasAudio={
                parts.some(part => Boolean(part.audioUrl) || part.recordingParts.length > 0)
              }
              hasTranscript={parts.some(part => part.segments.length > 0)}
              imageCount={parts.reduce((sum, part) => sum + part.visualAssets.length, 0)}
              instanceId="header"
              meetingId={meetingId}
            />
          </div>
          {composition.parent ? <p className="order-3 mt-2 basis-full text-sm text-muted-foreground">Part of <Link className="underline underline-offset-4" href={`/meetings/${composition.parent.id}`}>{composition.parent.title}</Link></p> : null}
          <div className="order-1 min-w-0 basis-full sm:flex-1 sm:basis-0">
            {canManage ? (
              <MeetingTitleEditor
                meetingId={meetingId}
                meetingTitle={meeting.title}
              />
            ) : (
              <h1 className="break-words text-2xl font-semibold tracking-[-0.015em]">
                {meeting.title}
              </h1>
            )}
          </div>
          <div className="order-3 basis-full">
          <MeetingHeaderMetadata
            durationMs={isComposed ? parts.every(part => part.durationMs !== null) ? parts.reduce((sum, part) => sum + (part.durationMs ?? 0), 0) : null : meeting.durationMs}
            endedAt={meeting.endedAt}
            hideStatus={liveState !== null}
            platform={formatPlatform(meeting.platform)}
            startedAt={meeting.startedAt}
            status={headerStatus}
          />
          </div>
          {silentPart ? (
            <SilentRecording key={silentPart.silentJobId} meetingId={silentPart.id}
              jobId={silentPart.canManage ? silentPart.silentJobId ?? undefined : undefined} />
          ) : liveState === null && parts.some(part => part.transcriptQuotaExhausted) ? (
            <p className="order-3 mt-2 basis-full text-sm text-muted-foreground">
              Ask an admin to top up transcription credits.
            </p>
          ) : liveState === null && !isComposed && displayStatus === "failed" ? (
            <p className="order-3 mt-2 basis-full text-sm text-muted-foreground" role="status">
              {canManage
                ? "Add a recording or transcript below to recover this meeting."
                : "Ask the meeting owner to add a recording or transcript."}
            </p>
          ) : null}
          <div className="order-3 mt-1 flex basis-full flex-wrap items-baseline gap-x-3 gap-y-1 empty:hidden">
            {participants.length > 0 ? (
              <ParticipantList
                canOpenPeople={canOpenPeople}
                meetingId={canManage ? meetingId : undefined}
                participants={participants}
              />
            ) : null}
            <Suspense key={meetingId} fallback={null}>
              <MeetingRelations
                load={AsyncLocalStorage.bind(() => loadMeetingRelations(workspace, meetingId))}
                meetingId={meetingId}
                separator={participants.length > 0}
              />
            </Suspense>
          </div>
          {canManage ? null : (
            <p className="order-3 mt-3 basis-full text-sm text-muted-foreground">
              Shared transcript. You can read and share this transcript.
              Editing stays with the meeting owner.
            </p>
          )}
        </section>

        <section data-meeting-content className="min-w-0">
          <div>
            {shouldCenterMeetingSource ? notesContent : null}
                {shouldOfferRecordingResume && latestPart.meetingUrl && latestPart.lastRecordingEndedAt ? (
                  <MeetingRecordingResume
                    meetingId={meetingId}
                    meetingUrl={latestPart.meetingUrl}
                    lastRecordingEndedAt={latestPart.lastRecordingEndedAt}
                  />
                ) : null}
            {shouldCenterMeetingSource ? (
              <div className="mx-auto w-full max-w-2xl py-2 sm:py-6">
                {shouldOfferLocalRecorderGuidance ? (
                  <div className="space-y-4">
                    <div className="rounded-2xl bg-muted p-5">
                      <h2 className="text-base font-semibold">
                        Record this Teams meeting locally
                      </h2>
                      <p className="mt-2 text-sm leading-6 text-muted-foreground">
                        Open Tape for Mac. This meeting appears in Pending
                        meetings during its recording window, and the app sends
                        a notification when local capture becomes available.
                      </p>
                    </div>
                    <details className="tape-accordion px-1">
                      <summary className="cursor-pointer text-sm font-medium outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
                        Already have a recording or transcript?
                      </summary>
                      <div className="mt-4">
                        <MeetingRecoveryUploadPanel meetingId={meetingId} />
                      </div>
                    </details>
                  </div>
                ) : shouldOfferBotRecovery ? (
                  <div className="space-y-4">
                    <MeetingBotRecoveryPanel
                      meetingId={meetingId}
                      meetingUrl={meeting.meetingUrl}
                    />
                    <details className="tape-accordion px-1">
                      <summary className="cursor-pointer text-sm font-medium outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
                        Already have a recording or transcript?
                      </summary>
                      <div className="mt-4">
                        <MeetingRecoveryUploadPanel meetingId={meetingId} />
                      </div>
                    </details>
                  </div>
                ) : (
                  <MeetingRecoveryUploadPanel meetingId={meetingId} />
                )}
              </div>
            ) : (
              <MeetingViewTabs
                initialView={initialView}
                notes={notesContent}
                trailing={
                  liveState ? (
                    <MeetingLiveIndicator
                      currentUserId={workspace.userId}
                      state={liveState}
                    />
                  ) : null
                }
                transcript={transcriptContent}
              />
            )}
          </div>
        </section>

        {canManage && canAddMeetingSource && !shouldCenterMeetingSource ? (
          <MeetingRecoveryUploadPanel meetingId={meetingId} />
        ) : null}
      </div>
    </AppShell>
  );
}

function formatPlatform(platform: string) {
  if (platform === "google_meet") {
    return "Google Meet";
  }

  if (platform === "in_person") {
    return "In person";
  }

  if (platform === "microsoft_teams") {
    return "Microsoft Teams";
  }

  if (platform === "zoom") {
    return "Zoom";
  }

  return "Upload";
}

function formatStatus(status: string) {
  if (status === "wait_speaker_label") return "Wait speaker label";

  if (status === "missed") {
    return "No recording";
  }

  if (status === "waiting_room") {
    return "In waiting room";
  }

  return status.charAt(0).toUpperCase() + status.slice(1);
}

type MeetingParticipant = { email: string | null; name: string | null; personId: string | null };

const VISIBLE_PARTICIPANT_COUNT = 6;

/**
 * Names after the first few sit behind a disclosure, so a large call does not
 * push the transcript down the page.
 */
function ParticipantList({
  canOpenPeople,
  meetingId,
  participants,
}: {
  canOpenPeople: boolean;
  meetingId?: string;
  participants: MeetingParticipant[];
}) {
  const visible = participants.slice(0, VISIBLE_PARTICIPANT_COUNT);
  const hidden = participants.slice(VISIBLE_PARTICIPANT_COUNT);
  const label = (participant: MeetingParticipant) => {
    const text = participant.name || participant.email;
    return canOpenPeople ? (
      <PersonLink
        meetingId={meetingId}
        open={participant.email ? { email: participant.email, name: participant.name } : null}
        personId={participant.personId}
        title={participant.email ?? undefined}
      >
        {text}
      </PersonLink>
    ) : text;
  };

  return (
    <div className="text-sm text-muted-foreground">
      <ul aria-label="Participants" className="inline">
        {visible.map((participant, index) => (
          <li className="inline" key={participant.personId ?? participant.email} title={participant.email ?? undefined}>
            {label(participant)}
            {index < visible.length - 1 || hidden.length > 0 ? ", " : ""}
          </li>
        ))}
      </ul>
      {hidden.length > 0 ? (
        <details className="group inline">
          <summary className="inline cursor-pointer list-none text-foreground underline decoration-border underline-offset-4 hover:decoration-foreground group-open:hidden [&::-webkit-details-marker]:hidden">
            {hidden.length} more
          </summary>
          <ul aria-label="More participants" className="inline">
            {hidden.map((participant, index) => (
              <li
                className="inline"
                key={participant.personId ?? participant.email}
                title={participant.email ?? undefined}
              >
                {label(participant)}
                {index < hidden.length - 1 ? ", " : ""}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}

// Bind at the call site so deferred rendering retains the authenticated database context.
function loadMeetingRelations(workspace: WorkspaceContext, meetingId: string) {
  return Promise.all([
    Sentry.startSpan({ name: "meeting.related", op: "meeting.read" }, () =>
      listMeetingDetailRelatedMeetingsForWorkspace(workspace, meetingId)),
    canEditMeetingRelations(workspace, meetingId),
  ]);
}

async function MeetingRelations({ load, meetingId, separator }: {
  load: () => ReturnType<typeof loadMeetingRelations>;
  meetingId: string;
  separator: boolean;
}) {
  const [meetings, canEdit] = await load();
  if (!meetings.length && !canEdit) return null;
  return <>
    {separator ? <span aria-hidden="true" className="text-muted-foreground/50">·</span> : null}
    <RelatedMeetingsCard canEdit={canEdit} meetingId={meetingId} meetings={meetings} />
  </>;
}
