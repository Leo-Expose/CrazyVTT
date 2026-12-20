-- AlterEnum
ALTER TYPE "GameSystem" ADD VALUE 'DND_5E_2024' AFTER 'DND_5E';

-- CreateTable
CREATE TABLE "CharacterAdvancement" (
    "id" TEXT NOT NULL,
    "characterId" TEXT NOT NULL,
    "currentXp" BIGINT NOT NULL DEFAULT 0,
    "lifetimeXp" BIGINT NOT NULL DEFAULT 0,
    "level" INTEGER NOT NULL DEFAULT 1,
    "milestones" JSONB,
    "pendingLevelUp" BOOLEAN NOT NULL DEFAULT false,
    "pendingChoices" JSONB,
    "advancementLog" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CharacterAdvancement_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CharacterAdvancement_characterId_key" ON "CharacterAdvancement"("characterId");

-- CreateIndex
CREATE INDEX "CharacterAdvancement_characterId_idx" ON "CharacterAdvancement"("characterId");

-- AddForeignKey
ALTER TABLE "CharacterAdvancement" ADD CONSTRAINT "CharacterAdvancement_characterId_fkey" FOREIGN KEY ("characterId") REFERENCES "Character"("id") ON DELETE CASCADE ON UPDATE CASCADE;
