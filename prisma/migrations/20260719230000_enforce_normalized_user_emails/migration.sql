-- Authentication normalizes email input before every supported write. Audit
-- legacy/direct rows before adding database-level protection so a deployment
-- fails visibly instead of silently choosing one of two case-variant accounts.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "User"
    GROUP BY lower(btrim("emailAddress"))
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '23505',
      MESSAGE = 'User contains duplicate normalized email addresses; reconcile them before migrating.';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM "User"
    WHERE "emailAddress" <> lower(btrim("emailAddress"))
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'User contains noncanonical email addresses; normalize them before migrating.';
  END IF;
END
$$;

CREATE UNIQUE INDEX "User_emailAddress_normalized_key"
ON "User" (lower(btrim("emailAddress")));

ALTER TABLE "User"
ADD CONSTRAINT "User_emailAddress_canonical_check"
CHECK ("emailAddress" = lower(btrim("emailAddress")));
