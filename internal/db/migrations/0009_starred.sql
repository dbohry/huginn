-- Articles a user has marked as favorites. They are kept when a feed is trimmed to
-- its newest articles, and listed on their own.
ALTER TABLE items ADD COLUMN is_starred INTEGER NOT NULL DEFAULT 0 CHECK (is_starred IN (0, 1));

CREATE INDEX items_starred ON items (published_at DESC, id DESC) WHERE is_starred = 1;
