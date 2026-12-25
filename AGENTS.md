## Runtime access (docker)

- Postgres is NOT published to the host. Query it with `docker exec tenderhunter-postgres psql -U tenderhunter -d tenderhunter`. Host-side tsx scripts cannot reach the DB; run DB-touching scripts inside a container instead: `docker exec -w /app tenderhunter-worker node_modules/.bin/tsx scripts/<script>.ts` (the worker and app containers carry `/app` with DATABASE_URL set).
- Containers run the code baked into the image at build time (worker: `node --import tsx scripts/worker.ts`). Code changes take effect only after `docker compose build` + `docker compose up -d app worker`. Backfill/maintenance scripts that enqueue pipeline work must run only AFTER the container has the matching code.
- Pure-logic tests run on the host: `npx tsx --tsconfig tsconfig.json scripts/test-*.ts` (`tsx -e` produces no output — write a file instead).

## Public scraper queue semantics (worker)

- Browser: obscura bleibt; Steel (steel.dev/steel-browser) wurde am 2026-12-16 evaluiert und bewusst NICHT eingeführt — kein Durchsatzgewinn auf gleicher Hardware (ebenfalls ein Chromium), Public Beta, kein Auth-Token, schwereres Image; `cache_detail` hat den LLM-Pfad deaktiviert, nutzt den Browser aber weiterhin für die Titelsuche in `enrichFromOeffentlicheVergabe` (`searchOeffentlicheVergabeByTitle`, `lib/public-tender-scraper.ts`). `obscura` `mem_limit: 2g` NICHT anheben (Nutzer-Vorgabe); `MAX_ACTIVE_BROWSER_CONTEXTS = 2` pro Prozess ist darauf abgestimmt (`lib/firecrawl.ts`).

