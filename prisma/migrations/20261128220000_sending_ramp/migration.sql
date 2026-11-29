-- Montée progressive du volume d'envoi par boîte, maximum par jour des campagnes, source des désabonnements.
ALTER TABLE "email_accounts" ADD COLUMN IF NOT EXISTS "rampEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "email_accounts" ADD COLUMN IF NOT EXISTS "rampLevel" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "email_accounts" ADD COLUMN IF NOT EXISTS "rampDaysAtLevel" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "email_accounts" ADD COLUMN IF NOT EXISTS "rampLastTickDate" TEXT;
ALTER TABLE "email_accounts" ADD COLUMN IF NOT EXISTS "rampStartedAt" TIMESTAMP(3);
ALTER TABLE "email_accounts" ADD COLUMN IF NOT EXISTS "rampBlockedReason" TEXT;
ALTER TABLE "email_accounts" ADD COLUMN IF NOT EXISTS "rampLastDemotedAt" TEXT;
ALTER TABLE "email_activity" ADD COLUMN IF NOT EXISTS "unsubscribeSource" TEXT;
ALTER TABLE "campaigns" ADD COLUMN IF NOT EXISTS "maxPerDayOverride" INTEGER;
