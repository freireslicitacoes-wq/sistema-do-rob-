BEGIN;

ALTER TABLE tiktok_uploads
  DROP CONSTRAINT IF EXISTS tiktok_uploads_status_check;

ALTER TABLE tiktok_uploads
  ADD CONSTRAINT tiktok_uploads_status_check
  CHECK (status IN ('reserved', 'uploaded_to_inbox', 'completed', 'failed'));

ALTER TABLE tiktok_uploads
  ADD COLUMN IF NOT EXISTS tiktok_status TEXT;

COMMIT;
