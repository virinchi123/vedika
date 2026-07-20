-- customerPaidAmount and commissionPaidAmount are projections of classified
-- Payment rows. Only the payment writer may change them; general Service edits
-- and older application versions must not race or overwrite the ledger.
CREATE FUNCTION "require_service_payment_total_writer_version"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF (
    NEW."customerPaidAmount" IS DISTINCT FROM OLD."customerPaidAmount"
    OR NEW."commissionPaidAmount" IS DISTINCT FROM OLD."commissionPaidAmount"
  ) AND current_setting('vedika.payment_writer_version', true) IS DISTINCT FROM '2'
  THEN
    RAISE EXCEPTION 'Service payment totals require payment writer version 2.'
      USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER "Service_payment_total_writer_version_guard"
BEFORE UPDATE OF "customerPaidAmount", "commissionPaidAmount" ON "Service"
FOR EACH ROW
EXECUTE FUNCTION "require_service_payment_total_writer_version"();
