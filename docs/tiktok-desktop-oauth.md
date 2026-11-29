# TikTok Desktop OAuth — local setup

The API implements the Desktop OAuth authorization-code flow with PKCE (S256), a one-time state value, server-side token exchange, AES-256-GCM token encryption, and refresh-token rotation.

## Local environment

1. Copy the repository-root `.env.example` to a repository-root file named `.env`.
2. Fill `TIKTOK_CLIENT_KEY` and `TIKTOK_CLIENT_SECRET` from the TikTok Developer Portal. Never place these values in frontend files or commit `.env`.
3. Generate `TIKTOK_TOKEN_ENCRYPTION_KEY` once using Node:
   `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`
4. Keep this encryption key safe and backed up. Existing encrypted tokens cannot be decrypted if the key is lost.
5. Keep `TIKTOK_REDIRECT_URI` exactly equal to the URI registered in Login Kit:
   `http://localhost:3000/api/tiktok/oauth/callback`.
6. Keep `TIKTOK_SCOPES=user.info.basic` until the TikTok app has approved the additional posting scopes.

## Routes

- `GET /api/tiktok/status`: reports configuration and whether an account is connected; never returns tokens.
- `GET /api/tiktok/oauth/start`: starts the OAuth flow and redirects to TikTok.
- `GET /api/tiktok/oauth/callback`: validates state, exchanges the code, and stores encrypted tokens.

The API is currently bound to localhost by Docker Compose. Do not expose this unauthenticated local control panel or API to the public internet.

## Important limitations

This change implements account authorization and secure token persistence only. It does not yet implement creator-info UI, video upload, Direct Post, disconnect/revoke, or the end-to-end review demo. Do not submit the TikTok app for review or claim publishing is available until those parts are implemented and tested in the TikTok Sandbox.
