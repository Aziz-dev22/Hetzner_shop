ALTER TABLE users ADD COLUMN language_locked INTEGER NOT NULL DEFAULT 0 CHECK(language_locked IN (0,1));
