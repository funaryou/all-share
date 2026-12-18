-- T41a: self-editable profile text. Icons stay out until the file storage
-- task (T26) provides an upload reference; existing rows keep description NULL.

ALTER TABLE users ADD COLUMN description TEXT;
