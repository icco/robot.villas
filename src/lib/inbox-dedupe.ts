import { LRUCache } from "lru-cache";

const INBOX_PATH = /^\/(users\/[^/]+\/)?inbox$/;

// Keyed by the exact bytes rather than the activity's `id`, because JSON-LD
// can alias `id` and a sender could otherwise claim another server's activity.
async function activityDigest(request: Request): Promise<string | null> {
  const body = await request.clone().arrayBuffer();
  try {
    const { id } = JSON.parse(new TextDecoder().decode(body)) as { id?: unknown };
    if (typeof id !== "string") {
      return null;
    }
  } catch {
    return null;
  }
  return Buffer.from(await crypto.subtle.digest("SHA-256", body)).toString("base64");
}

/**
 * Some servers POST the same activity to one inbox dozens of times in a few
 * seconds. Fedify only dedupes once it has processed the first copy, so every
 * repeat still pays for signature verification and a queue round trip. Once
 * `handler` has accepted an activity for an inbox, byte-identical repeats
 * within `ttlMs` get 202 without reaching it. Only accepted deliveries are
 * remembered, so an unsigned request cannot claim a payload ahead of the real one.
 */
export function dedupeInboxDeliveries(
  handler: (request: Request) => Promise<Response>,
  options: { max: number; ttlMs: number },
): (request: Request) => Promise<Response> {
  const accepted = new LRUCache<string, true>({ max: options.max, ttl: options.ttlMs });

  return async (request) => {
    const { pathname } = new URL(request.url);
    if (request.method !== "POST" || !INBOX_PATH.test(pathname)) {
      return handler(request);
    }
    const digest = await activityDigest(request);
    if (digest == null) {
      return handler(request);
    }
    const key = `${pathname}\n${digest}`;
    if (accepted.has(key)) {
      return new Response(null, { status: 202 });
    }
    const response = await handler(request);
    if (response.status >= 200 && response.status < 300) {
      accepted.set(key, true);
    }
    return response;
  };
}
