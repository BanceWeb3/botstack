-- Company OS bridge: maps Company OS workspaces, agents and members onto Botstack's bots and channel links.
ALTER TABLE "Message" ADD COLUMN "memberId" TEXT;
CREATE INDEX "Message_threadId_memberId_createdAt_idx" ON "Message"("threadId", "memberId", "createdAt");

CREATE TABLE "CosWorkspace" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "founder" TEXT NOT NULL DEFAULT '',
    "timezone" TEXT NOT NULL DEFAULT 'UTC',
    "cosUrl" TEXT NOT NULL,
    "bypassSealed" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "CosWorkspace_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CosWorkspace_ownerId_key" ON "CosWorkspace"("ownerId");
ALTER TABLE "CosWorkspace" ADD CONSTRAINT "CosWorkspace_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "CosAgent" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "botId" TEXT NOT NULL,
    "job" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "instructions" TEXT NOT NULL DEFAULT '',
    "abilities" TEXT[],
    "domains" TEXT[],
    "status" TEXT NOT NULL DEFAULT 'active',
    "tokenSealed" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "CosAgent_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CosAgent_botId_key" ON "CosAgent"("botId");
CREATE INDEX "CosAgent_workspaceId_idx" ON "CosAgent"("workspaceId");
ALTER TABLE "CosAgent" ADD CONSTRAINT "CosAgent_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "CosWorkspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CosAgent" ADD CONSTRAINT "CosAgent_botId_fkey" FOREIGN KEY ("botId") REFERENCES "Bot"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "CosMemberLink" (
    "linkId" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "memberId" TEXT NOT NULL,
    "memberName" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CosMemberLink_pkey" PRIMARY KEY ("linkId")
);
CREATE INDEX "CosMemberLink_workspaceId_memberId_idx" ON "CosMemberLink"("workspaceId", "memberId");
ALTER TABLE "CosMemberLink" ADD CONSTRAINT "CosMemberLink_linkId_fkey" FOREIGN KEY ("linkId") REFERENCES "ChannelLink"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "CosLinkCode" (
    "code" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "memberId" TEXT NOT NULL,
    "memberName" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    CONSTRAINT "CosLinkCode_pkey" PRIMARY KEY ("code")
);
ALTER TABLE "CosLinkCode" ADD CONSTRAINT "CosLinkCode_code_fkey" FOREIGN KEY ("code") REFERENCES "LinkCode"("code") ON DELETE CASCADE ON UPDATE CASCADE;
