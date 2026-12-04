ALTER TABLE players
  ADD COLUMN rank TEXT
    CHECK (rank IS NULL OR rank IN ('player', 'bt', 'yt', 'mod', 'admin', 'owner'));

ALTER TABLE players
  ADD COLUMN is_banned INTEGER NOT NULL DEFAULT 0
    CHECK (is_banned IN (0, 1));

ALTER TABLE players
  ADD COLUMN banned_until INTEGER;

ALTER TABLE players
  ADD COLUMN ban_reason TEXT;

ALTER TABLE players
  ADD COLUMN is_muted INTEGER NOT NULL DEFAULT 0
    CHECK (is_muted IN (0, 1));

ALTER TABLE players
  ADD COLUMN muted_until INTEGER;

ALTER TABLE players
  ADD COLUMN mute_reason TEXT;

CREATE TABLE moderation_log (
  id TEXT PRIMARY KEY NOT NULL,
  player_uid TEXT NOT NULL REFERENCES players(firebase_uid),
  action TEXT NOT NULL CHECK (action IN ('ban', 'unban', 'mute', 'unmute', 'rank')),
  reason TEXT,
  actor_uid TEXT NOT NULL REFERENCES players(firebase_uid),
  expires_at INTEGER,
  old_rank TEXT,
  new_rank TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX moderation_log_player_created
  ON moderation_log(player_uid, created_at DESC);

CREATE INDEX moderation_log_actor_created
  ON moderation_log(actor_uid, created_at DESC);
