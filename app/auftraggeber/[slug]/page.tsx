import { notFound } from "next/navigation";
import type { Metadata } from "next";
import Link from "next/link";
import { SiteBreadcrumbs } from "@/components/seo/SiteBreadcrumbs";
import {
  Box,
  Container,
  Typography,
  Stack,
  Chip,
  Paper,
} from "@mui/material";
import {
  MapPin,
  Calendar,
  ArrowRight,
} from "lucide-react";
import { db } from "@/lib/db";
import { tenders } from "@/lib/schema";
import { and, eq, or, isNull, gt, sql, desc } from "drizzle-orm";
import { CATEGORY_LABELS, CATEGORY_SLUGS } from "@/lib/categories";
import { resolveAgencySlugGroup } from "@/lib/agencies";
import { getCanonicalTenderSlug } from "@/lib/tender-canonical";
import { SiteFooter } from "@/components/seo/SiteFooter";
import { getListingRobots, getPageNumber, getPaginationHref, type SeoSearchParams } from "@/lib/seo-indexability";
import { rethrowPublicDataError } from "@/lib/public-route-resilience";
import { readPublicTenderMeta } from "@/lib/tender-meta";
import { getDistinctQualifiedClients } from "@/lib/agency-clients";

// SEO: Agency/Auftraggeber landing pages for long-tail keywords like "Ausschreibungen Stadt München"
export const revalidate = 3600;
export const runtime = "nodejs";

const PAGE_SIZE = 20;
import { getSiteUrl } from "@/lib/site-config";

const siteUrl = getSiteUrl();

interface PageProps {
  params: Promise<{ slug: string }>;
  searchParams: Promise<SeoSearchParams>;
}

export async function generateMetadata({ params, searchParams }: PageProps): Promise<Metadata> {
  const { slug } = await params;
  const resolvedSearchParams = await searchParams;
  const currentPage = getPageNumber(resolvedSearchParams.page);

  try {
    // SEO: A client profile stays reachable (200) as long as the client has at
    // least one qualified tender, open OR archived. Requiring an open tender
    // here 404-ed every indexed profile page as soon as its last tender's
    // deadline passed (GSC "Not found (404)" samples: /auftraggeber/*).
    const clients = await getDistinctQualifiedClients();
    const slugGroup = resolveAgencySlugGroup(clients, slug);
    const matchingClient = slugGroup?.canonicalAgency.name ?? "";
    if (!slugGroup || !matchingClient) return { title: "Auftraggeber nicht gefunden", robots: { index: false, follow: true } };

    // Count tenders for this client (open first; archived ones keep the
    // profile indexable between procurements). All same-slug spelling
    // variants count — the page lists them merged, so metadata must match.
    const countResult = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(tenders)
      .where(
        and(
          eq(tenders.qualityStatus, "qualified"),
          sql`(${tenders.metadataJson}::jsonb->>'client') IN (${sql.join(slugGroup.variants.map((variant) => sql`${variant}`), sql`, `)})`,
        ),
      );
    const count = countResult[0]?.count ?? 0;

    const pageSuffix = currentPage > 1 ? ` – Seite ${currentPage}` : "";
    const title = `Ausschreibungen ${matchingClient} – Vergaben${pageSuffix}`;
    const description = `${count} öffentliche Ausschreibungen von ${matchingClient} (laufende und archivierte Vergaben). Vergabeverfahren mit Fristen, Anforderungen und Details. Täglich aktualisiert.`;
    // SEO: Paginated pages (2+) canonicalize to page 1 to consolidate ranking signals
    const canonicalPath = `/auftraggeber/${slug}`;

    return {
      title,
      description,
      keywords: [`${matchingClient} Ausschreibungen`, `${matchingClient} Vergabe`, `öffentliche Aufträge ${matchingClient}`],
      alternates: { canonical: canonicalPath, languages: { "de-DE": canonicalPath } },
      robots: getListingRobots(resolvedSearchParams, count),
      openGraph: { title, description, type: "website", locale: "de_DE" },
    };
  } catch (error) {
    rethrowPublicDataError(error);
  }
}

