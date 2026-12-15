import { GoogleGenAI, Type } from "@google/genai";
import { getLogger } from "@logtape/logtape";
import { MAX_TAG_LEN, type BotConfig } from "./config";
import type { FeedEntry } from "./rss";

const logger = getLogger(["robot-villas", "hashtags"]);

/** Max hashtags per note (stored and rendered). */
export const MAX_TAGS = 3;
const GEMINI_DEFAULT_MODEL = "gemini-2.5-flash-lite";
const BUDGET_COOLDOWN_MS = 60 * 60 * 1000;
const RATE_LIMIT_COOLDOWN_MS = 5 * 60 * 1000;

let geminiCooldownUntil = 0;

export function resetGeminiCooldown(): void {
  geminiCooldownUntil = 0;
}

/** LiteLLM rejects over-budget keys with 422 `budget_exceeded`; @google/genai's ApiError carries the body in `message`. */
function cooldownFor(e: unknown): { ms: number; reason: string } | null {
  if (!(e instanceof Error) || !("status" in e) || typeof e.status !== "number") {
    return null;
  }
  if (e.message.includes("budget_exceeded")) {
    return { ms: BUDGET_COOLDOWN_MS, reason: "budget_exceeded" };
  }
  if (e.status === 429) {
    return { ms: RATE_LIMIT_COOLDOWN_MS, reason: "rate_limited" };
  }
  return null;
}

/**
 * Normalizes a candidate label to a Mastodon-safe hashtag token (no leading #).
 * Returns null past MAX_TAG_LEN: truncating a long label just yields a mangled
 * word ("LosAngelesOrganizingCommitteeFo"), which is worse than no tag.
 */
export function normalizeHashtagLabel(raw: string): string | null {
  let s = raw.trim().replace(/^#+/u, "");
  if (!s) {
    return null;
  }
  s = s.normalize("NFKD").replace(/\p{M}/gu, "");
  s = s.replace(/[^a-zA-Z0-9_]/g, "");
  if (!s || s.length > MAX_TAG_LEN) {
    return null;
  }
  return s;
}

function dedupePush(pool: string[], next: string): void {
  const lower = next.toLowerCase();
  if (pool.some((t) => t.toLowerCase() === lower)) {
    return;
  }
  pool.push(next);
}

/** Stored tags may predate current rules, so re-normalize them on read. */
export function hashtagsForNoteBody(stored: string[]): string[] {
  const pool: string[] = [];
  for (const s of stored) {
    const n = normalizeHashtagLabel(s);
    if (n) {
      dedupePush(pool, n);
    }
    if (pool.length >= MAX_TAGS) {
      break;
    }
  }
  return pool;
}

/** Normalize, dedupe, and cap candidate labels at `max`. */
export function mergeHashtagCandidates(rawStrings: string[], max = MAX_TAGS): string[] {
  const pool: string[] = [];
  for (const s of rawStrings) {
    const n = normalizeHashtagLabel(s);
    if (n) {
      dedupePush(pool, n);
    }
    if (pool.length >= max) {
      return pool.slice(0, max);
    }
  }
  return pool.slice(0, max);
}

function parseTagsObject(raw: string): string[] {
  const data = JSON.parse(raw) as { tags?: unknown };
  if (!Array.isArray(data.tags)) {
    throw new Error("missing tags array in Gemini response");
  }
  return data.tags.filter((x): x is string => typeof x === "string");
}

function parseGeminiTagsJson(text: string): string[] {
  const trim = text.trim();
  try {
    return parseTagsObject(trim);
  } catch (e) {
    logger.debug("parseGeminiTagsJson: raw parse failed, trying object extract: {error}", { error: e });
  }
  // 2. Extract first {...} block (handles "Here is the JSON: {...}" prose prefix)
  const match = trim.match(/\{[\s\S]*\}/);
  if (match) {
    return parseTagsObject(match[0]);
  }
  throw new Error(`no JSON object found in Gemini response: ${trim.slice(0, 100)}`);
}

async function geminiSuggestMissingTags(params: {
  need: number;
  apiKey?: string;
  project?: string;
  location?: string;
  model: string;
  botUsername: string;
  bot: BotConfig;
  entry: FeedEntry;
}): Promise<string[]> {
  const { need, apiKey, project, location, model, botUsername, bot, entry } = params;
  if (need <= 0) {
    return [];
  }

  const context = {
    bot_username: botUsername,
    bot: {
      feed_url: bot.feed_url,
      display_name: bot.display_name,
      summary: bot.summary,
      default_hashtags: bot.default_hashtags ?? [],
    },
    entry: {
      guid: entry.guid,
      title: entry.title,
      link: entry.link,
      published_at: entry.publishedAt instanceof Date && !Number.isNaN(entry.publishedAt.getTime())
        ? entry.publishedAt.toISOString()
        : null,
      categories: entry.feedCategories,
    },
  };

  const prompt = `You are an experienced social-media content strategist. \
Given the JSON below describing a Fediverse mirroring bot and one RSS/Atom item, suggest exactly ${need} distinct hashtags.

Strategy:
- Analyze the entry title, categories, and bot summary to identify key themes, topics, and sentiments.
- Curate tags that are varied in popularity: mix broadly trending tags (high reach) with specific niche tags (targeted engagement) so the post is discoverable by both large and focused audiences.
- Align tags with the bot's identity and typical content (feed URL, display name, summary, default hashtags) to fit its overall social-media strategy.

Format rules:
- Each tag MUST be a single common word or well-known short compound (e.g. "Tech", "OpenSource", "Science", "Music").
- Maximum ${MAX_TAG_LEN} characters per tag (longer tags are discarded). Prefer tags under 15 characters.
- ASCII letters, digits, underscore only; CamelCase; no # or spaces inside a tag.
- Use recognizable topic tags, NOT article-specific phrases or proper nouns from the title.

${JSON.stringify(context, null, 2)}

Respond with JSON only: {"tags":["Tag",...]} with exactly ${need} strings.`;

  const ai = project
    ? new GoogleGenAI({ vertexai: true, project, location: location ?? "us-central1" })
    : new GoogleGenAI({ apiKey: apiKey!, apiVersion: "v1beta" });
  const response = await ai.models.generateContent({
    model,
    contents: prompt,
    config: {
      maxOutputTokens: 128,
      temperature: 0.3,
      responseMimeType: "application/json",
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          tags: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
        },
        required: ["tags"],
      },
    },
  });

  const text = response.text;
  if (!text) {
    throw new Error("empty Gemini response");
  }
  return parseGeminiTagsJson(text);
}

