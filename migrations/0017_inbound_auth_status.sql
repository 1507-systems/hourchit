-- ADDITIVE ONLY. The previous release keeps working against this schema.

-- What the receiving mail service concluded about the sender of an inbound
-- message: 'pass' (authenticated), or 'unverified' (no usable verdict, or a
-- non-conclusive one). NULL on outbound rows and on mail stored before this
-- column existed. Mail whose authentication clearly failed is rejected at
-- SMTP time under the default policy and never reaches this table.
ALTER TABLE messages ADD COLUMN auth_status TEXT;
