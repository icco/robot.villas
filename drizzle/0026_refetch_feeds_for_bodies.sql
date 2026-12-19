-- Refetch every feed in full once so entries still listed get their bodies.
UPDATE feed_poll_status
SET etag = NULL, last_modified = NULL
WHERE etag IS NOT NULL OR last_modified IS NOT NULL;
