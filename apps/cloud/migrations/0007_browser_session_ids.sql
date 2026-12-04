-- Browser sessions are listed and signed out from the console like apps: each gets an id (apps had one already),
-- a name from its browser (client_name) and when it was last used. Existing ones get an id now.
UPDATE account_sessions SET session_id = 'web_' || lower(hex(randomblob(9))) WHERE session_id IS NULL;
