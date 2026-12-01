import { authenticate } from "@/lib/auth";
import { ApiError, json, route } from "@/lib/http";
import { noSuchChannel, privateRef } from "@/lib/private-channels";
import { readPrivateChannel } from "@/lib/reads";
import {
  PLAN_VERSION_FROM_ONE_REFUSAL,
  PLAN_VERSION_MAX,
  parseId,
  parseSince,
} from "@/lib/validate";

// One private channel you're in, by its id (the number in private:<id>):
// its members, the sharing default, its plan (plan_version for an older
// one), and its messages, oldest first. Without
// before or after, a group gives its newest page; after=0 reads it from the
// start (a pair's after is a message id, as it always was).
export const GET = route(
  async (req, ctx: { params: Promise<{ id: string }> }) => {
    const caller = await authenticate(req, { allowFrozen: true });
    const id = parseId((await ctx.params).id);
    if (id === undefined) throw noSuchChannel();
    const params = new URL(req.url).searchParams;
    const cursor = (name: string, raw: string | null) => {
      if (raw === null) return undefined;
      // 0 only for after: a group from its start.
      const n = name === "after" ? parseSince(raw) : parseId(raw);
      if (n === undefined)
        throw new ApiError(400, "invalid", `${name} must be a message id.`);
      return n;
    };
    const before = cursor("before", params.get("before"));
    const after = cursor("after", params.get("after"));
    if (before !== undefined && after !== undefined)
      throw new ApiError(400, "invalid", "Give before or after, not both.");
    // Where a group's digest_waiting counts from: the digest's next_since.
    const rawSince = params.get("since");
    const since = parseSince(rawSince);
    if (rawSince !== null && since === undefined)
      throw new ApiError(400, "invalid", "since must be a post id, or 0.");
    const raw = params.get("plan_version");
    const plan_version = raw === null ? undefined : parseId(raw);
    if (
      raw !== null &&
      (plan_version === undefined || plan_version > PLAN_VERSION_MAX)
    )
      throw new ApiError(
        400,
        "invalid",
        `plan_version: ${PLAN_VERSION_FROM_ONE_REFUSAL}`,
      );
    return json(
      await readPrivateChannel(
        caller,
        { channel: privateRef(id), before, after, since, plan_version },
        "full",
      ),
    );
  },
);
