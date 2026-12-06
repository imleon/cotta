-- Machines trust the account's apps by access grant: no machine reports the clients it trusts any more, and revoking
-- an app is account-wide (machines refuse its grants issued before the revocation). Every connection is direct, so
-- app_connections no longer says how.
DROP TABLE machine_clients;
ALTER TABLE machines DROP COLUMN clients_digest;

-- Only the account-wide revocations stay.
CREATE TABLE client_revocations_new (
  account_id TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);
INSERT INTO client_revocations_new (account_id, client_id, created_at_ms)
  SELECT account_id, client_id, created_at_ms FROM client_revocations WHERE machine_id IS NULL;
DROP TABLE client_revocations;
ALTER TABLE client_revocations_new RENAME TO client_revocations;
CREATE INDEX client_revocations_by_account ON client_revocations(account_id, client_id);

ALTER TABLE app_connections DROP COLUMN via;
