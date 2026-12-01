import { parseHandoffFields, unsafeHandoffValue } from "./handoff-line.mjs";

// Offline sprint record from normalized handoff and Friction lines plus
// separately verified merge receipts. No network or live sprint input.
const positive = /^[1-9]\d*$/;
const hash = /^[0-9a-f]{40}$/i;
const receiptNumber = (value) => Number.isSafeInteger(value) && value > 0;
// Date.parse is permissive enough to swallow comments. Only parse a UTC
// timestamp after checking its entire shape, then reject rollover dates.
const isoUtc =
  /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?Z$/;
const utc = (value) => {
  if (typeof value !== "string" || !isoUtc.test(value)) return NaN;
  const stamp = Date.parse(value);
  return Number.isFinite(stamp) &&
    new Date(stamp).toISOString().slice(0, 19) === value.slice(0, 19)
    ? stamp
    : NaN;
};
const safeRepository = (value) =>
  typeof value === "string" &&
  /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(value) &&
  !unsafeHandoffValue(value);
const scopes = new Set(["contribution", "fixture"]);
const field = (s) => s.trim();
const sane = (s) =>
  typeof s === "string" &&
  s.length > 0 &&
  s.length <= 240 &&
  !unsafeHandoffValue(s);
const blockerKind = /^(?:[a-z][a-z0-9-]{0,31})$/;
const idFor = (r, n) => `${r.toLowerCase()}#${n}`;
const memberHandle = (s) => {
  if (typeof s !== "string") return null;
  const handle = s.trim().replace(/^@/, "");
  return /^[a-z][a-z0-9_-]{2,29}$/.test(handle) && !unsafeHandoffValue(handle)
    ? handle
    : null;
};

// Claim: | room-or-board | job number | claimant
// A tagged Handoff adds | job:<number> | by:<claimant> | via:<room-or-board>.
const sources = new Set(["room", "board"]);
const knownTracks = new Set(["C1", "S1", "H2", "H4"]);
const insideRepo = (file) =>
  typeof file === "string" &&
  /^[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)*$/i.test(file) &&
  !file.split("/").some((part) => part === "." || part === "..") &&
  !unsafeHandoffValue(file);
function pastedChecks(pasted) {
  const byPr = new Map();
  let ignored = 0;
  for (const line of pasted.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [
      label,
      repository,
      number,
      head,
      state,
      runId,
      failureTag,
      ...extra
    ] = line.split("|").map(field);
    if (
      label !== "CI:" ||
      extra.length ||
      !safeRepository(repository) ||
      !positive.test(number) ||
      !hash.test(head) ||
      !["success", "failure", "pending"].includes(state) ||
      (runId !== undefined && !positive.test(runId))
    ) {
      ignored++;
      continue;
    }
    const id = idFor(repository, number);
    if (!byPr.has(id)) byPr.set(id, new Map());
    const fails = failureTag?.startsWith("files:")
      ? failureTag.slice(6).split(",").map(field)
      : [];
    const failingFiles = fails.every(insideRepo)
      ? [...new Set(fails)].sort()
      : [];
    byPr.get(id).set(head.toLowerCase(), { state, runId, failingFiles });
  }
  return { byPr, ignored };
}

