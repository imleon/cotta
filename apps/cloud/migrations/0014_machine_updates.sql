-- Updates the account asks a machine for (sent with heartbeat replies; the machine installs the release itself).
-- `updatable`: the machine's daemon said at its latest heartbeat that it can update itself. `update_version`: the
-- release last asked for, kept until the machine runs it or a newer request replaces it.
ALTER TABLE machines ADD COLUMN updatable INTEGER NOT NULL DEFAULT 0;
ALTER TABLE machines ADD COLUMN update_version TEXT;
ALTER TABLE machines ADD COLUMN update_requested_at_ms INTEGER;
