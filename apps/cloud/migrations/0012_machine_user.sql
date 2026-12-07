-- The OS user a machine's daemon runs as (each user of a host runs their own daemon, a machine of its own): shown as
-- user@name. From registration, then from every heartbeat; null for daemons that don't say.
ALTER TABLE machines ADD COLUMN os_user TEXT;
ALTER TABLE machine_registrations ADD COLUMN os_user TEXT;
