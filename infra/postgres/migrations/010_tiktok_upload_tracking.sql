BEGIN;

CREATE TABLE IF NOT EXISTS tiktok_uploads (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  media_asset_id UUID NOT NULL REFERENCES media_assets(id) ON DELETE RESTRICT,
  open_id TEXT NOT NULL,
  publish_id TEXT UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('reserved', 'uploaded_to_inbox', 'failed')),
  error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS tiktok_uploads_recent_idx
  ON tiktok_uploads (open_id, created_at DESC)
  WHERE status IN ('reserved', 'uploaded_to_inbox');

CREATE INDEX IF NOT EXISTS tiktok_uploads_asset_recent_idx
  ON tiktok_uploads (media_asset_id, created_at DESC)
  WHERE status IN ('reserved', 'uploaded_to_inbox');

COMMIT;
