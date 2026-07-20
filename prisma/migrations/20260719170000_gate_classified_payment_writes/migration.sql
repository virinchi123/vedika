-- During a rolling deploy, older application instances do not maintain the
-- Service ledger aggregates introduced with classified payment purposes. Keep
-- their purpose-less inserts compatible, but prevent them from mutating any
-- classified row. Current writers opt in transaction-locally before DML.
CREATE FUNCTION "require_classified_payment_writer_version"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  touches_classified_payment boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    touches_classified_payment := NEW."purpose" <> 'LEGACY_UNCLASSIFIED';
  ELSIF TG_OP = 'UPDATE' THEN
    touches_classified_payment :=
      OLD."purpose" <> 'LEGACY_UNCLASSIFIED'
      OR NEW."purpose" <> 'LEGACY_UNCLASSIFIED';
  ELSE
    touches_classified_payment := OLD."purpose" <> 'LEGACY_UNCLASSIFIED';
  END IF;

  IF touches_classified_payment
    AND current_setting('vedika.payment_writer_version', true) IS DISTINCT FROM '2'
  THEN
    RAISE EXCEPTION 'Classified Payment writes require payment writer version 2.'
      USING ERRCODE = '55000';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "Payment_classified_writer_version_guard"
BEFORE INSERT OR UPDATE OR DELETE ON "Payment"
FOR EACH ROW
EXECUTE FUNCTION "require_classified_payment_writer_version"();
