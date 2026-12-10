import assert from "node:assert/strict";
import { GET as feedGet } from "../app/feed.xml/route";
import { GET as tenderFeedGet } from "../app/feeds/tender.xml/route";

/**
 * SEO regression: the public RSS feed URLs must stay at HTTP 200 with a valid
 * RSS document even when PostgreSQL is unreachable (host runs cannot reach the
 * container DB, so this test exercises the fallback path for real).
 *
 * Background: app/feed.xml/route.ts previously issued an unguarded `await db`,
 * which turned any catalog outage into a 5xx on a known public page
 * (GSC group "Server error (5xx)").
 */

function assertValidRssXml(body: string, label: string): void {
  assert.match(body, /^<\?xml version="1\.0" encoding="UTF-8"\?>/, `${label} must be an XML document`);
  assert.match(body, /<rss version="2\.0"/, `${label} must declare RSS 2.0`);
  assert.match(body, /<channel>/, `${label} must contain a channel`);
  assert.match(body, /<\/channel>/, `${label} must close its channel`);
  assert.match(body, /<\/rss>\s*$/, `${label} must close the rss element`);
  assert.ok(!body.includes("<item>"), `${label} fallback must not carry catalog items`);
}

async function main(): Promise<void> {
  const feedResponse = await feedGet();
  assert.equal(feedResponse.status, 200, "/feed.xml must return 200 when the catalog is down");
  assert.match(feedResponse.headers.get("content-type") ?? "", /application\/rss\+xml/, "/feed.xml must stay an RSS document");
  const feedBody = await feedResponse.text();
  assertValidRssXml(feedBody, "/feed.xml");

  const tenderFeedResponse = await tenderFeedGet();
  assert.equal(tenderFeedResponse.status, 200, "/feeds/tender.xml must return 200 when the catalog is down");
  assert.match(tenderFeedResponse.headers.get("content-type") ?? "", /application\/rss\+xml/, "/feeds/tender.xml must stay an RSS document");
  const tenderFeedBody = await tenderFeedResponse.text();
  assertValidRssXml(tenderFeedBody, "/feeds/tender.xml");

  console.log("test-feed-resilience: OK");
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
