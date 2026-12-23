-- AlterTable
ALTER TABLE "WorkspaceRevision" ADD COLUMN     "sequence" INTEGER,
ADD COLUMN     "stream" TEXT;

-- CreateTable
CREATE TABLE "WorkspaceReceipt" (
    "ownerId" TEXT NOT NULL,
    "operationId" TEXT NOT NULL,
    "requestDigest" TEXT NOT NULL,
    "result" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WorkspaceReceipt_pkey" PRIMARY KEY ("ownerId","operationId")
);

-- CreateIndex
CREATE UNIQUE INDEX "WorkspaceRevision_ownerId_stream_sequence_key" ON "WorkspaceRevision"("ownerId", "stream", "sequence");

-- AddForeignKey
ALTER TABLE "WorkspaceReceipt" ADD CONSTRAINT "WorkspaceReceipt_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "Owner"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE "WorkspaceRevision" ADD CONSTRAINT "workspace_stream_sequence"
CHECK (("stream" IS NULL AND "sequence" IS NULL) OR
       ("stream" IS NOT NULL AND "sequence" IS NOT NULL AND "sequence" > 0
        AND "stream" = 'agents:' || COALESCE('rep:' || "representativeId", 'owner')));

CREATE TRIGGER workspace_receipt_immutable BEFORE UPDATE OR DELETE ON "WorkspaceReceipt"
  FOR EACH ROW EXECUTE FUNCTION protect_workspace_history();
