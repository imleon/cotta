-- Interfaces the account asked a machine to stop listening on (direct connections). Sent with heartbeat replies until
-- the machine no longer reports a listener there that was added at or before the request.
CREATE TABLE machine_listener_removals (
  machine_id TEXT NOT NULL REFERENCES machines(machine_id) ON DELETE CASCADE,
  interface TEXT NOT NULL,
  requested_at_ms INTEGER NOT NULL,
  PRIMARY KEY (machine_id, interface)
);
