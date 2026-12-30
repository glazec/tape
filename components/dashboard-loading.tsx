import { ProductLogo } from "@/components/product-logo";
import { Skeleton } from "@/components/ui/skeleton";

export function DashboardPageLoading() {
  return (
    <div className="min-h-screen bg-background text-foreground lg:pl-52">
      <div aria-hidden="true" className="fixed inset-y-0 left-0 hidden w-52 space-y-4 border-r bg-muted/70 p-5 lg:block">
        <ProductLogo />
        {[1, 2, 3, 4].map(row => <Skeleton key={row} className="h-5 w-28" />)}
      </div>
      <header className="lg:invisible border-b border-border/70 bg-background/90 pt-[env(safe-area-inset-top)]">
        <div className="mx-auto flex h-14 w-full max-w-4xl items-center gap-8 px-4 sm:px-6">
          <ProductLogo />
          <div aria-hidden="true" className="flex items-center gap-6">
            <Skeleton className="h-4 w-16" />
            <Skeleton className="h-4 w-14" />
          </div>
          <Skeleton aria-hidden="true" className="ml-auto h-8 w-28" />
        </div>
      </header>
      <main className="mx-auto w-full max-w-4xl px-4 py-8 sm:px-6 sm:py-10 lg:pt-3">
        <section
          aria-busy="true"
          aria-label="Loading dashboard"
          className="flex flex-col gap-8"
        >
          <DashboardOverviewSkeleton />
          <MeetingLibrarySkeleton />
        </section>
      </main>
    </div>
  );
}

export function DashboardOverviewSkeleton() {
  return (
    <div
      aria-busy="true"
      aria-label="Loading dashboard overview"
      className="flex flex-col gap-5 lg:flex-row lg:items-start lg:justify-between lg:gap-10"
      role="status"
    >
      <DashboardStatsSkeleton />
      <DashboardCalendarSkeleton />
      <span className="sr-only">Loading dashboard overview</span>
    </div>
  );
}

export function DashboardStatsSkeleton() {
  return (
    <div aria-hidden="true" className="min-w-0">
      <Skeleton className="h-8 w-64 max-w-full" />
      <Skeleton className="mt-3 h-4 w-80 max-w-full" />
    </div>
  );
}

export function DashboardCalendarSkeleton() {
  return (
    <div aria-hidden="true" className="flex items-center gap-6">
      <div>
        <Skeleton className="h-4 w-56" />
        <Skeleton className="mt-2 h-4 w-72" />
      </div>
      <Skeleton className="h-8 w-32" />
    </div>
  );
}

// Mirrors DashboardMeetingLibrarySection + MeetingList so the swap to real
// content does not shift the layout: same section gap, control heights, day
// headings, time column, row padding and status column.
export function MeetingLibrarySkeleton() {
  return (
    <section
      aria-busy="true"
      aria-label="Loading meetings"
      className="flex flex-col gap-4"
      role="status"
    >
      <div
        aria-hidden="true"
        className="grid gap-2 md:grid-cols-[minmax(12rem,1fr)_11rem_auto] md:items-center"
      >
        <Skeleton className="h-11 w-full sm:h-9" />
        <Skeleton className="h-11 w-full sm:h-9" />
        <Skeleton className="h-11 w-32 sm:h-9" />
      </div>
      <div aria-hidden="true">
        {[1, 2, 1, 2].map((rowCount, groupIndex) => (
          <MeetingDayGroupSkeleton key={groupIndex} rowCount={rowCount} />
        ))}
      </div>
      <span className="sr-only">Loading meetings</span>
    </section>
  );
}

export function MeetingLibraryRowsScaffold({ rowCount }: { rowCount: number }) {
  return (
    <div aria-label="Loading meeting details" aria-busy="true" role="status">
      <div aria-hidden="true">
        <MeetingDayGroupSkeleton rowCount={rowCount} />
      </div>
    </div>
  );
}

function MeetingDayGroupSkeleton({ rowCount }: { rowCount: number }) {
  return (
    <>
      <div className="flex h-5 items-center pt-10 first:pt-4 pb-2 box-content">
        <Skeleton className="h-3 w-24" />
      </div>
      {Array.from({ length: rowCount }, (_, index) => (
        <MeetingRowSkeleton key={index} />
      ))}
    </>
  );
}

function MeetingRowSkeleton() {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_7rem] md:grid-cols-[3rem_minmax(0,1fr)_7rem]">
      <div className="hidden py-3 px-2 md:block">
        <div className="flex h-5 items-center">
          <Skeleton className="h-4 w-8" />
        </div>
      </div>
      {/* Title (text-sm font-medium) + meta (mt-0.5 text-xs), px-2 py-3. */}
      <div className="min-w-0 px-2 py-3">
        <div className="flex h-5 items-center">
          <Skeleton className="h-4 w-56 max-w-full" />
        </div>
        <div className="mt-0.5 flex h-4 items-center">
          <Skeleton className="h-3 w-28 max-w-full" />
        </div>
      </div>
      {/* Status badge: w-28, pl-2 pr-4 pt-3, h-5 pill. */}
      <div className="pt-3 pr-4 pl-2">
        <Skeleton className="ml-auto h-5 w-20 rounded-full" />
      </div>
    </div>
  );
}
