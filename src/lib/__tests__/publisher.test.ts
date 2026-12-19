import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../db", () => ({
  insertEntry: vi.fn(),
  getExistingGuids: vi.fn(),
  hasCompletedPoll: vi.fn(),
  refreshEntryPublishedDates: vi.fn().mockResolvedValue(undefined),
  upsertEntryBodies: vi.fn().mockResolvedValue(undefined),
  getFollowers: vi.fn(),
  getFollowerRecipients: vi.fn(),
  getAcceptedRelays: vi.fn(),
}));
vi.mock("../publications", () => ({ storeEntryWithPublications: vi.fn() }));

vi.mock("../hashtags", () => ({
  resolveHashtags: vi.fn().mockResolvedValue(["T1", "T2", "T3"]),
}));

import { getExistingGuids, hasCompletedPoll, getFollowers, getFollowerRecipients, getAcceptedRelays, refreshEntryPublishedDates, upsertEntryBodies } from "../db";
import { storeEntryWithPublications } from "../publications";
import { resolveHashtags } from "../hashtags";
import {
  buildCreateActivity,
  MAX_GUID_LENGTH,
  MAX_TITLE_LENGTH,
  MAX_URL_LENGTH,
  publishNewEntries,
  safeParseUrl,
  truncateToMax,
  formatContent,
} from "../publisher";
import type { FeedEntry } from "../rss";
import type { Note } from "@fedify/vocab";

const mockInsertEntry = vi.mocked(storeEntryWithPublications);
const mockGetExistingGuids = vi.mocked(getExistingGuids);
const mockGetFollowers = vi.mocked(getFollowers);
const mockGetFollowerRecipients = vi.mocked(getFollowerRecipients);
const mockGetAcceptedRelays = vi.mocked(getAcceptedRelays);
const mockResolveHashtags = vi.mocked(resolveHashtags);

const mockCtx = {
  sendActivity: vi.fn().mockResolvedValue(undefined),
} as any; // eslint-disable-line @typescript-eslint/no-explicit-any

const entries: FeedEntry[] = [
  {
    guid: "g1",
    title: "First Post",
    link: "https://example.com/1",
    publishedAt: new Date("2024-01-01"),
    feedCategories: [],
  },
  {
    guid: "g2",
    title: "Second Post",
    link: "https://example.com/2",
    publishedAt: null,
    feedCategories: [],
  },
  { guid: "g3", title: "Third Post", link: "", publishedAt: null, feedCategories: [] },
];

const testBotConfig = {
  feed_url: "https://example.com/feed.xml",
  display_name: "Test Bot",
  summary: "A test bot for unit tests.",
  webmentions: true,
};

