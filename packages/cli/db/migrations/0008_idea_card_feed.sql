-- The Feed view (apps/web FeedView.tsx): the owner's like, save and comment on an idea card. They sit
-- beside the Desk's place and ring in idea_card_state, which stays the owner's and is never written
-- by `lit cards`.
ALTER TABLE idea_card_state ADD COLUMN liked INTEGER NOT NULL DEFAULT 0;
ALTER TABLE idea_card_state ADD COLUMN saved INTEGER NOT NULL DEFAULT 0;
ALTER TABLE idea_card_state ADD COLUMN comment TEXT;
