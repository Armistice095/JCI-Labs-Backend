-- Paiement manuel par dépôt Mobile Money (sans agrégateur) : l'acheteur dépose sur les numéros de l'organisation,
-- envoie la preuve (capture ou SMS), et l'équipe confirme depuis l'administration.
-- Les nouvelles valeurs d'énumération ne sont utilisées que par la migration SQL suivante (prisma/migrations_sql/0005_*.sql).

-- AlterEnum
ALTER TYPE "order_status" ADD VALUE 'AWAITING_VERIFICATION';
ALTER TYPE "payment_provider" ADD VALUE 'MANUAL_MOMO';
ALTER TYPE "payment_method" ADD VALUE 'MOBILE_MONEY_CELTIIS';
ALTER TYPE "payment_status" ADD VALUE 'AWAITING_VERIFICATION';

-- AlterTable
ALTER TABLE "payments"
  ADD COLUMN "fee_xof" INTEGER,
  ADD COLUMN "amount_to_send_xof" INTEGER,
  ADD COLUMN "received_amount_xof" INTEGER,
  ADD COLUMN "payer_phone" TEXT,
  ADD COLUMN "proof_text" TEXT,
  ADD COLUMN "proof_path" TEXT,
  ADD COLUMN "proof_mime" TEXT,
  ADD COLUMN "proof_submitted_at" TIMESTAMPTZ(6),
  ADD COLUMN "verified_by_id" UUID,
  ADD COLUMN "verified_at" TIMESTAMPTZ(6);

-- CreateIndex
CREATE INDEX "payments_verified_by_id_idx" ON "payments"("verified_by_id");

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_verified_by_id_fkey" FOREIGN KEY ("verified_by_id") REFERENCES "profiles"("id") ON DELETE SET NULL ON UPDATE CASCADE;
