-- Account preferences (stage 4, step 5d): the user's defaults for new sessions, synced to apps and machines.
-- One row per account once saved; `version` grows with every save so machines can tell what they have.
CREATE TABLE account_preferences (
  account_id TEXT PRIMARY KEY REFERENCES accounts(account_id) ON DELETE CASCADE,
  preferences_json TEXT NOT NULL,
  version INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
