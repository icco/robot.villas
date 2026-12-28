import { sql } from "drizzle-orm";
import { boolean, index, integer, jsonb, pgEnum, pgTable, text, timestamp, unique, uniqueIndex } from "drizzle-orm/pg-core";

export const feedEntries = pgTable(
  "feed_entries",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    botUsername: text("bot_username").notNull(),
    guid: text().notNull(),
    url: text().notNull(),
    title: text().notNull(),
    publishedAt: timestamp("published_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    likeCount: integer("like_count").notNull().default(0),
    boostCount: integer("boost_count").notNull().default(0),
    /** Hashtag labels without the leading #; at most MAX_TAGS, possibly none. */
    hashtags: jsonb("hashtags").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "date" }),
    /** Article URL after redirects; webmentions name it as `target`, so pages must link this exact string. */
    webmentionTarget: text("webmention_target"),
  },
  (t) => [
    unique().on(t.botUsername, t.guid),
    // Must match tagFilter in db.ts, or tag pages scan every post.
    index("feed_entries_hashtags_lower_idx").using("gin", sql`(lower(${t.hashtags}::text)::jsonb)`).where(sql`${t.deletedAt} IS NULL`),
    // Partial index for chronological pagination across all non-deleted posts
    index("feed_entries_published_at_idx")
      .on(sql`coalesce(${t.publishedAt}, ${t.createdAt}) desc`, t.id.desc().nullsFirst())
      .where(sql`${t.deletedAt} IS NULL`),
  ],
);

/** Latest body each feed served for an entry, kept after the item drops out of the feed. */
export const feedEntryBodies = pgTable("feed_entry_bodies", {
  entryId: integer("entry_id").primaryKey().references(() => feedEntries.id, { onDelete: "cascade" }),
  /** HTML as the feed sent it, unsanitized. */
  content: text().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
});

export const actorKeypairs = pgTable("actor_keypairs", {
  botUsername: text("bot_username").primaryKey(),
  publicKey: jsonb("public_key").notNull(),
  privateKey: jsonb("private_key").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "date" }),
});

/** Activity IDs remain recorded after Undo so delayed/replayed deliveries cannot revive them. */
export const reactions = pgTable("reactions", {
  activityId: text("activity_id").primaryKey(),
  actorId: text("actor_id").notNull(),
  entryId: integer("entry_id").notNull().references(() => feedEntries.id),
  kind: text().$type<"like" | "boost" | "emoji">().notNull(),
  content: text().notNull().default(""),
  undoneAt: timestamp("undone_at", { withTimezone: true, mode: "date" }),
  /** Public path segment for the reaction's webmention source page; null on rows from before that page existed. */
  pageId: text("page_id"),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }),
  /** False for a followers-only boost, which must not be named publicly or forwarded. */
  isPublic: boolean("is_public"),
}, (t) => [
  uniqueIndex("reactions_active_unique").on(t.actorId, t.entryId, t.kind, t.content).where(sql`${t.undoneAt} IS NULL`),
  uniqueIndex("reactions_page_id_unique").on(t.pageId),
  index("reactions_entry_id_idx").on(t.entryId),
]);

/** Profile cache for accounts that react to bot posts, used by post pages and webmentions. */
export const remoteActors = pgTable("remote_actors", {
  actorId: text("actor_id").primaryKey(),
  name: text().notNull(),
  profileUrl: text("profile_url").notNull(),
  iconUrl: text("icon_url"),
  /** Why the account must not be named or forwarded; null when it may be. */
  excludedReason: text("excluded_reason").$type<"automated" | "nobridge" | "nobot" | "undiscoverable">(),
  fetchedAt: timestamp("fetched_at", { withTimezone: true, mode: "date" }).notNull(),
});

