-- Company OS: each workspace picks the model its agents run on, and each agent may pick its own.
ALTER TABLE "CosWorkspace" ADD COLUMN "modelSource" TEXT NOT NULL DEFAULT 'eoss';
ALTER TABLE "CosWorkspace" ADD COLUMN "modelProvider" TEXT;
ALTER TABLE "CosWorkspace" ADD COLUMN "model" TEXT NOT NULL DEFAULT '';
ALTER TABLE "CosWorkspace" ADD COLUMN "modelKeySealed" TEXT;
ALTER TABLE "CosAgent" ADD COLUMN "model" TEXT NOT NULL DEFAULT '';
