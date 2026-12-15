import { fedifyWith, integrateFederation } from "@fedify/next";
import { NextResponse } from "next/server";
import { getGlobals } from "@/lib/globals";
import { dedupeInboxDeliveries } from "@/lib/inbox-dedupe";
import { isForeignAnnounce } from "@/lib/inbox-filter";
import { REPORT_URI } from "@/lib/reporting";
import { cacheResponses } from "@/lib/response-cache";

type Handler = (request: Request) => unknown;
let handlers: { federation: (request: Request) => Promise<Response>; direct: Handler } | null = null;

// fedifyWith() only handles requests with federation Accept headers or the
// well-known NodeInfo paths, but WebFinger and NodeInfo clients commonly send
// `Accept: */*` or `application/json`.
const DIRECT_PATHS = new Set(["/.well-known/webfinger", "/nodeinfo/2.1"]);
const FEDERATION_PATHS = new Set([...DIRECT_PATHS, "/.well-known/nodeinfo", "/.well-known/x-nodeinfo2"]);
const FEDERATION_TYPE = /application\/((jrd|activity|ld)\+json|xrd\+xml)/;

const isDevelopment = process.env.NODE_ENV === "development";

function contentSecurityPolicy(nonce: string): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isDevelopment ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' https: data:",
    "font-src 'self'",
    `connect-src 'self' https://reportd.natwelch.com https://mastodon.social${isDevelopment ? " ws: wss:" : ""}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    `report-uri ${REPORT_URI}`,
  ].join("; ");
}

function isFederationRequest(request: Request, pathname: string): boolean {
  return (
    FEDERATION_PATHS.has(pathname) ||
    FEDERATION_TYPE.test(request.headers.get("accept") ?? "") ||
    FEDERATION_TYPE.test(request.headers.get("content-type") ?? "")
  );
}

function withContentSecurityPolicy(request: Request): NextResponse {
  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");
  const csp = contentSecurityPolicy(nonce);
  // Next.js reads the nonce from the request CSP header and adds it to its own scripts.
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", csp);
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", csp);
  return response;
}

const POST_PATH = /^\/users\/([^/]+)\/posts\/\d+$/;
const ACTOR_PATH = /^\/users\/[^/]+$/;
// 98.5% of post fetches are for posts under two hours old, most within minutes of delivery.
const POST_CACHE_TTL_MS = 60 * 60 * 1000;
// Posts never change; tombstones aren't cached, so a shared cache shows a removed bot's tombstone at most this late.
const POST_CACHE_CONTROL = "public, max-age=300";
// Matches Mastodon's actor documents.
const ACTOR_CACHE_CONTROL = "public, max-age=180";
const INBOX_DEDUPE_MAX = 10_000;
const INBOX_DEDUPE_TTL_MS = 60 * 60 * 1000;

function getHandlers() {
  if (!handlers) {
    const { federation, config, responseStore } = getGlobals();
    const fedifyHandler = fedifyWith(federation)();
    const fedify = dedupeInboxDeliveries(async (request: Request) => (await fedifyHandler(request)) as Response, {
      max: INBOX_DEDUPE_MAX,
      ttlMs: INBOX_DEDUPE_TTL_MS,
    });
    handlers = {
      federation: cacheResponses(fedify, {
        store: responseStore,
        ttlMs: POST_CACHE_TTL_MS,
        cacheControl: POST_CACHE_CONTROL,
        keyFor: (pathname) => {
          const bot = POST_PATH.exec(pathname)?.[1];
          return bot && Object.hasOwn(config.bots, bot) ? pathname : null;
        },
      }),
      direct: integrateFederation(federation, () => undefined),
    };
  }
  return handlers;
}

export default async function proxy(request: Request) {
  const { pathname } = new URL(request.url);
  if (!isFederationRequest(request, pathname)) {
    return withContentSecurityPolicy(request);
  }
  if (DIRECT_PATHS.has(pathname)) {
    return request.method === "GET" || request.method === "HEAD"
      ? getHandlers().direct(request)
      : NextResponse.next();
  }
  if (await isForeignAnnounce(request, `https://${getGlobals().domain}`)) {
    return new Response(null, { status: 202 });
  }
  const response = await getHandlers().federation(request);
  if (
    ACTOR_PATH.test(pathname) &&
    response.status === 200 &&
    response.headers.get("Content-Type")?.includes("application/activity+json")
  ) {
    response.headers.set("Cache-Control", ACTOR_CACHE_CONTROL);
  }
  return response;
}

export const config = {
  matcher: [
    {
      source: "/:path*",
      has: [
        {
          type: "header",
          key: "Accept",
          value: ".*application\\/((jrd|activity|ld)\\+json|xrd\\+xml).*",
        },
      ],
    },
    {
      source: "/:path*",
      has: [
        {
          type: "header",
          key: "content-type",
          value: ".*application\\/((jrd|activity|ld)\\+json|xrd\\+xml).*",
        },
      ],
    },
    { source: "/.well-known/nodeinfo" },
    { source: "/.well-known/webfinger" },
    { source: "/.well-known/x-nodeinfo2" },
    { source: "/nodeinfo/2.1" },
    {
      source: "/((?!_next/static/|_next/image$|_next/image/|favicon\\.ico$|icon$|healthcheck$|readyz$|mcp$).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};
