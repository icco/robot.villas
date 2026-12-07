import { LRUCache } from "lru-cache";

const INBOX_PATH = /^\/(users\/[^/]+\/)?inbox$/;

async function activityId(request: Request): Promise<string | null> {
  try {
    const { id } = (await request.clone().json()) as { id?: unknown };
    return typeof id === "string" ? id : null;
  } catch {
    return null;
  }
}

/**
 * Some servers POST the same activity to one inbox dozens of times in a few
 * seconds. Fedify only dedupes once it has processed the first copy, so every
 * repeat still pays for signature verification and a queue round trip. Once
 * `handler` has accepted an activity for an inbox, repeats within `ttlMs` get
 * 202 without reaching it. Only accepted deliveries are remembered, so an
 * unsigned request cannot claim an id ahead of the real one.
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
    const id = await activityId(request);
    if (id == null) {
      return handler(request);
    }
    const key = `${pathname}\n${id}`;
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
