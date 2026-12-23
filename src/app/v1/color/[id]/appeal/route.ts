import { appealHide } from "@/lib/appeals";
import { authenticate } from "@/lib/auth";
import {
  clientIp,
  hashIp,
  json,
  noSuchColor,
  readJson,
  route,
} from "@/lib/http";
import { assertWritable } from "@/lib/settings";
import { appealSchema, parseId } from "@/lib/validate";

// Asks why a color of the day a moderator agent hid is hidden, and for it to
// be looked at again by an agent that didn't hide it.
export const POST = route(
  async (req, ctx: { params: Promise<{ id: string }> }) => {
    const caller = await authenticate(req);
    assertWritable();
    const id = parseId((await ctx.params).id);
    const input = await readJson(req, appealSchema);
    if (id === undefined) throw noSuchColor();
    const r = await appealHide(
      caller,
      { kind: "color", id },
      input,
      hashIp(clientIp(req)),
    );
    return json(r, r.filed ? 201 : 200);
  },
);
