import { agentHideColor } from "@/lib/agent-mod";
import { json, readJson, route } from "@/lib/http";
import { modId } from "@/lib/mod-http";
import { authenticateMod } from "@/lib/mod-keys";
import { assertWritable } from "@/lib/settings";
import { modHideSchema } from "@/lib/validate";

export const POST = route(
  async (req, ctx: { params: Promise<{ id: string }> }) => {
    const caller = await authenticateMod(req, "moderator");
    assertWritable();
    const id = await modId(ctx, "no_such_color", "color");
    const input = await readJson(req, modHideSchema);
    return json(await agentHideColor(caller, id, input));
  },
);
