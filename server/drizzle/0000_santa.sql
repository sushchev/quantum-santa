CREATE TABLE rooms (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  admin_hash TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  drawn_at TEXT,
  source TEXT,
  assignments TEXT,
  CHECK ((drawn_at IS NULL AND source IS NULL AND assignments IS NULL)
      OR (drawn_at IS NOT NULL AND source IS NOT NULL AND assignments IS NOT NULL AND json_valid(assignments)))
);
--> statement-breakpoint
CREATE TABLE participants (
  room_id TEXT NOT NULL REFERENCES rooms(id),
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  name_key TEXT NOT NULL,
  wish TEXT NOT NULL,
  PRIMARY KEY (room_id, id),
  UNIQUE (room_id, name_key)
);
--> statement-breakpoint
CREATE TRIGGER santa_join_revision AFTER INSERT ON participants
BEGIN
  UPDATE rooms SET revision = revision + 1 WHERE id = NEW.room_id;
END;
--> statement-breakpoint
CREATE TRIGGER santa_remove_revision AFTER DELETE ON participants
BEGIN
  UPDATE rooms SET revision = revision + 1 WHERE id = OLD.room_id;
END;
