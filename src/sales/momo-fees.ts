import { PaymentMethod } from '@prisma/client';
import type { Env } from '../config/env';

/**
 * Frais de RETRAIT Mobile Money, par réseau.
 *
 * Pourquoi : l'acheteur dépose sur le numéro de l'organisation, qui devra ensuite RETIRER cet argent en payant les frais du réseau.
 * Pour que l'organisation reçoive au moins le prix des billets, l'acheteur doit envoyer « prix + frais de retrait ».
 *
 * Ces grilles sont publiées par les opérateurs et peuvent changer : les mettre à jour ICI uniquement.
 * Chaque ligne = [montant maximum de la tranche (inclus), frais]. La tranche commence juste après la précédente.
 */
export type MomoNetwork = 'MTN' | 'MOOV' | 'CELTIIS';
export const MOMO_NETWORKS: readonly MomoNetwork[] = ['MTN', 'MOOV', 'CELTIIS'];

type Grid = readonly (readonly [maxXof: number, feeXof: number])[];

// MTN MoMo : « Grille tarifaire des retraits Mobile Money ».
const MTN_GRID: Grid = [
  [500, 50], [5_000, 125], [10_000, 225], [20_000, 375], [50_000, 700], [100_000, 1_000], [200_000, 2_000],
  [300_000, 3_000], [500_000, 3_500], [750_000, 5_000], [1_000_000, 6_000], [1_500_000, 8_000], [2_000_000, 9_900],
];

// Celtiis Cash : « Tarifs retrait C'cash ».
// ⚠ Relevé sur une image de faible résolution : à CONFIRMER avec la grille officielle avant la mise en production.
const CELTIIS_GRID: Grid = [
  [500, 25], [5_000, 75], [10_000, 150], [20_000, 250], [50_000, 500], [75_000, 750], [100_000, 1_000],
  [200_000, 2_000], [300_000, 3_000], [500_000, 4_000], [2_000_000, 5_000],
];

export const FEE_GRIDS: Record<MomoNetwork, Grid> = {
  MTN: MTN_GRID,
  MOOV: MTN_GRID, // Moov applique la même grille que MTN (confirmé par l'organisation).
  CELTIIS: CELTIIS_GRID,
};

export const METHOD_BY_NETWORK: Record<MomoNetwork, PaymentMethod> = {
  MTN: 'MOBILE_MONEY_MTN', MOOV: 'MOBILE_MONEY_MOOV', CELTIIS: 'MOBILE_MONEY_CELTIIS',
};

export const NETWORK_LABEL: Record<MomoNetwork, string> = { MTN: 'MTN MoMo', MOOV: 'Moov Money', CELTIIS: 'Celtiis Cash' };

/** Plus gros montant retirable en une fois sur ce réseau. */
export const maxWithdrawal = (network: MomoNetwork): number => FEE_GRIDS[network][FEE_GRIDS[network].length - 1][0];

/** Frais pour retirer `amountXof` (entier ≥ 1). Lève une RangeError au-delà du plafond du réseau. */
export function withdrawalFee(network: MomoNetwork, amountXof: number): number {
  if (!Number.isInteger(amountXof) || amountXof < 1) throw new RangeError(`Montant invalide : ${amountXof}`);
  for (const [max, fee] of FEE_GRIDS[network]) if (amountXof <= max) return fee;
  throw new RangeError(`Montant supérieur au plafond de retrait ${network} (${maxWithdrawal(network)} FCFA)`);
}

/**
 * Montant que l'acheteur doit ENVOYER pour que l'organisation garde au moins `priceXof` après son retrait.
 *
 * Les frais dépendent du montant retiré (donc du montant envoyé, pas du prix) : on cherche le plus petit x tel que
 * x − frais(x) ≥ prix. Comme les frais ne baissent jamais quand le montant monte, la suite x₀ = prix, xₙ₊₁ = prix + frais(xₙ)
 * est croissante et s'arrête sur ce point fixe en au plus (nombre de tranches) itérations.
 */
