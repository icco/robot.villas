import { apiError, apiJson, nextPagePath, parsePage, postResult } from "@/lib/api";
import { getAllEntries, getEntriesByTag, searchEntries } from "@/lib/db";
import { getGlobals } from "@/lib/globals";

export const dynamic = "force-dynamic";

/** Newest posts across all bots; `tag` filters by hashtag, `q` searches titles and hashtags. */
export async function GET(request: Request) {
  const { db, domain } = getGlobals();
  const url = new URL(request.url);
  const page = parsePage(url);
  if (typeof page === "string") {
    return apiError(400, page);
  }
  const tag = url.searchParams.get("tag")?.trim().replace(/^#/, "");
  const q = url.searchParams.get("q")?.trim();
  if (tag && q) {
    return apiError(400, "Use either tag or q, not both");
  }
  if (q) {
    if (page.offset > 0) {
      return apiError(400, "offset is not supported with q");
    }
    const entries = await searchEntries(db, q, page.limit);
    return apiJson({ posts: entries.map((e) => postResult(domain, e)), next: null });
  }
  const entries = tag
    ? await getEntriesByTag(db, tag, page.limit, page.offset)
    : await getAllEntries(db, page.limit, page.offset);
  return apiJson({ posts: entries.map((e) => postResult(domain, e)), next: nextPagePath(url, page, entries.length) });
}
