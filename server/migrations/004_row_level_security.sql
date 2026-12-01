-- Hosted Postgres (Supabase) publishes the public schema through its REST API,
-- where a table without row level security is readable and writable with the
-- project's public key. Enabling it with no policy closes that door; the
-- collector connects as the table owner, which row level security never applies to.
ALTER TABLE ticks ENABLE ROW LEVEL SECURITY;
ALTER TABLE tick_chains ENABLE ROW LEVEL SECURITY;
ALTER TABLE quotes ENABLE ROW LEVEL SECURITY;
ALTER TABLE schema_migrations ENABLE ROW LEVEL SECURITY;
