-- Page Appels : colonnes « Info » (statut d'appel), « Détails » et favori (étoile).
ALTER TABLE "prospects" ADD COLUMN IF NOT EXISTS "callInfo" TEXT;
ALTER TABLE "prospects" ADD COLUMN IF NOT EXISTS "callDetails" TEXT;
ALTER TABLE "prospects" ADD COLUMN IF NOT EXISTS "callFavorite" BOOLEAN NOT NULL DEFAULT false;