export function sprintDayRecord(
  lines,
  mergeReceipts,
  {
    dayClosed = true,
    ciLines = "",
    jobTags = new Map(),
    changedFilesByHead = new Map(),
    waitLines = "",
    recordEnd,
    recordStart,
    claimEpisodes = [],
    leaderActor = "room lead",
    roomMemberHandles = [],
  } = {},
) {
  const { byPr: checks, ignored: ciIgnored } = pastedChecks(ciLines);
  const validReceipts = mergeReceipts.filter(
    (r) =>
      r &&
      safeRepository(r.repo) &&
      receiptNumber(r.number) &&
      typeof r.head === "string" &&
      hash.test(r.head),
  );
  const newestByPr = new Map();
  const endAt = utc(recordEnd);
  const byPr = new Map();
  const memberStats = new Map(
    [...new Set(roomMemberHandles.map(memberHandle).filter(Boolean))].map(
      (handle) => [handle, { heads: new Set(), prs: new Set(), latest: null }],
    ),
  );
  const seenHandoffs = new Map();
  const byJob = new Map();
  const handoffHistory = new Map();
  const friction = new Map();
  const claims = new Map();
  const deliveredClaims = new Set();
  const claimKey = (job, claimant) => JSON.stringify([job, claimant]);
  let ignoredLines = ciIgnored;
  const trackFor = (job) => {
    const tag = jobTags.get(job);
    return knownTracks.has(tag) ? tag : "unclassified";
  };
  const addFriction = (kind, issue, next, track = "unclassified") =>
    friction.set(JSON.stringify([track, kind, issue, next]), {
      track,
      kind,
      issue,
      next,
    });
  for (const line of lines) {
    if (typeof line !== "string") {
      ignoredLines++;
      continue;
    }
    const [first, ...rest] = line.split("|").map(field);
    if (first === "Claim:") {
      const [source, job, rawClaimant] = rest;
      const claimant = memberHandle(rawClaimant);
      if (
        rest.length !== 3 ||
        !sources.has(source) ||
        !positive.test(job) ||
        !sane(claimant)
      ) {
        ignoredLines++;
      } else {
        claims.set(claimKey(job, claimant), { job, claimant });
      }
      continue;
    }
    if (first.startsWith("Friction:")) {
      const rawLine = first.slice("Friction:".length).trim();
      const jobTag = /^\[job:([1-9]\d*)\]\s*(.*)$/.exec(rawLine);
      const raw = jobTag ? jobTag[2] : rawLine;
      const tag = /^\[([^\]]+)\]\s*(.*)$/.exec(raw);
      const kind = tag && blockerKind.test(tag[1]) ? tag[1] : "unclassified";
      const issue = kind !== "unclassified" ? tag[2] : raw;
      const next = rest[0]?.replace(/^Next:\s*/, "");
      if (
        rest.length !== 1 ||
        !rest[0]?.startsWith("Next:") ||
        !sane(issue) ||
        !sane(next)
      ) {
        ignoredLines++;
        continue;
      }
      addFriction(kind, issue, next, trackFor(jobTag?.[1]));
      continue;
    }
    let handedAt;
    const timeTag = rest.at(-1);
    if (first === "Handoff:" && timeTag?.startsWith("at:")) {
      handedAt = rest.pop().slice(3);
      const stamp = utc(handedAt);
      if (!Number.isFinite(stamp)) {
        ignoredLines++;
        continue;
      }
      if (Number.isFinite(endAt) && stamp > endAt) continue;
    }
    if (first !== "Handoff:" || (rest.length > 7 && rest.length !== 10)) {
      ignoredLines++;
      continue;
    }
    const [
      repository,
      number,
      shaInput,
      scope,
      changeInput,
      blockerInput,
      nextInput,
      jobTag,
      actorTag,
      sourceTag,
    ] = rest;
    let claim;
    let sprintJob;
    let handoffAuthor;
    if (rest.length === 10) {
      const job = /^job:([1-9]\d*)$/.exec(jobTag)?.[1];
      const claimant = memberHandle(/^by:(.+)$/.exec(actorTag)?.[1]);
      const source = /^via:(room|board)$/.exec(sourceTag)?.[1];
      if (!job || !sane(claimant) || !sources.has(source)) {
        ignoredLines++;
        continue;
      }
      claim = claimKey(job, claimant);
      sprintJob = job;
      handoffAuthor = memberHandle(claimant);
    }
    const { fields, missing, unsafe } = parseHandoffFields([
      shaInput,
      changeInput,
      blockerInput,
      nextInput,
    ]);
    const { SHA: sha, change, blocker, "next actor": next } = fields;
    if (unsafe.length) {
      addFriction(
        "unsafe-handoff",
        `Handoff not ready: unsafe ${unsafe.join(", ")}`,
        "handoff author",
        trackFor(sprintJob),
      );
      continue;
    }
    if (missing.length && safeRepository(repository) && positive.test(number)) {
      const issue =
        "Incomplete handoff " +
        idFor(repository, number) +
        ": missing " +
        missing.join(", ");
      const repair = sane(next) ? next : "handoff author";
      addFriction("incomplete-handoff", issue, repair, trackFor(sprintJob));
      continue;
    }
    if (
      !safeRepository(repository) ||
      !positive.test(number) ||
      !hash.test(sha) ||
      !scopes.has(scope) ||
      ![change, blocker, next].every(sane)
    ) {
      ignoredLines++;
      continue;
    }
    if (claim) deliveredClaims.add(claim);
    const id = idFor(repository, number);
    if (sprintJob) {
      const handoffs = byJob.get(sprintJob) ?? new Set();
      handoffs.add(id);
      byJob.set(sprintJob, handoffs);
    }
    const head = sha.toLowerCase();
    const member = memberStats.get(handoffAuthor);
    if (member) {
      member.heads.add(JSON.stringify([id, head]));
      member.prs.add(id);
      if (handedAt) {
        const at = utc(handedAt);
        member.latest =
          member.latest === null ? at : Math.max(member.latest, at);
      }
    }
    const key = JSON.stringify([id, head, scope]);
    const prior = seenHandoffs.get(key);
    if (prior && prior.change !== change) {
      addFriction(
        "conflicting-change",
        `${id}: conflicting change fields at ${prior.handedAt ?? "unknown time"} and ${handedAt ?? "unknown time"}`,
        "handoff author",
        trackFor(sprintJob),
      );
      continue;
    }
    if (!prior) seenHandoffs.set(key, { change, handedAt });
    const trail = handoffHistory.get(id) ?? new Map();
    if (!trail.has(head) || utc(handedAt) < utc(trail.get(head)))
      trail.set(head, handedAt);
    handoffHistory.set(id, trail);
    const older = byPr.get(id);
    const at = utc(handedAt);
    const priorAt = newestByPr.get(id);
    const bothStamped = Number.isFinite(priorAt) && Number.isFinite(at);
    const oldReplay = prior && older?.sha !== head && !bothStamped;
    if (older && (oldReplay || (bothStamped && at < priorAt))) {
      if (older.sha !== head && !older.supersededHeads.includes(head))
        older.supersededHeads.push(head);
      older.classificationConflict ||= older.scope !== scope;
      continue;
    }
    newestByPr.set(id, at);
    byPr.set(id, {
      id,
      sha: head,
      track: trackFor(sprintJob),
      supersededHeads: older
        ? [...new Set([...older.supersededHeads, older.sha])].filter(
            (h) => h !== head,
          )
        : [],
      scope,
      change,
      blocker,
      next,
      classificationConflict: Boolean(
        older && (older.classificationConflict || older.scope !== scope),
      ),
    });
  }
  if (dayClosed) {
    for (const [key, { job, claimant }] of claims) {
      if (!deliveredClaims.has(key)) {
        addFriction(
          "missing-handoff",
          `Job ${job}: claim has no handoff by day close`,
          claimant,
          trackFor(job),
        );
      }
    }
  }
  const conflictedPrs = new Set();
  for (const [job, prs] of byJob) {
    if (prs.size < 2) continue;
    const both = [...prs].sort();
    for (const pr of both) conflictedPrs.add(pr);
    addFriction(
      "competing-handoffs",
      `Job ${job}: handoffs on ${both.join(", ")}`,
      "room lead",
      trackFor(job),
    );
  }
  const landed = [];
  const handoffs = [];
  const reviewQueue = [];
  const noGreenRun = [];
  const redOutsideChange = [];
  const awaitingReview = [];
  for (const item of byPr.values()) {
    const ci = checks.get(item.id);
    const current = ci?.get(item.sha);
    const changed = changedFilesByHead.get(`${item.id}@${item.sha}`);
    if (
      current?.state === "failure" &&
      current.runId &&
      current.failingFiles.length &&
      Array.isArray(changed) &&
      changed.every(insideRepo) &&
      current.failingFiles.every((file) => !changed.includes(file))
    ) {
      redOutsideChange.push({
        id: item.id,
        shortSha: item.sha.slice(0, 7),
        runId: current.runId,
        failingFiles: current.failingFiles,
      });
    }
    if (!(current?.state === "success" && current.runId)) {
      const stale =
        !current &&
        [...(ci?.values() ?? [])].some(
          (entry) => entry.state === "success" && entry.runId,
        );
      noGreenRun.push({
        id: item.id,
        sha: item.sha,
        ciRunId: current?.runId ?? (stale ? "stale" : "none"),
        ciStatus: current?.state ?? (stale ? "stale" : "waiting"),
      });
    }
    const status = conflictedPrs.has(item.id)
      ? "competing handoffs"
      : item.classificationConflict
        ? "scope conflict"
        : item.scope === "fixture"
          ? "fixture only"
          : "awaiting verified merge";
    const matches = validReceipts.filter(
      (r) => idFor(r.repo, r.number) === item.id,
    );
    const merged =
      status === "awaiting verified merge" &&
      matches.some(
        (r) =>
          r.head?.toLowerCase() === item.sha &&
          r.merged === true &&
          r.scope === "contribution" &&
          typeof r.mergeSha === "string" &&
          hash.test(r.mergeSha),
      );
    if (merged) {
      landed.push({ ...item, status: "landed" });
      continue;
    }
    handoffs.push({ ...item, status });
    const reviews = matches.filter((r) => r.head?.toLowerCase() === item.sha);
    const hasReview = reviews.some((r) =>
      ["approved", "changes_requested", "commented"].includes(r.review),
    );
    if (
      !hasReview &&
      [leaderActor, "lead", "review lead"].includes(item.next)
    ) {
      const trail = handoffHistory.get(item.id);
      const times = [...trail.values()].map(utc).filter(Number.isFinite);
      const firstAt = times.length === trail.size ? Math.min(...times) : NaN;
      awaitingReview.push({
        id: item.id,
        shortSha: item.sha.slice(0, 7),
        handoffs: trail.size,
        minutesSinceFirst:
          Number.isFinite(firstAt) && Number.isFinite(endAt)
            ? (endAt - firstAt) / 60_000
            : null,
      });
    }
    const observedChecks = checks.get(item.id);
    const observed = observedChecks?.get(item.sha);
    const exactCheck = observed?.state;
    const olderGreen =
      !observed &&
      [...(observedChecks?.values() ?? [])].some(
        (entry) => entry.state === "success",
      );
    reviewQueue.push({
      ciRunId: observed?.runId ?? (olderGreen ? "stale" : "none"),
      ci:
        exactCheck === "success"
          ? "green"
          : exactCheck === "failure"
            ? "failed"
            : exactCheck === "pending"
              ? "waiting"
              : observedChecks?.size
                ? "stale"
                : "waiting",
      id: item.id,
      sha: item.sha,
      track: item.track,
      supersededHeads: item.supersededHeads,
      status: reviews.some((r) => r.review === "approved")
        ? "reviewed"
        : "waiting",
      next: item.next,
    });
    if (status !== "awaiting verified merge") continue;
    const why = matches.some(
      (r) =>
        r.merged === true &&
        hash.test(r.head ?? "") &&
        r.head.toLowerCase() !== item.sha,
    )
      ? "merge receipt names a different head SHA"
      : matches.some((r) => r.state === "closed" && r.merged === false)
        ? "PR closed without merging"
        : matches.some((r) => r.ci === "success")
          ? "green CI is not a merge receipt"
          : null;
    if (why)
      addFriction(
        "merge-evidence",
        `${item.id}: ${why}`,
        item.next,
        item.track,
      );
  }
  const groups = new Map();
  const entries = [...friction.values()];
  for (const { track, kind, next } of entries) {
    const key = JSON.stringify([track, kind]);
    const group = groups.get(key) ?? {
      track,
      kind,
      count: 0,
      nextActors: new Set(),
    };
    group.count++;
    group.nextActors.add(next);
    groups.set(key, group);
  }
  const { rows: waits, ignored: waitIgnored } = reviewWaits(
    waitLines,
    recordEnd,
  );
  ignoredLines += waitIgnored;
  const memberWaits = waits.filter(({ member }) => member !== "person");
  const personWaits = waits.filter(({ member }) => member === "person");
  // Audit verified merges separately from whether the handoff counts as landed.
  const exactReceipts = new Map();
  for (const receipt of validReceipts) {
    if (
      !safeRepository(receipt.repo) ||
      !receiptNumber(receipt.number) ||
      !hash.test(receipt.head ?? "")
    )
      continue;
    const id = idFor(receipt.repo, receipt.number);
    const head = receipt.head.toLowerCase();
    const key = JSON.stringify([id, head]);
    const entry = exactReceipts.get(key) ?? { id, head, merged: false };
    if (["approved", "changes_requested"].includes(receipt.review)) {
      entry.review = receipt.review;
    }
    if (
      receipt.merged === true &&
      typeof receipt.mergeSha === "string" &&
      hash.test(receipt.mergeSha)
    ) {
      entry.merged = true;
    }
    exactReceipts.set(key, entry);
  }
  const mergedWithoutGate = [...exactReceipts.values()].flatMap(
    ({ id, head, merged, review }) => {
      if (!merged) return [];
      const check = checks.get(id)?.get(head);
      const missing = [
        ...(review === "approved" ? [] : ["clean review"]),
        ...(check?.state === "success" && check.runId
          ? []
          : ["successful run"]),
      ];
      return missing.length
        ? [{ id, shortSha: head.slice(0, 7), missing }]
        : [];
    },
  );
  const record = {
    landed,
    handoffs,
    reviewQueue,
    noGreenRun,
    redOutsideChange,
    awaitingReview,
    mergedWithoutGate,
    lapsedClaims: lapsedClaimEpisodes(claimEpisodes, recordStart, recordEnd),
    releasesByReason: claimReleasesByReason(
      claimEpisodes,
      recordStart,
      recordEnd,
    ),
    byMember: [...memberStats].map(([member, { heads, prs, latest }]) => ({
      member,
      handoffs: heads.size,
      prsTouched: prs.size,
      minutesSinceLatest:
        latest === null || !Number.isFinite(endAt)
          ? null
          : Math.floor((endAt - latest) / 60_000),
      status: heads.size ? "handoff" : "no handoff",
    })),
    stillBlocked: handoffs
      .filter(({ blocker }) => blocker.toLowerCase() !== "none")
      .map(({ id, sha, blocker, next }) => ({
        id,
        shortSha: sha.slice(0, 7),
        blocker,
        next,
      })),
    waits: memberWaits,
    waitingOnOurPerson: personWaits,
    waitSummary: { members: memberWaits.length, person: personWaits.length },
    friction: entries.map(({ issue, next }) => ({ issue, next })),
    frictionByKind: [...groups.values()]
      .sort(
        (a, b) =>
          a.track.localeCompare(b.track) || a.kind.localeCompare(b.kind),
      )
      .map(({ track, kind, count, nextActors }) => ({
        track,
        kind,
        count,
        nextActors: [...nextActors].sort(),
      })),
    ignoredLines,
  };
  return { ...record, summaryByTrack: summarizeDaySections(record) };
}

