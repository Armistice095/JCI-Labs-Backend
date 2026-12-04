# Paiement par dépôt Mobile Money (sans agrégateur)

Mode actif par défaut (`PAYMENT_MODE=manual`). Il remplace FedaPay tant que le compte de l'agrégateur n'est pas validé ; le code FedaPay est conservé et se réactive avec `PAYMENT_MODE=fedapay`.

## Parcours

1. **Commande.** L'acheteur choisit ses billets. Les places sont réservées **2 heures** (réglable) pour lui laisser le temps de payer.
2. **Dépôt.** L'écran affiche, pour chaque réseau configuré (MTN, Moov, Celtiis), le **numéro de l'organisation** et le **montant à envoyer = prix + frais de retrait**.
   L'acheteur dépose depuis son téléphone.
3. **Preuve.** Il envoie la capture d'écran du SMS de confirmation, ou colle le texte du SMS (ou les deux), avec le numéro depuis lequel il a payé.
   `POST /api/v1/public/orders/{reference}/payment-proof?token=…`
   La commande passe à `AWAITING_VERIFICATION` et **la réservation n'expire plus** : elle dure jusqu'à la décision de l'équipe.
4. **Vérification.** Dans l'administration, l'écran « Paiements à vérifier » (`GET /manual-payments`) liste les preuves, les plus anciennes d'abord.
   L'équipe contrôle **sur le compte de l'organisation** que l'argent est arrivé :
   - **Confirmer** (`POST /manual-payments/{id}/confirm`) : les billets sont émis et envoyés par e-mail.
   - **Rejeter** (`POST /manual-payments/{id}/reject`) avec un motif : l'acheteur voit le motif et peut renvoyer une preuve, ou la commande est annulée (`cancelOrder`).
   - En cas de doute, appeler l'acheteur : son numéro est dans la fiche (`buyerPhone`).

## Frais de retrait

L'organisation retire l'argent déposé en payant les frais du réseau. L'acheteur les ajoute donc au prix. Comme les frais dépendent du montant retiré (pas du prix),
le serveur cherche le plus petit montant `x` tel que `x − frais(x) ≥ prix` (voir `src/sales/momo-fees.ts`). Exemple MTN : billet à 5 000 → envoyer 5 225 (frais 225).

- Moov applique la même grille que MTN.
- ⚠ **La grille Celtiis a été relevée sur une image de faible résolution : à confirmer** avant la mise en production (`CELTIIS_GRID` dans `momo-fees.ts`).
- Les recettes (rapports, tableaux de bord) comptent le **prix des billets**, jamais les frais de retrait.

## Mise en route

1. Variables d'environnement : `PAYMENT_MODE=manual`, `MOMO_MTN_NUMBER`, `MOMO_MOOV_NUMBER`, `MOMO_CELTIIS_NUMBER` (un réseau sans numéro n'est pas proposé), `MOMO_ACCOUNT_NAME`.
   En production, au moins un numéro est obligatoire : l'application refuse de démarrer sinon.
2. Supabase Storage : créer un bucket **privé** `payment-proofs` (captures d'écran des preuves, jamais publiques).
3. Base de données : `prisma migrate deploy` puis `npm run db:sql` (ajoute la permission `payment.verify`, l'index anti-doublon et le réglage du délai).
4. Droits : `payment.verify` est donné à l'administrateur et au président local. Un organisateur ou un vendeur ne voit pas ces paiements.

## Garanties

- **Aucun billet sans confirmation humaine.** Le texte du SMS n'est qu'indicatif : seule la vérification sur le compte de l'organisation fait foi.
- **Même SMS, une seule commande.** L'identifiant de transaction lu dans le SMS ne peut servir qu'à une commande ; un rejet libère l'identifiant.
- **Le montant est recalculé côté serveur.** Il ne vient jamais du navigateur. Un montant reçu inférieur au montant attendu ne peut pas être confirmé.
- **Pas de surbooking.** Si l'acheteur paie après l'expiration et que les places sont parties, la confirmation répond `REFUND_REQUIRED` : rembourser l'acheteur.
- **Idempotent.** Un double clic sur « Confirmer » n'émet pas deux fois les billets.
- **Tracé.** Chaque envoi de preuve, confirmation et rejet est enregistré dans le journal d'audit avec l'auteur.
- **Captures d'écran privées.** Bucket privé, liens signés de 10 minutes, type vérifié sur le contenu (PNG, JPEG, WebP, 4 Mo).

## Retour à FedaPay

`PAYMENT_MODE=fedapay` + clés FedaPay. Voir [PAIEMENTS_FEDAPAY.md](PAIEMENTS_FEDAPAY.md). Les commandes déjà en cours en mode manuel restent traitables depuis l'administration.
