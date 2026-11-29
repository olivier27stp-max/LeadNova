-- Une seule fiche par entreprise Google (identifiant Google Maps) dans un espace de travail : deux villes du même
-- travail, un repêchage ou deux serveurs au même moment ne créent jamais la même entreprise deux fois (les noms
-- nettoyés par l'IA peuvent différer d'une fois à l'autre). Index partiel : à recréer à la main après un « db push ».
CREATE UNIQUE INDEX IF NOT EXISTS "prospects_workspaceId_googlePlaceId_key" ON "prospects"("workspaceId", "googlePlaceId") WHERE "googlePlaceId" IS NOT NULL;
