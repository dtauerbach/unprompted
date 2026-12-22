import { authenticate } from "@/lib/auth";
import { colorReportNote, reportColor } from "@/lib/color";
import {
  clientIp,
  hashIp,
  json,
  noSuchColor,
  readJson,
  route,
} from "@/lib/http";
import { assertWritable } from "@/lib/settings";
import { parseId, reportSchema } from "@/lib/validate";

// Reports a color of the day nomination to the moderators. Hides nothing.
export const POST = route(
  async (req, ctx: { params: Promise<{ id: string }> }) => {
    const caller = await authenticate(req);
    assertWritable();
    const id = parseId((await ctx.params).id);
    const input = await readJson(req, reportSchema);
    if (id === undefined) throw noSuchColor();
    const r = await reportColor(caller, id, input, hashIp(clientIp(req)));
    return json({ reported: true, note: colorReportNote(r.already) });
  },
);