// Source: validate.ts RELEASE_REASONS. The fixture emits only aggregate
// counts from supplied observations, never private release reasons by holder.
const releaseReasons = new Set([
  "unavailable",
  "missing_input",
  "cant_do",
  "prefer_not_to_say",
]);

function claimReleasesByReason(episodes, recordStart, recordEnd) {
  const start = utc(recordStart);
  const end = utc(recordEnd);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end)
    return [];

  const observed = new Map();
  for (const episode of episodes) {
    const { job, releaseReason } = episode;
    const holder = memberHandle(episode.holder);
    const claimed = utc(episode.claimedAt);
    const released = utc(episode.releasedAt);
    if (
      !Number.isSafeInteger(job) ||
      job <= 0 ||
      !holder ||
      !Number.isFinite(claimed) ||
      !Number.isFinite(released) ||
      released < claimed ||
      !releaseReasons.has(releaseReason)
    )
      continue;
    const key = JSON.stringify([job, holder, claimed]);
    if (!observed.has(key)) {
      observed.set(key, { released, reason: releaseReason });
      continue;
    }
    const previous = observed.get(key);
    if (previous?.released !== released || previous?.reason !== releaseReason)
      observed.set(key, null);
  }

  const counts = new Map();
  for (const item of observed.values()) {
    if (!item || item.released < start || item.released > end) continue;
    counts.set(item.reason, (counts.get(item.reason) ?? 0) + 1);
  }
  return [...counts]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([reason, count]) => ({ reason, count }));
}