export interface ResolveHashtagsOptions {
  geminiApiKey?: string;
  geminiModel?: string;
  geminiProject?: string;
  geminiLocation?: string;
}

/**
 * Up to MAX_TAGS labels. When Gemini is available, feed categories are used only as
 * context in the Gemini prompt (not added directly to the pool); default_hashtags always
 * seed the pool. Without Gemini, falls back to categories + defaults as direct hashtags.
 */
export async function resolveHashtags(
  entry: FeedEntry,
  botUsername: string,
  bot: BotConfig,
  opts: ResolveHashtagsOptions = {},
): Promise<string[]> {
  const apiKey = opts.geminiApiKey ?? process.env.GEMINI_API_KEY;
  const model = opts.geminiModel ?? process.env.GEMINI_MODEL ?? GEMINI_DEFAULT_MODEL;
  const project = opts.geminiProject ?? process.env.GEMINI_PROJECT;
  const location = opts.geminiLocation ?? process.env.GEMINI_LOCATION;
  const hasGemini = !!(apiKey || project);

  if (!hasGemini || !bot.feed_url) {
    // Without Gemini, use feed categories and defaults directly.
    return mergeHashtagCandidates(
      [...entry.feedCategories, ...(bot.default_hashtags ?? [])],
      MAX_TAGS,
    );
  }

  const pool = mergeHashtagCandidates(bot.default_hashtags ?? [], MAX_TAGS);
  const need = MAX_TAGS - pool.length;
  if (need <= 0) {
    return pool;
  }

  if (Date.now() < geminiCooldownUntil) {
    logger.debug("Skipping Gemini hashtag fill during cooldown");
    return pool;
  }

  try {
    const more = await geminiSuggestMissingTags({
      need,
      apiKey,
      project,
      location,
      model,
      botUsername,
      bot,
      entry,
    });
    return mergeHashtagCandidates([...pool, ...more], MAX_TAGS);
  } catch (e) {
    const cooldown = cooldownFor(e);
    if (cooldown) {
      geminiCooldownUntil = Math.max(geminiCooldownUntil, Date.now() + cooldown.ms);
      logger.warn("Gemini {reason}; skipping hashtag fill until {until}: {error}", {
        reason: cooldown.reason,
        until: new Date(geminiCooldownUntil).toISOString(),
        error: e,
      });
    } else {
      logger.warn("Gemini hashtag fill failed: {error}", { error: e });
    }
  }

  return pool;
}
