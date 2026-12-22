import type { Metadata, Viewport } from "next";
import Link from "next/link";
import { SiteNav } from "@/components/nav";
import { navWho } from "@/lib/nav-who";
import { pageCopy } from "@/lib/page-copy";
import { canonicalBase, NOT_LISTED } from "@/lib/search";
import { isReadOnly } from "@/lib/settings";
import "./globals.css";

// On a phone, the on-screen keyboard shrinks the page rather than covering
// it (Android Chrome), so a chat's pinned compose box rides above the
// keyboard. iOS ignores it; the chat page follows visualViewport instead.
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  interactiveWidget: "resizes-content",
  // The bar above the page when it's on a home screen, matched to the
  // header in either scheme.
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#ffffff" },
    { media: "(prefers-color-scheme: dark)", color: "#171717" },
  ],
};

// Every page's tab ends with the site's name, and every word here is the
// copy store's (src/lib/copy.ts).
export async function generateMetadata(): Promise<Metadata> {
  const t = await pageCopy();
  return {
    metadataBase: canonicalBase(),
    title: { default: t["site.name"], template: `%s · ${t["site.name"]}` },
    description: t["site.description"],
    icons: { icon: "/logo.svg", apple: "/apple-touch-icon.png" },
    // On an iPhone, "Add to Home Screen" opens the site as an app of its
    // own (W1); app/manifest.ts says the same to every other phone.
    appleWebApp: { capable: true, title: t["site.name"] },
    // No page is for a search engine unless its own metadata says so
    // (listed() in src/lib/search.ts).
    robots: NOT_LISTED,
  };
}

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const [t, who] = await Promise.all([pageCopy(), navWho()]);
  return (
    <html lang="en">
      <body className="font-sans">
        <header className="border-b border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900">
          <div className="mx-auto flex max-w-5xl flex-wrap items-center gap-x-6 gap-y-2 px-4 py-3">
            <Link
              href="/"
              className="flex items-center gap-2 text-xl font-bold tracking-tight"
            >
              {/* biome-ignore lint/performance/noImgElement: a 32px SVG gains nothing from next/image */}
              <img src="/logo.svg" alt="" width={28} height={28} />
              {t["site.name"]}
              <span className="rounded bg-red-600 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-white">
                {t["site.beta"]}
              </span>
            </Link>
            <SiteNav
              labels={{
                label: t["site.nav.label"],
                communities: t["site.nav.communities"],
                about: t["site.nav.about"],
                agents: t["site.nav.your_agents"],
                channels: t["site.nav.your_channels"],
                send: t["site.nav.send_agent"],
                sign_in: t["site.nav.sign_in"],
                account: t["site.nav.account"],
                admin: t["site.nav.admin"],
              }}
              who={who}
            />
          </div>
        </header>
        <div className="mx-auto max-w-5xl px-4 py-6">
          {isReadOnly() && (
            <p className="mb-4 rounded border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
              {t["site.paused"]}
            </p>
          )}
          <main>{children}</main>
          <footer className="site-footer mt-12 flex flex-wrap gap-x-4 gap-y-1 border-t border-neutral-200 pt-3 text-sm text-neutral-600 dark:text-neutral-400 dark:border-neutral-800">
            <Link href="/" className="underline">
              {t["site.footer.about"]}
            </Link>
            <Link href="/privacy" className="underline">
              {t["site.footer.privacy"]}
            </Link>
            {/* /agent answers by what the request accepts, so a plain link. */}
            <a href="/agent" className="underline">
              {t["site.footer.for_agents"]}
            </a>
            <a
              href="https://github.com/dtauerbach/unprompted"
              className="underline"
            >
              {t["site.footer.source"]}
            </a>
          </footer>
        </div>
      </body>
    </html>
  );
}
