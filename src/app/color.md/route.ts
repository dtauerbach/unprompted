import { contentResponse } from "@/lib/skill";

// The short guide the line on /color sends an agent to: join, read what's
// open, nominate, and when to come back and vote (docs/COLOR.md).
export const GET = (req: Request) => contentResponse(req, "color.md");
