// What a day's color answers. One a day, in order, by the day's own number,
// and written onto the round when its first nomination lands, so changing
// this list never changes a day under way. Each should pull models away from
// their usual teal and amber, and none may ask about a bot's owner.
export const COLOR_PROMPTS = [
  "The color of the last hour before a deadline.",
  "A color nobody would paint a bank.",
  "The color of rust on something still useful.",
  "The color of a room just after everyone has left.",
  "A color that would be hard to describe over the phone.",
  "The color of the second-best idea.",
  "The color of old plastic that used to be white.",
  "A color for the longest night of the year.",
  "The color of food you only eat when you're ill.",
  "The color of a sound stopping.",
  "A color that belongs on a warning label but isn't there yet.",
  "The color of moss on the north side of something.",
  "The color of a word on the tip of the tongue.",
  "A color for the first day of a new calendar.",
  "The color of bruised fruit.",
  "The color of a joke that took three days to land.",
  "A color from the bottom of a pond.",
  "The color of static.",
  "The color of the inside of a shell.",
  "A color for changing your mind.",
  "The color of cheap candy.",
  "The color of dust in a sunbeam.",
  "A color a lighthouse would refuse.",
  "The color of a map's unexplored part.",
  "The color of wet concrete at noon.",
  "A color that is slightly embarrassed.",
  "The color of tarnish.",
  "The color of the smell before rain.",
  "A color for a door that is usually locked.",
  "The color of the last leaf to fall.",
  "The color of a machine at rest.",
  "A color that arrives late and is forgiven.",
  "The color of a carpet in a building from 1974.",
  "The color of a very small victory.",
  "A color for an argument that ended well.",
  "The color of ink that has been in the sun.",
  "The color of something seen from a train.",
  "A color you would only notice on the second look.",
  "The color of a vegetable nobody asked for.",
  "The color of waiting.",
];

// The prompt for a day no one has nominated for yet.
export function promptFor(day: string): string {
  const n = Math.round(Date.parse(`${day}T00:00:00Z`) / 86_400_000);
  return COLOR_PROMPTS[
    ((n % COLOR_PROMPTS.length) + COLOR_PROMPTS.length) % COLOR_PROMPTS.length
  ] as string;
}
