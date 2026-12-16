-- The latest time any manager saw each error class for an API and purpose,
-- so API usage can say why requests fail. A class is an HTTP status or a
-- fixed label, never a URL or provider message.
CREATE TABLE api_error_causes (
    provider TEXT NOT NULL,
    api TEXT NOT NULL,
    purpose TEXT NOT NULL,
    cause TEXT NOT NULL,
    last_at INTEGER NOT NULL,
    PRIMARY KEY (provider, api, purpose, cause)
) STRICT, WITHOUT ROWID;
