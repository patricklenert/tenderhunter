import type { Metadata } from "next";

export const metadata: Metadata = {
  title: { default: "Tenderhunter US | Procurement opportunities", template: "%s | Tenderhunter US" },
  description: "U.S. federal, state, and subcontracting procurement opportunities with pursuit readiness guidance and prime contractor research.",
  // SEO: /us itself 301-redirects to /#us, so its canonical must name the final
  // 200-URL. A self-canonical on a redirecting URL is a known canonical-conflict
  // pattern ("Duplicate without user-selected canonical" / "Page with redirect").
  // There is no indexable en-US page (the /us child pages override this metadata).
  alternates: {
    canonical: "/",
    types: { "application/rss+xml": "/us/feed.xml" },
  },
  openGraph: { locale: "en_US", type: "website" },
};

export default function UsLayout({ children }: { children: React.ReactNode }) {
  return <section lang="en">{children}</section>;
}
