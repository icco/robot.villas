import { apiJson, feedResult } from "@/lib/api";
import { getGlobals } from "@/lib/globals";

export const dynamic = "force-dynamic";

export function GET() {
  const { config, domain } = getGlobals();
  return apiJson({
    bots: Object.entries(config.bots)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([username, bot]) => feedResult(domain, username, bot)),
  });
}
