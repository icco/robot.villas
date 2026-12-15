import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";

const mockGenerateContent = vi.fn().mockRejectedValue(new Error("mock: no real API calls in tests"));
const mockConstructor = vi.fn();

vi.mock("@google/genai", () => ({
  GoogleGenAI: class {
    constructor(opts: unknown) {
      mockConstructor(opts);
    }
    models = {
      generateContent: mockGenerateContent,
    };
  },
  Type: {
    OBJECT: "OBJECT",
    ARRAY: "ARRAY",
    STRING: "STRING",
  },
}));

import {
  hashtagsForNoteBody,
  mergeHashtagCandidates,
  normalizeHashtagLabel,
  resetGeminiCooldown,
  resolveHashtags,
} from "../hashtags";
import { MAX_TAG_LEN, type BotConfig } from "../config";
import type { FeedEntry } from "../rss";

const baseBot: BotConfig = {
  feed_url: "https://example.com/feed.xml",
  display_name: "Test",
  summary: "Short summary for hashtag context.",
  webmentions: true,
};

function makeEntry(over: Partial<FeedEntry> & Pick<FeedEntry, "title">): FeedEntry {
  return {
    guid: "g",
    link: "",
    publishedAt: null,
    feedCategories: [],
    ...over,
  };
}

describe("hashtagsForNoteBody", () => {
  it("returns empty for legacy empty storage", () => {
    expect(hashtagsForNoteBody([])).toEqual([]);
  });

  it("normalizes and dedupes stored tags", () => {
    expect(hashtagsForNoteBody(["#A", "a", "B"])).toEqual(["A", "B"]);
  });
});

describe("mergeHashtagCandidates", () => {
  it("normalizes and dedupes raw strings only", () => {
    expect(mergeHashtagCandidates(["Tech", "#tech", "News"], 3)).toEqual(["Tech", "News"]);
  });
});

describe("normalizeHashtagLabel", () => {
  it("strips # and non-alphanumeric ASCII", () => {
    expect(normalizeHashtagLabel("  #Hello-World!  ")).toBe("HelloWorld");
  });

  it("returns null for empty after normalization", () => {
    expect(normalizeHashtagLabel("!!!")).toBeNull();
  });

  it("keeps a tag of exactly MAX_TAG_LEN and drops longer ones", () => {
    expect(normalizeHashtagLabel("a".repeat(MAX_TAG_LEN))).toBe("a".repeat(MAX_TAG_LEN));
    expect(normalizeHashtagLabel("a".repeat(MAX_TAG_LEN + 1))).toBeNull();
  });

  it("measures length after stripping, so punctuation doesn't count", () => {
    expect(normalizeHashtagLabel("Los Angeles Organizing 1984")).toBe("LosAngelesOrganizing1984");
    expect(
      normalizeHashtagLabel("Los Angeles Organizing Committee for the Olympic Games 1984"),
    ).toBeNull();
  });
});

describe("hashtag length limit", () => {
  it("skips over-length candidates but keeps the ones that follow", () => {
    expect(mergeHashtagCandidates(["b".repeat(40), "Tech", "News"], 3)).toEqual(["Tech", "News"]);
  });

  it("drops over-length tags stored before the limit existed", () => {
    expect(hashtagsForNoteBody(["losangelesorganizingcommitteefortheolympicgames1984", "news"]))
      .toEqual(["news"]);
  });
});

