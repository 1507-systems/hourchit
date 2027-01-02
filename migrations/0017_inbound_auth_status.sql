-- ADDITIVE ONLY. The previous release keeps working against this schema.

-- What the receiving mail service concluded about the sender of an inbound
-- message: 'pass' (authenticated), or 'unverified' (no usable verdict, or a
-- non-conclusive one). NULL on outbound rows and on mail stored before this
-- column existed. Under the default (flag) policy, mail whose authentication
-- clearly failed is stored as 'unverified'; only a tenant that opts into the
-- reject policy has such mail refused at SMTP time.
ALTER TABLE messages ADD COLUMN auth_status TEXT;