/** Transactional intent to submit one immutable post to one destination inbox. */
export const publications = pgTable("publications", {
  id: integer().primaryKey().generatedAlwaysAsIdentity(),
  entryId: integer("entry_id").notNull().references(() => feedEntries.id),
  actorId: text("actor_id").notNull(),
  inboxUrl: text("inbox_url").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  queuedAt: timestamp("queued_at", { withTimezone: true, mode: "date" }),
  cancelledAt: timestamp("cancelled_at", { withTimezone: true, mode: "date" }),
  attempts: integer().notNull().default(0),
  lastError: text("last_error"),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
}, (t) => [
  unique().on(t.entryId, t.inboxUrl),
  index("publications_queued_at_idx").on(t.queuedAt).where(sql`${t.queuedAt} IS NOT NULL`),
  index("publications_pending_idx").on(t.nextAttemptAt).where(sql`${t.queuedAt} IS NULL AND ${t.cancelledAt} IS NULL`),
]);

/** Retained after removal to avoid repeat announcements. */
export const botRegistrations = pgTable("bot_registrations", {
  botUsername: text("bot_username").primaryKey(),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  announcedAt: timestamp("announced_at", { withTimezone: true, mode: "date" }),
});

export const followers = pgTable(
  "followers",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    botUsername: text("bot_username").notNull(),
    followerId: text("follower_id").notNull(),
    followId: text("follow_id").notNull(),
    sharedInboxUrl: text("shared_inbox_url"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "date" }),
  },
  (t) => [unique().on(t.botUsername, t.followerId)],
);

export const following = pgTable(
  "following",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    botUsername: text("bot_username").notNull(),
    handle: text().notNull(),
    targetActorId: text("target_actor_id"),
    followActivityId: text("follow_activity_id"),
    status: text().notNull().default("pending"),
    /** When `status` last changed; null if never stamped. */
    statusChangedAt: timestamp("status_changed_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "date" }),
  },
  (t) => [unique().on(t.botUsername, t.handle)],
);

export const relayStatusEnum = pgEnum("relay_status", [
  "pending",
  "accepted",
  "rejected",
]);

export const relays = pgTable(
  "relays",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    botUsername: text("bot_username").notNull(),
    url: text().notNull(),
    inboxUrl: text("inbox_url"),
    actorId: text("actor_id"),
    status: relayStatusEnum().notNull().default("pending"),
    /** When `status` last changed; null if never stamped. Drives the Reject cooldown. */
    statusChangedAt: timestamp("status_changed_at", { withTimezone: true, mode: "date" }),
    followActivityId: text("follow_activity_id"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "date" }),
  },
  (t) => [unique().on(t.botUsername, t.url)],
);

/** Last HTTP poll outcome per bot RSS feed (keyed by bot username). */
export const feedPollStatus = pgTable("feed_poll_status", {
  botUsername: text("bot_username").primaryKey(),
  lastCheckedAt: timestamp("last_checked_at", { withTimezone: true, mode: "date" }).notNull(),
  /** Status of a fully read response; null when the request or reading its body failed, including robots.txt blocks. */
  lastHttpStatus: integer("last_http_status"),
  /** Null when the last poll completed successfully at HTTP + parse level. */
  lastError: text("last_error"),
  /** `ETag` from the last 200/304, sent back as `If-None-Match` for conditional GET. */
  etag: text("etag"),
  /** `Last-Modified` from the last 200/304, sent back as `If-Modified-Since`. */
  lastModified: text("last_modified"),
  /** Set after a 429 (its `Retry-After`, else 1 hour); the poller skips the feed until then. */
  nextPollAt: timestamp("next_poll_at", { withTimezone: true, mode: "date" }),
  /** Last fetch that parsed (or 304'd) and committed every new entry. */
  lastSuccessAt: timestamp("last_success_at", { withTimezone: true, mode: "date" }),
  /** Lease so only one replica fetches a feed at a time. */
  claimedUntil: timestamp("claimed_until", { withTimezone: true, mode: "date" }),
  /** Identifies the lease holder so a stale worker cannot write after losing it. */
  claimToken: text("claim_token"),
});

/** Durable record that a deployment's startup job was enqueued, beyond the queue's dedup window. */
export const maintenanceRuns = pgTable("maintenance_runs", {
  deployment: text().notNull(),
  job: text().notNull(),
  enqueuedAt: timestamp("enqueued_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
}, (t) => [unique().on(t.deployment, t.job)]);
