import { apiError, apiJson, nextPagePath, parsePage, postResult } from "@/lib/api";
import { getEntriesPage } from "@/lib/db";
import { getGlobals } from "@/lib/globals";

export const dynamic = "force-dynamic";

export async function GET(request: Request, { params }: { params: Promise<{ username: string }> }) {
  const { username } = await params;
  const { config, db, domain } = getGlobals();
  if (!Object.hasOwn(config.bots, username)) {
    return apiError(404, "Unknown bot");
  }
  const url = new URL(request.url);
  const page = parsePage(url);
  if (typeof page === "string") {
    return apiError(400, page);
  }
  const entries = await getEntriesPage(db, username, page.limit, page.offset);
  return apiJson({ posts: entries.map((e) => postResult(domain, e)), next: nextPagePath(url, page, entries.length) });
}
