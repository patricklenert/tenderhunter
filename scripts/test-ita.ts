import assert from "node:assert/strict";
import {
  mapItAusschreibungDetail,
  parseItAusschreibungDetail,
  parseItAusschreibungListing,
} from "../lib/public-tender-scraper";
import { projectPublicDisplayFields, normalizePublicDisplayCandidate } from "../lib/public-content-quality";
import { getPublicSourceDefinition, inferPublicSourceKey, resolvePublicSourceKey } from "../lib/public-source-registry";
import { getTenderSourceDefinition } from "../lib/tender-sources";

const listingHtml = `
<html><body>
<a href="/ausschreibungen?page=2">2</a>
<article>
  <a href="https://www.it-ausschreibung.de/ausschreibung/144039/rahmenvertrag-it-dienstleistungen-fuer-die-schulen">Rahmenvertrag IT-Dienstleistungen für die Schulen</a>
  <p>Kurzbeschreibung A.</p>
</article>
<article>
  <a href="https://www.it-ausschreibung.de/ausschreibung/144044/rack-server-inkl-service">Rack-Server inkl. Service</a>
</article>
<article>
  <a href="https://www.it-ausschreibung.de/ausschreibung/144039/rahmenvertrag-it-dienstleistungen-fuer-die-schulen">Rahmenvertrag IT-Dienstleistungen für die Schulen</a>
</article>
<a href="https://www.it-ausschreibung.de/ausschreibung/144045/ab">ab</a>
</body></html>`;

const rows = parseItAusschreibungListing(listingHtml);
assert.deepEqual(rows.map((row) => row.id), ["144039", "144044"]);
assert.equal(rows[0].url, "https://www.it-ausschreibung.de/ausschreibung/144039/rahmenvertrag-it-dienstleistungen-fuer-die-schulen");
assert.ok(rows[0].title.startsWith("Rahmenvertrag IT-Dienstleistungen"), rows[0].title);

const detailHtml = `
<html><head><title>Ausschreibung für Auftrag: Entwicklung des KI-gestützten Arbeitswerkzeugs WirkCheck | IT-Ausschreibung</title></head>
<body>
<h3>Öffentliche Ausschreibung</h3>
<p>Entwicklung des KI-gestützten Arbeitswerkzeugs WirkCheck</p>
<h3>Gegenstand der Ausschreibung</h3>
<p>Die Leistung umfasst die fachlich-technische Konkretisierung, Entwicklung und Erprobung einer Webanwendung mit dokumentierter Programmierschnittstelle anhand eines Referenzfalls und zweier Erprobungsfälle sowie die erforderliche Dokumentation, technische Übergabe und Vorbereitung der Open-Source-Nachnutzung.</p>
<h3>Art des Auftrags</h3>
<p>Dienstleistung</p>
<h3>Erfüllungsort (Bundesland):</h3>
<p>Sachsen</p>
<h3>Auftraggeber</h3>
<address>04109 Leipzig</address>
<div class="col col-md-4">
  <strong>Eintragsdatum:</strong>
  07.10.2026
  <br>
  <span><strong>Angebotsfrist:</strong>
  26.10.2026</span>
</div>
</body></html>`;

const detail = parseItAusschreibungDetail(detailHtml);
assert.ok(detail, "Detail-Parse fehlgeschlagen");
assert.equal(detail.title, "Entwicklung des KI-gestützten Arbeitswerkzeugs WirkCheck");
assert.ok(detail.description.startsWith("Die Leistung umfasst"), detail.description);
assert.equal(detail.procedure, "Öffentliche Ausschreibung");
assert.equal(detail.contractType, "Dienstleistung");
assert.equal(detail.bundesland, "Sachsen");
assert.equal(detail.location, "Sachsen", "the labeled performance region must not be replaced by the buyer's address");
assert.equal(detail.deadlineText, "26.10.2026");

const detailUrl = "https://www.it-ausschreibung.de/ausschreibung/143782/entwicklung-des-ki-gestuetzten-arbeitswerkzeugs-wirkcheck";
const mapped = mapItAusschreibungDetail("143782", detail, detailUrl);
assert.ok(mapped, "Mapping fehlgeschlagen");
assert.equal(mapped.externalId, "143782");
assert.equal(mapped.source, "it-ausschreibung");
assert.equal(mapped.sourceUrl, detailUrl);
assert.equal(mapped.category, "IT-Dienstleistungen");
assert.equal(mapped.location, "Sachsen");
assert.ok(mapped.deadline, "Fehlende Deadline");
// parseDeadlineDate ohne Uhrzeit → 23:59:59 Europe/Berlin (26.10.2026 ist nach
// der DST-Umstellung CET = UTC+1 → 22:59:59 UTC).
assert.equal(new Date(mapped.deadline!).toISOString(), "2026-10-26T22:59:59.000Z");

