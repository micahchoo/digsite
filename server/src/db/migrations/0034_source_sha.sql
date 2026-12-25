-- Deleting a camera file's picture asks whether another picture on the
-- board keeps the same source (removal.ts): a scan of every image, 87 ms
-- on a million, 0.03 ms with this. Its own file, because the build blocks
-- writes to images while it reads them (0.13 s on 2.3 million rows).
CREATE INDEX IF NOT EXISTS images_board_source ON images (board_id, source_sha256)
  WHERE source_sha256 IS NOT NULL;
