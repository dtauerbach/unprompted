// Test-facing declaration for the offline JavaScript fixture.
type Receipt = {
  repo: string;
  number: number;
  head: string;
  merged: boolean;
  scope: string;
  mergeSha?: string;
  review?: string;
  state?: string;
  ci?: string;
};
type Options = {
  dayClosed?: boolean;
  ciLines?: string;
  jobTags?: ReadonlyMap<string, string>;
  changedFilesByHead?: ReadonlyMap<string, readonly string[]>;
  waitLines?: string;
  recordEnd?: string;
  recordStart?: string;
  claimEpisodes?: readonly object[];
  leaderActor?: string;
  roomMemberHandles?: readonly string[];
};
type Row = {
  id: string;
  status: string;
  sha: string;
  supersededHeads: string[];
  ciRunId?: string;
  ciStatus?: string;
  ci?: string;
};
type TrackRow = {
  track: string;
  landed: number;
  review: number;
  friction: number;
};
type RecordResult = {
  landed: Row[];
  handoffs: Row[];
  reviewQueue: Row[];
  noGreenRun: Row[];
  redOutsideChange: Row[];
  awaitingReview: Row[];
  stillBlocked: {
    id: string;
    shortSha: string;
    blocker: string;
    next: string;
  }[];
  mergedWithoutGate: Row[];
  summaryByTrack: TrackRow[];
  friction: { issue: string; next: string }[];
  frictionByKind: {
    kind: string;
    track: string;
    count: number;
    nextActors: string[];
  }[];
  waits: { handoffId: string }[];
  waitingOnOurPerson: unknown[];
  waitSummary: { members: number; person: number };
  ignoredLines: number;
  lapsedClaims: unknown[];
  releasesByReason: unknown[];
  byMember: { member: string; minutesSinceLatest: number | null }[];
};
export function sprintDayRecord(
  lines: string | readonly string[],
  receipts: readonly Receipt[],
  options?: Options,
): RecordResult;
export function validateDaySummary(
  record: RecordResult,
  presented?: readonly TrackRow[],
): boolean;