describe("publishNewEntries", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetExistingGuids.mockResolvedValue(new Set());
    mockInsertEntry.mockResolvedValue(1);
    mockGetFollowers.mockResolvedValue(["https://remote.example/user/1"]);
    mockGetFollowerRecipients.mockResolvedValue([
      { followerId: "https://remote.example/user/1", sharedInboxUrl: "https://remote.example/inbox" },
    ]);
    mockGetAcceptedRelays.mockResolvedValue([]);
    vi.mocked(hasCompletedPoll).mockResolvedValue(true);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("skips future dates before storage, date corrections, or hashtag generation", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-11T12:00:00Z"));
    const futureEntry = { ...entries[0], publishedAt: new Date("2026-10-11T08:00:00.001-04:00") };

    const result = await publishNewEntries(
      mockCtx,
      {} as any, // eslint-disable-line @typescript-eslint/no-explicit-any
      "testbot", "robot.villas", [futureEntry], testBotConfig,
    );

    expect(result).toEqual({ stored: 0, skipped: 1, deferred: 1 });
    expect(mockInsertEntry).not.toHaveBeenCalled();
    expect(mockResolveHashtags).not.toHaveBeenCalled();
    expect(refreshEntryPublishedDates).toHaveBeenCalledWith(expect.anything(), "testbot", []);
    expect(mockGetExistingGuids).toHaveBeenCalledWith(expect.anything(), "testbot", []);
  });

  it("stores a deferred entry when its publish time arrives on a later poll", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-11T12:00:00Z"));
    const futureEntry = { ...entries[0], publishedAt: new Date("2026-10-11T12:00:01Z") };
    const db = {} as any; // eslint-disable-line @typescript-eslint/no-explicit-any

    expect(await publishNewEntries(mockCtx, db, "testbot", "robot.villas", [futureEntry], testBotConfig))
      .toEqual({ stored: 0, skipped: 1, deferred: 1 });
    vi.setSystemTime(new Date("2026-10-11T12:00:01Z"));
    expect(await publishNewEntries(mockCtx, db, "testbot", "robot.villas", [futureEntry], testBotConfig))
      .toEqual({ stored: 1, skipped: 0, deferred: 0 });
    expect(mockInsertEntry).toHaveBeenCalledTimes(1);
  });

  it("keeps past, present, and undated entries when skipping a future duplicate GUID", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-11T12:00:00Z"));
    const mixedEntries = [
      { ...entries[0], publishedAt: new Date("2026-10-11T12:00:00.001Z") },
      { ...entries[0], publishedAt: new Date("2026-10-11T11:59:59.999Z") },
      { ...entries[1], publishedAt: new Date("2026-10-11T08:00:00-04:00") },
      entries[2],
    ];

    const result = await publishNewEntries(
      mockCtx,
      {} as any, // eslint-disable-line @typescript-eslint/no-explicit-any
      "testbot", "robot.villas", mixedEntries, testBotConfig,
    );

    expect(result).toEqual({ stored: 3, skipped: 1, deferred: 1 });
    expect(mockInsertEntry.mock.calls.map((call) => call[5])).toEqual([
      new Date("2026-10-11T11:59:59.999Z"),
      new Date("2026-10-11T12:00:00Z"),
      null,
    ]);
    expect(refreshEntryPublishedDates).toHaveBeenCalledWith(expect.anything(), "testbot", [
      { guid: "g1", publishedAt: new Date("2026-10-11T11:59:59.999Z") },
      { guid: "g2", publishedAt: new Date("2026-10-11T12:00:00Z") },
      { guid: "g3", publishedAt: null },
    ]);
  });

  it("publishes new entries and skips existing ones", async () => {
    mockGetExistingGuids.mockResolvedValue(new Set(["g1"]));
    mockInsertEntry.mockResolvedValueOnce(2).mockResolvedValueOnce(3);

    const result = await publishNewEntries(
      mockCtx,
      {} as any, // eslint-disable-line @typescript-eslint/no-explicit-any
      "testbot",
      "robot.villas",
      entries,
      testBotConfig,
    );

    expect(result.skipped).toBe(1);
    expect(result.stored).toBe(2);
    expect(mockInsertEntry).toHaveBeenCalledTimes(2);
    expect(mockCtx.sendActivity).not.toHaveBeenCalled();
  });

  it("inserts entries but does not send when there are no followers", async () => {
    mockGetFollowers.mockResolvedValue([]);
    mockGetFollowerRecipients.mockResolvedValue([]);
    mockInsertEntry.mockResolvedValue(1);

    const result = await publishNewEntries(
      mockCtx,
      {} as any, // eslint-disable-line @typescript-eslint/no-explicit-any
      "testbot",
      "robot.villas",
      entries,
      testBotConfig,
    );

    expect(result.stored).toBe(3);
    expect(result.skipped).toBe(0);
    expect(mockInsertEntry).toHaveBeenCalledTimes(3);
    expect(mockCtx.sendActivity).not.toHaveBeenCalled();
  });

  it("skips all entries when all already exist", async () => {
    mockGetExistingGuids.mockResolvedValue(new Set(["g1", "g2", "g3"]));

    const result = await publishNewEntries(
      mockCtx,
      {} as any, // eslint-disable-line @typescript-eslint/no-explicit-any
      "testbot",
      "robot.villas",
      entries,
      testBotConfig,
    );

    expect(result.stored).toBe(0);
    expect(result.skipped).toBe(3);
    expect(mockInsertEntry).not.toHaveBeenCalled();
    expect(mockCtx.sendActivity).not.toHaveBeenCalled();
    expect(refreshEntryPublishedDates).toHaveBeenCalledWith(expect.anything(), "testbot", [
      { guid: "g1", publishedAt: entries[0].publishedAt },
      { guid: "g2", publishedAt: null },
      { guid: "g3", publishedAt: null },
    ]);
  });

  it("publishes entries with malformed links without throwing", async () => {
    const badEntries: FeedEntry[] = [
      { guid: "bad1", title: "Bad Link", link: "not a url", publishedAt: null, feedCategories: [] },
      { guid: "bad2", title: "Relative", link: "/relative/path", publishedAt: null, feedCategories: [] },
    ];
    mockInsertEntry.mockResolvedValueOnce(1).mockResolvedValueOnce(2);

    const result = await publishNewEntries(
      mockCtx,
      {} as any, // eslint-disable-line @typescript-eslint/no-explicit-any
      "testbot",
      "robot.villas",
      badEntries,
      testBotConfig,
    );

    expect(result.stored).toBe(2);
    expect(mockInsertEntry).toHaveBeenCalledTimes(2);
    expect(mockCtx.sendActivity).not.toHaveBeenCalled();
  });

  it("stores publication intent without attempting network submission", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2024-01-01T12:00:00Z"));
    mockInsertEntry.mockResolvedValueOnce(1).mockResolvedValueOnce(2).mockResolvedValueOnce(3);
    mockCtx.sendActivity.mockRejectedValueOnce(new Error("network error")).mockResolvedValue(undefined);

    const result = await publishNewEntries(
      mockCtx,
      {} as any, // eslint-disable-line @typescript-eslint/no-explicit-any
      "testbot",
      "robot.villas",
      entries,
      testBotConfig,
    );

    expect(result.stored).toBe(3);
    expect(result.skipped).toBe(0);
    expect(mockCtx.sendActivity).not.toHaveBeenCalled();
    expect(mockInsertEntry.mock.calls[0][7][0].inboxId?.href).toBe("https://remote.example/inbox");
  });

  it("stores a new bot's first entries without delivering them", async () => {
    vi.mocked(hasCompletedPoll).mockResolvedValue(false);

    const result = await publishNewEntries(
      mockCtx,
      {} as any, // eslint-disable-line @typescript-eslint/no-explicit-any
      "testbot",
      "robot.villas",
      entries,
      testBotConfig,
    );

    expect(result.stored).toBe(3);
    expect(mockInsertEntry).toHaveBeenCalledTimes(3);
    for (const call of mockInsertEntry.mock.calls) {
      expect(call[7]).toEqual([]);
    }
  });

  it("stores entries dated more than a week ago without delivering them", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-11T12:00:00Z"));
    const datedEntries = [
      { ...entries[0], guid: "old", publishedAt: new Date("2026-10-04T11:59:59.999Z") },
      { ...entries[0], guid: "recent", publishedAt: new Date("2026-10-04T12:00:00Z") },
      { ...entries[0], guid: "undated", publishedAt: null },
    ];

    const result = await publishNewEntries(
      mockCtx,
      {} as any, // eslint-disable-line @typescript-eslint/no-explicit-any
      "testbot", "robot.villas", datedEntries, testBotConfig,
    );

    expect(result.stored).toBe(3);
    expect(mockInsertEntry.mock.calls.map((call) => [call[2], call[7].length])).toEqual([
      ["old", 0],
      ["recent", 1],
      ["undated", 1],
    ]);
  });

  it("keeps suppressing delivery when retrying a partially failed first ingestion", async () => {
    vi.mocked(hasCompletedPoll).mockResolvedValue(false);
    mockInsertEntry.mockResolvedValueOnce(1).mockRejectedValueOnce(new Error("database unavailable"));
    await expect(publishNewEntries(
      mockCtx,
      {} as any, // eslint-disable-line @typescript-eslint/no-explicit-any
      "testbot",
      "robot.villas",
      entries,
      testBotConfig,
    )).rejects.toThrow("database unavailable");

    mockInsertEntry.mockClear();
    mockGetExistingGuids.mockResolvedValue(new Set(["g1"]));
    const result = await publishNewEntries(
      mockCtx,
      {} as any, // eslint-disable-line @typescript-eslint/no-explicit-any
      "testbot",
      "robot.villas",
      entries,
      testBotConfig,
    );

    expect(result.stored).toBe(2);
    for (const call of mockInsertEntry.mock.calls) {
      expect(call[7]).toEqual([]);
    }
  });

  it("handles empty entries array", async () => {
    const result = await publishNewEntries(
      mockCtx,
      {} as any, // eslint-disable-line @typescript-eslint/no-explicit-any
      "testbot",
      "robot.villas",
      [],
      testBotConfig,
    );

    expect(result.stored).toBe(0);
    expect(result.skipped).toBe(0);
  });
});

