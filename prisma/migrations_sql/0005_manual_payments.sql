-- Paiement manuel Mobile Money : contraintes, index et permission.
-- À appliquer APRÈS `prisma migrate deploy` (les valeurs d'énumération doivent déjà être validées).

-- 1. Une commande en « vérification » garde ses places sans limite de temps : l'équipe peut mettre du temps à vérifier,
--    et le client ne doit pas perdre sa place pendant ce délai. L'expiration reste obligatoire pour tous les autres cas.
ALTER TABLE orders DROP CONSTRAINT IF EXISTS chk_order_hold_expiry;
ALTER TABLE orders ADD CONSTRAINT chk_order_hold_expiry
  CHECK (NOT reservation_held OR expires_at IS NOT NULL OR status = 'AWAITING_VERIFICATION');

-- 2. Une même référence de transaction Mobile Money (lue dans le SMS) ne peut servir qu'à une seule commande vivante.
--    Un paiement rejeté libère sa référence.
CREATE UNIQUE INDEX IF NOT EXISTS uq_payments_manual_reference
  ON payments (provider_reference)
  WHERE provider = 'MANUAL_MOMO' AND provider_reference IS NOT NULL AND status IN ('AWAITING_VERIFICATION', 'PAID');

-- 3. File de vérification : paiements manuels en attente, du plus ancien au plus récent.
CREATE INDEX IF NOT EXISTS idx_payments_manual_pending
  ON payments (proof_submitted_at)
  WHERE provider = 'MANUAL_MOMO' AND status = 'AWAITING_VERIFICATION';

-- 4. Permission `payment.verify` : confirmer ou rejeter un paiement manuel.
WITH perms(role_code, permission) AS (VALUES
  ('ADMIN', 'payment.verify'),
  ('PRESIDENT', 'payment.verify')
)
INSERT INTO role_permissions (role_id, permission)
SELECT r.id, p.permission FROM perms p JOIN roles r ON r.code = p.role_code
ON CONFLICT DO NOTHING;

-- 5. Durée pendant laquelle l'acheteur peut envoyer sa preuve (minutes) : 2 h par défaut.
INSERT INTO app_settings (key, value, updated_at) VALUES ('manual_proof_window_minutes', '120', now())
ON CONFLICT (key) DO NOTHING;
