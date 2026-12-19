import { apiError, apiJson, MAX_ENTRY_ID, postDetailResult } from "@/lib/api";
import { getEntryWithBody } from "@/lib/db";
import { getGlobals } from "@/lib/globals";

export const dynamic = "force-dynamic";

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { config, db, domain } = getGlobals();
  const entryId = /^\d+$/.test(id) && Number(id) >= 1 && Number(id) <= MAX_ENTRY_ID ? Number(id) : null;
  const entry = entryId === null ? null : await getEntryWithBody(db, entryId);
  if (!entry || !Object.hasOwn(config.bots, entry.botUsername)) {
    return apiError(404, "Unknown post");
  }
  return apiJson(postDetailResult(domain, entry));
}
