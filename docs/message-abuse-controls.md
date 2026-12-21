# Booking message abuse controls

## Policy

The platform prohibits spam, harassment, fraud, unsafe external-payment
solicitations, and unsafe or deceptive links in booking messages. Messages
containing unsafe links are rejected server-side. Shortener URLs are allowed
only by link-safety policy and are automatically flagged for moderation.

## Limits

Message bodies are limited to 2,000 sanitized characters (10,000 raw input
characters are accepted for validation before sanitization). Normal
conversations are protected by a 30-message per conversation/day budget, a
60-message per user/hour burst budget, and a one-second minimum send interval.
These limits are server-side and do not restrict normal conversation rates.

## Reports and evidence

Participants may report a message for spam, harassment, unsafe external-payment
solicitation, fraud, or other abuse. Reports are stored separately from ordinary
messages. Report evidence is snapshotted into `message_report_evidence`, which
is not exposed through normal message endpoints.

Moderators, admins, and support reviewers with the
`admin:moderation:messages:evidence` scope may access evidence. The evidence
endpoint is audit logged on every access; report submission is also audit logged.

## Retention and notifications

Message report evidence expires 180 days after capture unless an approved legal
hold or longer-lived policy applies. Modifications require product/legal review.
Submission returns only a receipt; reported users and unauthorized parties are
not given reviewer or report outcomes. Reviewers are notified of reports
best-effort and notification failures do not block receipt of the report.
