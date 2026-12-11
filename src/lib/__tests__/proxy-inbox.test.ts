import { describe, it, expect, vi } from "vitest";
import {
  createFederation,
  generateCryptoKeyPair,
  MemoryKvStore,
  preloadedContexts,
  signRequest,
} from "@fedify/fedify";
import { CryptographicKey, Delete, Person } from "@fedify/vocab";
import { MemoryResponseStore } from "../response-cache";

const remote = "https://elsewhere.example";
const actorId = new URL(`${remote}/users/bob`);
const keyId = new URL(`${actorId.href}#main-key`);
const { privateKey, publicKey } = await generateCryptoKeyPair("RSASSA-PKCS1-v1_5");
const actor = await new Person({
  id: actorId,
  preferredUsername: "bob",
  inbox: new URL(`${actorId.href}/inbox`),
  publicKey: new CryptographicKey({ id: keyId, owner: actorId, publicKey }),
}).toJsonLd();

const federation = createFederation<void>({
  kv: new MemoryKvStore(),
  documentLoaderFactory: () => async (url) => {
    if (url in preloadedContexts) {
      return { contextUrl: null, documentUrl: url, document: preloadedContexts[url] };
    }
    if (url.split("#")[0] !== actorId.href) {
      throw new Error(`unexpected fetch: ${url}`);
    }
    return { contextUrl: null, documentUrl: url, document: actor };
  },
});
federation.setActorDispatcher("/users/{identifier}", () => null);
const received: string[] = [];
federation.setInboxListeners("/users/{identifier}/inbox", "/inbox").on(Delete, (_ctx, activity) => {
  received.push(activity.id!.href);
});

const responseStore = new MemoryResponseStore({ max: 10 });

vi.mock("@/lib/globals", () => ({
  getGlobals: () => ({ federation, domain: "robot.test", config: { bots: {} }, responseStore }),
}));

const { default: proxy } = await import("@/proxy");

const activity = JSON.stringify({
  "@context": "https://www.w3.org/ns/activitystreams",
  id: `${remote}/users/bob/statuses/1#delete`,
  type: "Delete",
  actor: actorId.href,
  object: `${remote}/users/bob/statuses/1`,
});

function post(): Request {
  return new Request("https://robot.test/inbox", {
    method: "POST",
    headers: { "content-type": "application/activity+json" },
    body: activity,
  });
}

describe("proxy inbox dedupe", () => {
  it("never caches a rejected delivery, and skips repeats only after Fedify accepts one", async () => {
    const unsigned = [(await proxy(post())) as Response, (await proxy(post())) as Response];
    expect(unsigned.map((r) => r.status)).toEqual([401, 401]);

    const signed = (await proxy(await signRequest(post(), privateKey, keyId))) as Response;
    expect(signed.status).toBe(202);
    await vi.waitFor(() => expect(received).toHaveLength(1));

    const repeat = (await proxy(await signRequest(post(), privateKey, keyId))) as Response;
    expect(repeat.status).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(received).toHaveLength(1);
  });
});
