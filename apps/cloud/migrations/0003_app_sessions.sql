-- Desktop app sign-in (stage 5): the app holds a bearer token, listed and revocable on the web. Browser sessions stay
-- cookie-only ('browser'); app sessions ('app') carry an id to revoke them by, the app's name and when it last called.
ALTER TABLE account_sessions ADD COLUMN kind TEXT NOT NULL DEFAULT 'browser' CHECK (kind IN ('browser', 'app'));
ALTER TABLE account_sessions ADD COLUMN session_id TEXT;
ALTER TABLE account_sessions ADD COLUMN client_name TEXT;
ALTER TABLE account_sessions ADD COLUMN last_used_at_ms INTEGER;
CREATE UNIQUE INDEX account_sessions_by_id ON account_sessions(session_id);

-- One-time codes the browser carries back to the app's loopback callback; exchanged once, with the PKCE verifier.
CREATE TABLE app_login_codes (
  code_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
  code_challenge TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL
);
