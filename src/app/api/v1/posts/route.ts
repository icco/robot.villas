import { apiError, apiJson, nextPagePath, parsePage, postResult } from "@/lib/api";
import { getEntriesForBots } from "@/lib/db";
import { getGlobals } from "@/lib/globals";

export const dynamic = "force-dynamic";

/** Newest posts across all bots; `tag` filters by hashtag, `q` searches titles and hashtags. */
export async function GET(request: Request) {
  const { config, db, domain } = getGlobals();
  const url = new URL(request.url);
  const page = parsePage(url);
  if (typeof page === "string") {
    return apiError(400, page);
  }
  const tag = url.searchParams.get("tag")?.trim().replace(/^#/, "") || undefined;
  const query = url.searchParams.get("q")?.trim() || undefined;
  if (tag && query) {
    return apiError(400, "Use either tag or q, not both");
  }
  const entries = await getEntriesForBots(db, Object.keys(config.bots), { tag, query }, page.limit, page.offset);
  return apiJson({ posts: entries.map((e) => postResult(domain, e)), next: nextPagePath(url, page, entries.length) });
}
