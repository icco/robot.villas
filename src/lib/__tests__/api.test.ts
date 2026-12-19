import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../config";
import { getEntriesForBots, getEntryWithBody } from "../db";
import { nextPagePath, parsePage } from "../api";
import { GET as getBots } from "@/app/api/v1/bots/route";
import { GET as getBot } from "@/app/api/v1/bots/[username]/route";
import { GET as getBotPosts } from "@/app/api/v1/bots/[username]/posts/route";
import { GET as getPosts } from "@/app/api/v1/posts/route";
import { GET as getPost } from "@/app/api/v1/posts/[id]/route";

const entry = {
  id: 7,
  botUsername: "alice",
  url: "https://example.com/post",
  title: "Hello",
  publishedAt: new Date("2026-01-02T00:00:00Z"),
  likeCount: 1,
  boostCount: 2,
  hashtags: ["rust"],
};

vi.mock("../db", () => ({
  countEntries: vi.fn(async () => 3),
  getEntriesPage: vi.fn(async () => [entry]),
  getEntriesForBots: vi.fn(async () => [entry]),
  getEntryWithBody: vi.fn(),
}));

const config = parseConfig(`
bots:
  alice:
    feed_url: https://example.com/feed.xml
    display_name: Alice
    summary: Alice's blog
  bob:
    feed_url: https://example.com/bob.xml
    display_name: Bob
    summary: Bob's blog
`);

vi.mock("@/lib/globals", () => ({
  getGlobals: () => ({ config, db: {}, domain: "robot.villas" }),
}));

const req = (path: string) => new Request(`https://robot.villas${path}`);
const params = <T,>(value: T) => ({ params: Promise.resolve(value) });

describe("parsePage", () => {
  it("defaults and validates limit and offset", () => {
    expect(parsePage(new URL("https://x/a"))).toEqual({ limit: 20, offset: 0 });
    expect(parsePage(new URL("https://x/a?limit=5&offset=10"))).toEqual({ limit: 5, offset: 10 });
    for (const q of ["limit=0", "limit=101", "limit=abc", "offset=-1", "offset=10001", "limit=1.5"]) {
      expect(typeof parsePage(new URL(`https://x/a?${q}`))).toBe("string");
    }
  });

  it("links the next page only after a full page", () => {
    const url = new URL("https://x/api/v1/posts?tag=rust&limit=2");
    expect(nextPagePath(url, { limit: 2, offset: 0 }, 2)).toBe("/api/v1/posts?tag=rust&limit=2&offset=2");
    expect(nextPagePath(url, { limit: 2, offset: 0 }, 1)).toBeNull();
  });
});

describe("api routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("lists bots", async () => {
    const res = getBots();
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    const body = await res.json();
    expect(body.bots.map((b: { username: string }) => b.username)).toEqual(["alice", "bob"]);
  });

  it("gets a bot and 404s on unknown ones", async () => {
    expect(await (await getBot(req("/api/v1/bots/alice"), params({ username: "alice" }))).json())
      .toMatchObject({ username: "alice", handle: "@alice@robot.villas", post_count: 3 });
    expect((await getBot(req("/api/v1/bots/nope"), params({ username: "nope" }))).status).toBe(404);
    expect((await getBotPosts(req("/api/v1/bots/nope/posts"), params({ username: "toString" }))).status).toBe(404);
  });

  it("pages a bot's posts", async () => {
    const res = await getBotPosts(req("/api/v1/bots/alice/posts?limit=1"), params({ username: "alice" }));
    expect(await res.json()).toEqual({
      posts: [expect.objectContaining({ id: 7, fediverse_url: "https://robot.villas/users/alice/posts/7" })],
      next: "/api/v1/bots/alice/posts?limit=1&offset=1",
    });
  });

  it("filters configured bots' posts by tag or query", async () => {
    await getPosts(req("/api/v1/posts?tag=%23Rust&offset=20"));
    expect(getEntriesForBots).toHaveBeenCalledWith({}, ["alice", "bob"], { tag: "Rust", query: undefined }, 20, 20);
    const searched = await (await getPosts(req("/api/v1/posts?q=hello&limit=1&offset=3"))).json();
    expect(searched.next).toBe("/api/v1/posts?q=hello&limit=1&offset=4");
    expect(getEntriesForBots).toHaveBeenCalledWith({}, ["alice", "bob"], { tag: undefined, query: "hello" }, 1, 3);
    await getPosts(req("/api/v1/posts?q=&tag="));
    expect(getEntriesForBots).toHaveBeenLastCalledWith({}, ["alice", "bob"], { tag: undefined, query: undefined }, 20, 0);
    expect((await getPosts(req("/api/v1/posts?q=a&tag=b"))).status).toBe(400);
    expect((await getPosts(req("/api/v1/posts?limit=500"))).status).toBe(400);
  });

  it("returns a post with its body", async () => {
    vi.mocked(getEntryWithBody).mockResolvedValueOnce({ ...entry, content: "<p>Hi</p>", contentUpdatedAt: null });
    expect(await (await getPost(req("/api/v1/posts/7"), params({ id: "7" }))).json())
      .toMatchObject({ id: 7, content: "<p>Hi</p>", content_updated_at: null });
    expect(getEntryWithBody).toHaveBeenCalledWith({}, 7);
  });

  it("404s on malformed, missing, and removed-bot posts", async () => {
    for (const id of ["x", "0", "2147483648"]) {
      expect((await getPost(req(`/api/v1/posts/${id}`), params({ id }))).status).toBe(404);
    }
    expect(getEntryWithBody).not.toHaveBeenCalled();
    vi.mocked(getEntryWithBody).mockResolvedValueOnce({ ...entry, id: 2147483647, content: null, contentUpdatedAt: null });
    expect((await getPost(req("/api/v1/posts/2147483647"), params({ id: "2147483647" }))).status).toBe(200);
    vi.mocked(getEntryWithBody).mockResolvedValueOnce(null);
    expect((await getPost(req("/api/v1/posts/8"), params({ id: "8" }))).status).toBe(404);
    vi.mocked(getEntryWithBody).mockResolvedValueOnce({ ...entry, botUsername: "gone", content: null, contentUpdatedAt: null });
    expect((await getPost(req("/api/v1/posts/7"), params({ id: "7" }))).status).toBe(404);
  });
});
