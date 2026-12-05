-- How each signed-in app reaches the account's machines (local, SSH or direct), as the app last reported it.
CREATE TABLE app_connections (
  account_id TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  machine_id TEXT NOT NULL REFERENCES machines(machine_id) ON DELETE CASCADE,
  via TEXT NOT NULL,
  connected INTEGER NOT NULL,
  reported_at_ms INTEGER NOT NULL,
  last_connected_at_ms INTEGER,
  PRIMARY KEY (account_id, client_id, machine_id)
);
