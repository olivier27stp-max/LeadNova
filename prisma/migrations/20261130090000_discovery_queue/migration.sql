-- Découverte : file de travail persistante, mémoire des recherches, rejets, ville ciblée.
ALTER TABLE "prospects" ADD COLUMN IF NOT EXISTS "googlePlaceId" TEXT;
ALTER TABLE "prospects" ADD COLUMN IF NOT EXISTS "searchCity" TEXT;
CREATE INDEX IF NOT EXISTS "prospects_workspaceId_googlePlaceId_idx" ON "prospects"("workspaceId", "googlePlaceId");

CREATE TABLE IF NOT EXISTS "discovery_jobs" (
  "id" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "kind" TEXT NOT NULL DEFAULT 'discover',
  "status" TEXT NOT NULL DEFAULT 'RUNNING',
  "target" INTEGER NOT NULL DEFAULT 0,
  "campaignId" TEXT,
  "batchId" TEXT NOT NULL,
  "industry" TEXT,
  "settings" JSONB NOT NULL,
  "current" TEXT,
  "phase" TEXT,
  "foundCount" INTEGER NOT NULL DEFAULT 0,
  "newCount" INTEGER NOT NULL DEFAULT 0,
  "knownCount" INTEGER NOT NULL DEFAULT 0,
  "filteredOut" INTEGER NOT NULL DEFAULT 0,
  "error" TEXT,
  "result" JSONB,
  "usageCounted" BOOLEAN NOT NULL DEFAULT false,
  "cancelRequested" BOOLEAN NOT NULL DEFAULT false,
  "lockedUntil" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  "finishedAt" TIMESTAMP(3),
  CONSTRAINT "discovery_jobs_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "discovery_jobs_workspaceId_createdAt_idx" ON "discovery_jobs"("workspaceId", "createdAt");
CREATE INDEX IF NOT EXISTS "discovery_jobs_status_idx" ON "discovery_jobs"("status");
-- Un seul travail actif par espace de travail (deux clics simultanés ne lancent pas deux découvertes payantes)
CREATE UNIQUE INDEX IF NOT EXISTS "discovery_jobs_one_active_per_workspace" ON "discovery_jobs"("workspaceId") WHERE "status" IN ('RUNNING', 'CANCELLING', 'FINALIZING');

CREATE TABLE IF NOT EXISTS "discovery_tasks" (
  "id" TEXT NOT NULL,
  "jobId" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "city" TEXT NOT NULL,
  "ord" INTEGER NOT NULL,
  "config" TEXT,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "availableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lockedUntil" TIMESTAMP(3),
  "error" TEXT,
  "raw" JSONB,
  "stats" JSONB,
  "newCount" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  "finishedAt" TIMESTAMP(3),
  CONSTRAINT "discovery_tasks_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "discovery_tasks_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "discovery_jobs"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "discovery_tasks_jobId_ord_key" ON "discovery_tasks"("jobId", "ord");
CREATE INDEX IF NOT EXISTS "discovery_tasks_status_availableAt_idx" ON "discovery_tasks"("status", "availableAt");
CREATE INDEX IF NOT EXISTS "discovery_tasks_jobId_status_idx" ON "discovery_tasks"("jobId", "status");

CREATE TABLE IF NOT EXISTS "discovery_queries" (
  "id" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "queryKey" TEXT NOT NULL,
  "query" TEXT NOT NULL,
  "city" TEXT,
  "lastRunAt" TIMESTAMP(3) NOT NULL,
  "received" INTEGER NOT NULL DEFAULT 0,
  "kept" INTEGER NOT NULL DEFAULT 0,
  "prospectIds" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "discovery_queries_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "discovery_queries_workspaceId_queryKey_key" ON "discovery_queries"("workspaceId", "queryKey");

CREATE TABLE IF NOT EXISTS "discovery_job_prospects" (
  "id" TEXT NOT NULL,
  "jobId" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "prospectId" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "taskId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "discovery_job_prospects_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "discovery_job_prospects_jobId_prospectId_key" ON "discovery_job_prospects"("jobId", "prospectId");
CREATE INDEX IF NOT EXISTS "discovery_job_prospects_jobId_idx" ON "discovery_job_prospects"("jobId");

CREATE TABLE IF NOT EXISTS "discovery_rejections" (
  "id" TEXT NOT NULL,
  "jobId" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "companyName" TEXT NOT NULL,
  "city" TEXT,
  "stage" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "data" JSONB NOT NULL,
  "rescuedAt" TIMESTAMP(3),
  "prospectId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "discovery_rejections_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "discovery_rejections_jobId_idx" ON "discovery_rejections"("jobId");
CREATE INDEX IF NOT EXISTS "discovery_rejections_workspaceId_createdAt_idx" ON "discovery_rejections"("workspaceId", "createdAt");
