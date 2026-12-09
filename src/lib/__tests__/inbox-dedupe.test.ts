import { describe, it, expect, vi } from "vitest";
import { dedupeInboxDeliveries } from "../inbox-dedupe";

const origin = "https://robot.test";

function post(path: string, activity: unknown): Request {
  return new Request(`${origin}${path}`, {
    method: "POST",
    headers: { "content-type": "application/activity+json" },
    body: typeof activity === "string" ? activity : JSON.stringify(activity),
  });
}

const del = { id: "https://elsewhere.example/users/alice/statuses/1#delete", type: "Delete" };

function setup(status = 202) {
  const handler = vi.fn(async () => new Response(null, { status }));
  return { handler, dedupe: dedupeInboxDeliveries(handler, { max: 100, ttlMs: 60_000 }) };
}

describe("dedupeInboxDeliveries", () => {
  it("answers repeat deliveries of an accepted activity without the handler", async () => {
    const { handler, dedupe } = setup();

    const responses = [];
    for (let i = 0; i < 3; i++) {
      responses.push(await dedupe(post("/inbox", del)));
    }

    expect(handler).toHaveBeenCalledTimes(1);
    expect(responses.map((r) => r.status)).toEqual([202, 202, 202]);
  });

  it("keeps rejected deliveries retryable", async () => {
    const { handler, dedupe } = setup(401);

    await dedupe(post("/inbox", del));
    await dedupe(post("/inbox", del));

    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("does not let a different payload with the same id skip the handler", async () => {
    const { handler, dedupe } = setup();

    await dedupe(post("/inbox", del));
    await dedupe(post("/inbox", { ...del, "@context": { id: "@type" }, "@id": "https://bob.example/1" }));

    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("delivers the same activity to each inbox", async () => {
    const { handler, dedupe } = setup();

    await dedupe(post("/inbox", del));
    await dedupe(post("/users/hackernews/inbox", del));

    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("passes through activities without an id and unreadable bodies", async () => {
    const { handler, dedupe } = setup();

    await dedupe(post("/inbox", { type: "Delete" }));
    await dedupe(post("/inbox", { type: "Delete" }));
    await dedupe(post("/inbox", "not json"));

    expect(handler).toHaveBeenCalledTimes(3);
  });

  it("leaves the body readable for the handler", async () => {
    const handler = vi.fn(async (request: Request) => new Response(JSON.stringify(await request.json()), { status: 202 }));
    const dedupe = dedupeInboxDeliveries(handler, { max: 100, ttlMs: 60_000 });

    const response = await dedupe(post("/inbox", del));

    expect(await response.json()).toEqual(del);
  });

  it("ignores requests outside the inboxes", async () => {
    const { handler, dedupe } = setup();

    await dedupe(post("/users/hackernews/outbox", del));
    await dedupe(post("/users/hackernews/outbox", del));
    await dedupe(new Request(`${origin}/inbox`));
    await dedupe(new Request(`${origin}/inbox`));

    expect(handler).toHaveBeenCalledTimes(4);
  });
});