export function amountToSend(network: MomoNetwork, priceXof: number): { sendXof: number; feeXof: number } {
  if (!Number.isInteger(priceXof) || priceXof < 1) throw new RangeError(`Prix invalide : ${priceXof}`);
  let x = priceXof;
  for (let i = 0; i <= FEE_GRIDS[network].length + 1; i++) {
    const next = priceXof + withdrawalFee(network, x);
    if (next === x) return { sendXof: x, feeXof: x - priceXof };
    x = next;
  }
  /* istanbul ignore next : mathématiquement inatteignable, garde-fou */
  throw new Error(`Calcul du montant à envoyer non convergent (${network}, ${priceXof})`);
}

export interface PaymentOption {
  network: MomoNetwork;
  label: string;
  /** Numéro de l'ORGANISATION sur lequel déposer. */
  number: string;
  accountName: string;
  priceXof: number;
  feeXof: number;
  /** Montant total à envoyer (prix + frais de retrait). */
  amountToSendXof: number;
}

/** Réseaux proposés pour une commande : ceux qui ont un numéro configuré ET dont le plafond de retrait couvre le montant. */
export function buildPaymentOptions(env: Pick<Env, 'MOMO_MTN_NUMBER' | 'MOMO_MOOV_NUMBER' | 'MOMO_CELTIIS_NUMBER' | 'MOMO_ACCOUNT_NAME'>, priceXof: number): PaymentOption[] {
  const numbers: Record<MomoNetwork, string | undefined> = { MTN: env.MOMO_MTN_NUMBER, MOOV: env.MOMO_MOOV_NUMBER, CELTIIS: env.MOMO_CELTIIS_NUMBER };
  const out: PaymentOption[] = [];
  for (const network of MOMO_NETWORKS) {
    const number = numbers[network];
    if (!number) continue;
    try {
      const { sendXof, feeXof } = amountToSend(network, priceXof);
      out.push({ network, label: NETWORK_LABEL[network], number, accountName: env.MOMO_ACCOUNT_NAME, priceXof, feeXof, amountToSendXof: sendXof });
    } catch (e) {
      if (!(e instanceof RangeError)) throw e; // montant au-delà du plafond de ce réseau : réseau non proposé
    }
  }
  return out;
}

/**
 * Lecture « au mieux » du SMS de confirmation collé par l'acheteur : identifiant de transaction et montant.
 * ⚠ Informatif seulement : ne valide JAMAIS un paiement (c'est l'équipe qui vérifie sur le compte de l'organisation).
 * Sert à repérer un SMS déjà utilisé pour une autre commande, et à signaler un montant différent à l'équipe.
 */
export function parseConfirmationSms(text: string | null | undefined): { reference: string | null; amountXof: number | null } {
  if (!text) return { reference: null, amountXof: null };
  const flat = text.replace(/\s+/g, ' ');
  // Une vraie référence contient des chiffres : on exige au moins 5 chiffres pour ne jamais prendre un mot (« effectuée ») pour une référence,
  // ce qui bloquerait à tort un autre acheteur (la référence sert à détecter un SMS réutilisé).
  let reference: string | null = null;
  for (const m of flat.matchAll(/\b(?:id|ref(?:erence|érence)?|transaction|trans|txn)\b[^0-9A-Za-z]{0,20}([0-9A-Za-z]{6,24})/gi)) {
    if ((m[1].match(/\d/g) ?? []).length >= 5) { reference = m[1].toUpperCase(); break; }
  }
  const amt = /(\d{1,3}(?:[ .,]\d{3})+|\d+)(?:[.,]\d{1,2})?\s*(?:fcfa|xof|cfa|f\b)/i.exec(flat);
  const amountXof = amt ? Number(amt[1].replace(/[ .,]/g, '')) : null;
  return { reference, amountXof: amountXof && Number.isFinite(amountXof) ? amountXof : null };
}
