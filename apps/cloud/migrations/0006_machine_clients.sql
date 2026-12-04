-- Cloud P1, per-machine authorization: what each machine reports about the clients it trusts (metadata only), and
-- revocations the account asked for, delivered to machines with their heartbeat replies. The cloud can only narrow
-- access: a revocation makes a machine stop trusting a client; nothing here can make a machine trust one.

-- The app's client key id, given at sign-in: revoking the app everywhere also revokes this key on every machine.
ALTER TABLE account_sessions ADD COLUMN client_id TEXT;

-- Replaced when a heartbeat reports a different list than last time (machines.clients_digest).
ALTER TABLE machines ADD COLUMN clients_digest TEXT;
CREATE TABLE machine_clients (
  machine_id TEXT NOT NULL REFERENCES machines(machine_id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  name TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  approved_at_ms INTEGER NOT NULL,
  revoked_at_ms INTEGER,
  PRIMARY KEY (machine_id, client_id)
);

-- machine_id NULL: every machine of the account, including ones registered later. Kept, so a machine offline when
-- it was asked gets it when it next reports in.
CREATE TABLE client_revocations (
  account_id TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  machine_id TEXT REFERENCES machines(machine_id) ON DELETE CASCADE,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX client_revocations_by_account ON client_revocations(account_id, client_id);
