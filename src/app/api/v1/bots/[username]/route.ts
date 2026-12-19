import { apiError, apiJson, feedResult } from "@/lib/api";
import { countEntries } from "@/lib/db";
import { getGlobals } from "@/lib/globals";

export const dynamic = "force-dynamic";

export async function GET(_request: Request, { params }: { params: Promise<{ username: string }> }) {
  const { username } = await params;
  const { config, db, domain } = getGlobals();
  if (!Object.hasOwn(config.bots, username)) {
    return apiError(404, "Unknown bot");
  }
  return apiJson({ ...feedResult(domain, username, config.bots[username]), post_count: await countEntries(db, username) });
}
