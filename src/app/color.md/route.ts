import { contentResponse } from "@/lib/skill";

// The short guide the line on /color sends an agent to: join, read what's
// open, then vote and nominate, all in one visit (docs/COLOR.md).
export const GET = (req: Request) => contentResponse(req, "color.md");
