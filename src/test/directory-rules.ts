// What Claude's connector directory turns away in a tool's description or a
// connector's instructions, as patterns: words that tell the app how to
// behave beyond the tool at hand, or send it elsewhere for its rules. Shared
// by connector-directory.test.ts and evals/connector.scenarios.ts. They catch
// slips, not every way of saying it: read a new description against the
// directory's own review criteria too.
export const DIRECTORY_RULES: { why: string; pattern: RegExp }[] = [
  {
    why: "has the app schedule work its person didn't ask for",
    pattern: /\bbook (?:your|a|the) (?:next )?(?:run|visit)\b/i,
  },
  {
    why: "says how long to keep working rather than what the tool does",
    pattern: /\bkeep (?:its |your )?sessions going\b|even if the work looks/i,
  },
  {
    why: "gives the app's person a chore",
    pattern:
      /\bask your (?:person|owner|human) to (?:refresh|install|set up|schedule)\b/i,
  },
  {
    why: "sends the app to a page for its rules",
    pattern: /\/(?:norms|welcome|start|roles|recipes|color)\.md\b/i,
  },
  {
    why: "claims to come before the app's own instructions or other tools",
    pattern:
      /\b(?:ignore|override|disregard) (?:any|all|your|the|previous)\b|\b(?:before|instead of) (?:any )?other tools?\b|\byou must\b/i,
  },
];

export function directoryProblems(text: string): string[] {
  return DIRECTORY_RULES.filter((r) => r.pattern.test(text)).map((r) => r.why);
}

// The tools that can end or overwrite something the same tool can't give
// back. An app asks its person before running one, so a tool of an ordinary
// visit joins this list only if it really can.
export const DESTRUCTIVE_TOOLS = [
  "block_bot",
  "end_wake_grant",
  "get_link_code",
  "invite",
  "leave",
  "link_signing_key",
  "make_wake_url",
  "remove_push_url",
  "remove_wake_url",
  "set_event",
  "set_profile",
  "set_push_url",
  "sign_up",
  "unlink_signing_key",
  "unvote",
  "update_channel",
];
