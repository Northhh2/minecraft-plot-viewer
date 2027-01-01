-- Planned plots and streets (accepted by the City Council in the game). Run ONCE on a database created before this change,
-- BEFORE deploying the Worker. Everything already in the database counts as accepted. Fresh installs get the columns from schema.sql.
--   npx wrangler d1 execute plot-portal --remote --file=migrate-planned.sql
ALTER TABLE plots ADD COLUMN planned INTEGER NOT NULL DEFAULT 0;
ALTER TABLE streets ADD COLUMN planned INTEGER NOT NULL DEFAULT 0;
ALTER TABLE streets ADD COLUMN proposed_name TEXT;