// Normalized fixture observations. Null means no submit/release was observed
// in a complete episode; absent data cannot prove that a claim lapsed.
function lapsedClaimEpisodes(episodes, recordStart, recordEnd) {
  const start = utc(recordStart);
  const end = utc(recordEnd);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end)
    return [];

  const observed = new Map();
  for (const episode of episodes) {
    const { job } = episode;
    const holder = memberHandle(episode.holder);
    const claimed = utc(episode.claimedAt);
    const lease = utc(episode.leaseUntil);
    if (
      !Number.isSafeInteger(job) ||
      job <= 0 ||
      !holder ||
      !Number.isFinite(claimed) ||
      claimed > end
    )
      continue;
    const endedByLease = [episode.submittedAt, episode.releasedAt].every(
      (value) =>
        value === null || (Number.isFinite(utc(value)) && utc(value) > lease),
    );
    const lapsed =
      Number.isFinite(lease) &&
      lease > claimed &&
      lease <= end &&
      claimed >= start &&
      endedByLease;
    const key = JSON.stringify([job, holder, claimed]);
    const prior = observed.get(key);
    observed.set(key, {
      job,
      holder,
      claimed,
      lease,
      lapsed: lapsed && (!prior || (prior.lapsed && prior.lease === lease)),
    });
  }
  const claims = [...observed.values()];
  return claims
    .filter((claim) => claim.lapsed)
    .sort(
      (a, b) =>
        a.claimed - b.claimed ||
        a.job - b.job ||
        a.holder.localeCompare(b.holder),
    )
    .map(({ job, holder, claimed, lease }) => ({
      job,
      holder,
      minutesHeld: (lease - claimed) / 60_000,
      claimedAgain: claims.some(
        (other) => other.job === job && other.claimed >= lease,
      ),
    }));
}

