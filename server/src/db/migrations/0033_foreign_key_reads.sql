-- Reads by a column no index led with, each a scan of its whole table.
-- sheet_images(image_id): the foreign key's check on every image row a
-- board deletion takes; 2000 images took 249 ms, and 38 ms with it.
-- sheets(board_id), boards(org_id): lists, vocabulary, and the reach read
-- every open sheet repeats.
CREATE INDEX IF NOT EXISTS sheet_images_image ON sheet_images (image_id);
CREATE INDEX IF NOT EXISTS sheets_board ON sheets (board_id);
CREATE INDEX IF NOT EXISTS boards_org ON boards (org_id);
