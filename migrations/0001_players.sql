CREATE TABLE players (
  firebase_uid TEXT PRIMARY KEY NOT NULL,
  username TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX players_username_nocase
  ON players(username COLLATE NOCASE);
