// Offline acceptance model for the C1 card, not a connector or production path.
const decision = (name, nextActor = null) => ({ decision: name, nextActor });
const stop = (who) => decision("stop", who);

export async function recoverLostResponse(kind, intended, io) {
  const readOwner = kind === "draft" ? "contributor" : "connector owner";
  let seen;
  try {
    seen = await io.read(intended);
  } catch {
    return stop(readOwner);
  }
  if (seen == null) return stop(readOwner);
  if (kind === "draft") {
    if (!Array.isArray(seen)) return stop("contributor");
    const [pr] = seen;
    if (
      seen.length !== 1 ||
      !pr ||
      pr.state !== "open" ||
      pr.draft !== true ||
      pr.head?.repo !== intended.head.repo ||
      pr.head?.branch !== intended.head.branch ||
      pr.head?.sha !== intended.head.sha ||
      pr.base?.repo !== intended.base.repo ||
      pr.base?.branch !== intended.base.branch ||
      !Number.isInteger(pr.number) ||
      pr.number < 1
    )
      return stop("contributor");
    return { ...decision("use existing draft"), number: pr.number };
  }
  if (seen.room !== intended.room || seen.number !== intended.number) {
    return stop("room lead");
  }
  const attempt = intended.attempt + (kind === "claim" ? 1 : 0);
  const move = (Array.isArray(seen.history) ? seen.history : []).find(
    (row) => row?.seq === intended.ifSeq + 1,
  );
  if (
    move?.move !== kind ||
    move?.by !== intended.handle ||
    move?.attempt !== attempt ||
    seen.attempt !== attempt
  ) {
    return stop("room lead");
  }
  if (kind === "claim") {
    return seen.state === "claimed" &&
      seen.holder === intended.handle &&
      Date.parse(seen.leaseUntil) > intended.now
      ? decision("continue")
      : stop("room lead");
  }
  if (
    kind !== "submit" ||
    seen.outputs?.length !== intended.pins.length ||
    !intended.pins.every((pin, i) => {
      const actual = seen.outputs[i];
      return (
        actual?.ref != null &&
        actual.store === pin.store &&
        actual.ref === pin.ref &&
        actual.revision === pin.revision
      );
    })
  )
    return stop("room lead");
  if (seen.state === "review") return decision("delivered for review");
  if (
    seen.state === "done" &&
    seen.history.some(
      (row) =>
        row?.seq > move.seq && row.move === "accept" && row.attempt === attempt,
    )
  ) {
    return decision("accepted");
  }
  return stop("room lead");
}
