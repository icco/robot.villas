import { Temporal as TemporalPolyfill } from "@js-temporal/polyfill";
import type { Context } from "@fedify/fedify";
import { Create, Hashtag, Note, PUBLIC_COLLECTION, type Recipient } from "@fedify/vocab";
import escapeHtml from "escape-html";
import { getLogger } from "@logtape/logtape";
import { partitionBlockedRecipients } from "./blocklist";
import type { BotConfig } from "./config";
import { getAcceptedRelays, getExistingGuids, getFollowerRecipients, hasCompletedPoll, refreshEntryPublishedDates, upsertEntryBodies, type Db } from "./db";
import { storeEntryWithPublications } from "./publications";
import { resolveHashtags } from "./hashtags";
import type { FeedEntry } from "./rss";
import { safeParseUrl } from "./urls";
import { enqueuePostWebmention } from "./webmentions";
export { safeParseUrl } from "./urls";

const logger = getLogger(["robot-villas", "publisher"]);

export const MAX_TITLE_LENGTH = 2000;
export const MAX_URL_LENGTH = 2048;
export const MAX_GUID_LENGTH = 2048;
// Older posts would land in followers' timelines as stale noise, so they are stored but not delivered.
const MAX_DELIVERY_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export function truncateToMax(s: string, max: number): string {
  if (s.length <= max) {
    return s;
  }
  return s.slice(0, max);
}

export interface EntryLike {
  title: string;
  link: string;
  publishedAt: Date | null;
  /** Hashtag labels (no leading #), at most three. */
  hashtags: string[];
}

/**
 * Builds a Create(Note) activity. Uses entryId (our DB id) in the Note URI, not
 * the feed's guid, so feed data never shapes our object URIs.
 */
export function buildCreateActivity(
  botUsername: string,
  entryId: number,
  entry: EntryLike,
  baseUrl: string | URL,
): Create {
  const noteId = new URL(`/users/${botUsername}/posts/${entryId}`, baseUrl);
  const actorId = new URL(`/users/${botUsername}`, baseUrl);
  const followersId = new URL(`/users/${botUsername}/followers`, baseUrl);

  const hashtagTags = entry.hashtags
    .filter(Boolean)
    .map(
      (h) =>
        new Hashtag({
          href: new URL(`/tags/${encodeURIComponent(h.toLowerCase())}`, baseUrl),
          name: `#${h}`,
        }),
    );

  const note = new Note({
    id: noteId,
    attribution: actorId,
    // Unlisted keeps bot posts out of public timelines and search; followers still see them.
    to: followersId,
    cc: PUBLIC_COLLECTION,
    content: formatContent(entry, baseUrl),
    mediaType: "text/html",
    url: safeParseUrl(entry.link),
    published: entry.publishedAt
      ? (TemporalPolyfill.Instant.from(
          entry.publishedAt.toISOString(),
        ) as unknown as Temporal.Instant)
      : undefined,
    tags: hashtagTags,
  });

  return new Create({
    id: new URL(`${noteId.href}#activity`),
    actor: actorId,
    object: note,
    tos: [followersId],
    ccs: [PUBLIC_COLLECTION],
  });
}

export interface PublishResult {
  stored: number;
  skipped: number;
  deferred: number;
}

export async function getPublishRecipients(
  db: Db,
  botUsername: string,
  blockedInstances: ReadonlySet<string> = new Set(),
) {
  const followerRows = await getFollowerRecipients(db, botUsername);
  const allFollowerRecipients: Recipient[] = followerRows
    .filter((f) => f.sharedInboxUrl)
    .map((f) => ({
      id: new URL(f.followerId),
      inboxId: new URL(f.sharedInboxUrl!),
      endpoints: null,
    }));
  const relays = await getAcceptedRelays(db);
  const allRelayRecipients: Recipient[] = relays
    .filter((r) => r.inboxUrl && r.actorId)
    .map((r) => ({
      id: new URL(r.actorId!),
      inboxId: new URL(r.inboxUrl!),
      endpoints: null,
    }));

  // Also filtered here: a host blocked after it followed still has follower rows.
  const followers = partitionBlockedRecipients(allFollowerRecipients, blockedInstances);
  const relayed = partitionBlockedRecipients(allRelayRecipients, blockedInstances);
  const followerRecipients = followers.allowed;
  const relayRecipients = relayed.allowed;
  const blockedHosts = [...new Set([...followers.blockedHosts, ...relayed.blockedHosts])];
  if (blockedHosts.length > 0) {
    // Counted, not silent: a blocklist that quietly eats deliveries looks
    // exactly like a delivery bug.
    logger.info("Skipping {count} blocked recipient(s) for {identifier}: {hosts}", {
      identifier: botUsername,
      count: followers.blockedHosts.length + relayed.blockedHosts.length,
      hosts: blockedHosts.join(", "),
    });
  }

  return { followerRecipients, relayRecipients };
}

