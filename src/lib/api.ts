import type { FeedsConfig } from "./config";
import { entryObjectUrl, type FeedEntry } from "./feed-entry";

export const MAX_PAGE_SIZE = 100;
/** `feed_entries.id` is a PostgreSQL integer. */
export const MAX_ENTRY_ID = 2_147_483_647;
const DEFAULT_PAGE_SIZE = 20;
const MAX_OFFSET = 10_000;
const API_HEADERS = {
  "Cache-Control": "public, max-age=60",
  "Access-Control-Allow-Origin": "*",
};

export function feedResult(domain: string, username: string, bot: FeedsConfig["bots"][string]) {
  return {
    username,
    handle: `@${username}@${domain}`,
    profile_url: `https://${domain}/bot/${username}`,
    display_name: bot.display_name,
    summary: bot.summary,
    feed_url: bot.feed_url,
    homepage_url: bot.homepage_url,
    default_hashtags: bot.default_hashtags ?? [],
  };
}

export function postResult(domain: string, entry: FeedEntry) {
  return {
    id: entry.id,
    title: entry.title,
    url: entry.url,
    bot: entry.botUsername,
    fediverse_url: entryObjectUrl(domain, entry.botUsername, entry.id),
    published_at: entry.publishedAt?.toISOString() ?? null,
    hashtags: entry.hashtags,
    likes: entry.likeCount,
    boosts: entry.boostCount,
  };
}

/** A post with its stored feed body: HTML as the feed sent it, unsanitized. */
export function postDetailResult(
  domain: string,
  entry: FeedEntry & { content: string | null; contentUpdatedAt: Date | null },
) {
  return {
    ...postResult(domain, entry),
    content: entry.content,
    content_updated_at: entry.contentUpdatedAt?.toISOString() ?? null,
  };
}

export interface Page {
  limit: number;
  offset: number;
}

/** Reads `limit` and `offset`, or returns an error message for out-of-range values. */
export function parsePage(url: URL): Page | string {
  const limit = parseIntParam(url, "limit", DEFAULT_PAGE_SIZE);
  const offset = parseIntParam(url, "offset", 0);
  if (limit === null || limit < 1 || limit > MAX_PAGE_SIZE) {
    return `limit must be an integer from 1 to ${MAX_PAGE_SIZE}`;
  }
  if (offset === null || offset < 0 || offset > MAX_OFFSET) {
    return `offset must be an integer from 0 to ${MAX_OFFSET}`;
  }
  return { limit, offset };
}

function parseIntParam(url: URL, name: string, fallback: number): number | null {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === "") {
    return fallback;
  }
  return /^\d+$/.test(raw) ? Number(raw) : null;
}

/** Path of the following page, or null when this one was short. */
export function nextPagePath(url: URL, page: Page, count: number): string | null {
  if (count < page.limit || page.offset + page.limit > MAX_OFFSET) {
    return null;
  }
  const params = new URLSearchParams(url.searchParams);
  params.set("limit", String(page.limit));
  params.set("offset", String(page.offset + page.limit));
  return `${url.pathname}?${params}`;
}

export function apiJson(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: API_HEADERS });
}

export function apiError(status: number, message: string): Response {
  return Response.json({ error: message }, { status, headers: { "Access-Control-Allow-Origin": "*" } });
}
