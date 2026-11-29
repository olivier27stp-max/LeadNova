-- Réponse positive → Pipeline : date de la première réponse positive et campagne d'origine.
ALTER TABLE "prospects" ADD COLUMN IF NOT EXISTS "positiveReplyAt" TIMESTAMP(3);
ALTER TABLE "prospects" ADD COLUMN IF NOT EXISTS "positiveReplyCampaignId" TEXT;
