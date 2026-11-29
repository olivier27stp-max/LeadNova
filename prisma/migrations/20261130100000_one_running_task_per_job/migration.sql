-- Plusieurs serveurs : une seule ville en cours par travail de découverte (deux serveurs ne prennent jamais
-- deux villes du même travail en même temps). Index partiel : à recréer à la main après un « db push ».
CREATE UNIQUE INDEX IF NOT EXISTS "discovery_tasks_one_running_per_job" ON "discovery_tasks"("jobId") WHERE "status" = 'RUNNING';