- `tenders.client_name`/`city` COLUMNS are intentionally empty product-wide; display reads `metadata_json` (`client`, `location`). Don't chase them.
- evergabe-online is ACTIVE and healthy: 3-page rotating sweep, `listed 30/run` with 0 new is normal on quiet days. Disabled sources: evergabe, nrw-stadt-koeln, dtvp, niedersachsen, gesamte net-Familie (`lib/public-source-registry.ts`).
- net-* (10 NetServer-Portale, 2026-12-23 deaktiviert, commit 020b907): GetPublication- und DataProvider-Detail-Endpunkte rendern anonym nur die Portalschale — seit Aktivierung (2026-11) 0 qualifizierte Ausschreibungen, ~200 Contentless-Junk-Zeilen/Woche. net-berlin lud stattdessen die "Firmenhilfe"-Bedienungsanleitung als einziges Dokument und qualifizierte sie als Tender-Rohtext (108 Zeilen, via SQL demoted + aus dem Index entfernt). Validator-Lücke geschlossen: `isPortalHelpManualDump` (Firmenhilfe + Inhaltsverzeichnis) in `lib/public-content-quality.ts`.
- Quality-Gate-Semantik (assessTenderQuality, 2026-12-23): die Signals-Branch wertet `extractedSignals >= 2` (Frist + Ort) als Ausnahme — redaktionelle Kurzbeschreibungen ohne formale Vergabe-Schlagworte (it-ausschreibung, bemz) sind echte Tenders, wenn die Strukturierung Hard Facts liefert. Regression war: ~96 % Rejects bei it-ausschreibung seit KW 2026-12-07 (Portal sperrt die Langbeschreibung hinter Login; Rohtext kollabierte ~800 → ~233 Zeichen). Wiedereinreihung falsch Abgelehnter: `scripts/backfill-hardfacts-rejected.ts` (genauer Reject-Grund + Frist/Ort in der Struktur + nicht abgelaufen; 1132 Stück am 2026-12-23 neu eingereiht). `scripts/backfill-quality.ts` ist veraltetes Legacy (duplizierte Gate-Logik), nicht verwenden.
- `listedCount` must count the rows a portal actually listed — not just the unseen/new ones. `isUnexpectedEmptyPublicSourceResult` treats `listedCount=0` + exhausted + nothing attempted as portal breakage and fails the source into a 6 h backoff loop; sachsen-anhalt (stable snapshot, all rows already processed) and bund-rss (feed without new items) were misclassified this way until 2026-12-20. Correct signal for "nothing new, everything known": status success, no continuation — pickup then rides the full-run interval (48 h).
- After a deploy, scrape jobs locked by the dead worker block continuations until the reaper frees them (15 min stale threshold, 30 s interval — `lib/queue.ts`). Wait ~15 min before judging scrape health.
- TED is API-only since 2026-12-12 (commit 9988b24): the detail SPA renders portal chrome only since 2026-08-23 (content area stays empty; the old browser detail path inserted 0 tenders for 3.5 months while burning ~2000 attempts/day). `scrapeTed` extracts from the TED search API v3 (`https://api.ted.europa.eu/v3/notices/search`). Field semantics verified against the eForms XML: `deadline` is the QUESTIONS deadline (do not use), the binding submission deadline is `deadline-receipt-request` (fallback `deadline-receipt-tender-date-lot`, date-only `YYYY-MM-DD+01:00` needs the offset stripped); `notice-title` is strictly `Deutschland – <CPV-Label> – <Titel>` (strip the first two segments); notices without a German title are dropped. DE window ≈ 6700 notices/14 d; each upsert costs 1–2 s, so a backlog sweep runs ~5–10 min per 300-notice run. The sort MUST be the expert-query clause `SORT BY publication-date DESC` (`tedApiListingQuery`): the API silently ignores a body-level `sortOrder` (verified live 2026-12-20) and then returns the window oldest-first, so page 1 holds the oldest notices and fresh ones wait for a full ascending walk.
- The relevance decider is deliberately disabled (`apiKey = ""` in `lib/tender-relevance.ts`): instant `fallback-heuristic`, no network cost. `p=n/a` in logs is expected.
- TED fetches skip page-based resource discovery since 2026-12-13 (commit b812e7c): `discoverTenderResources` returns only the metadata `pdf_urls` candidate for `sourceKey='ted'` — the dead SPA harvest had created ~96 junk `tender_resources` rows per notice (~598k rows total, junk language/login links surfaced on the public detail page; cleaned up 2026-12-13). A TED fetch job should report `resources_discovered: 1`. Same junk-harvest pattern exists for page-based sources (hamburg-de, it-ausschreibung nav links) but their listings DO carry real documents — leave them alone.
- evergabe-de fetches skip page-based resource discovery since 2026-12-18: the `Dashboard_off?BL=#T_ID=` URLs are the same client-side shell the `bayern-api` guard covers — page-based discovery harvested only login/register links and CLDR i18n JSON (2,592 junk rows, 0 real documents across 585 tenders) while each rendered attempt averaged ~185 s (max 388 s) of browser slot time and starved the shared worker pool for hours (queue latency peaked ~4 h in the 03:00–07:00 window). A fixed evergabe-de fetch job should finish in <1 s with `resources_discovered: 0`; documents, when they exist, arrive via oeffentlichevergabe.de enrichment into metadata `pdf_urls`. Junk rows cleaned up 2026-12-18.
- Display-Backfill nach Validator-Änderungen: `docker exec -w /app tenderhunter-worker node_modules/.bin/tsx scripts/backfill-public-display-fields.ts --dry-run` (Container muss den neuen Code tragen, md5 gegen HEAD prüfen), dann real mit `--sync-meili`. `--sync-meili` schlägt mit "Meilisearch-Sync läuft bereits" fehl, wenn der Worker gerade selbst synchronisiert — zu dem Zeitpunkt sind die DB-Reparaturen schon durch und der laufende Sync übernimmt sie; falls nötig später `scripts/sync-meili.ts` erneut laufen lassen. Die Suchroute (`projectTenderSearchHit`) projiziert Treffer live aus der DB, sind die gespeicherten Felder sauber, ist die Listenansicht sofort sauber — der Raw-Index nacheilt nur fürs Volltext-Matching.
- Location-Label-Glue (seit 2026-12-23): evergabe-nrw & Co. kleben den Folge-Label-Wortlaut direkt an den Ortswert (`Ort: Wuppertal Fristen`, `Ort: Essen Sonstiges:`) — `pickValidatedPublicLocation` (`lib/public-content-quality.ts`) streift jetzt nachgestellte Label-Wörter (`LOCATION_TRAILING_LABEL_TAIL`); bleibt danach nur eine PLZ, war es ein Portal-Adressblock (`07999 Postanschrift`) und wird verworfen statt als falscher Ort angezeigt. Alle drei Oberflächen + Index-Write + Display-Backfill ziehen über diesen einen Validator an; Regressionen in `scripts/test-public-description.ts`.
- Meili-Sync (seit 2026-12-16): inkrementell über `tenders.catalog_dirty` (`lib/catalog.ts`, `lib/meilisearch.ts`) — `markCatalogDirty(ids)` flaggt die geänderten Tender, der Sync replayt nur diese in 500er-Batches (Upsert wenn qualifiziert und nicht abgelaufen, sonst Löschen aus dem Index; Dirty-Flags erst nach erfolgreichen Meili-Tasks zurücksetzen). `markCatalogDirty()` ohne ids (Backfill-Scripts) und Löschungen wie `cleanupExpiredTenders` setzen `catalog_state.full_sync_required` und erzwingen einen Voll-Walk. Voll-Walk (Stale-Reconcile, 50er-Batches, setzt `last_full_sync_at`, räumt nur die beim Start vorhandenen Dirty-Flags — währenddessen neu markierte bleiben für den Folge-Sync dirty) läuft bei `full_sync_required`, fehlendem `last_full_sync_at`, >24 h Abstand oder leerem Index. KEIN 4-fach-Repeat mehr: ein 10-min-Voll-Walk ließ die Revision fast immer ansteigen, jeder Repeat war ein weiterer Full-Walk → 20–45-min-Syncs, 7 Watchdog-Timeouts in 2 Tagen, jeder Timeout beendete per `process.exit()` den ganzen Worker (kollaterale Stale-Locks, 15-min-Reaper-Pause). `finishCatalogSync` schreibt die acquire-Revision: Revision > syncedRevision nach dem Walk → Post-Done-Prüfung reiht nach. Idle-Syncs skippen revision-basiert (`numberOfEmbeddedDocuments`-Anforderung gilt nur bei `MEILI_EMBEDDINGS_ENABLED=true`; Embeddings sind aus → embedded=0). Ein Voll-Walk ~10 min ist normal; Dauer >30 min oder "wiederhole"-Logs sind ein Bug-Regressionssignal.
- BEMZ / oeffentlichevergabe.de (seit 2026-12-16): täglicher Job `bemz_import` importiert die schlüssellosen Tagesexporte (`/api/notice-exports?pubDay=YYYY-MM-DD&format=csv.zip`, nur `formType=competition`) nach `bemz_notices`, reichert Details per `format=domain` an (400/Run, 300 ms Abstand) und übernimmt angereicherte, nicht abgelaufene Bekanntmachungen als Tender (`source_key='bemz'`, URL = öffentliche Bekanntmachungsseite) nur dann, wenn kein bestehender Tender über den Cross-Source-Matcher passt (`bemz_notices.promoted_at`/`promoted_tender_id`). `cache_detail`-Anreicherung nutzt den lokalen `bemz_notices`-Titelabgleich + `format=domain` (`lib/oeffvergabe-enrichment.ts`), keine Browser-Titelsuche mehr.
- Cross-Source-Dedupe (`dedupe_tenders`, stündlich, 30 Tage): gleicher normalisierter Titel (≥20 Zeichen), ±14 Tage `created_at` plus starker Zweitschlüssel; zwei nicht-leere, sich widersprechende Verfahrens-Identitäten (`verfahren:`/`referenz:`/`ted:`) schließen einen Match aus, gemischte Komponenten werden nach Identitätsclustern aufgespalten (identitätslose Kopien bleiben in Konfliktfällen separat).
- LLM-A/B (2026-12-16, offline, `scripts/llm-ab-experiment.ts`, Details `docs/llm-ab-experiment.md`): günstiges Usage-Modell `inclusionai/ling-3.1-flash` (reasoning aus) extrahiert bei schwachen Tendern Frist zu 75 % und Auftraggeber zu 42 % aus `raw_text`, Wert nur 3,2 %; Kosten 0,024 €/200 Tender. LLM-Pfade bleiben produktiv deaktiviert (Key nicht in Compose gebunden); bei Freigabe nur deadline+buyer über `lib/llm-spend.ts`-Budget.
- `jobs(job_key, id)`-Partialindex (`idx_jobs_job_key_id`): `enqueueJob` suchte den letzten Job per `job_key` ohne Statusfilter und scannte sonst ~300k Jobs (~2,5 s pro Enqueue).
- Version-Treadmill bei blocked Tender (seit 2026-12-25, commit 902f365): `rejectBlockedTender` setzt `raw_text=NULL`; ohne Fix meldete die `upsertTender`-Change-Detection bei jedem Rediscovery der unveränderten Listing-Beschreibung `changed=true` → Version-Bump + komplette Pipeline, die sofort wieder blockiert (bayern-api cookies_required / TED participation_required; Versionen 29–102 seit Juli, ~30–45 sinnlose Jobs/Tag). Fix: (1) blocked + leerer gespeicherter Listing-Text zählt in `rawTextUnchanged` nicht als Änderung, (2) `recoverTenderProcessing` früh-returnt bei `readinessStatus='blocked'` — verhindert auch den Gegen-Flip blocked→manual_review via `markTenderWithoutUsableContent`. Repair-Scripte (`repair-blocked-contentless`, `repair-paywall-rejections`) setzen Readiness vor dem Aufruf zurück und bleiben bedient. Regression: `scripts/test-blocked-upsert-idempotent.ts` (container-only, DB-gebunden: `docker exec -w /app tenderhunter-worker node_modules/.bin/tsx scripts/test-blocked-upsert-idempotent.ts`, Standard-Tender #3909, override via `BLOCKED_TEST_ID`).
- Junk-Ressourcen-Harvest (z. B. Firmenhilfe.pdf/Bietercockpit-Manuale als "Dokumente" page-basierter Portale) wird nicht am Scraper bekämpft, sondern am gemeinsamen Validator (`lib/public-content-quality.ts`): Manual-Dumps werden vor Anzeige/Strukturierung/Index verworfen und fallen auf den nächsten validen Kandidaten zurück. Neu entdeckte Boilerplate-Klassen gehören in `isPublicDocumentArtifact`/Marker-Listen + Regressionstest in `scripts/test-public-description.ts`.
- RIB Tender (meinauftrag.rib.de, Detailquellen von berlin-html + e-vergabe-sh) labelt den Bekanntmachungsblock auf Englisch (Contracting Authority / Tender Procedures), Werte bleiben deutsch. Ohne CPV-Codes im Text scheiterte das deterministische Grounding → Tender stranden ohne raw_text als contentless Candidates (2026-12-14 bis Fix: 1/43 mit raw). `extractPublicPortalFacts` hat capture-basierte englische Labels (flattened useBodyText-Text hat keine Zeilen), der berlin-html-Merge behält via `isGenericPublicDetailTitle` den Listing-Kartentitel bei Chrome-Titeln. Regression: `scripts/test-rib-detail-extraction.ts` (läuft rein host-seitig).
- Readiness-Semantik: `blocked` (Dokumentanalyse allFailed + Zugriffsfehler) macht Tender nie scorable, auch wenn raw_text + Struktur vollständig sind; der Recovery-Scan (`recoverIncompleteTenderPipelines`) überspringt qualified+blocked dauerhaft. Wenn Junk-Dokumente (navigation_page) die Ursache sind, repariert `scripts/repair-blocked-contentless.ts --apply` (löscht nur failed navigation_page-Docs, setzt Readiness neu, reiht Pipeline ein). Teilnahme-Wälle (participation_required) bleiben bewusst blocked.

## Bid guidance & small-vendor semantics

- Decision-maker psychology (Interview Maxim Abrams, 2026-12-14) is a product rule: concepts prove understanding of the requirement, not the bidder's suitability; mirror the buyer's wording; prescribe exactly one path (no questions to the buyer, no option lists in the concept); turn open points into self-set assumptions; plan and price the consulting role; software/AI project business is quality-driven, while hardware/licence/infrastructure/managed services are price-driven.
- `lib/small-vendor.ts`: high `priceWeightPct` is a risk, not an advantage; `qualityWeightHint` (sum of non-price award criteria) is positive; `isProjectBusiness` vs `isPriceDrivenCommodity`; pure price fights cap fit at 65, commodity procurement at 45. Never reintroduce "gute Chance für ein preislich attraktives Angebot" wording.
- `lib/small-vendor-deep-dive.ts` prompt/result carries `kundenproblem`, `loesungsvorschlag`, `beratungsleistung`, `angebotsregeln`, `preisgeschaeft`. LLM keys remain disabled in code/env, so those fields fill only once an LLM is re-enabled; deterministic guidance lives in `lib/bid-strategy.ts` (Bid Pack UI + Markdown export).
- Content: `lib/articles.ts` slug `angebotskonzept-schreiben`, `lib/templates.ts` slug `angebotskonzept-vorlage`.

## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships.

When the user types `/graphify`, invoke the `skill` tool with `skill: "graphify"` before doing anything else.

Rules:
- For codebase questions, first run `graphify query "<question>"` when graphify-out/graph.json exists. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- Dirty graphify-out/ files are expected after hooks or incremental updates; dirty graph files are not a reason to skip graphify. Only skip graphify if the task is about stale or incorrect graph output, or the user explicitly says not to use it.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost).

