-- Tableau de bord : chaque événement courriel a sa date (filtre de période exact).
-- Additif, sans perte, rejouable (IF NOT EXISTS / WHERE … IS NULL).
ALTER TABLE "email_activity" ADD COLUMN IF NOT EXISTS "bouncedAt" TIMESTAMP(3);
ALTER TABLE "email_activity" ADD COLUMN IF NOT EXISTS "unsubscribedAt" TIMESTAMP(3);

CREATE INDEX IF NOT EXISTS "email_activity_repliedAt_idx" ON "email_activity"("repliedAt");
CREATE INDEX IF NOT EXISTS "email_activity_bouncedAt_idx" ON "email_activity"("bouncedAt");
CREATE INDEX IF NOT EXISTS "email_activity_unsubscribedAt_idx" ON "email_activity"("unsubscribedAt");

-- Rattrapage des lignes existantes : date du message reçu, sinon date d'envoi
UPDATE "email_activity" a
SET "bouncedAt" = COALESCE(
  (SELECT MIN(COALESCE(i."receivedAt", i."createdAt")) FROM "inbound_messages" i
    WHERE i."activityId" = a."id" AND i."kind" = 'bounce'),
  CASE WHEN a."replySentiment" = 'bounce' THEN a."repliedAt" END,
  a."sentAt")
WHERE a."bounce" = true AND a."bouncedAt" IS NULL;

UPDATE "email_activity" a
SET "unsubscribedAt" = COALESCE(
  (SELECT MIN(COALESCE(i."receivedAt", i."createdAt")) FROM "inbound_messages" i
    WHERE i."activityId" = a."id" AND i."kind" = 'complaint'),
  (SELECT MIN(l."createdAt") FROM "activity_logs" l
    WHERE l."action" = 'prospect_unsubscribed' AND l."relatedEntityId" = a."prospectId" AND l."createdAt" >= a."sentAt"),
  CASE WHEN a."unsubscribeSource" = 'reply' THEN a."repliedAt" END,
  a."sentAt")
WHERE a."unsubscribed" = true AND a."unsubscribedAt" IS NULL;

UPDATE "email_activity" a
SET "repliedAt" = COALESCE(
  (SELECT MAX(COALESCE(i."receivedAt", i."createdAt")) FROM "inbound_messages" i
    WHERE i."activityId" = a."id" AND i."kind" = 'reply'),
  a."sentAt")
WHERE a."replyReceived" = true AND a."repliedAt" IS NULL;
