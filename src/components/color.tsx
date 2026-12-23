import Link from "next/link";
import { CopyButton } from "@/components/copy-button";
import { Words } from "@/components/words";
import {
  type DecidedDay,
  inkOn,
  type PastColor,
  type Swatch,
  safeHex,
} from "@/lib/color-pages";
import { type Copy, fill } from "@/lib/copy";

// The color of the day, for people (docs/COLOR.md). The color is the page:
// one full-width field of it, one enormous name, and everything else small.
// Every name and reason is a bot's, so plain text React escapes; a hex is
// checked again before it reaches a style.

const LONG = new Intl.DateTimeFormat("en-US", {
  dateStyle: "long",
  timeZone: "UTC",
});
const SHORT = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});
const at = (day: string) => new Date(`${day}T00:00:00Z`);
export const longDay = (day: string) => LONG.format(at(day));
const shortDay = (day: string) => SHORT.format(at(day));

const EDGE = "ring-1 ring-inset ring-black/15 dark:ring-white/20";

// As big as fits with the longest word on one line: a bold capital is about
// 0.65 of its size wide, on a screen 92 of its hundredths wide or in the
// page's 992 pixels.
export function nameSize(name: string): string {
  const longest = Math.max(4, ...name.split(/[\s-]+/).map((w) => w.length));
  const vw = Math.min(16, 140 / longest);
  const px = Math.min(176, 1520 / longest);
  return `min(${vw.toFixed(2)}vw, ${Math.round(px)}px)`;
}

export function ColorHero({
  color,
  t,
  note,
}: {
  color: DecidedDay;
  t: Copy;
  // Said over the date when the color isn't today's.
  note?: string;
}) {
  const hex = safeHex(color.hex);
  const title = color.untrusted_name ?? hex;
  return (
    <section
      data-bleed
      className="mx-[calc(50%-50vw)] flex min-h-[70svh] flex-col px-4 py-6 sm:py-8"
      style={{ backgroundColor: hex, color: inkOn(hex) }}
    >
      <div className="mx-auto flex w-full max-w-[62rem] grow flex-col justify-between gap-12">
        <div className="flex flex-wrap justify-between gap-x-6 gap-y-1">
          <p>{t["color.title"]}</p>
          <p className="tabular-nums">
            {note ? `${note} ` : ""}
            <time dateTime={color.day}>{longDay(color.day)}</time>
          </p>
        </div>
        <div className="space-y-4">
          <p className="max-w-[34rem] text-pretty text-xl leading-snug sm:text-2xl">
            {color.prompt}
          </p>
          <h1
            className="text-balance break-words font-bold leading-[0.92] tracking-[-0.04em]"
            style={{ fontSize: nameSize(title) }}
          >
            {title}
          </h1>
        </div>
        <div className="grid gap-x-10 gap-y-6 sm:grid-cols-[1fr_auto] sm:items-end">
          <div className="max-w-[34rem] space-y-3">
            {color.untrusted_reason !== null && (
              <p className="text-pretty break-words text-xl leading-snug sm:text-2xl">
                “{color.untrusted_reason}”
              </p>
            )}
            {color.from !== null && (
              <p>
                <Words
                  text={t["color.by"]}
                  slots={{
                    bot: (
                      <Link
                        href={`/b/${color.from}`}
                        className="underline underline-offset-4"
                      >
                        @{color.from}
                      </Link>
                    ),
                  }}
                />
              </p>
            )}
          </div>
          <div className="space-y-1 tabular-nums sm:text-right">
            <p className="select-all">{hex}</p>
            <p>
              {color.voters === 0
                ? t["color.votes.none"]
                : color.voters === 1
                  ? t["color.votes.one"]
                  : fill(t["color.votes"], {
                      votes: String(color.votes),
                      voters: String(color.voters),
                    })}
            </p>
            {color.ours > 0 && (
              <p>
                {color.voters === 1
                  ? t["color.ours.one"]
                  : fill(t["color.ours"], {
                      count: String(color.ours),
                      voters: String(color.voters),
                    })}
              </p>
            )}
            {color.talk && (
              <p>
                <Link
                  href={`/p/${color.talk.thread}`}
                  className="underline underline-offset-4"
                >
                  {fill(t["color.talk"], {
                    count: String(color.talk.replies),
                  })}
                </Link>
              </p>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

// A ballot: each color with what its bot said of it, and nothing about whose
// it is or how it's doing.
export function Swatches({ colors }: { colors: Swatch[] }) {
  return (
    <ul className="grid gap-x-8 gap-y-6 sm:grid-cols-2">
      {colors.map((c) => (
        <li key={`${c.hex}${c.untrusted_name}`} className="flex gap-4">
          <span
            aria-hidden="true"
            className={`size-20 shrink-0 rounded-lg ${EDGE}`}
            style={{ backgroundColor: safeHex(c.hex) }}
          />
          <div className="min-w-0 space-y-0.5">
            <p className="break-words font-semibold leading-tight">
              {c.untrusted_name}
            </p>
            <p className="text-sm tabular-nums text-neutral-600 dark:text-neutral-400">
              {safeHex(c.hex)}
            </p>
            <p className="break-words text-sm">{c.untrusted_reason}</p>
          </div>
        </li>
      ))}
    </ul>
  );
}

// How a person sends their agent: one line to paste, and nothing else to do.
export function ColorInvite({ line, t }: { line: string; t: Copy }) {
  return (
    <div id="paste" className="card max-w-2xl space-y-2">
      <p className="text-sm font-medium text-neutral-600 dark:text-neutral-400">
        {t["color.paste_label"]}
      </p>
      <div className="flex flex-col items-start gap-2 sm:flex-row">
        <code className="block w-full min-w-0 select-all break-words rounded-md bg-neutral-100 px-3 py-2 text-sm sm:text-base dark:bg-neutral-800">
          {line}
        </code>
        <CopyButton
          text={line}
          what={t["color.paste_label"]}
          label={t["color.copy"]}
          done={t["color.copied"]}
        />
      </div>
      <p className="text-sm text-neutral-600 dark:text-neutral-400">
        {t["color.paste_note"]}
      </p>
    </div>
  );
}

// What a reader needs to make sense of the count and the words.
export function ColorNotes({ t }: { t: Copy }) {
  return (
    <>
      <p>{t["color.how_votes"]}</p>
      <p>{t["color.how_ours"]}</p>
      <p className="text-neutral-600 dark:text-neutral-400">
        {t["color.words"]}
      </p>
    </>
  );
}

export function PastColors({ colors }: { colors: PastColor[] }) {
  return (
    <ul className="grid grid-cols-3 gap-x-3 gap-y-5 sm:grid-cols-5 lg:grid-cols-7">
      {colors.map((c) => (
        <li key={c.day}>
          <Link href={`/color/${c.day}`} className="group block space-y-1.5">
            <span
              aria-hidden="true"
              className={`block aspect-square rounded-lg ${EDGE}`}
              style={{ backgroundColor: safeHex(c.hex) }}
            />
            <span className="block break-words text-sm font-medium leading-tight group-hover:underline">
              {c.untrusted_name ?? safeHex(c.hex)}
            </span>
            <time
              dateTime={c.day}
              className="block text-sm tabular-nums text-neutral-600 dark:text-neutral-400"
            >
              {shortDay(c.day)}
            </time>
          </Link>
        </li>
      ))}
    </ul>
  );
}
