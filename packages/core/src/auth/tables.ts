/**
 * Accounts and tokens. The first group is better-auth's schema under our naming: `adapter.ts` turns
 * model `oauthClient`, field `clientId` into `auth_oauth_client.client_id`. A test checks that every
 * field better-auth knows has a column, so an upgrade that adds one fails there and not in production.
 *
 * Append-only, like the other migrations.
 */
export const AUTH_TABLES: string[][] = [
  [
    `CREATE TABLE auth_user (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE,
      email_verified INTEGER NOT NULL, image TEXT, is_admin INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE UNIQUE INDEX auth_user_one_admin ON auth_user (is_admin) WHERE is_admin = 1`,
    `CREATE TABLE auth_session (
      id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, user_id TEXT NOT NULL, expires_at TEXT NOT NULL,
      ip_address TEXT, user_agent TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE INDEX auth_session_by_user ON auth_session (user_id)`,
    `CREATE TABLE auth_account (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL, provider_id TEXT NOT NULL, user_id TEXT NOT NULL,
      access_token TEXT, refresh_token TEXT, id_token TEXT, access_token_expires_at TEXT,
      refresh_token_expires_at TEXT, scope TEXT, password TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (provider_id, account_id))`,
    `CREATE INDEX auth_account_by_user ON auth_account (user_id)`,
    `CREATE TABLE auth_verification (
      id TEXT PRIMARY KEY, identifier TEXT NOT NULL, value TEXT NOT NULL, expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE INDEX auth_verification_by_identifier ON auth_verification (identifier)`,
    `CREATE TABLE auth_oauth_client (
      id TEXT PRIMARY KEY, client_id TEXT NOT NULL UNIQUE, client_secret TEXT, client_discovery_id TEXT,
      disabled INTEGER, skip_consent INTEGER, enable_end_session INTEGER, subject_type TEXT, scopes TEXT,
      client_credentials_scopes TEXT, user_id TEXT, created_at TEXT, updated_at TEXT, name TEXT, uri TEXT,
      icon TEXT, contacts TEXT, tos TEXT, policy TEXT, software_id TEXT, software_version TEXT,
      software_statement TEXT, redirect_uris TEXT NOT NULL, post_logout_redirect_uris TEXT,
      backchannel_logout_uri TEXT, backchannel_logout_session_required INTEGER,
      token_endpoint_auth_method TEXT, application_type TEXT, jwks TEXT, jwks_uri TEXT, grant_types TEXT,
      response_types TEXT, require_pkce INTEGER, dpop_bound_access_tokens INTEGER, reference_id TEXT,
      metadata TEXT)`,
    `CREATE TABLE auth_oauth_resource (
      id TEXT PRIMARY KEY, identifier TEXT NOT NULL UNIQUE, name TEXT NOT NULL, access_token_ttl INTEGER,
      refresh_token_ttl INTEGER, signing_algorithm TEXT, signing_key_id TEXT, allowed_scopes TEXT,
      custom_claims TEXT, dpop_bound_access_tokens_required INTEGER, disabled INTEGER, created_at TEXT,
      updated_at TEXT, policy_version INTEGER, metadata TEXT)`,
    `CREATE TABLE auth_oauth_client_resource (
      id TEXT PRIMARY KEY, client_id TEXT NOT NULL, resource_id TEXT NOT NULL, metadata TEXT,
      created_at TEXT, UNIQUE (client_id, resource_id))`,
    `CREATE TABLE auth_oauth_refresh_token (
      id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, client_id TEXT NOT NULL, session_id TEXT,
      user_id TEXT NOT NULL, reference_id TEXT, authorization_code_id TEXT, resources TEXT,
      requested_user_info_claims TEXT, expires_at TEXT, created_at TEXT, revoked TEXT, rotated_at TEXT,
      rotation_replay_response TEXT, rotation_replay_expires_at TEXT, auth_time TEXT, confirmation TEXT,
      scopes TEXT NOT NULL)`,
    `CREATE INDEX auth_oauth_refresh_token_by_user ON auth_oauth_refresh_token (user_id, client_id)`,
    `CREATE INDEX auth_oauth_refresh_token_by_session ON auth_oauth_refresh_token (session_id)`,
    `CREATE INDEX auth_oauth_refresh_token_by_code ON auth_oauth_refresh_token (authorization_code_id)`,
    `CREATE TABLE auth_oauth_access_token (
      id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, client_id TEXT NOT NULL, session_id TEXT,
      user_id TEXT, reference_id TEXT, authorization_code_id TEXT, resources TEXT,
      requested_user_info_claims TEXT, refresh_id TEXT, expires_at TEXT, created_at TEXT, revoked TEXT,
      confirmation TEXT, scopes TEXT NOT NULL)`,
    `CREATE INDEX auth_oauth_access_token_by_user ON auth_oauth_access_token (user_id, client_id)`,
    `CREATE INDEX auth_oauth_access_token_by_session ON auth_oauth_access_token (session_id)`,
    `CREATE INDEX auth_oauth_access_token_by_code ON auth_oauth_access_token (authorization_code_id)`,
    // `last_used_at` is ours; better-auth does not see it.
    `CREATE TABLE auth_oauth_consent (
      id TEXT PRIMARY KEY, client_id TEXT NOT NULL, user_id TEXT, reference_id TEXT, resources TEXT,
      requested_user_info_claims TEXT, scopes TEXT NOT NULL, created_at TEXT, updated_at TEXT,
      last_used_at TEXT)`,
    `CREATE INDEX auth_oauth_consent_by_user ON auth_oauth_consent (user_id, client_id)`,
    `CREATE TABLE auth_oauth_client_assertion (id TEXT PRIMARY KEY, expires_at TEXT NOT NULL)`,

    // Ours. Tokens, codes and keys are stored only as hashes.
    `CREATE TABLE auth_api_key (
      id TEXT PRIMARY KEY, key_hash TEXT NOT NULL UNIQUE, user_id TEXT NOT NULL, name TEXT NOT NULL,
      scopes TEXT NOT NULL, site_ids TEXT, created_at TEXT NOT NULL, last_used_at TEXT)`,
    `CREATE INDEX auth_api_key_by_user ON auth_api_key (user_id)`,
    // `from_admin`: may sign in to an account that already exists.
    `CREATE TABLE auth_sign_in_link (
      token_hash TEXT PRIMARY KEY, email TEXT NOT NULL, name TEXT NOT NULL, from_admin INTEGER NOT NULL,
      return_to TEXT NOT NULL, expires_at TEXT NOT NULL)`,
    `CREATE TABLE auth_site_code (
      code_hash TEXT PRIMARY KEY, site_id TEXT NOT NULL, user_id TEXT NOT NULL, expires_at TEXT NOT NULL)`,
    `CREATE TABLE auth_site_session (
      token_hash TEXT PRIMARY KEY, site_id TEXT NOT NULL, user_id TEXT NOT NULL, expires_at TEXT NOT NULL)`,
    `CREATE TABLE auth_attempt (bucket TEXT PRIMARY KEY, count INTEGER NOT NULL, expires_at TEXT NOT NULL)`,
  ],
  // With Agent Access: when the person had last signed out everywhere, as this session began.
  [`ALTER TABLE auth_site_session ADD COLUMN signed_out_at TEXT`],
];
