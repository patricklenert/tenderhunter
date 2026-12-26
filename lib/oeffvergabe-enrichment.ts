/**
 * oeffentlichevergabe.de enrichment for cache_detail without browser title search:
 * matches the tender title against the locally imported BEMZ day exports and reads
 * details from the format=domain API response.
 */
import { detectAccessPage } from "@/lib/access-page-detector";
import {
  deriveBemzNoticeFields,
  fetchBemzNoticeDetail,
  findBemzNoticesByTitle,
  type BemzDerivedFields,
  type BemzNoticeDomain,
} from "@/lib/bemz-notices";
import type { BemzNoticeRow } from "@/lib/schema";
import { normalizePublicDisplayCandidate, pickValidatedPublicProcedure } from "@/lib/public-content-quality";
import {
  isMatchingOeffentlicheVergabeTitle,
  type OeffentlicheVergabeDetails,
} from "@/lib/public-tender-scraper";

export async function enrichFromOeffentlicheVergabe(title: string): Promise<OeffentlicheVergabeDetails | null> {
  if (!title || title.length < 10) return null;
  const accessTitle = detectAccessPage("", { title });
  if (accessTitle.blocked) {
    console.log(`[oeffvergabe] Suche uebersprungen: Titel ist Zugangshinweis (${accessTitle.reason})`);
    return null;
  }

  const candidates = await findBemzNoticesByTitle(title);
  const row = candidates.find((candidate) => isMatchingOeffentlicheVergabeTitle(title, candidate.title));
  if (!row) return null;

  let domain: BemzNoticeDomain | null = row.domainJson && typeof row.domainJson === "object"
    ? row.domainJson as BemzNoticeDomain
    : null;
  if (!domain) {
    try {
      domain = await fetchBemzNoticeDetail(row.noticeIdentifier);
    } catch (error) {
      console.warn(`[oeffvergabe] Detail-Abruf fuer ${row.noticeIdentifier} fehlgeschlagen:`, error);
      return null;
    }
  }

  const derived = deriveBemzNoticeFields(domain);
  if (!isMatchingOeffentlicheVergabeTitle(title, derived.title || row.title)) return null;

  return buildOeffentlicheVergabeDetails(row, derived);
}

/**
 * Reine Abbildung BEMZ-Zeile + Detailfelder -> OeffentlicheVergabeDetails.
 * BEMZ-Rohwerte werden an der Grenze validiert (Artefakte/Mojibake/Navigation),
 * damit kein unnormalisierter Kandidat in den Persistenz-/Anzeige-Pfad gelangt.
 */
export function buildOeffentlicheVergabeDetails(
  row: Pick<BemzNoticeRow, "noticeIdentifier" | "buyerName" | "portalUrl">,
  derived: BemzDerivedFields,
): OeffentlicheVergabeDetails {
  const displayOrNull = (value: string | null | undefined): string | null => normalizePublicDisplayCandidate(value);
  return {
    noticeId: row.noticeIdentifier,
    estimatedValue: derived.value === null
      ? null
      : `${derived.value.toLocaleString("de-DE")} ${derived.currency ?? "EUR"}`,
    procedure: pickValidatedPublicProcedure(derived.procedureType) || derived.procedureType || null,
    duration: derived.duration,
    // Erster Kandidat nach Bereinigung leer -> nächster valider Kandidat (Zeilenfallback).
    buyer: displayOrNull(derived.buyerName) ?? displayOrNull(row.buyerName),
    contact: displayOrNull(derived.contact),
    description: displayOrNull(derived.description),
    evergabeUrl: derived.submissionUrl ?? null,
    evergabeDocumentUrls: derived.documents,
    lotDescription: displayOrNull(derived.lotDescription),
    portalUrl: derived.portalUrl || row.portalUrl || null,
  };
}
