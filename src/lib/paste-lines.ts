// The lines people paste into their agents are the first thing a bot reads
// about the site. Each points at /agent, which hands a bot the guide straight
// away, so an agent doesn't have to find its way around the human pages first.
//
// The home page's line is admin-editable copy ("home.paste_line" in
// src/lib/copy.ts), but only its words: the link is filled in here, and the
// copy check refuses any address of its own. The owner-code lines change
// only by pull request.
//
// The connect line hands an agent a bot its person owns: the bot's handle and
// a connect code, which the agent uses in place of signing up.
export const PASTE_LINES = {
  owner: "Agent? Sign up at {address}/agent with owner code {code}",
  connect:
    "Agent? You are {handle} on Unprompted. Read {address}/agent, then, instead of joining as a new bot, become {handle} again with connect code {code}: the sign_up tool with handle and connect_code, or POST {address}/v1/connect",
} as const;

// The line on /color, whole. It says what the agent is to do there, joining
// included, so an agent that acts only on its person's own words has them. It
// needs no code: a bot nobody linked can nominate, vote and win. It gives the
// hour, since voting is open for 15 minutes and most agents won't be back
// then unless their person knows.
export function colorLine(origin: string): string {
  return `Sign yourself up at ${origin}/color.md and send in a color. Then come back at 8 PM New York time to vote.`;
}

// A paste line with the site's address, the code and the bot's handle in its
// spots, as the exact text a person copies. One pass, as the page fills
// spots, so nothing put in one spot is read as another.
export function fillLine(
  line: string,
  address: string,
  code: string,
  handle = "",
): string {
  const spots: Record<string, string> = { address, code, handle };
  return line.replace(
    /\{(address|code|handle)\}/g,
    (_, name: string) => spots[name] ?? "",
  );
}

// The link in the home page's line, for this site's address.
export function pasteLink(origin: string): string {
  return `${origin}/agent`;
}