describe("safeParseUrl", () => {
  it("returns undefined for javascript:, data:, and vbscript:", () => {
    expect(safeParseUrl("javascript:alert(1)")).toBeUndefined();
    expect(safeParseUrl("data:text/html,<script>")).toBeUndefined();
    expect(safeParseUrl("vbscript:msgbox(1)")).toBeUndefined();
  });

  it("returns URL for http and https only", () => {
    expect(safeParseUrl("https://example.com")?.href).toBe("https://example.com/");
    expect(safeParseUrl("http://example.com/path")?.href).toBe("http://example.com/path");
  });

  it("returns undefined for invalid or empty input", () => {
    expect(safeParseUrl("not a url")).toBeUndefined();
    expect(safeParseUrl("")).toBeUndefined();
    expect(safeParseUrl(undefined)).toBeUndefined();
  });
});

describe("buildCreateActivity", () => {
  const baseUrl = "https://robot.villas";

  async function getNoteContent(create: Awaited<ReturnType<typeof buildCreateActivity>>): Promise<{ url?: URL; content?: string } | null> {
    const note = await (create as { getObject?: () => Promise<unknown> }).getObject?.();
    return note as { url?: URL; content?: string } | null;
  }

  it("does not put javascript: or data: in Note url or content href", async () => {
    const create = buildCreateActivity(
      "testbot",
      1,
      { title: "X", link: "javascript:alert(1)", publishedAt: null, hashtags: ["H1", "H2", "H3"] },
      baseUrl,
    );
    const note = await getNoteContent(create);
    expect(note).not.toBeNull();
    expect(note!.url == null).toBe(true);
    expect(note!.content).not.toContain("javascript:");
    // Hashtag links are fine; only the article link should be suppressed
    expect(note!.content).not.toMatch(/<a href="javascript:/);
  });

  it("addresses posts unlisted so they stay out of public and hashtag timelines", async () => {
    const create = buildCreateActivity(
      "testbot",
      5,
      { title: "OK", link: "https://example.com/ok", publishedAt: null, hashtags: ["H1"] },
      baseUrl,
    );
    const followers = ["https://robot.villas/users/testbot/followers"];
    const pub = ["https://www.w3.org/ns/activitystreams#Public"];
    const hrefs = (urls: URL[]) => urls.map((u) => u.href);
    const note = (await create.getObject()) as Note;
    expect([hrefs(create.toIds), hrefs(create.ccIds)]).toEqual([followers, pub]);
    expect([hrefs(note.toIds), hrefs(note.ccIds)]).toEqual([followers, pub]);
  });

  it("uses https link in Note url and content when link is safe", async () => {
    const create = buildCreateActivity(
      "testbot",
      2,
      { title: "OK", link: "https://example.com/ok", publishedAt: null, hashtags: ["H1", "H2", "H3"] },
      baseUrl,
    );
    const note = await getNoteContent(create);
    expect(note).not.toBeNull();
    expect(note!.url?.href).toBe("https://example.com/ok");
    expect(note!.content).toContain("https://example.com/ok");
    expect(note!.content).toContain("<a href=");
  });

  it("escapes HTML in title and link (quotes and angle brackets)", async () => {
    const create = buildCreateActivity(
      "testbot",
      3,
      {
        title: 'Say "hello" <script>',
        link: "https://example.com",
        publishedAt: null,
        hashtags: ["H1", "H2", "H3"],
      },
      baseUrl,
    );
    const note = await getNoteContent(create);
    expect(note).not.toBeNull();
    expect(note!.content).toContain("&quot;");
    expect(note!.content).toContain("&lt;script&gt;");
    expect(note!.content).not.toContain("<script>");
  });

  it("escapes single quote in title", async () => {
    const create = buildCreateActivity(
      "testbot",
      4,
      { title: "It's a test", link: "", publishedAt: null, hashtags: ["H1", "H2", "H3"] },
      baseUrl,
    );
    const note = await getNoteContent(create);
    expect(note).not.toBeNull();
    expect(note!.content).toContain("&#39;");
    expect(note!.content).toContain("It&#39;s a test");
  });
});

describe("truncateToMax", () => {
  it("returns string unchanged when within limit", () => {
    expect(truncateToMax("short", 10)).toBe("short");
    expect(truncateToMax("exactly10!", 10)).toBe("exactly10!");
  });

  it("truncates to max length when over", () => {
    expect(truncateToMax("hello world", 5)).toBe("hello");
    expect(truncateToMax("x".repeat(3000), MAX_TITLE_LENGTH)).toHaveLength(MAX_TITLE_LENGTH);
  });
});

describe("publishNewEntries with length limits", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetExistingGuids.mockResolvedValue(new Set());
    mockInsertEntry.mockResolvedValue(1);
    mockGetFollowers.mockResolvedValue(["https://remote.example/user/1"]);
    mockGetFollowerRecipients.mockResolvedValue([
      { followerId: "https://remote.example/user/1", sharedInboxUrl: "https://remote.example/inbox" },
    ]);
    mockGetAcceptedRelays.mockResolvedValue([]);
  });

  it("truncates over-long title, link, and guid before insert and in Note", async () => {
    const longTitle = "a".repeat(MAX_TITLE_LENGTH + 100);
    const longLink = "https://example.com/" + "b".repeat(MAX_URL_LENGTH);
    const longGuid = "c".repeat(MAX_URL_LENGTH + 50);
    const entries: FeedEntry[] = [
      { guid: longGuid, title: longTitle, link: longLink, publishedAt: null, feedCategories: [] },
    ];

    await publishNewEntries(
      mockCtx,
      {} as any, // eslint-disable-line @typescript-eslint/no-explicit-any
      "testbot",
      "robot.villas",
      entries,
      testBotConfig,
    );

    expect(mockInsertEntry).toHaveBeenCalledTimes(1);
    const [, , guid, url, title] = mockInsertEntry.mock.calls[0]!;
    expect(mockInsertEntry.mock.calls[0]![6]).toEqual(["T1", "T2", "T3"]);
    expect(guid).toHaveLength(MAX_GUID_LENGTH);
    expect(url).toHaveLength(MAX_URL_LENGTH);
    expect(title).toHaveLength(MAX_TITLE_LENGTH);
    expect(mockCtx.sendActivity).not.toHaveBeenCalled();

    // The dedup check must run against the truncated guid (what's actually stored),
    // not the raw feed-supplied guid.
    expect(mockGetExistingGuids).toHaveBeenCalledWith({}, "testbot", [guid]);
  });
});

