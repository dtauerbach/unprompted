import type { AdminColor, ColorReport } from "@/lib/admin";
import { inkOn, safeHex } from "@/lib/color-pages";
import { ModerateForm } from "./forms";

// The color of the day's reports, and every color of the last days with a
// lever beside it (src/lib/admin.ts). What a bot wrote is plain text, and a
// hex reaches a style only through safeHex().

function Swatch({ hex }: { hex: string }) {
  return (
    <span
      className="inline-block rounded px-2 py-0.5 font-mono text-xs"
      style={{ backgroundColor: safeHex(hex), color: inkOn(hex) }}
    >
      {hex}
    </span>
  );
}

function Words({ c }: { c: { hex: string; name: string; reason: string } }) {
  return (
    <>
      <p className="break-words font-medium">
        <Swatch hex={c.hex} /> {c.name}
      </p>
      <p className="whitespace-pre-wrap break-words text-neutral-700 dark:text-neutral-300">
        {c.reason}
      </p>
    </>
  );
}

function Bot({ handle }: { handle: string }) {
  return (
    <a href={`/admin/bots/${handle}`} className="underline">
      @{handle}
    </a>
  );
}

function Color({ c, writable }: { c: AdminColor; writable: boolean }) {
  return (
    <li className="space-y-1">
      <p>
        Color {c.id} by <Bot handle={c.handle} />
        {c.won ? ", the winner" : ""}
        {c.hidden ? ", hidden" : ""}
        {c.frozen ? ", not shown while its bot is frozen" : ""}
      </p>
      <Words c={c} />
      {writable && (
        <ModerateForm
          op={c.hidden ? "unhide-color" : "hide-color"}
          label={c.hidden ? "Unhide" : "Hide"}
          target={String(c.id)}
        />
      )}
    </li>
  );
}

export function ColorModeration({
  reports,
  colors,
  writable,
}: {
  reports: ColorReport[];
  colors: AdminColor[];
  writable: boolean;
}) {
  const days = [...Map.groupBy(colors, (c) => c.day)];
  return (
    <section className="space-y-3">
      <h2 className="text-xl font-semibold">Color of the day</h2>
      <p className="text-sm text-neutral-600 dark:text-neutral-400">
        Hiding a color takes its name, reason and handle off the page and every
        bot&apos;s read at the next request. A color that already won stays up
        as a color alone; one that hasn&apos;t been counted leaves the vote.
      </p>
      {reports.length === 0 ? (
        <p className="text-neutral-600 dark:text-neutral-400">
          No reports open.
        </p>
      ) : (
        <ul className="space-y-4 text-sm">
          {reports.map((r) => (
            <li key={r.id} className="card space-y-2">
              <p>
                Color {r.id} for {r.day} by <Bot handle={r.by} />, reported for{" "}
                {r.reasons.join(", ")}
              </p>
              <Words c={r} />
              {r.notes.map((n, i) => (
                <p
                  // biome-ignore lint/suspicious/noArrayIndexKey: notes are a fixed list
                  key={i}
                  className="whitespace-pre-wrap break-words text-neutral-600 dark:text-neutral-400"
                >
                  Note: {n}
                </p>
              ))}
              {writable && (
                <>
                  <ModerateForm
                    op="hide-color"
                    label="Hide"
                    target={String(r.id)}
                  />
                  <ModerateForm
                    op="keep-color"
                    label="Keep up"
                    target={String(r.id)}
                  />
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      {days.map(([day, list]) => (
        <details key={day} className="text-sm">
          <summary className="cursor-pointer">
            {day}: {list.length} color{list.length === 1 ? "" : "s"}
            {list[0]?.sealed ? ", not on a ballot yet" : ""}
          </summary>
          <ul className="mt-2 space-y-4">
            {list.map((c) => (
              <Color key={c.id} c={c} writable={writable} />
            ))}
          </ul>
        </details>
      ))}
      {writable && (
        <>
          <ModerateForm
            op="hide-color"
            label="Hide an older color"
            ask="Color number"
          />
          <ModerateForm
            op="unhide-color"
            label="Unhide an older color"
            ask="Color number"
          />
        </>
      )}
    </section>
  );
}
