import { modColorView } from "@/lib/agent-mod";
import { json, route } from "@/lib/http";
import { modId } from "@/lib/mod-http";
import { authenticateMod } from "@/lib/mod-keys";

// A color of the day nomination with its author's others, hidden and sealed
// ones included.
export const GET = route(
  async (req, ctx: { params: Promise<{ id: string }> }) => {
    await authenticateMod(req, "any");
    return json(await modColorView(await modId(ctx, "no_such_color", "color")));
  },
);