// Die sichtbare Beschreibung muss die Pipeline-Validierung überleben
// (roher Fließtext → raw_text → qualifizierbar), trotz Login-gesperrter Details.
const display = projectPublicDisplayFields({
  title: mapped.title,
  client: mapped.client,
  location: mapped.location,
  summary: [mapped.description, mapped.scope],
});
assert.ok(display.description && display.description.length >= 40, JSON.stringify(display.description));
assert.equal(display.location, "Sachsen", "the shared public projection must preserve the sourced Erfüllungsort");

// Registry: Aliase, Host-Regel und SEO-Definition.
assert.equal(resolvePublicSourceKey("it-ausschreibung.de"), "it-ausschreibung");
assert.equal(resolvePublicSourceKey("it-ausschreibung"), "it-ausschreibung");
assert.equal(inferPublicSourceKey(null, detailUrl), "it-ausschreibung");
assert.equal(getPublicSourceDefinition("it-ausschreibung")?.label, "IT-Ausschreibung.de (Aggregator)");
assert.equal(getPublicSourceDefinition("it-ausschreibung")?.supportsContinuation, true);
assert.equal(getTenderSourceDefinition("it-ausschreibung.de")?.key, "it-ausschreibung");

// Neues Markup (beobachtet ab ~Dezember 2026): Titel steht im <h1> innerhalb
// von <header> („Ausschreibung „…"“), die Frist als <dt>/<dd>, und der erste
// <h3> ist der Gegenstandstext. Der Titel darf nicht aus dem Gegenstandsabsatz
// stammen — Titel == Beschreibung lässt die öffentliche Projektion die
// Beschreibung als Titel-Duplikat verwerfen, raw_text bleibt leer und die
// Tenders stranden in manual_review.
const detailHtmlNew = `
<html><body>
<header>
  <div class="col col-md-8"><h1 class="my-3"><a href="/ausschreibung/145548/switches-und-accesspoints-an-schulen">Ausschreibung &quot;Switches und Accesspoints an Schulen&quot;</a></h1></div>
  <dl>
    <div class=""><dt><i class="fa fa-clock-o"></i> Angebotsfrist</dt><dd>15.12.2026</dd></div>
  </dl>
</header>
<main>
  <h3>Gegenstand der Ausschreibung</h3>
  <p>Gegenstand der Vergabe ist die Lieferung von Accesspoints ca. 182 STk.und Switche mit Zubehör ca. 150 Stück.</p>
  <h3>Erfüllungsort (Bundesland):</h3>
  <p>Baden-Württemberg</p>
  <h3>Ausführliche Beschreibung des Auftrags</h3>
  <a href="/registrierung-produkt-auswahl">Freischalten</a>
</main>
</body></html>`;

const detailNew = parseItAusschreibungDetail(detailHtmlNew);
assert.ok(detailNew, "Detail-Parse (neues Markup) fehlgeschlagen");
assert.equal(detailNew.title, "Switches und Accesspoints an Schulen");
assert.notEqual(detailNew.title, detailNew.description);
assert.ok(detailNew.description.startsWith("Gegenstand der Vergabe"), detailNew.description);
assert.equal(detailNew.deadlineText, "15.12.2026");
assert.equal(detailNew.location, "Baden-Württemberg");

const mappedNew = mapItAusschreibungDetail("145548", detailNew, "https://www.it-ausschreibung.de/ausschreibung/145548/switches-und-accesspoints-an-schulen");
assert.ok(mappedNew, "Mapping (neues Markup) fehlgeschlagen");
assert.equal(new Date(mappedNew.deadline!).toISOString(), "2026-12-15T22:59:59.000Z");
// Die sichtbare Beschreibung muss trotz Titel-Dedup die Projektion überleben.
const displayNew = projectPublicDisplayFields({
  title: mappedNew.title,
  client: mappedNew.client,
  location: mappedNew.location,
  summary: [mappedNew.description, mappedNew.scope],
});
assert.ok(displayNew.description && displayNew.description.length >= 40, JSON.stringify(displayNew.description));
assert.notEqual(displayNew.description, displayNew.title);