/** Success means Fedify queued all sends; its queue handles network retries. */
export async function sendCreateActivity(
  ctx: Context<void>,
  botUsername: string,
  create: Create,
  { followerRecipients, relayRecipients }: Awaited<ReturnType<typeof getPublishRecipients>>,
): Promise<boolean> {
  let success = true;
  if (followerRecipients.length > 0) {
    try {
      await ctx.sendActivity({ identifier: botUsername }, followerRecipients, create);
    } catch (error) {
      success = false;
      logger.error("Failed to send to followers for {botUsername}: {error}", { botUsername, error });
    }
  }
  for (const relay of relayRecipients) {
    try {
      await ctx.sendActivity({ identifier: botUsername }, relay, create);
    } catch (error) {
      success = false;
      logger.error("Failed to send to relay {relayId}: {error}", { relayId: relay.id?.href, error });
    }
  }
  return success;
}

export async function publishNewEntries(
  ctx: Context<void>,
  db: Db,
  botUsername: string,
  _domain: string,
  entries: FeedEntry[],
  bot: BotConfig,
  blockedInstances: ReadonlySet<string> = new Set(),
): Promise<PublishResult> {
  let stored = 0;
  let skipped = 0;
  let deferred = 0;
  const now = Date.now();
  const publishedEntries = entries.filter((entry) => {
    if (entry.publishedAt && entry.publishedAt.getTime() > now) {
      skipped++;
      deferred++;
      return false;
    }
    return true;
  });
  const recipients = await getPublishRecipients(db, botUsername, blockedInstances);
  // A new bot's first fetch is its back catalog: store it, but only deliver later posts.
  const pastBackCatalog = await hasCompletedPoll(db, botUsername);
  const deliverTo = pastBackCatalog
    ? [...recipients.followerRecipients, ...recipients.relayRecipients]
    : [];

  const truncatedEntries = publishedEntries.map((entry) => ({
    entry,
    guid: truncateToMax(entry.guid, MAX_GUID_LENGTH),
    url: truncateToMax(entry.link, MAX_URL_LENGTH),
    title: truncateToMax(entry.title, MAX_TITLE_LENGTH),
  }));
  // Existing GUIDs must still receive date corrections, but never a new Create.
  await refreshEntryPublishedDates(db, botUsername, truncatedEntries.map(({ entry, guid }) => ({
    guid, publishedAt: entry.publishedAt,
  })));
  const existingGuids = await getExistingGuids(
    db,
    botUsername,
    [...new Set(truncatedEntries.map((e) => e.guid))],
  );

  for (const { entry, guid, url, title } of truncatedEntries) {
    if (existingGuids.has(guid)) {
      skipped++;
      continue;
    }
    // Skip a guid repeated later in this feed before resolving hashtags for it twice.
    existingGuids.add(guid);

    const hashtags = await resolveHashtags(
      { ...entry, title, link: url },
      botUsername,
      bot,
    );

    const backdated = entry.publishedAt !== null && now - entry.publishedAt.getTime() > MAX_DELIVERY_AGE_MS;
    const entryId = await storeEntryWithPublications(
      db,
      botUsername,
      guid,
      url,
      title,
      entry.publishedAt,
      [...hashtags],
      backdated ? [] : deliverTo,
    );

    if (entryId === null) {
      skipped++;
      continue;
    }

    stored++;
    if (pastBackCatalog && !backdated) {
      await enqueuePostWebmention(ctx, entryId).catch((error) => {
        logger.warn("Could not enqueue webmention for entry {entryId}: {error}", { entryId, error });
      });
    }
  }

  // After the loop so new entries exist; covers known guids too, which backfills and tracks edits.
  await upsertEntryBodies(db, botUsername, truncatedEntries.flatMap(({ entry, guid }) =>
    entry.content ? [{ guid, content: entry.content }] : []));

  return { stored, skipped, deferred };
}

export function formatContent(entry: EntryLike, baseUrl?: string | URL): string {
  const safeUrl = safeParseUrl(entry.link);
  const tags = entry.hashtags.filter(Boolean);
  const tagsHtml =
    tags.length > 0
      ? `<p>${tags
          .map((h) => {
            const escaped = escapeHtml(h);
            if (baseUrl) {
              const tagHref = new URL(`/tags/${encodeURIComponent(h.toLowerCase())}`, baseUrl).href;
              return `<a href="${escapeHtml(tagHref)}" class="mention hashtag" rel="tag">#<span>${escaped}</span></a>`;
            }
            return `#${escaped}`;
          })
          .join(" ")}</p>`
      : "";
  if (safeUrl) {
    const href = safeUrl.href;
    return `<p>${escapeHtml(entry.title)}</p><p><a href="${escapeHtml(href)}">${escapeHtml(href)}</a></p>${tagsHtml}`;
  }
  return `<p>${escapeHtml(entry.title)}</p>${tagsHtml}`;
}
