-- The network interface a machine's direct listener is on (`cotta connect --listen`), as its heartbeat reports it.
ALTER TABLE machines ADD COLUMN direct_interface TEXT;
