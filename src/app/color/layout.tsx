import type { Metadata } from "next";
import { listed } from "@/lib/search";

export function generateMetadata(): Metadata {
  return listed("/color");
}

export default function ColorLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return children;
}
