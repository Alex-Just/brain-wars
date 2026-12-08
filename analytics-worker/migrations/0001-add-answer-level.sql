-- Add the level played to every answer. Nullable: rows written before this
-- column existed (and events from older cached pages) keep an unknown level.
ALTER TABLE answers ADD COLUMN level INTEGER;
