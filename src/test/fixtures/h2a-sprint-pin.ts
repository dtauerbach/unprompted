// Prior local pass-compatibility evidence is a separate lane, not a fallback
// for a failed sprint check. No runtime configuration is set here.
const passCompatibilityPin = "a5a9bedb37019a86896bc1c49809ed19557d2571";
const exactSha = /^[0-9a-f]{40}$/;
const jobPost = "POST /v1/private-channels/[id]/jobs";

type LaneReceipt = {
  sitePin: string;
  tablesPin: string;
  passChecks: boolean;
  roomChecks: boolean;
  jobPostStatus: number | null;
};

function problems(lane: LaneReceipt): string[] {
  const failures: string[] = [];
  if (!exactSha.test(lane.sitePin) || !exactSha.test(lane.tablesPin)) {
    failures.push("Exact Site and Tables pins are required");
  }
  if (!lane.passChecks) failures.push("Pass checks did not pass");
  if (!lane.roomChecks) failures.push("Room checks did not pass");
  if (lane.jobPostStatus !== 201) {
    const observation =
      lane.jobPostStatus === null
        ? "was not observed"
        : `returned ${lane.jobPostStatus}`;
    failures.push(`${jobPost} ${observation} (expected 201)`);
  }
  return failures;
}

export function sprintPinDecision(
  candidate: LaneReceipt,
  alternative: LaneReceipt,
) {
  const failures = problems(candidate);
  if (!failures.length) {
    return {
      passCompatibilityPin,
      sprintPin: candidate.sitePin,
      blocker: null,
    };
  }

  const replacement =
    alternative.sitePin !== candidate.sitePin &&
    alternative.tablesPin === candidate.tablesPin &&
    problems(alternative).length === 0
      ? alternative.sitePin
      : null;
  return {
    passCompatibilityPin,
    sprintPin: replacement,
    blocker: replacement
      ? `${failures.join("; ")}; use Site pin ${replacement} for the sprint lane.`
      : `${failures.join("; ")}. No qualifying replacement Site pin.`,
  };
}
