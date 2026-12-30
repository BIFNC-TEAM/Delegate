-- AlterTable
ALTER TABLE "Lead" ADD COLUMN     "evidenceMessageId" TEXT,
ADD COLUMN     "ignoredAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "InboxTask" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "sourceKey" TEXT NOT NULL,
    "messageId" TEXT,
    "leadId" TEXT,
    "title" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "boundary" TEXT,
    "versionId" TEXT,
    "outcome" TEXT,
    "reply" TEXT,
    "decidedBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "InboxTask_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InboxFeedback" (
    "id" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "noticeId" TEXT,
    "kind" TEXT NOT NULL,
    "sequence" INTEGER NOT NULL,
    "requestKey" TEXT NOT NULL,
    "before" TEXT NOT NULL,
    "after" TEXT NOT NULL,
    "note" TEXT NOT NULL,
    "author" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InboxFeedback_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "InboxTask_leadId_key" ON "InboxTask"("leadId");

-- CreateIndex
CREATE UNIQUE INDEX "InboxTask_conversationId_sourceKey_key" ON "InboxTask"("conversationId", "sourceKey");

-- CreateIndex
CREATE UNIQUE INDEX "InboxFeedback_noticeId_key" ON "InboxFeedback"("noticeId");

-- CreateIndex
CREATE UNIQUE INDEX "InboxFeedback_messageId_kind_sequence_key" ON "InboxFeedback"("messageId", "kind", "sequence");

-- CreateIndex
CREATE UNIQUE INDEX "InboxFeedback_messageId_requestKey_key" ON "InboxFeedback"("messageId", "requestKey");

-- CreateIndex
CREATE UNIQUE INDEX "Lead_evidenceMessageId_key" ON "Lead"("evidenceMessageId");

-- AddForeignKey
ALTER TABLE "Lead" ADD CONSTRAINT "Lead_evidenceMessageId_fkey" FOREIGN KEY ("evidenceMessageId") REFERENCES "Message"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InboxTask" ADD CONSTRAINT "InboxTask_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InboxTask" ADD CONSTRAINT "InboxTask_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "Message"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InboxTask" ADD CONSTRAINT "InboxTask_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InboxFeedback" ADD CONSTRAINT "InboxFeedback_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "Message"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InboxFeedback" ADD CONSTRAINT "InboxFeedback_noticeId_fkey" FOREIGN KEY ("noticeId") REFERENCES "Message"("id") ON DELETE SET NULL ON UPDATE CASCADE;
