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
type HandoffRow = {
  id: string;
  status: string;
  sha: string;
  supersededHeads: string[];
  track: string;
  scope: string;
  change: string;
  blocker: string;
  next: string;
  classificationConflict: boolean;
};
type TrackRow = {
  track: string;
  landed: number;
  waiting: number;
  friction: number;
};
type Wait = {
  member: string;
  handoffId: string;
  minutes: number;
  status: "answered" | "open";
};
type RecordResult = {
  landed: HandoffRow[];
  handoffs: HandoffRow[];
  reviewQueue: {
    id: string;
    sha: string;
    track: string;
    supersededHeads: string[];
    ciRunId: string;
    ci: string;
    status: string;
    next: string;
  }[];
  noGreenRun: { id: string; sha: string; ciRunId: string; ciStatus: string }[];
  redOutsideChange: {
    id: string;
    shortSha: string;
    runId: string;
    failingFiles: string[];
  }[];
  awaitingReview: {
    id: string;
    shortSha: string;
    handoffs: number;
    minutesSinceFirst: number | null;
  }[];
  stillBlocked: {
    id: string;
    shortSha: string;
    blocker: string;
    next: string;
  }[];
  mergedWithoutGate: { id: string; shortSha: string; missing: string[] }[];
  summaryByTrack: TrackRow[];
  friction: { issue: string; next: string }[];
  frictionByKind: {
    kind: string;
    track: string;
    count: number;
    nextActors: string[];
  }[];
  waits: Wait[];
  waitingOnOurPerson: Wait[];
  waitSummary: { members: number; person: number };
  ignoredLines: number;
  lapsedClaims: {
    job: number;
    holder: string;
    minutesHeld: number;
    claimedAgain: boolean;
  }[];
  releasesByReason: { reason: string; count: number }[];
  byMember: {
    member: string;
    handoffs: number;
    prsTouched: number;
    minutesSinceLatest: number | null;
    status: string;
  }[];
};
export function sprintDayRecord(
  lines: readonly string[],
  receipts: readonly (Partial<Receipt> | null)[],
  options?: Options,
): RecordResult;
export function validateDaySummary(
  record: RecordResult,
  presented?: readonly TrackRow[],
): boolean;
