-- Lower-case stored agent and customer emails (#56). Sign-in and the
-- duplicate checks look these up with lower(email) = $1 and new rows are
-- saved in lower case; this brings older rows in line.
--
-- A row is left alone when lower-casing it would clash with another row in
-- the same table (email is UNIQUE). Each one is reported with a WARNING,
-- which shows in the Postgres logs, for an admin to merge or remove by
-- hand. Those rows can still sign in, since the lookups ignore case.
DO $$
DECLARE
  tbl TEXT;
  r RECORD;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['agents', 'users'] LOOP
    FOR r IN EXECUTE format(
      'SELECT id, email FROM %I t
       WHERE email <> lower(email)
         AND EXISTS (SELECT 1 FROM %I o WHERE o.id <> t.id AND lower(o.email) = lower(t.email))',
      tbl, tbl
    ) LOOP
      RAISE WARNING '004_lowercase_emails: left %.% (%) as is; another row has the same email in lower case',
        tbl, r.id, r.email;
    END LOOP;

    EXECUTE format(
      'UPDATE %I t SET email = lower(email)
       WHERE email <> lower(email)
         AND NOT EXISTS (SELECT 1 FROM %I o WHERE o.id <> t.id AND lower(o.email) = lower(t.email))',
      tbl, tbl
    );
  END LOOP;
END $$;
