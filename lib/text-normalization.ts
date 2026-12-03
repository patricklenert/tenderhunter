import { decodeHTML } from "entities";

const CHARSET_PATTERN = /charset\s*=\s*["']?([a-z0-9_-]+)/i;
const REPLACEMENT_CHARACTER = "\uFFFD";

const normalizeCharset = (value: string): string => {
  const charset = value.toLowerCase().trim();
  if (charset === "latin1" || charset === "iso8859-1") return "iso-8859-1";
  if (charset === "latin9" || charset === "iso8859-15") return "iso-8859-15";
  if (charset === "utf8") return "utf-8";
  if (charset === "cp1252") return "windows-1252";
  return charset;
};

const replacementCount = (value: string): number => value.split(REPLACEMENT_CHARACTER).length - 1;

const MOJIBAKE_SEQUENCE = /(?:Ã|Â)(?:[\u0080-\u00ff€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ])|â(?:[\u0080-\u00bf]|€[™šœžŸ“”‘’•–—˜])/gu;

const mojibakeCount = (value: string): number => value.match(MOJIBAKE_SEQUENCE)?.length ?? 0;

/** Detect a page encoding from its header or a meta/XML declaration. */
export function detectTextEncoding(raw: Uint8Array, contentType?: string | null): string {
  const declared = typeof contentType === "string" ? contentType.match(CHARSET_PATTERN)?.[1] : null;
  if (declared) return normalizeCharset(declared);

  // Some older portals put the declaration after a long script block in <head>.
  const head = new TextDecoder("iso-8859-1").decode(raw.subarray(0, 8192));
  const metaCharset = head.match(CHARSET_PATTERN)?.[1];
  return metaCharset ? normalizeCharset(metaCharset) : "utf-8";
}

/** Decode HTML/XML bytes conservatively, recovering legacy single-byte pages. */
export function decodeTextBuffer(raw: Uint8Array, contentType?: string | null): string {
  const preferredEncoding = detectTextEncoding(raw, contentType);
  let preferred: string;
  try {
    preferred = new TextDecoder(preferredEncoding).decode(raw);
  } catch {
    preferred = new TextDecoder("utf-8").decode(raw);
  }

  const alternatives = Array.from(new Set([preferredEncoding, "windows-1252", "iso-8859-1", "utf-8"]));
  return alternatives.reduce((best, encoding) => {
    try {
      const candidate = new TextDecoder(encoding).decode(raw);
      const candidateReplacements = replacementCount(candidate);
      const bestReplacements = replacementCount(best);
      if (candidateReplacements < bestReplacements) return candidate;
      if (candidateReplacements > bestReplacements) return best;
      return mojibakeCount(candidate) < mojibakeCount(best) ? candidate : best;
    } catch {
      return best;
    }
  }, preferred);
}

const KNOWN_GERMAN_REPAIRS: Array<[string, string]> = [
  ["�bersicht", "Übersicht"],
  ["Erkl�rung", "Erklärung"],
  ["Adresse im neuen Fenster �ffnen", "Adresse im neuen Fenster öffnen"],
  ["Bed�rfnisse", "Bedürfnisse"],
  ["Baugrundst�ck", "Baugrundstück"],
  ["pers�nlichen", "persönlichen"],
  ["st�dtischen", "städtischen"],
  ["F�rderschulen", "Förderschulen"],
  ["Tr�gerschaft", "Trägerschaft"],
  ["Fortf�hrung", "Fortführung"],
  ["Ma�nahme", "Maßnahme"],
];

/**
 * UTF-8 bytes that were mis-decoded as cp1252 produce exactly these Unicode
 * characters in the 0x80–0x9F range; map them back to their original byte
 * values before re-decoding the affected sequence as UTF-8.
 */
const CP1252_BYTES: Record<string, number> = {
  "€": 0x80, "‚": 0x82, "ƒ": 0x83, "„": 0x84, "…": 0x85, "†": 0x86,
  "‡": 0x87, "ˆ": 0x88, "‰": 0x89, "Š": 0x8a, "‹": 0x8b, "Œ": 0x8c,
  "Ž": 0x8e, "‘": 0x91, "’": 0x92, "“": 0x93, "”": 0x94, "•": 0x95,
  "–": 0x96, "—": 0x97, "˜": 0x98, "™": 0x99, "š": 0x9a, "›": 0x9b,
  "œ": 0x9c, "ž": 0x9e, "Ÿ": 0x9f,
};

/**
 * Repair mis-decoded UTF-8 sequences ("Ã–ffentliche" → "Öffentliche") in
 * place. Only matched mojibake regions are rewritten, so surrounding text
 * with valid umlauts is never touched, and the repair is refused when the
 * sequence is not actually a reversible cp1252/UTF-8 mismatch (e.g. a
 * legitimate "€" or a genuine "ã").
 */
const repairMojibakeRegions = (value: string): string | null => {
  const matches = Array.from(value.matchAll(new RegExp(MOJIBAKE_SEQUENCE.source, "gu")));
  if (matches.length === 0) return null;

  let repaired = "";
  let cursor = 0;
  let repairedSequences = 0;
  for (const match of matches) {
    const start = match.index ?? 0;
    repaired += value.slice(cursor, start);
    const bytes: number[] = [];
    let mappable = true;
    for (const character of match[0]) {
      const byte = CP1252_BYTES[character] ?? (character.length === 1 && character.charCodeAt(0) <= 0xff
        ? character.charCodeAt(0)
        : NaN);
      if (Number.isNaN(byte)) {
        mappable = false;
        break;
      }
      bytes.push(byte);
    }
    if (!mappable) return null;
    const decoded = new TextDecoder("utf-8").decode(new Uint8Array(bytes));
    if (decoded.includes(REPLACEMENT_CHARACTER)) return null;
    repaired += decoded;
    repairedSequences += 1;
    cursor = start + match[0].length;
  }
  repaired += value.slice(cursor);

  return repairedSequences < matches.length ? null : repaired;
};

/** Repair known replacement-character sequences from legacy portal encodings. */
export function repairKnownGermanEncoding(value: string): string {
  const genericallyRepaired = repairMojibakeRegions(value);
  const base = genericallyRepaired ?? value;
  return KNOWN_GERMAN_REPAIRS.reduce((text, [broken, repaired]) => text.replaceAll(broken, repaired), base);
}

const SENSITIVE_FIELD = /^(?:authorization|cookie|set-cookie|proxy-authorization|headers?|request[-_]?headers|response[-_]?headers|raw[-_]?headers|x-api-key|api-key)$/i;

/**
 * Recursively repair known encoding artifacts inside a structured blob and
 * strip sensitive request/response keys. Shared by the detail API (modal) and
 * the SSR detail page so both surfaces see identical, repaired values.
 */
export function sanitizeStructuredValue(value: unknown): unknown {
  if (typeof value === "string") return repairKnownGermanEncoding(value);
  if (Array.isArray(value)) return value.map(sanitizeStructuredValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key]) => !SENSITIVE_FIELD.test(key))
      .map(([key, nested]) => [key, sanitizeStructuredValue(nested)]),
  );
}

/** Decode HTML entities without treating literal angle brackets as markup. */
export function decodeHtmlEntities(text: string): string {
  let decoded = text;

  for (let pass = 0; pass < 3; pass += 1) {
    const next = decodeHTML(decoded);
    if (next === decoded) return decoded;
    decoded = next;
  }

  return decoded;
}