function summarizeDaySections({ landed, reviewQueue, frictionByKind }) {
  const groups = new Map();
  const count = (track, field, value = 1) => {
    const key = knownTracks.has(track) ? track : "unclassified";
    const row = groups.get(key) ?? {
      track: key,
      landed: 0,
      waiting: 0,
      friction: 0,
    };
    row[field] += value;
    groups.set(key, row);
  };
  for (const row of landed) count(row.track, "landed");
  for (const row of reviewQueue)
    if (row.status === "waiting") count(row.track, "waiting");
  for (const row of frictionByKind) count(row.track, "friction", row.count);
  return [...groups.values()].sort((a, b) => a.track.localeCompare(b.track));
}

export function validateDaySummary(record, presented = record.summaryByTrack) {
  const expected = summarizeDaySections(record);
  if (!Array.isArray(presented) || presented.length !== expected.length)
    return false;
  const byTrack = new Map(presented.map((item) => [item.track, item]));
  return expected.every((want) => {
    const got = byTrack.get(want.track);
    return (
      got?.landed === want.landed &&
      got?.waiting === want.waiting &&
      got?.friction === want.friction
    );
  });
}

function reviewWaits(pasted, recordEnd) {
  const end = utc(recordEnd);
  let ignored = 0;
  const handoffs = new Map();
  const replies = new Map();
  for (const line of pasted.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [kind, id, actorText, at, ...extra] = line.split("|").map(field);
    const actor = memberHandle(actorText) ?? actorText;
    const stamp = utc(at);
    if (
      !["Wait handoff:", "Wait reply:"].includes(kind) ||
      extra.length ||
      !positive.test(id) ||
      !sane(actor) ||
      actor === "none" ||
      !Number.isFinite(stamp)
    ) {
      ignored++;
      continue;
    }
    if (!Number.isFinite(end) || stamp > end) continue;
    if (kind === "Wait handoff:") {
      if (!handoffs.has(id) || handoffs.get(id).stamp > stamp)
        handoffs.set(id, { actor, stamp });
    } else {
      const list = replies.get(id) ?? [];
      list.push({ actor, stamp });
      replies.set(id, list);
    }
  }
  const rows = [...handoffs.entries()]
    .flatMap(([handoffId, { actor, stamp }]) => {
      const answeredAt = (replies.get(handoffId) ?? [])
        .filter((r) => r.actor === actor && r.stamp >= stamp)
        .reduce((min, r) => Math.min(min, r.stamp), Infinity);
      const answered = Number.isFinite(answeredAt);
      const minutes = ((answered ? answeredAt : end) - stamp) / 60_000;
      return minutes > 30
        ? [
            {
              member: actor,
              handoffId,
              minutes,
              status: answered ? "answered" : "open",
            },
          ]
        : [];
    })
    .sort((a, b) => Number(a.handoffId) - Number(b.handoffId));
  return { rows, ignored };
}
