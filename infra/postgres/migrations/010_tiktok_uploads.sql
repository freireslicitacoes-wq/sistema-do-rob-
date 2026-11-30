BEGIN;

CREATE TABLE IF NOT EXISTS tiktok_uploads (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  media_asset_id UUID NOT NULL REFERENCES media_assets(id) ON DELETE RESTRICT,
  open_id TEXT NOT NULL REFERENCES tiktok_accounts(open_id) ON DELETE RESTRICT,
  publish_id TEXT UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('uploading','uploaded_to_inbox','failed')),
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tiktok_uploads_asset_idx ON tiktok_uploads(media_asset_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS tiktok_uploads_one_active_per_asset
  ON tiktok_uploads(media_asset_id, open_id)
  WHERE status IN ('uploading','uploaded_to_inbox');

COMMIT;
