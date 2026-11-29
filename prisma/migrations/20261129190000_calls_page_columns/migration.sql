-- Page Appels : colonnes « Info » (statut d'appel) et « Détails ».
ALTER TABLE "prospects" ADD COLUMN IF NOT EXISTS "callInfo" TEXT;
ALTER TABLE "prospects" ADD COLUMN IF NOT EXISTS "callDetails" TEXT;
