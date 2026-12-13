-- An article at or below the subscription's read watermark can be marked
-- unread again. unread_at records that override; read_at and unread_at are
-- never both set.
ALTER TABLE article_state ADD COLUMN unread_at INTEGER;