<!-- trail:start -->
## Trail — repo context graph

This repo is indexed in `.trail/cache/`: small linked markdown nodes that explain each
system and carry exact file:line spans, kept in sync with the code through git.

For ANY task here — understanding how something works, finding where code lives,
or scoping a change — get context from the graph before grepping or opening
source files. Re-ask freely (it's cheap) and reuse literal identifiers you
already have (symbol, error string, file name) as the query. New to this repo?
Run `trail map` first — a token-budgeted orientation (dir clusters, hubs,
hotspots), no LLM, no key.

- Run `trail ask "<your question>" --source` → ranked nodes with the relevant
  code spans inlined (each hit's ≤8-line crux by default; `--full` for whole
  definitions when the crux isn't enough). Match the tool to the task shape:
  for understanding or editing, the top node IS the answer — cite its
  `covers:` file:line spans and edit straight from `--source`. For
  exhaustive tasks ("every occurrence / every caller of this pattern"), ranked
  results are top-N, not complete — run `trail grep "<literal>"` instead
  (exhaustive over indexed files, grouped by enclosing symbol), falling back
  to raw `grep -rn` only for unindexed files.
- `trail skeleton <file>` → every definition's signature + span, ~10× cheaper
  than reading the file; use it to skim an API surface.
- `trail callers <symbol>` gives precomputed, exact edges — who calls this.
  Add `--direction out` for what it calls, or `--depth N` to walk
  transitively for the full blast radius. For structural questions, skip
  ranking and use this directly.
- Or browse: `.trail/cache/INDEX.md` lists every node; follow the links.
- Monorepos and folders of multiple repos rank fairly across sub-projects —
  hits carry `[scope/]` labels naming which one they're from. Narrow with
  `trail ask "<task>" --in <scope>/` once you know where you're working.

If a returned span is truncated ("+N more lines"), open the file at that exact
range before finalizing. Only open source files when a node genuinely lacks a
needed detail, and then at the exact file:line the node points to — never
re-read whole files.

After big code changes, refresh the graph with `trail build` (deterministic,
no API key, $0).
<!-- trail:end -->
