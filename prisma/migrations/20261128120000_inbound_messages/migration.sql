-- Détection des réponses par boîte d'envoi (additif, sans perte).
ALTER TABLE "email_activity" ADD COLUMN IF NOT EXISTS "messageId" TEXT;
CREATE INDEX IF NOT EXISTS "email_activity_messageId_idx" ON "email_activity"("messageId");

CREATE TABLE IF NOT EXISTS "inbound_messages" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "emailAccountId" TEXT,
    "kind" TEXT NOT NULL,
    "activityId" TEXT,
    "matchedBy" TEXT,
    "receivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "inbound_messages_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "inbound_messages_workspaceId_messageId_key" ON "inbound_messages"("workspaceId", "messageId");
CREATE INDEX IF NOT EXISTS "inbound_messages_workspaceId_createdAt_idx" ON "inbound_messages"("workspaceId", "createdAt");

DO $$ BEGIN
  ALTER TABLE "inbound_messages" ADD CONSTRAINT "inbound_messages_workspaceId_fkey"
    FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