describe("publishNewEntries dedup batching", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetExistingGuids.mockResolvedValue(new Set());
    mockInsertEntry.mockResolvedValue(1);
    mockGetFollowers.mockResolvedValue([]);
    mockGetFollowerRecipients.mockResolvedValue([]);
    mockGetAcceptedRelays.mockResolvedValue([]);
  });

  it("checks existing guids in a single batched call, not once per entry", async () => {
    await publishNewEntries(
      mockCtx,
      {} as any, // eslint-disable-line @typescript-eslint/no-explicit-any
      "testbot",
      "robot.villas",
      entries,
      testBotConfig,
    );

    expect(mockGetExistingGuids).toHaveBeenCalledTimes(1);
    expect(mockGetExistingGuids).toHaveBeenCalledWith({}, "testbot", ["g1", "g2", "g3"]);
  });

  it("dedupes repeated guids before querying and only processes the first occurrence", async () => {
    const dupedEntries: FeedEntry[] = [
      { guid: "g1", title: "First", link: "https://example.com/1", publishedAt: null, feedCategories: [] },
      { guid: "g1", title: "First (again)", link: "https://example.com/1b", publishedAt: null, feedCategories: [] },
    ];
    mockInsertEntry.mockResolvedValueOnce(1);

    const result = await publishNewEntries(
      mockCtx,
      {} as any, // eslint-disable-line @typescript-eslint/no-explicit-any
      "testbot",
      "robot.villas",
      dupedEntries,
      testBotConfig,
    );

    // Only one distinct guid is queried for, even though the feed listed it twice.
    expect(mockGetExistingGuids).toHaveBeenCalledWith({}, "testbot", ["g1"]);
    // Only the first occurrence is resolved/inserted; the repeat is skipped
    // in-memory without a wasted resolveHashtags (e.g. Gemini) call.
    expect(mockResolveHashtags).toHaveBeenCalledTimes(1);
    expect(mockInsertEntry).toHaveBeenCalledTimes(1);
    expect(result.stored).toBe(1);
    expect(result.skipped).toBe(1);
  });

  it("stores bodies for new and already-known entries", async () => {
    mockGetExistingGuids.mockResolvedValue(new Set(["g2"]));
    const withBodies: FeedEntry[] = [
      { ...entries[0], content: "<p>one</p>" },
      { ...entries[1], content: "<p>two</p>" },
      entries[2],
    ];

    await publishNewEntries(
      mockCtx,
      {} as any, // eslint-disable-line @typescript-eslint/no-explicit-any
      "testbot",
      "robot.villas",
      withBodies,
      testBotConfig,
    );

    expect(upsertEntryBodies).toHaveBeenCalledWith({}, "testbot", [
      { guid: "g1", content: "<p>one</p>" },
      { guid: "g2", content: "<p>two</p>" },
    ]);
  });
});

