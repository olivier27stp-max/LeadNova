-- Enregistrements des appels du dialer (Twilio garde l'audio ; ici, le lien appel ↔ prospect).
CREATE TABLE IF NOT EXISTS "call_recordings" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "prospectId" TEXT,
    "userId" TEXT,
    "callSid" TEXT NOT NULL,
    "toNumber" TEXT,
    "recordingSid" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "durationSec" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "call_recordings_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "call_recordings_callSid_key" ON "call_recordings"("callSid");
CREATE UNIQUE INDEX IF NOT EXISTS "call_recordings_recordingSid_key" ON "call_recordings"("recordingSid");
CREATE INDEX IF NOT EXISTS "call_recordings_workspaceId_prospectId_createdAt_idx" ON "call_recordings"("workspaceId", "prospectId", "createdAt");

DO $$ BEGIN
    ALTER TABLE "call_recordings" ADD CONSTRAINT "call_recordings_prospectId_fkey" FOREIGN KEY ("prospectId") REFERENCES "prospects"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
