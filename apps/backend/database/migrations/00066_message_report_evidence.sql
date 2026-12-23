-- Issue 1153: dedicated evidence storage for reported booking messages.
-- Reports remain in abuse_reports; ordinary message access cannot read this table.

BEGIN;

ALTER TABLE abuse_reports
    DROP CONSTRAINT IF EXISTS abuse_reports_reason_check;

ALTER TABLE abuse_reports
    ADD CONSTRAINT abuse_reports_reason_check
    CHECK (reason IN (
        'spam',
        'harassment',
        'unsafe_payment_solicitation',
        'fraud',
        'hate_speech',
        'phishing',
        'unsafe_link',
        'impersonation',
        'inappropriate_content',
        'other'
    ));

CREATE UNIQUE INDEX IF NOT EXISTS abuse_reports_unique_message_reporter_idx
    ON abuse_reports (target_type, target_id, reporter_id)
    WHERE target_type = 'message';

CREATE TABLE IF NOT EXISTS message_report_evidence (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    report_id           UUID NOT NULL REFERENCES abuse_reports(id) ON DELETE CASCADE,
    message_id          UUID NOT NULL,
    property_id         UUID,
    sender_id           UUID,
    recipient_id        UUID,
    body                TEXT NOT NULL,
    message_created_at  TIMESTAMPTZ,
    captured_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at          TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '180 days')
);

CREATE UNIQUE INDEX IF NOT EXISTS message_report_evidence_report_id_idx
    ON message_report_evidence (report_id);

CREATE INDEX IF NOT EXISTS message_report_evidence_message_id_idx
    ON message_report_evidence (message_id);

CREATE INDEX IF NOT EXISTS message_report_evidence_expires_at_idx
    ON message_report_evidence (expires_at);

COMMIT;