-- T09: repository creation. Public visibility is stored only as the default
-- role's view permission; repositories deliberately has no public flag.
-- owners are identified by repositories.owner_id (the owner role is created
-- for permission evaluation, not as the source of ownership).

CREATE TABLE IF NOT EXISTS repositories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  description TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_repositories_owner_id ON repositories(owner_id);

CREATE TABLE IF NOT EXISTS members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repository_id INTEGER NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (repository_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_members_user_id ON members(user_id);

-- priority is unique per repository (smaller = stronger). T09 creates
-- default(0), owner(1) and GUEST(100); arbitrary roles start at 10.
CREATE TABLE IF NOT EXISTS roles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repository_id INTEGER NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  priority INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (repository_id, priority),
  UNIQUE (repository_id, name)
);

CREATE TABLE IF NOT EXISTS member_roles (
  member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  role_id INTEGER NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  PRIMARY KEY (member_id, role_id)
);

-- Keeps the DBML shape (member_id, role_id) while enforcing that a member can
-- only hold roles of its own repository.
CREATE TRIGGER IF NOT EXISTS trg_member_roles_same_repository_insert
BEFORE INSERT ON member_roles
FOR EACH ROW
WHEN (SELECT repository_id FROM members WHERE id = NEW.member_id)
  <> (SELECT repository_id FROM roles WHERE id = NEW.role_id)
BEGIN
  SELECT RAISE(ABORT, 'member and role must belong to the same repository');
END;

CREATE TRIGGER IF NOT EXISTS trg_member_roles_same_repository_update
BEFORE UPDATE ON member_roles
FOR EACH ROW
WHEN (SELECT repository_id FROM members WHERE id = NEW.member_id)
  <> (SELECT repository_id FROM roles WHERE id = NEW.role_id)
BEGIN
  SELECT RAISE(ABORT, 'member and role must belong to the same repository');
END;

CREATE TABLE IF NOT EXISTS permissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- T09 only needs view; later tasks add their permissions to this master table.
INSERT OR IGNORE INTO permissions (key) VALUES ('view');

CREATE TABLE IF NOT EXISTS role_permissions (
  role_id INTEGER NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  permission_id INTEGER NOT NULL REFERENCES permissions(id),
  is_allowed INTEGER NOT NULL CHECK (is_allowed IN (0, 1)),
  PRIMARY KEY (role_id, permission_id)
);

-- The composite self-FK makes a child directory's parent belong to the same
-- repository (NULL parent_id = repository root, skipped by SQLite FKs).
CREATE TABLE IF NOT EXISTS directories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  parent_id INTEGER,
  repository_id INTEGER NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (repository_id, id),
  FOREIGN KEY (repository_id, parent_id) REFERENCES directories(repository_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_directories_one_root
  ON directories(repository_id) WHERE parent_id IS NULL;
CREATE INDEX IF NOT EXISTS idx_directories_parent ON directories(repository_id, parent_id);

-- Per-user idempotency for POST /api/repositories: the same actor and key
-- replay one response, another actor can use the same key independently.
-- The snapshot columns are the normalized request used for 409 comparison.
CREATE TABLE IF NOT EXISTS repository_create_requests (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL,
  repository_id INTEGER NOT NULL UNIQUE REFERENCES repositories(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  is_allowed INTEGER NOT NULL CHECK (is_allowed IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (user_id, idempotency_key)
);
