-- Account preferences are no longer kept in the cloud: each machine keeps its own defaults for new sessions
-- (docs: the cloud holds no account preferences).
DROP TABLE account_preferences;
