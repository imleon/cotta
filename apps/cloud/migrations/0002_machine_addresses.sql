-- Direct connections (stage 5): where a machine's direct listener can be reached, from its latest heartbeat.
-- JSON array of { url, certificateFingerprint }; NULL until a heartbeat carries addresses.
ALTER TABLE machines ADD COLUMN addresses_json TEXT;