// Redesign-Variante (rotiert seit ~Dezember 2026 gegen die klassische Seite):
// Titel im <span class="wide-only"> innerhalb des <header>, Frist als
// <time datetime>, Beschreibung als <p class="brief-lead">, Erfüllungsort als
// <small>-Label mit Textknoten.
const detailHtmlRedesign = `
<html><head><meta name="description" content="Gegenstand der Vergabe ist die Lieferung von Accesspoints ca. 182 STk.und Switche mit Zubehör ca. 150 Stück."></head>
<body>
<header>
  <div class="col col-md-8"><h1 class="my-3"><span class="phone-only">Ausschreibung</span><span class="wide-only"><a href="/ausschreibung/145548/switches-und-accesspoints-an-schulen">Ausschreibung &quot;Switches und Accesspoints an Schulen&quot;</a></span></h1></div>
</header>
<main>
  <div class="tender-detail"><section class="card details-page">
    <div class="card-body"><div class="brief-grid">
      <p class="brief-lead">Gegenstand der Vergabe ist die Lieferung von Accesspoints ca. 182 STk.und Switche mit Zubehör ca. 150 Stück.</p>
      <h3>Ausführliche Beschreibung des Auftrags</h3>
      <a href="/registrierung-produkt-auswahl">Freischalten</a>
      <div class="col brief-side"><div class="brief-facts"><strong>Angebotsfrist</strong>
        <div class="brief-date"><time datetime="2026-12-15T10:00:00+01:00"><b>Dezember</b>15</time><div><strong>15.12.2026</strong></div></div>
        <small>Erfüllungsort</small>Baden-Württemberg
        <small>Veröffentlicht am</small>07.12.2026
      </div>
      <h3>Auftraggeber</h3><address>73230 Kirchheim unter Teck</address>
    </div></div>
  </section></div>
</main>
</body></html>`;

const detailRedesign = parseItAusschreibungDetail(detailHtmlRedesign);
assert.ok(detailRedesign, "Detail-Parse (Redesign) fehlgeschlagen");
assert.equal(detailRedesign.title, "Switches und Accesspoints an Schulen");
assert.notEqual(detailRedesign.title, detailRedesign.description);
assert.ok(detailRedesign.description.startsWith("Gegenstand der Vergabe"), detailRedesign.description);
assert.equal(detailRedesign.deadlineText, "2026-12-15T10:00:00+01:00");
assert.equal(detailRedesign.location, "Baden-Württemberg");

const mappedRedesign = mapItAusschreibungDetail("145548", detailRedesign, "https://www.it-ausschreibung.de/ausschreibung/145548/switches-und-accesspoints-an-schulen");
assert.ok(mappedRedesign, "Mapping (Redesign) fehlgeschlagen");
assert.equal(new Date(mappedRedesign.deadline!).toISOString(), "2026-12-15T09:00:00.000Z");
const displayRedesign = projectPublicDisplayFields({
  title: mappedRedesign.title,
  client: mappedRedesign.client,
  location: mappedRedesign.location,
  summary: [mappedRedesign.description, mappedRedesign.scope],
});
assert.ok(displayRedesign.description && displayRedesign.description.length >= 40, JSON.stringify(displayRedesign.description));

// Der mangled-Guard darf Genitivformen nicht als Verkettungs-Artefakt werten:
// "… des Auftraggebers." ist reguläre Portalprosa. Vor dem Fix matchte das
// i-Flag von [A-ZÄÖÜ] auch Kleinbuchstaben und rejectete solche Beschreibungen
// (leerer raw_text → manual_review).
// Auch 1-2 Feld-Keyword-Erwähnungen sind normale Prosa; erst ≥3 deuten auf
// einen gepasten Feldblock.
assert.ok(normalizePublicDisplayCandidate("Gegenstand der Vergabe ist die Lieferung von 825 Ubiquity Netzwerkkomponenten für die Schulen des Auftraggebers."));
assert.ok(normalizePublicDisplayCandidate("Gegenstand der Vergabe ist die Lieferung von Accesspoints ca. 182 STk.und Switche mit Zubehör ca. 150 Stück."));
assert.ok(normalizePublicDisplayCandidate("Es werden Unterstützungsleistungen für den Auftraggeber bei der Entwicklung und Etablierung von Cybersicherheitsstandards in drei Fachlosen ausgeschrieben. Die Leistungsbeschreibung umfasst strategische Standardisierungs- und Normungsaktivitäten."));
// Echte Verkettungs-Artefakte bleiben verboten (Keyword direkt an Großbuchstaben).
assert.equal(normalizePublicDisplayCandidate("KontaktAuftraggeberVerfahren"), null);

console.log("test-ita: alle Pruefungen bestanden");
