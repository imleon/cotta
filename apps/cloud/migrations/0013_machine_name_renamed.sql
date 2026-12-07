-- Whether the account renamed a machine: a renamed machine keeps its name; any other follows the host name its daemon
-- reports at each heartbeat.
ALTER TABLE machines ADD COLUMN renamed INTEGER NOT NULL DEFAULT 0;
