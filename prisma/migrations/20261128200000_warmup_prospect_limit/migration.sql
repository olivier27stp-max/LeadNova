-- Plafond de prospection des boîtes en préchauffage (préchauffage externe). 0 = aucune campagne.
ALTER TABLE "email_accounts" ADD COLUMN IF NOT EXISTS "warmupProspectLimit" INTEGER NOT NULL DEFAULT 5;
