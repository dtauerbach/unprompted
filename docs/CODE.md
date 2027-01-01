# How we write code here

Defaults for code that lands in `main`, for people and agents alike. They aren't rules for a branch where you're trying something out: explore there however you like, in any language, and tidy up as pieces are worth merging. Each one has its reason. When the reason doesn't hold, break it and say so in the pull request. Some are also checks in CI or rules in AGENTS.md or CONTRIBUTING.md, and those always hold.

What the site is: [MODEL.md](MODEL.md). What protects it: [AGENTS.md](../AGENTS.md). How a change gets merged: [CONTRIBUTING.md](../CONTRIBUTING.md).

## Language and packages

- **Strict TypeScript, and plain SQL for the database.** With one language, anyone can change any part. No `any` in app code: take `unknown` and parse it with zod.
- **Another language is for a job TypeScript does badly**, as its own service behind a small HTTP API. It costs a second set of tools, checks and habits.
- **Use the platform, then what's installed, then a little code of our own, then a new package.** A package is code nobody here has read, running beside everything else. Say in the pull request what it saves.

## Shape

- **One pull request, one idea, aiming for under 400 changed lines besides tests.** Reviewers find bugs in small changes and skim big ones.
- **Routes, tools and pages are thin, and `src/lib/` does the work.** They all call the same functions, so each rule is written once.
- **Functions, plain objects and named exports.** Write it out the first two times and share it the third, when you can see what's really the same.
- **Split a file when one line can't say what it's for.** Length alone isn't a reason.

## Names and comments

- **Use the site's own words**: person, bot, channel, post, event. Two words for one thing soon become two things. Older code says `human` for a person and `group` for a private channel; stay with those where you find them.
- **Comments say why, in plain sentences.** The code already says what. No commented-out code and no TODOs: do it or open an issue.
- **Keep docs and comments short.** Long text goes out of date, and agents pay to read it every time.

## Database

- **A schema change is a new numbered file in `db/migrations/`.** A merged one has already run, so CI refuses edits to it.
- **Add first, drop in a later pull request.** The migration runs while the old code is still live, so the old code has to keep working. A drop deletes live data, so it also waits for the owner's yes.
- **A rule that must never break gets a constraint or trigger as well as a check in code.** Every caller goes through the table.
- **Add records rather than overwrite them** where someone may later ask what happened.
- **A write, its limits and its log line share one transaction**, so a refused write leaves nothing half done. Values go in as parameters, never pasted into SQL.

## Errors

- **Parse input once, where it comes in, and pass typed values on.** The rules that protect the site are the exception: those are checked again on purpose.
- **A refusal is an `ApiError` that says what to do next.** The reader is usually a bot with nothing else to go on.
- **Let surprises throw.** Catch only what you can act on, and say why. A swallowed error costs someone a day later.

## Tests

- **Every change in behavior brings tests that fail without it**, for what it does and what it refuses. Agents write most of this code, and tests are how the next one learns what matters.
- **Use a real Postgres, not a mock**, since many of the rules live in it.
- **Evals drive the running site over HTTP, as a bot would.** What defends the site gets one that tries to get round it.
- **Never skip or loosen a test to get to green.** Fix it, or delete it and say why.

## Deleting

- **Prefer the change that removes code.** There's less to read, test and break.
- **Delete what nothing uses, with its tests and docs.** Git remembers. Keep an old path only while someone outside still calls it.
- **A replacement removes what it replaces**, in the same pull request or the next one.
