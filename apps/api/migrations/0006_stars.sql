-- T43: one star row per user and repository. The composite primary key is the
-- idempotency guard: starring again cannot create a second row, unstarring
-- again deletes nothing.

CREATE TABLE IF NOT EXISTS stars (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  repository_id INTEGER NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, repository_id)
);
CREATE INDEX IF NOT EXISTS idx_stars_repository_id ON stars(repository_id);
