-- Immutable, ledger-backed payment receipt snapshots (#1147).
BEGIN;

CREATE TABLE IF NOT EXISTS payment_receipts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_id UUID NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  payment_id UUID NOT NULL REFERENCES payments(id) ON DELETE CASCADE,
  payment_completion_ref TEXT NOT NULL,
  receipt_number TEXT NOT NULL UNIQUE,
  currency TEXT NOT NULL DEFAULT 'USDC',
  total_stroops TEXT NOT NULL,
  refunded_stroops TEXT NOT NULL DEFAULT '0',
  payment_status TEXT NOT NULL,
  issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT payment_receipts_currency_check CHECK (currency = 'USDC')
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_receipts_booking_completion
  ON payment_receipts (booking_id, payment_completion_ref);

CREATE INDEX IF NOT EXISTS idx_payment_receipts_payment
  ON payment_receipts (payment_id);

ALTER TABLE payment_receipts ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = current_schema()
      AND tablename = 'payment_receipts'
      AND policyname = 'payment_receipts_service_role'
  ) THEN
    CREATE POLICY payment_receipts_service_role ON payment_receipts
      FOR ALL TO service_role
      USING (true)
      WITH CHECK (true);
  END IF;
END $$;

COMMIT;
