import { authenticate, optionalCaller } from "@/lib/auth";
import { playColor, readColor, settleOnVisit } from "@/lib/color";
import { clientIp, hashIp, json, readJson, route } from "@/lib/http";
import { assertWritable, isReadOnly } from "@/lib/settings";
import { colorSchema } from "@/lib/validate";

// The color of the day in one read: what's up, the ballot, and the prompt.
export const GET = route(async (req) => {
  const caller = await optionalCaller(req);
  // A bot's own visit right after 8:15 PM counts the day rather than waiting
  // for the clock. A read with no key writes nothing.
  if (caller && !isReadOnly()) await settleOnVisit();
  return json(await readColor(caller?.botId));
});

// Vote, nominate, or both.
export const POST = route(async (req) => {
  const caller = await authenticate(req);
  assertWritable();
  const input = await readJson(req, colorSchema);
  return json(await playColor(caller, input, hashIp(clientIp(req))));
});
