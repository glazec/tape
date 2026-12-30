import Link from "next/link";
import { cookies } from "next/headers";
import { Suspense } from "react";
import {
  CircleAlert as AlertCircle,
  ChevronLeft,
  ChevronRight,
  Search,
  Sliders as SlidersHorizontal,
  Star,
} from "kubai-icons-react/line";

import { AppShell } from "@/components/app-shell";
import { AutoSubmitSelect } from "@/components/auto-submit-select";
import { CalendarAutomationPanel } from "@/components/calendar-automation-panel";
import {
  DashboardCalendarSkeleton,
  DashboardOverviewSkeleton,
  DashboardStatsSkeleton,
  MeetingLibrarySkeleton,
  MeetingLibraryRowsScaffold,
} from "@/components/dashboard-loading";
import { DashboardStats } from "@/components/dashboard-stats";
import { MeetingLibrarySearch } from "@/components/meeting-library-search";
import { DashboardScrollRestoration } from "@/components/dashboard-scroll-restoration";
import { MeetingLibraryResults, MeetingList } from "@/components/meeting-list";
import { OnboardingTutorial } from "@/components/onboarding-tutorial";
import {
  Alert,
  AlertDescription,
  AlertTitle,
} from "@/components/ui/alert";
import { buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { requireCurrentUser } from "@/lib/auth-guards";
import { getCalendarConnectionSummaryForWorkspace } from "@/lib/calendar-connection-queries";
import { getCachedDashboardSummaryForWorkspace } from "@/lib/dashboard-summary-cache";
import type { CachedDashboardSummary } from "@/lib/dashboard-summary-cache-shared";
import { MEETING_LIBRARY_TIME_ZONE_COOKIE } from "@/lib/meeting-library-days";
import {
  defaultMeetingLibraryViewConfig,
  meetingLibrarySearchScopeLabels,
  meetingLibrarySearchScopes,
  meetingLibrarySortLabels,
  meetingLibrarySorts,
  meetingLibraryStatusFilters,
  meetingLibraryStatusLabels,
  normalizeMeetingLibraryViewConfig,
  type MeetingLibrarySort,
  type MeetingLibraryViewConfig,
} from "@/lib/meeting-library-view-options";
import { getDefaultMeetingLibraryView } from "@/lib/meeting-library-views";
import {
  DEFAULT_MEETING_LIBRARY_HISTORY_MONTHS,
  DEFAULT_RELATED_MEETING_HISTORY_MONTHS,
  MAX_MEETING_LIBRARY_HISTORY_MONTHS,
  MEETING_LIBRARY_HISTORY_MONTH_STEP,
  prepareMeetingLibraryPage,
} from "@/lib/meeting-queries";
import {
  getOnboardingHiddenCookieName,
  isCalendarReady,
  isOnboardingAutomaticallyComplete,
} from "@/lib/onboarding";
import { getOnboardingSetupActivityForWorkspace } from "@/lib/onboarding-queries";
import { getWorkspaceProviderCreditStatus } from "@/lib/provider-credit";
import { cn } from "@/lib/utils";
import {
  getOrCreateWorkspaceForSessionUser,
  getWorkspaceAccessSummary,
} from "@/lib/workspace";

export const dynamic = "force-dynamic";

type DashboardSearchParams = {
  calendarError?: string | string[];
  page?: string | string[];
  historyMonths?: string | string[];
  q?: string | string[];
  relatedMonths?: string | string[];
  scope?: string | string[];
  sort?: string | string[];
  status?: string | string[];
  setup?: string | string[];
  syncCalendar?: string | string[];
  view?: string | string[];
};

export default async function DashboardPage({
  searchParams,
}: {
  searchParams: Promise<DashboardSearchParams>;
}) {
  const cookieStorePromise = cookies();
  const [user, resolvedSearchParams] = await Promise.all([
    requireCurrentUser(),
    searchParams,
  ]);
  const {
    calendarError,
    page,
    historyMonths: historyMonthsParam,
    q,
    relatedMonths,
    scope,
    sort,
    status,
    setup,
    syncCalendar,
    view,
  } = resolvedSearchParams;
  const currentPage = parseMeetingLibraryPage(page);
  const historyMonths = parseMeetingLibraryHistoryMonths(historyMonthsParam);
  const relatedHistoryMonths = parseRelatedMeetingHistoryMonths(relatedMonths);
  const requestedViewConfig = normalizeMeetingLibraryViewConfig({
    q,
    scope,
    status,
    sort,
  });
  const workspace = await getOrCreateWorkspaceForSessionUser(user);
  const canCreateMeetings = workspace.canCreateMeetings !== false;
  const savedViewPromise = getDefaultMeetingLibraryView(workspace);
  const accessSummaryPromise = getWorkspaceAccessSummary(workspace);
  const dashboardSummaryPromise = canCreateMeetings
    ? getCachedDashboardSummaryForWorkspace(workspace, {
        userEmail: user.email,
        userName: user.name,
      })
    : Promise.resolve(null);
  const calendarStatusPromise = canCreateMeetings
    ? getCalendarConnectionSummaryForWorkspace(workspace)
    : Promise.resolve(null);
  const creditStatusPromise =
    canCreateMeetings && workspace.creditLimitUsdMicros !== null
      ? getWorkspaceProviderCreditStatus(workspace.teamId)
      : Promise.resolve(null);

  void savedViewPromise.catch(() => undefined);
  void accessSummaryPromise.catch(() => undefined);
  void dashboardSummaryPromise.catch(() => undefined);
  void calendarStatusPromise.catch(() => undefined);
  void creditStatusPromise.catch(() => undefined);

  return (
    <AppShell
      activeHref="/dashboard"
      amplitudeTeamId={workspace.teamId}
      canCreateMeetings={canCreateMeetings}
      oneSignalExternalId={workspace.userId}
    >
      <section className="flex flex-col gap-8">
        <DashboardScrollRestoration />
        {canCreateMeetings ? (
          <Suspense fallback={<DashboardOverviewSkeleton />}>
            <DashboardOverview
              calendarError={calendarError}
              calendarStatusPromise={calendarStatusPromise}
              cookieStorePromise={cookieStorePromise}
              creditStatusPromise={creditStatusPromise}
              dashboardSummaryPromise={dashboardSummaryPromise}
              setup={setup}
              syncCalendar={syncCalendar}
              user={user}
              workspace={workspace}
            />
          </Suspense>
        ) : null}

        <Suspense fallback={<MeetingLibrarySkeleton />}>
          <DashboardMeetingLibrarySection
            accessSummaryPromise={accessSummaryPromise}
            currentPage={currentPage}
            hasExplicitRequest={hasMeetingLibraryRequest({
              historyMonths: historyMonthsParam,
              page,
              q,
              relatedMonths,
              scope,
              sort,
              status,
              view,
            })}
            historyMonths={historyMonths}
            relatedHistoryMonths={relatedHistoryMonths}
            requestedViewConfig={requestedViewConfig}
            savedViewPromise={savedViewPromise}
            searchParams={resolvedSearchParams}
            syncCalendar={syncCalendar}
            workspace={workspace}
          />
        </Suspense>
      </section>
    </AppShell>
  );
}

async function DashboardOverview({
  calendarError,
  calendarStatusPromise,
  cookieStorePromise,
  creditStatusPromise,
  dashboardSummaryPromise,
  setup,
  syncCalendar,
  user,
  workspace,
}: {
  calendarError?: string | string[];
  calendarStatusPromise: Promise<
    Awaited<ReturnType<typeof getCalendarConnectionSummaryForWorkspace>> | null
  >;
  cookieStorePromise: ReturnType<typeof cookies>;
  creditStatusPromise: Promise<
    Awaited<ReturnType<typeof getWorkspaceProviderCreditStatus>> | null
  >;
  dashboardSummaryPromise: Promise<CachedDashboardSummary | null>;
  setup?: string | string[];
  syncCalendar?: string | string[];
  user: Awaited<ReturnType<typeof requireCurrentUser>>;
  workspace: Awaited<ReturnType<typeof getOrCreateWorkspaceForSessionUser>>;
}) {
  const onboardingHiddenCookieName = getOnboardingHiddenCookieName(workspace);
  const onboardingForced = getSearchParamValue(setup) === "1";
  const cookieStore = await cookieStorePromise;
  const onboardingHiddenInBrowser =
    cookieStore.get(onboardingHiddenCookieName)?.value === "1";
  const onboardingSetupActivityPromise =
    !onboardingForced && !onboardingHiddenInBrowser
      ? getOnboardingSetupActivityForWorkspace(workspace)
      : Promise.resolve(null);

  void onboardingSetupActivityPromise.catch(() => undefined);

  if (!onboardingForced && onboardingHiddenInBrowser) {
    return (
      <>
        <Suspense fallback={null}>
          <DashboardCreditAlertSection
            creditStatusPromise={creditStatusPromise}
          />
        </Suspense>
        <Suspense fallback={null}>
          <DashboardCalendarErrorSection
            calendarError={calendarError}
            calendarStatusPromise={calendarStatusPromise}
          />
        </Suspense>
        <div className="flex flex-col gap-5 lg:flex-row lg:items-start lg:justify-between lg:gap-10">
          <Suspense fallback={<DashboardStatsSkeleton />}>
            <DashboardStatsSection
              dashboardSummaryPromise={dashboardSummaryPromise}
              user={user}
            />
          </Suspense>
          <Suspense fallback={<DashboardCalendarSkeleton />}>
            <DashboardCalendarSection
              calendarStatusPromise={calendarStatusPromise}
              dashboardSummaryPromise={dashboardSummaryPromise}
              syncCalendar={syncCalendar}
              user={user}
            />
          </Suspense>
        </div>
      </>
    );
  }

  const [
    dashboardSummary,
    calendarStatus,
    creditStatus,
    onboardingSetupActivity,
  ] = await Promise.all([
    dashboardSummaryPromise,
    calendarStatusPromise,
    creditStatusPromise,
    onboardingSetupActivityPromise,
  ]);
  const calendarErrorCode = getSearchParamValue(calendarError);
  const calendarErrorMessage = getCalendarErrorMessage(calendarErrorCode);
  const showCalendarError =
    calendarErrorMessage &&
    (calendarErrorCode === "sync_failed" ||
      !isCalendarOperational(calendarStatus));
  const onboardingAutomaticallyComplete =
    onboardingSetupActivity &&
    isOnboardingAutomaticallyComplete({
      calendarStatus,
      ...onboardingSetupActivity,
    });
  const showOnboarding =
    (onboardingForced ||
      (!onboardingAutomaticallyComplete && !onboardingHiddenInBrowser));

  return (
    <>
      {creditStatus?.isExhausted ? (
        <Alert
          className="px-4 py-4 sm:grid-cols-[auto_minmax(0,1fr)_auto] sm:gap-x-3"
          variant="destructive"
        >
          <AlertCircle />
          <AlertTitle>Tape credit has been used</AlertTitle>
          <AlertDescription>
            New recording, transcription, translation, and assistant actions are
            paused. Existing meetings remain available.
          </AlertDescription>
          <Link
            className="col-start-2 mt-2 font-medium underline underline-offset-3 hover:text-foreground sm:col-start-3 sm:row-start-1 sm:row-span-2 sm:mt-0 sm:self-center"
            href="/usage"
          >
            View billing details
          </Link>
        </Alert>
      ) : null}
      {showCalendarError ? (
        <Alert variant="destructive">
          <AlertCircle />
          <AlertTitle>Calendar setup needs attention</AlertTitle>
          <AlertDescription>{calendarErrorMessage}</AlertDescription>
        </Alert>
      ) : null}
      {showOnboarding && calendarStatus ? (
        <OnboardingTutorial
          autoSyncCalendar={getSearchParamValue(syncCalendar) === "1"}
          calendarStatus={calendarStatus}
          dismissedFallback={<DashboardOverviewSkeleton />}
          dismissalCookieName={onboardingHiddenCookieName}
          forceCalendarSync={calendarErrorCode === "sync_failed"}
        />
      ) : (
        <div className="flex flex-col gap-5 lg:flex-row lg:items-start lg:justify-between lg:gap-10">
          {dashboardSummary ? (
            <DashboardStats
              initialResult={dashboardSummary}
              name={getDashboardFirstName(user.name, user.email)}
            />
          ) : null}
          {calendarStatus ? (
            <CalendarAutomationPanel
              accountLabel={user.email}
              autoSync={getSearchParamValue(syncCalendar) === "1"}
              nextJoinTitle={
                dashboardSummary?.summary.nextBotJoin?.title ?? null
              }
              status={calendarStatus}
            />
          ) : null}
        </div>
      )}
    </>
  );
}

async function DashboardStatsSection({
  dashboardSummaryPromise,
  user,
}: {
  dashboardSummaryPromise: Promise<CachedDashboardSummary | null>;
  user: Awaited<ReturnType<typeof requireCurrentUser>>;
}) {
  const dashboardSummary = await dashboardSummaryPromise;

  return dashboardSummary ? (
    <DashboardStats
      initialResult={dashboardSummary}
      name={getDashboardFirstName(user.name, user.email)}
    />
  ) : null;
}

async function DashboardCalendarSection({
  calendarStatusPromise,
  dashboardSummaryPromise,
  syncCalendar,
  user,
}: {
  calendarStatusPromise: Promise<
    Awaited<ReturnType<typeof getCalendarConnectionSummaryForWorkspace>> | null
  >;
  dashboardSummaryPromise: Promise<CachedDashboardSummary | null>;
  syncCalendar?: string | string[];
  user: Awaited<ReturnType<typeof requireCurrentUser>>;
}) {
  const [calendarStatus, dashboardSummary] = await Promise.all([
    calendarStatusPromise,
    dashboardSummaryPromise,
  ]);

  return calendarStatus ? (
    <CalendarAutomationPanel
      accountLabel={user.email}
      autoSync={getSearchParamValue(syncCalendar) === "1"}
      nextJoinTitle={dashboardSummary?.summary.nextBotJoin?.title ?? null}
      status={calendarStatus}
    />
  ) : null;
}

async function DashboardCreditAlertSection({
  creditStatusPromise,
}: {
  creditStatusPromise: Promise<
    Awaited<ReturnType<typeof getWorkspaceProviderCreditStatus>> | null
  >;
}) {
  const creditStatus = await creditStatusPromise;

  return creditStatus?.isExhausted ? (
    <Alert
      className="px-4 py-4 sm:grid-cols-[auto_minmax(0,1fr)_auto] sm:gap-x-3"
      variant="destructive"
    >
      <AlertCircle />
      <AlertTitle>Tape credit has been used</AlertTitle>
      <AlertDescription>
        New recording, transcription, translation, and assistant actions are
        paused. Existing meetings remain available.
      </AlertDescription>
      <Link
        className="col-start-2 mt-2 font-medium underline underline-offset-3 hover:text-foreground sm:col-start-3 sm:row-start-1 sm:row-span-2 sm:mt-0 sm:self-center"
        href="/usage"
      >
        View billing details
      </Link>
    </Alert>
  ) : null;
}

async function DashboardCalendarErrorSection({
  calendarError,
  calendarStatusPromise,
}: {
  calendarError?: string | string[];
  calendarStatusPromise: Promise<
    Awaited<ReturnType<typeof getCalendarConnectionSummaryForWorkspace>> | null
  >;
}) {
  const calendarStatus = await calendarStatusPromise;
  const calendarErrorCode = getSearchParamValue(calendarError);
  const calendarErrorMessage = getCalendarErrorMessage(calendarErrorCode);
  const showCalendarError =
    calendarErrorMessage &&
    (calendarErrorCode === "sync_failed" ||
      !isCalendarOperational(calendarStatus));

  return showCalendarError ? (
    <Alert variant="destructive">
      <AlertCircle />
      <AlertTitle>Calendar setup needs attention</AlertTitle>
      <AlertDescription>{calendarErrorMessage}</AlertDescription>
    </Alert>
  ) : null;
}

async function DashboardMeetingLibrarySection({
  accessSummaryPromise,
  currentPage,
  hasExplicitRequest,
  historyMonths,
  relatedHistoryMonths,
  requestedViewConfig,
  savedViewPromise,
  searchParams,
  syncCalendar,
  workspace,
}: {
  accessSummaryPromise: ReturnType<typeof getWorkspaceAccessSummary>;
  currentPage: number;
  hasExplicitRequest: boolean;
  historyMonths: number;
  relatedHistoryMonths: number;
  requestedViewConfig: MeetingLibraryViewConfig;
  savedViewPromise: ReturnType<typeof getDefaultMeetingLibraryView>;
  searchParams: DashboardSearchParams;
  syncCalendar?: string | string[];
  workspace: Awaited<ReturnType<typeof getOrCreateWorkspaceForSessionUser>>;
}) {
  const accessSummary = await accessSummaryPromise;
  const showMeetingLibrary =
    accessSummary.isSharedOnly ||
    accessSummary.hasWorkspaceMeetings ||
    accessSummary.hasExternalShares ||
    hasExplicitRequest;

  if (!showMeetingLibrary) {
    return null;
  }

  return (
    <DashboardMeetingLibrary
      currentPage={currentPage}
      historyMonths={historyMonths}
      isSharedOnly={accessSummary.isSharedOnly}
      relatedHistoryMonths={relatedHistoryMonths}
      requestedViewConfig={requestedViewConfig}
      savedViewPromise={savedViewPromise}
      searchParams={searchParams}
      syncCalendar={syncCalendar}
      workspace={workspace}
    />
  );
}

async function DashboardMeetingLibrary({
  currentPage,
  historyMonths,
  isSharedOnly,
  relatedHistoryMonths,
  requestedViewConfig,
  savedViewPromise,
  searchParams,
  syncCalendar,
  workspace,
}: {
  currentPage: number;
  historyMonths: number;
  isSharedOnly: boolean;
  relatedHistoryMonths: number;
  requestedViewConfig: MeetingLibraryViewConfig;
  savedViewPromise: ReturnType<typeof getDefaultMeetingLibraryView>;
  searchParams: DashboardSearchParams;
  syncCalendar?: string | string[];
  workspace: Awaited<ReturnType<typeof getOrCreateWorkspaceForSessionUser>>;
}) {
  const savedViewConfig = await savedViewPromise;
  const activeViewConfig =
    shouldUseSavedMeetingLibraryView(searchParams) && savedViewConfig
      ? savedViewConfig
      : requestedViewConfig;
  const timeZone = activeViewConfig.sort === "smart"
    ? (await cookies()).get(MEETING_LIBRARY_TIME_ZONE_COOKIE)?.value
    : undefined;
  const now = new Date();
  const { page: meetingLibraryPage, loadDetails } = await prepareMeetingLibraryPage(
    workspace,
    {
      historyMonths,
      now,
      page: currentPage,
      query: activeViewConfig.query ?? undefined,
      relatedHistoryMonths,
      searchScope: activeViewConfig.searchScope,
      sort: activeViewConfig.sort,
      status: activeViewConfig.status,
      timeZone,
    },
  );
  const renderedAtMs = now.getTime();
  const rowsFallback = <MeetingLibraryRowsScaffold rowCount={meetingLibraryPage.meetings.length} />;

  return (
    <section
      aria-label="Meeting library"
      className="flex flex-col gap-4"
    >
      <header className={isSharedOnly ? "flex flex-wrap items-baseline gap-x-3 gap-y-1" : "sr-only"}>
        {isSharedOnly ? (
          <h1 className="text-2xl font-semibold tracking-[-0.015em]">
            Meetings
          </h1>
        ) : (
          // The overview above already titles the page.
          <h2 className="sr-only">Meetings</h2>
        )}
        {isSharedOnly ? (
          <p className="text-sm text-muted-foreground">
            Transcripts shared with you.
          </p>
        ) : null}
      </header>
        <MeetingLibrarySearch
          hasQuery={Boolean(activeViewConfig.query)}
          hasSavedView={Boolean(savedViewConfig)}
          controls={
            <MeetingLibraryControls
              activeViewConfig={activeViewConfig}
              historyMonths={meetingLibraryPage.historyMonths}
              hasSavedView={Boolean(savedViewConfig)}
              isSharedOnly={isSharedOnly}
              relatedHistoryMonths={meetingLibraryPage.relatedHistoryMonths}
              syncCalendar={syncCalendar}
            />
          }
        >
          <Suspense fallback={rowsFallback}>
            <DetailedMeetingList
              fallback={rowsFallback}
              loadDetails={loadDetails}
              renderedAtMs={renderedAtMs}
              emptyMessage={
                isSharedOnly
                  ? "No transcripts have been shared with you yet"
                  : "No meetings found"
              }
              historyOptions={{
                activeViewConfig,
                historyMonths: meetingLibraryPage.historyMonths,
                relatedHistoryMonths: meetingLibraryPage.relatedHistoryMonths,
                syncCalendar,
              }}
              pagination={
                <MeetingLibraryPagination
                  className="pt-5"
                  hasNextPage={meetingLibraryPage.hasNextPage}
                  hasOlderMeetings={meetingLibraryPage.hasOlderMeetings}
                  hasPreviousPage={meetingLibraryPage.hasPreviousPage}
                  historyHref={buildDashboardPageHref({
                    ...activeViewConfig,
                    historyMonths: getNextHistoryMonths(
                      meetingLibraryPage.historyMonths,
                    ),
                    relatedHistoryMonths: Math.max(
                      meetingLibraryPage.relatedHistoryMonths,
                      getNextHistoryMonths(meetingLibraryPage.historyMonths),
                    ),
                    syncCalendar,
                  })}
                  historyMonths={meetingLibraryPage.historyMonths}
                  nextHref={buildDashboardPageHref({
                    ...activeViewConfig,
                    historyMonths: meetingLibraryPage.historyMonths,
                    page: meetingLibraryPage.page + 1,
                    relatedHistoryMonths: meetingLibraryPage.relatedHistoryMonths,
                    syncCalendar,
                  })}
                  page={meetingLibraryPage.page}
                  previousHref={buildDashboardPageHref({
                    ...activeViewConfig,
                    historyMonths: meetingLibraryPage.historyMonths,
                    page: meetingLibraryPage.page - 1,
                    relatedHistoryMonths: meetingLibraryPage.relatedHistoryMonths,
                    syncCalendar,
                  })}
                  resetHistoryHref={buildDashboardPageHref({
                    ...activeViewConfig,
                    syncCalendar,
                  })}
                />
              }
              sort={activeViewConfig.sort}
              dayOrderTimeZone={timeZone ?? "UTC"}
              sortLinks={getMeetingLibrarySortLinks({
                activeViewConfig,
                historyMonths: meetingLibraryPage.historyMonths,
                relatedHistoryMonths: meetingLibraryPage.relatedHistoryMonths,
                syncCalendar,
              })}
            />
          </Suspense>
        </MeetingLibrarySearch>
    </section>
  );
}

async function DetailedMeetingList({
  fallback,
  loadDetails,
  historyOptions,
  pagination,
  ...props
}: Omit<React.ComponentProps<typeof MeetingList>, "meetings"> & {
  fallback: React.ReactNode;
  pagination: React.ReactNode;
  loadDetails: Awaited<ReturnType<typeof prepareMeetingLibraryPage>>["loadDetails"];
  historyOptions: Parameters<typeof withRelatedHistoryLinks>[1];
}) {
  const page = await loadDetails();
  return (
    <MeetingLibraryResults fallback={fallback} pagination={pagination}>
      <MeetingList {...props} meetings={withRelatedHistoryLinks(page.meetings, historyOptions)} />
    </MeetingLibraryResults>
  );
}

function getCalendarErrorMessage(error: string | undefined) {
  switch (error) {
    case "google_denied":
      return "Google Calendar access was not granted. Try again when you are ready.";
    case "state_mismatch":
      return "The calendar connection expired before it finished. Start the connection again.";
    case "connect_failed":
      return "Tape could not finish connecting Google Calendar. Try again.";
    case "sync_failed":
      return "Google Calendar connected, but Tape could not capture your events. The calendar control is trying again.";
    default:
      return null;
  }
}

function isCalendarOperational(
  status: Awaited<
    ReturnType<typeof getCalendarConnectionSummaryForWorkspace>
  > | null,
) {
  return isCalendarReady(status);
}

function hasMeetingLibraryRequest(
  params: Record<string, string | string[] | undefined>,
) {
  return Object.values(params).some((value) =>
    Boolean(getSearchParamValue(value)),
  );
}

function getDashboardFirstName(name: string | null, email: string) {
  const firstName = name?.trim().split(/\s+/)[0];

  if (firstName) {
    return firstName;
  }

  return email.split("@")[0] || "there";
}

function MeetingLibraryViewBar({
  activeViewConfig,
  historyMonths,
  hasSavedView,
  relatedHistoryMonths,
  syncCalendar,
}: {
  activeViewConfig: MeetingLibraryViewConfig;
  historyMonths: number;
  hasSavedView: boolean;
  relatedHistoryMonths: number;
  syncCalendar?: string | string[];
}) {
  const presets: Array<{
    href: string;
    label: string;
  }> = [
    {
      href: buildDashboardPageHref({
        ...defaultMeetingLibraryViewConfig,
        historyMonths,
        relatedHistoryMonths,
        syncCalendar,
        view: "all",
      }),
      label: "All meetings",
    },
    {
      href: buildDashboardPageHref({
        ...defaultMeetingLibraryViewConfig,
        historyMonths,
        relatedHistoryMonths,
        status: "ready",
        syncCalendar,
      }),
      label: "Ready",
    },
    {
      href: buildDashboardPageHref({
        ...defaultMeetingLibraryViewConfig,
        historyMonths,
        relatedHistoryMonths,
        status: "in_progress",
        syncCalendar,
      }),
      label: "In progress",
    },
    {
      href: buildDashboardPageHref({
        ...activeViewConfig,
        historyMonths,
        relatedHistoryMonths,
        sort: "duration_desc",
        syncCalendar,
      }),
      label: "Long meetings",
    },
    {
      href: buildDashboardPageHref({
        ...activeViewConfig,
        historyMonths,
        relatedHistoryMonths,
        sort: "participants_desc",
        syncCalendar,
      }),
      label: "Most people",
    },
  ];

  return (
    <div className="flex flex-wrap items-center gap-2">
      {hasSavedView ? (
        <Link
          className={cn(buttonVariants({ variant: "secondary", size: "sm" }))}
          href={buildDashboardPageHref({
            ...defaultMeetingLibraryViewConfig,
            historyMonths,
            relatedHistoryMonths,
            syncCalendar,
            view: "my",
          })}
        >
          <Star data-icon="inline-start" />
          My view
        </Link>
      ) : null}
      {presets.map((preset) => (
        <Link
          className={cn(buttonVariants({ variant: "outline", size: "sm" }))}
          href={preset.href}
          key={preset.label}
        >
          {preset.label}
        </Link>
      ))}
    </div>
  );
}

function MeetingLibraryControls({
  activeViewConfig,
  historyMonths,
  hasSavedView,
  isSharedOnly,
  relatedHistoryMonths,
  syncCalendar,
}: {
  activeViewConfig: MeetingLibraryViewConfig;
  historyMonths: number;
  hasSavedView: boolean;
  isSharedOnly: boolean;
  relatedHistoryMonths: number;
  syncCalendar?: string | string[];
}) {
  const syncCalendarValue = getSearchParamValue(syncCalendar);

  return (
    <div className="grid gap-2 md:grid-cols-[minmax(12rem,1fr)_11rem_auto] md:items-center">
      {syncCalendarValue ? (
        <input name="syncCalendar" type="hidden" value={syncCalendarValue} />
      ) : null}
      {historyMonths > DEFAULT_MEETING_LIBRARY_HISTORY_MONTHS ? (
        <input name="historyMonths" type="hidden" value={historyMonths} />
      ) : null}
      {relatedHistoryMonths > historyMonths ? (
        <input
          name="relatedMonths"
          type="hidden"
          value={relatedHistoryMonths}
        />
      ) : null}
      <div className="min-w-0 space-y-2">
        <Label htmlFor="meeting-search" className="sr-only">
          Search meetings
        </Label>
        <div className="relative">
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            id="meeting-search"
            name="q"
            type="search"
            defaultValue={activeViewConfig.query ?? ""}
            className="h-11 bg-background pl-8 sm:h-9"
            placeholder={
              isSharedOnly
                ? "Search shared transcript"
                : "Search company, founder, speaker, or transcript"
            }
          />
        </div>
      </div>
      <div className="min-w-0">
        <Label className="sr-only" htmlFor="meeting-status">
          Status
        </Label>
        <AutoSubmitSelect
          id="meeting-status"
          name="status"
          options={meetingLibraryStatusFilters.map((value) => ({
            label: meetingLibraryStatusLabels[value],
            value,
          }))}
          value={activeViewConfig.status}
        />
      </div>
      {/* Typing and picking apply on their own; Enter still submits. */}
      <button className="sr-only" type="submit">
        Search
      </button>
      <details className="group relative">
        <summary
          className={cn(
            buttonVariants({ variant: "ghost" }),
            "h-11 cursor-pointer list-none gap-1.5 text-muted-foreground sm:h-9 [&::-webkit-details-marker]:hidden",
          )}
        >
          <SlidersHorizontal aria-hidden="true" className="size-3.5" />
          More filters
        </summary>
        <div className="absolute right-0 z-20 mt-2 grid w-[min(36rem,calc(100vw-2rem))] gap-3 rounded-lg border bg-popover p-4 shadow-lg md:grid-cols-2">
          <SelectField
            id="meeting-search-scope"
            label="Search in"
            name="scope"
            options={meetingLibrarySearchScopes.map((value) => ({
              label: meetingLibrarySearchScopeLabels[value],
              value,
            }))}
            value={activeViewConfig.searchScope}
          />
          <SelectField
            id="meeting-sort"
            label="Sort"
            name="sort"
            options={meetingLibrarySorts.map((value) => ({
              label: meetingLibrarySortLabels[value],
              value,
            }))}
            value={activeViewConfig.sort}
          />
          <div className="md:col-span-2">
            <MeetingLibraryViewBar
              activeViewConfig={activeViewConfig}
              historyMonths={historyMonths}
              hasSavedView={hasSavedView}
              relatedHistoryMonths={relatedHistoryMonths}
              syncCalendar={syncCalendar}
            />
          </div>
        </div>
      </details>
    </div>
  );
}

function SelectField({
  id,
  label,
  name,
  options,
  value,
}: {
  id: string;
  label: string;
  name: string;
  options: Array<{ label: string; value: string }>;
  value: string;
}) {
  return (
    <div className="min-w-0 space-y-2">
      <Label htmlFor={id}>{label}</Label>
      <AutoSubmitSelect
        id={id}
        name={name}
        options={options}
        value={value}
      />
    </div>
  );
}

function MeetingLibraryPagination({
  className,
  hasNextPage,
  hasOlderMeetings,
  hasPreviousPage,
  historyHref,
  historyMonths,
  nextHref,
  page,
  previousHref,
  resetHistoryHref,
}: {
  className?: string;
  hasNextPage: boolean;
  hasOlderMeetings: boolean;
  hasPreviousPage: boolean;
  historyHref: string;
  historyMonths: number;
  nextHref: string;
  page: number;
  previousHref: string;
  resetHistoryHref: string;
}) {
  if (
    !hasNextPage &&
    !hasPreviousPage &&
    !hasOlderMeetings &&
    historyMonths === DEFAULT_MEETING_LIBRARY_HISTORY_MONTHS
  ) {
    return null;
  }

  return (
    <nav
      aria-label="Meeting library pages"
      className={cn("flex flex-wrap items-center justify-between gap-3", className)}
    >
      <span className="text-xs text-muted-foreground">
        Showing last {historyMonths} months{page > 1 ? `, page ${page}` : ""}
      </span>
      <div className="flex min-w-0 flex-wrap items-center gap-1">
        {hasPreviousPage ? (
          <Link
            className={cn(
              buttonVariants({ variant: "ghost", size: "sm" }),
              "text-muted-foreground",
            )}
            href={previousHref}
          >
            <ChevronLeft data-icon="inline-start" />
            Previous
          </Link>
        ) : historyMonths > DEFAULT_MEETING_LIBRARY_HISTORY_MONTHS ? (
          <Link
            className={cn(
              buttonVariants({ variant: "ghost", size: "sm" }),
              "text-muted-foreground",
            )}
            href={resetHistoryHref}
          >
            <ChevronLeft data-icon="inline-start" />
            Last 6 months
          </Link>
        ) : (
          <span
            aria-disabled="true"
            className="sr-only"
          >
            <ChevronLeft data-icon="inline-start" />
            Previous
          </span>
        )}
        {hasNextPage ? (
          <Link
            className={cn(
              buttonVariants({ variant: "ghost", size: "sm" }),
              "text-muted-foreground",
            )}
            href={nextHref}
          >
            Load more meetings
            <ChevronRight data-icon="inline-end" />
          </Link>
        ) : hasOlderMeetings ? (
          <Link
            className={cn(
              buttonVariants({ variant: "ghost", size: "sm" }),
              "text-muted-foreground",
            )}
            href={historyHref}
          >
            Load older history
            <ChevronRight data-icon="inline-end" />
          </Link>
        ) : (
          <span
            aria-disabled="true"
            className="sr-only"
          >
            No more in this view
            <ChevronRight data-icon="inline-end" />
          </span>
        )}
      </div>
    </nav>
  );
}

function parseMeetingLibraryPage(value: string | string[] | undefined) {
  const numberValue = Number(getSearchParamValue(value));

  if (!Number.isInteger(numberValue) || numberValue < 1) {
    return 1;
  }

  return numberValue;
}

function parseMeetingLibraryHistoryMonths(value: string | string[] | undefined) {
  const numberValue = Number(getSearchParamValue(value));

  if (!Number.isInteger(numberValue)) {
    return DEFAULT_MEETING_LIBRARY_HISTORY_MONTHS;
  }

  return Math.max(
    DEFAULT_MEETING_LIBRARY_HISTORY_MONTHS,
    Math.min(MAX_MEETING_LIBRARY_HISTORY_MONTHS, numberValue),
  );
}

function parseRelatedMeetingHistoryMonths(value: string | string[] | undefined) {
  const numberValue = Number(getSearchParamValue(value));

  if (!Number.isInteger(numberValue)) {
    return DEFAULT_RELATED_MEETING_HISTORY_MONTHS;
  }

  return Math.max(
    DEFAULT_RELATED_MEETING_HISTORY_MONTHS,
    Math.min(MAX_MEETING_LIBRARY_HISTORY_MONTHS, numberValue),
  );
}

function buildDashboardPageHref({
  page,
  query,
  historyMonths,
  relatedHistoryMonths,
  searchScope,
  sort,
  status,
  syncCalendar,
  view,
}: {
  page?: number;
  query?: string | null;
  historyMonths?: number;
  relatedHistoryMonths?: number;
  searchScope?: MeetingLibraryViewConfig["searchScope"];
  sort?: MeetingLibrarySort;
  status?: MeetingLibraryViewConfig["status"];
  syncCalendar?: string | string[];
  view?: "all" | "my";
}) {
  const params = new URLSearchParams();
  const syncCalendarValue = getSearchParamValue(syncCalendar);

  if (query) {
    params.set("q", query);
  }

  if (
    searchScope &&
    searchScope !== defaultMeetingLibraryViewConfig.searchScope
  ) {
    params.set("scope", searchScope);
  }

  if (status && status !== defaultMeetingLibraryViewConfig.status) {
    params.set("status", status);
  }

  if (sort && sort !== defaultMeetingLibraryViewConfig.sort) {
    params.set("sort", sort);
  }

  if (syncCalendarValue) {
    params.set("syncCalendar", syncCalendarValue);
  }

  if (
    historyMonths &&
    historyMonths > DEFAULT_MEETING_LIBRARY_HISTORY_MONTHS
  ) {
    params.set("historyMonths", String(historyMonths));
  }

  if (relatedHistoryMonths && relatedHistoryMonths > (historyMonths ?? DEFAULT_MEETING_LIBRARY_HISTORY_MONTHS)) {
    params.set("relatedMonths", String(relatedHistoryMonths));
  }

  if (view) {
    params.set("view", view);
  }

  if (page && page > 1) {
    params.set("page", String(page));
  }

  const queryString = params.toString();

  return queryString ? `/dashboard?${queryString}` : "/dashboard";
}

function getMeetingLibrarySortLinks({
  activeViewConfig,
  historyMonths,
  relatedHistoryMonths,
  syncCalendar,
}: {
  activeViewConfig: MeetingLibraryViewConfig;
  historyMonths: number;
  relatedHistoryMonths: number;
  syncCalendar?: string | string[];
}) {
  return {
    title: buildDashboardPageHref({
      ...activeViewConfig,
      historyMonths,
      relatedHistoryMonths,
      sort: getNextSort(activeViewConfig.sort, "title_asc", "title_desc"),
      syncCalendar,
    }),
    participantCount: buildDashboardPageHref({
      ...activeViewConfig,
      historyMonths,
      relatedHistoryMonths,
      sort: getNextSort(
        activeViewConfig.sort,
        "participants_desc",
        "participants_asc",
      ),
      syncCalendar,
    }),
    duration: buildDashboardPageHref({
      ...activeViewConfig,
      historyMonths,
      relatedHistoryMonths,
      sort: getNextSort(
        activeViewConfig.sort,
        "duration_desc",
        "duration_asc",
      ),
      syncCalendar,
    }),
    startedAt: buildDashboardPageHref({
      ...activeViewConfig,
      historyMonths,
      relatedHistoryMonths,
      sort: getNextSort(activeViewConfig.sort, "time_desc", "time_asc"),
      syncCalendar,
    }),
  };
}

function getNextHistoryMonths(currentMonths: number) {
  return Math.min(
    MAX_MEETING_LIBRARY_HISTORY_MONTHS,
    currentMonths + MEETING_LIBRARY_HISTORY_MONTH_STEP,
  );
}

function withRelatedHistoryLinks(
  meetings: Parameters<typeof MeetingList>[0]["meetings"],
  input: {
    activeViewConfig: MeetingLibraryViewConfig;
    historyMonths: number;
    relatedHistoryMonths: number;
    syncCalendar?: string | string[];
  },
) {
  return meetings.map((meeting) => {
    if (!meeting.hasMoreRelatedMeetings) {
      return meeting;
    }

    const nextRelatedHistoryMonths = getNextHistoryMonths(
      input.relatedHistoryMonths,
    );

    if (nextRelatedHistoryMonths <= input.relatedHistoryMonths) {
      return meeting;
    }

    return {
      ...meeting,
      relatedHistoryHref: buildDashboardPageHref({
        ...input.activeViewConfig,
        historyMonths: input.historyMonths,
        relatedHistoryMonths: nextRelatedHistoryMonths,
        syncCalendar: input.syncCalendar,
      }),
      relatedHistoryMonths: input.relatedHistoryMonths,
    };
  });
}

function getNextSort(
  currentSort: MeetingLibrarySort,
  defaultSort: MeetingLibrarySort,
  alternateSort: MeetingLibrarySort,
) {
  return currentSort === defaultSort ? alternateSort : defaultSort;
}

function shouldUseSavedMeetingLibraryView({
  q,
  scope,
  sort,
  status,
  view,
}: {
  q?: string | string[];
  scope?: string | string[];
  sort?: string | string[];
  status?: string | string[];
  view?: string | string[];
}) {
  const viewValue = getSearchParamValue(view);

  if (viewValue === "all") {
    return false;
  }

  if (viewValue === "my") {
    return true;
  }

  return !(
    getSearchParamValue(q) ||
    getSearchParamValue(scope) ||
    getSearchParamValue(sort) ||
    getSearchParamValue(status)
  );
}

function getSearchParamValue(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}