const h3 = ["One", "Two", "Three"];

describe("formatContent", () => {
  it("includes link in anchor tag for valid https url", () => {
    const content = formatContent({
      title: "My Post",
      link: "https://example.com/post",
      publishedAt: null,
      hashtags: h3,
    });
    expect(content).toBe(
      '<p>My Post</p><p><a href="https://example.com/post">https://example.com/post</a></p><p>#One #Two #Three</p>',
    );
  });

  it("renders hashtags as clickable links when baseUrl is provided", () => {
    const content = formatContent(
      {
        title: "My Post",
        link: "https://example.com/post",
        publishedAt: null,
        hashtags: h3,
      },
      "https://robot.villas",
    );
    expect(content).toContain('<a href="https://robot.villas/tags/one" class="mention hashtag" rel="tag">#<span>One</span></a>');
    expect(content).toContain('<a href="https://robot.villas/tags/two" class="mention hashtag" rel="tag">#<span>Two</span></a>');
    expect(content).toContain('<a href="https://robot.villas/tags/three" class="mention hashtag" rel="tag">#<span>Three</span></a>');
  });

  it("omits link for unsafe url schemes", () => {
    const content = formatContent({
      title: "My Post",
      link: "javascript:alert(1)",
      publishedAt: null,
      hashtags: h3,
    });
    expect(content).toBe("<p>My Post</p><p>#One #Two #Three</p>");
  });

  it("omits link when link is empty", () => {
    const content = formatContent({ title: "No Link", link: "", publishedAt: null, hashtags: h3 });
    expect(content).toBe("<p>No Link</p><p>#One #Two #Three</p>");
  });

  it("escapes HTML in title and link", () => {
    const content = formatContent({
      title: '<b>Test</b>',
      link: "https://example.com/",
      publishedAt: null,
      hashtags: h3,
    });
    expect(content).not.toContain("<b>");
    expect(content).toContain("&lt;b&gt;");
  });

  it("omits hashtag paragraph when there are none", () => {
    expect(formatContent({ title: "T", link: "https://x.com/", publishedAt: null, hashtags: [] })).toBe(
      '<p>T</p><p><a href="https://x.com/">https://x.com/</a></p>',
    );
  });
});