describe("resolveHashtags", () => {
  beforeEach(() => {
    // Ensure no Gemini env vars bleed in from the environment unless a test sets them.
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("GEMINI_PROJECT", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("falls back to feed categories when Gemini is not configured", async () => {
    const tags = await resolveHashtags(
      makeEntry({
        title: "T",
        feedCategories: ["rust", "lang", "systems", "extra"],
      }),
      "my_bot",
      baseBot,
      {},
    );
    expect(tags).toEqual(["rust", "lang", "systems"]);
  });

  it("falls back to default_hashtags when feed has no categories and Gemini is not configured", async () => {
    const tags = await resolveHashtags(makeEntry({ title: "Hello world today" }), "nyt_world", {
      ...baseBot,
      default_hashtags: ["World", "News"],
    });
    expect(tags).toEqual(["World", "News"]);
  });

  it("returns empty when no categories, defaults, or Gemini", async () => {
    const tags = await resolveHashtags(
      makeEntry({ title: "The quick brown fox", link: "https://example.com/x", feedCategories: [] }),
      "danluu",
      baseBot,
      { geminiApiKey: "" },
    );
    expect(tags).toEqual([]);
  });

  it("seeds pool from default_hashtags only (not categories) when Gemini is configured", async () => {
    mockGenerateContent.mockClear();
    // Gemini is "configured" but we expect it to fail; the pool should only contain defaults,
    // proving categories were not added directly.
    const tags = await resolveHashtags(
      makeEntry({
        title: "T",
        feedCategories: ["ShouldNotAppear", "AlsoNot"],
      }),
      "my_bot",
      { ...baseBot, default_hashtags: ["DefaultTag"] },
      { geminiApiKey: "fake-key-that-will-fail" },
    );
    // Gemini call will throw; we fall back to whatever is in the pool (defaults only).
    expect(mockGenerateContent).toHaveBeenCalledOnce();
    expect(tags).not.toContain("ShouldNotAppear");
    expect(tags).not.toContain("AlsoNot");
    expect(tags).toContain("DefaultTag");
  });

  it("pins the Gemini Developer API to v1beta, which the LiteLLM proxy serves", async () => {
    mockConstructor.mockClear();
    await resolveHashtags(makeEntry({ title: "T" }), "my_bot", baseBot, { geminiApiKey: "k" });
    expect(mockConstructor).toHaveBeenCalledWith(expect.objectContaining({ apiVersion: "v1beta" }));
  });
});

class FakeApiError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

const budgetError = () =>
  new FakeApiError(
    JSON.stringify({
      error: {
        message: "Budget has been exceeded! Key=alice Current cost: 29.26, Max budget: 20.0",
        type: "budget_exceeded",
        param: null,
        code: "400",
      },
    }),
    422,
  );

describe("resolveHashtags Gemini cooldown", () => {
  const callOnce = () =>
    resolveHashtags(makeEntry({ title: "T" }), "my_bot", { ...baseBot, default_hashtags: ["D"] }, {
      geminiApiKey: "k",
    });

  beforeEach(() => {
    vi.useFakeTimers();
    resetGeminiCooldown();
    mockGenerateContent.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetGeminiCooldown();
    mockGenerateContent.mockReset();
    mockGenerateContent.mockRejectedValue(new Error("mock: no real API calls in tests"));
  });

  it("stops calling Gemini after budget_exceeded and resumes after an hour", async () => {
    mockGenerateContent.mockRejectedValue(budgetError());
    expect(await callOnce()).toEqual(["D"]);
    expect(await callOnce()).toEqual(["D"]);
    expect(mockGenerateContent).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(59 * 60 * 1000);
    await callOnce();
    expect(mockGenerateContent).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(2 * 60 * 1000);
    mockGenerateContent.mockResolvedValue({ text: '{"tags":["Tech","News"]}' });
    expect(await callOnce()).toEqual(["D", "Tech", "News"]);
    expect(mockGenerateContent).toHaveBeenCalledTimes(2);
  });

  it("uses a shorter cooldown for 429", async () => {
    mockGenerateContent.mockRejectedValue(new FakeApiError('{"error":{"message":"slow down"}}', 429));
    await callOnce();
    await callOnce();
    expect(mockGenerateContent).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(5 * 60 * 1000 + 1);
    await callOnce();
    expect(mockGenerateContent).toHaveBeenCalledTimes(2);
  });

  it("does not let a later 429 shorten a budget cooldown", async () => {
    mockGenerateContent.mockRejectedValueOnce(budgetError());
    mockGenerateContent.mockRejectedValueOnce(new FakeApiError("{}", 429));
    await Promise.all([callOnce(), callOnce()]);
    expect(mockGenerateContent).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(10 * 60 * 1000);
    await callOnce();
    expect(mockGenerateContent).toHaveBeenCalledTimes(2);
  });

  it("keeps calling Gemini after other errors", async () => {
    mockGenerateContent.mockRejectedValue(new FakeApiError('{"error":{"message":"boom"}}', 500));
    await callOnce();
    mockGenerateContent.mockRejectedValue(new Error("network down"));
    await callOnce();
    await callOnce();
    expect(mockGenerateContent).toHaveBeenCalledTimes(3);
  });
});
