-- File d'enrichissement persistante (survit aux redémarrages et aux déploiements).
CREATE TABLE IF NOT EXISTS "enrichment_jobs" (
  "id" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'RUNNING',
  "current" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  "finishedAt" TIMESTAMP(3),
  CONSTRAINT "enrichment_jobs_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "enrichment_jobs_workspaceId_status_idx" ON "enrichment_jobs"("workspaceId", "status");
CREATE INDEX IF NOT EXISTS "enrichment_jobs_status_idx" ON "enrichment_jobs"("status");

CREATE TABLE IF NOT EXISTS "enrichment_job_items" (
  "id" TEXT NOT NULL,
  "jobId" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "prospectId" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "availableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lockedUntil" TIMESTAMP(3),
  "error" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  "finishedAt" TIMESTAMP(3),
  CONSTRAINT "enrichment_job_items_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "enrichment_job_items_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "enrichment_jobs"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "enrichment_job_items_jobId_prospectId_key" ON "enrichment_job_items"("jobId", "prospectId");
CREATE INDEX IF NOT EXISTS "enrichment_job_items_status_availableAt_idx" ON "enrichment_job_items"("status", "availableAt");
CREATE INDEX IF NOT EXISTS "enrichment_job_items_jobId_status_idx" ON "enrichment_job_items"("jobId", "status");