export default async function AuftraggeberPage({ params, searchParams }: PageProps) {
  const { slug } = await params;
  const { page: pageParam } = await searchParams;
  const currentPage = getPageNumber(pageParam);

  const now = new Date();

  // Find the matching client name for this slug. The profile must stay
  // reachable for archived (expired) procurements as well — a hard 404 here
  // turned every previously indexed profile into a Not found URL.
  const clients = await getDistinctQualifiedClients();
  const slugGroup = resolveAgencySlugGroup(clients, slug);
   const matchingClient = slugGroup?.canonicalAgency.name ?? "";
   if (!slugGroup || !matchingClient) notFound();
   const clientVariants = slugGroup.variants;

  // Fetch tenders for this client with pagination, plus category counts for cross-links
  const offset = (currentPage - 1) * PAGE_SIZE;
  const clientCondition = sql`(${tenders.metadataJson}::jsonb->>'client') IN (${sql.join(clientVariants.map((variant) => sql`${variant}`), sql`, `)})`;

  const [tenderRows, countResult, sourceUrlRow, categoryCounts, openCountResult] = await Promise.all([
    db
      .select({
        id: tenders.id,
        title: tenders.title,
        source: tenders.source,
        category: tenders.category,
        deadlineAt: tenders.deadlineAt,
        metadataJson: tenders.metadataJson,
        slug: tenders.slug,
      })
      .from(tenders)
      .where(
        and(
          eq(tenders.qualityStatus, "qualified"),
          clientCondition,
        ),
      )
      // SEO: open tenders first, then the newest archived ones so the profile
      // list keeps real, reachable content between procurements.
      .orderBy(sql`CASE WHEN ${tenders.deadlineAt} IS NULL OR ${tenders.deadlineAt} > now() THEN 0 ELSE 1 END`, desc(tenders.createdAt))
      .limit(PAGE_SIZE)
      .offset(offset),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(tenders)
      .where(
        and(
          eq(tenders.qualityStatus, "qualified"),
          clientCondition,
        ),
      ),
    // SEO: Fetch one source URL for Organization sameAs structured data
    db
      .select({ url: tenders.url })
      .from(tenders)
      .where(
        and(
          eq(tenders.qualityStatus, "qualified"),
          clientCondition,
        ),
      )
      .limit(1),
    // SEO: Category counts for cross-links section
    db
      .select({ category: tenders.category, count: sql<number>`count(*)::int` })
      .from(tenders)
      .where(
        and(
          eq(tenders.qualityStatus, "qualified"),
          clientCondition,
        ),
      )
      .groupBy(tenders.category),
    // SEO: Number of still-open tenders, used to word metadata/FAQ honestly
    // when only archived procurements remain.
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(tenders)
      .where(
        and(
          eq(tenders.qualityStatus, "qualified"),
          or(isNull(tenders.deadlineAt), gt(tenders.deadlineAt, now)),
          clientCondition,
        ),
      ),
  ]);

  const totalCount = countResult[0]?.count ?? 0;
  const openCount = openCountResult[0]?.count ?? 0;
  const totalPages = Math.max(1, Math.ceil(totalCount / PAGE_SIZE));

  if (currentPage > totalPages) notFound();

  const tenderList = tenderRows.map((t) => {
    const meta = readPublicTenderMeta(t.metadataJson, {
      title: t.title,
      source: t.source,
    });
    return {
      id: t.id,
      title: t.title ?? `Ausschreibung #${t.id}`,
      category: t.category ?? "Diverse",
      location: meta.location ? meta.location.split(",")[0].trim() : "",
      deadline: t.deadlineAt
        ? new Date(t.deadlineAt).toLocaleDateString("de-DE", { day: "2-digit", month: "short", year: "numeric" })
        : null,
      slug: getCanonicalTenderSlug(t.slug, t.title, {
        client: meta.client,
        location: meta.location,
      }),
    };
  });

  const itemListJsonLd = {
    "@context": "https://schema.org",
    "@type": "ItemList",
    name: `Ausschreibungen von ${matchingClient}`,
    numberOfItems: totalCount,
    itemListElement: tenderList.slice(0, 20).map((t, i) => ({
      "@type": "ListItem",
      position: i + 1,
      url: `${siteUrl}/ausschreibung/${t.id}/${t.slug}`,
      name: t.title,
    })),
  };

  const breadcrumbJsonLd = {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: [
      { "@type": "ListItem", position: 1, name: "Home", item: siteUrl },
      { "@type": "ListItem", position: 2, name: "Ausschreibungen", item: `${siteUrl}/ausschreibungen` },
      { "@type": "ListItem", position: 3, name: matchingClient, item: `${siteUrl}/auftraggeber/${slug}` },
    ],
  };

  // SEO: Enhanced Organization schema for agency rich results and sitelinks
  const sourceUrl = sourceUrlRow[0]?.url;
  const agencyJsonLd: Record<string, unknown> = {
    "@context": "https://schema.org",
    "@type": "Organization",
    name: matchingClient,
    url: `${siteUrl}/auftraggeber/${slug}`,
    description: openCount > 0
      ? `Öffentliche Ausschreibungen und Vergabebekanntmachungen von ${matchingClient}. ${openCount} aktuelle Aufträge auf Tenderhunter.`
      : `Öffentliche Ausschreibungen und Vergabebekanntmachungen von ${matchingClient}. Archiv mit ${totalCount} veröffentlichten Vergaben auf Tenderhunter.`,
  };
  if (sourceUrl) {
    agencyJsonLd.sameAs = sourceUrl;
  }

  // SEO: Build category list for cross-links and FAQ
  const categoryList = categoryCounts
    .filter((c) => c.category && CATEGORY_SLUGS[c.category])
    .sort((a, b) => b.count - a.count);

  const categoryNames = categoryList
    .map((c) => CATEGORY_LABELS[c.category!] ?? c.category)
    .filter(Boolean)
    .slice(0, 5)
    .join(", ");

  // SEO: FAQPage JSON-LD for Auftraggeber pages — targets "{Auftraggeber} Ausschreibungen" long-tail queries
  const faqItems = [
    {
      q: `Welche Ausschreibungen gibt es aktuell von ${matchingClient}?`,
      a: openCount > 0
        ? `Aktuell finden Sie ${openCount} offene Ausschreibungen von ${matchingClient} auf Tenderhunter. Die Angebote werden täglich aktualisiert und umfassen verschiedene Leistungsbereiche${categoryNames ? ` wie ${categoryNames}` : ""}.`
        : `Derzeit gibt es keine offenen Ausschreibungen von ${matchingClient}. ${totalCount} bereits veröffentlichte Vergaben von ${matchingClient} finden Sie im Archiv dieser Seite mit Fristen und Details.`,
    },
    {
      q: `Wie oft werden die Ausschreibungen von ${matchingClient} aktualisiert?`,
      a: `Tenderhunter aktualisiert die Ausschreibungsdatenbank täglich. Neue Vergaben von ${matchingClient} werden innerhalb von 24 Stunden erfasst und Ihnen per Dashboard und optional per E-Mail benachrichtigt.`,
    },
    {
      q: `Welche Leistungen schreibt ${matchingClient} aus?`,
      a: `${matchingClient} schreibt regelmäßig verschiedene Leistungen aus${categoryNames ? `, darunter ${categoryNames}` : ""}. Alle aktuellen Ausschreibungen mit Fristen, Anforderungen und Details finden Sie auf dieser Seite.`,
    },
  ];

  const faqJsonLd = {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: faqItems.map((item) => ({
      "@type": "Question",
      name: item.q,
      acceptedAnswer: { "@type": "Answer", text: item.a },
    })),
  };

  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(itemListJsonLd) }} />
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(breadcrumbJsonLd) }} />
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(agencyJsonLd) }} />
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(faqJsonLd) }} />

      <Box sx={{ minHeight: "100vh", bgcolor: "background.default", py: { xs: 3, md: 5 } }}>
        <Container maxWidth="lg">
          <SiteBreadcrumbs items={[
            { label: "Start", href: "/" },
            { label: "Ausschreibungen", href: "/ausschreibungen" },
            { label: matchingClient },
          ]} />

          {/* Header */}
          <Box sx={{ mb: 4 }}>
            <Typography
              variant="h4"
              component="h1"
              sx={{
                fontWeight: 800,
                mb: 1,
                fontSize: { xs: "1.5rem", md: "2.25rem" },
                letterSpacing: "-0.01em"
              }}>
              Ausschreibungen von {matchingClient}{currentPage > 1 ? `, Seite ${currentPage}` : ""}
            </Typography>
            <Typography
              variant="body1"
              sx={{
                color: "text.secondary",
                mb: 2
              }}>
              {totalCount} öffentliche Ausschreibungen und Vergabebekanntmachungen von {matchingClient}{openCount > 0 ? `, davon ${openCount} aktuell` : " (Archiv)"}
            </Typography>
            <Typography
              variant="body1"
              sx={{
                color: "text.secondary",
                maxWidth: "70ch",
                lineHeight: 1.7
              }}>
              Alle Ausschreibungen und Vergabebekanntmachungen von {matchingClient} — Übersicht mit Fristen, Anforderungen und Details. Laufende Vergaben zuerst, archivierte Vergaben bleiben einsehbar. Täglich aktualisiert.
            </Typography>
          </Box>

          {/* Tender List */}
          {tenderList.length > 0 ? (
            <Stack spacing={2} sx={{ mb: 5 }}>
              {tenderList.map((tender) => (
                <Link
                  key={tender.id}
                  href={`/ausschreibung/${tender.id}/${tender.slug}`}
                  style={{ textDecoration: "none", color: "inherit" }}
                >
                  <Paper
                    elevation={0}
                    sx={{
                      p: { xs: 2, md: 2.5 },
                      border: 1,
                      borderColor: "divider",
                      borderLeft: 4,
                      borderLeftColor: "primary.main",
                      transition: "border-color 0.15s",
                      "&:hover": { borderColor: "primary.main" },
                    }}
                  >
                    <Typography
                      variant="subtitle1"
                      component="h3"
                      sx={{
                        fontWeight: 600,
                        mb: 1,
                        fontSize: { xs: "0.95rem", md: "1.05rem" },
                        "&:hover": { color: "primary.main" }
                      }}>
                      {tender.title}
                    </Typography>
                    <Stack direction="row" spacing={2} useFlexGap sx={{
                      flexWrap: "wrap"
                    }}>
                      <Chip label={tender.category} size="small" color="primary" variant="outlined" sx={{ height: 20 }} />
                      {tender.location && (
                        <Stack direction="row" spacing={0.5} sx={{
                          alignItems: "center"
                        }}>
                          <MapPin size={14} color="#667288" />
                          <Typography variant="caption" sx={{
                            color: "text.secondary"
                          }}>{tender.location}</Typography>
                        </Stack>
                      )}
                      {tender.deadline && (
                        <Stack direction="row" spacing={0.5} sx={{
                          alignItems: "center"
                        }}>
                          <Calendar size={14} color="#667288" />
                          <Typography variant="caption" sx={{
                            color: "text.secondary"
                          }}>Frist: {tender.deadline}</Typography>
                        </Stack>
                      )}
                    </Stack>
                  </Paper>
                </Link>
              ))}
            </Stack>
          ) : (
            <Paper elevation={0} sx={{ p: { xs: 3, md: 4 }, mb: 5, border: 1, borderColor: "divider", textAlign: "center" }}>
              <Typography
                variant="body1"
                sx={{
                  color: "text.secondary",
                  mb: 1
                }}>
                Aktuell gibt es keine offenen Ausschreibungen von {matchingClient}.
              </Typography>
              <Typography variant="body2" sx={{
                color: "text.secondary"
              }}>
                Abonnieren Sie unseren{" "}
                <Link href="/feeds/tender.xml" style={{ color: "inherit", fontWeight: 600 }}>RSS-Feed</Link>
                , um benachrichtigt zu werden.
              </Typography>
            </Paper>
          )}

          {/* Pagination */}
          {totalPages > 1 && (
            <Stack
              direction="row"
              spacing={1}
              component="nav"
              aria-label="Seitennavigation"
              sx={{
                justifyContent: "center",
                alignItems: "center",
                mb: 5
              }}>
              {currentPage > 1 && (
                <Link
                  href={getPaginationHref(`/auftraggeber/${slug}`, currentPage - 1)}
                  style={{ textDecoration: "none", color: "#e9644d", fontWeight: 600, padding: "8px 12px" }}
                >
                  ← Zurück
                </Link>
              )}
              {Array.from({ length: totalPages }, (_, i) => i + 1)
                .filter((p) => p === 1 || p === totalPages || Math.abs(p - currentPage) <= 2)
                .map((p, idx, arr) => {
                  const prev = arr[idx - 1];
                  const showEllipsis = prev !== undefined && p - prev > 1;
                  return (
                    <span key={p}>
                      {showEllipsis && <span style={{ padding: "0 4px", color: "#999" }}>…</span>}
                      {p === currentPage ? (
                        <span style={{ fontWeight: 700, color: "#e9644d", padding: "8px 12px" }}>{p}</span>
                      ) : (
                        <Link
                          href={getPaginationHref(`/auftraggeber/${slug}`, p)}
                          style={{ textDecoration: "none", color: "#667288", fontWeight: 500, padding: "8px 12px" }}
                        >
                          {p}
                        </Link>
                      )}
                    </span>
                  );
                })}
              {currentPage < totalPages && (
                <Link
                  href={getPaginationHref(`/auftraggeber/${slug}`, currentPage + 1)}
                  style={{ textDecoration: "none", color: "#e9644d", fontWeight: 600, padding: "8px 12px" }}
                >
                  Weiter →
                </Link>
              )}
            </Stack>
          )}

          {/* SEO: Visible FAQ section — mirrors FAQPage JSON-LD for user accessibility and snippet eligibility */}
          <Box sx={{ mb: 5, maxWidth: "75ch" }}>
            <Typography
              variant="h5"
              component="h2"
              sx={{
                fontWeight: 700,
                mb: 3
              }}>
              Häufige Fragen zu Ausschreibungen von {matchingClient}
            </Typography>
            {faqItems.map((item, i) => (
              <Box key={i} component="details" sx={{ mb: 2, p: 2, border: 1, borderColor: "divider", borderRadius: 1 }}>
                <Box component="summary" sx={{ fontWeight: 600, cursor: "pointer", fontSize: "1rem", mb: 1 }}>
                  {item.q}
                </Box>
                <Typography variant="body2" sx={{ mt: 1, lineHeight: 1.7, color: "text.secondary" }}>
                  {item.a}
                </Typography>
              </Box>
            ))}
          </Box>

          {/* SEO: Category cross-links for internal link equity */}
          {categoryList.length > 0 && (
            <Box sx={{ mb: 5 }}>
              <Typography
                variant="h6"
                component="h2"
                sx={{
                  fontWeight: 700,
                  mb: 2
                }}>
                Ausschreibungen von {matchingClient} nach Kategorie
              </Typography>
              <Stack direction="row" spacing={1} useFlexGap sx={{
                flexWrap: "wrap"
              }}>
                {categoryList.map((c) => {
                  const catSlug = CATEGORY_SLUGS[c.category!];
                  const catLabel = CATEGORY_LABELS[c.category!] ?? c.category;
                  if (!catSlug) return null;
                  return (
                    <Link key={catSlug} href={`/ausschreibungen/${catSlug}`} style={{ textDecoration: "none" }}>
                      <Chip clickable label={`${catLabel} (${c.count})`} variant="outlined" sx={{ fontWeight: 500 }} />
                    </Link>
                  );
                })}
              </Stack>
            </Box>
          )}

          {/* CTA */}
          <Box sx={{ p: { xs: 3, md: 4 }, textAlign: "center", bgcolor: "primary.light", borderRadius: 2 }}>
            <Typography
              variant="h6"
              component="h2"
              sx={{
                fontWeight: 700,
                mb: 1
              }}>
              Passende Ausschreibungen für Ihr Unternehmen?
            </Typography>
            <Typography
              variant="body2"
              sx={{
                color: "text.secondary",
                mb: 2
              }}>
              Scannen Sie Ihre Website und finden Sie automatisch Ausschreibungen, die zu Ihren Leistungen passen.
            </Typography>
            <Box
              component="a"
              href="/#app"
              sx={{
                display: "inline-flex",
                alignItems: "center",
                gap: 1,
                bgcolor: "primary.main",
                color: "#fff",
                px: 3,
                py: 1.25,
                borderRadius: 2,
                fontWeight: 700,
                textDecoration: "none",
                "&:hover": { opacity: 0.88 },
              }}
            >
              Jetzt Website analysieren
              <ArrowRight size={16} />
            </Box>
          </Box>
        </Container>
      </Box>
      <SiteFooter />
    </>
  );
}
