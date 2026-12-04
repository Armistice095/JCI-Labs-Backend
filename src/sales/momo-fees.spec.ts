import { amountToSend, buildPaymentOptions, FEE_GRIDS, maxWithdrawal, MOMO_NETWORKS, parseConfirmationSms, withdrawalFee } from './momo-fees';

describe('frais de retrait Mobile Money', () => {
  it('MTN : bornes de tranches (grille officielle)', () => {
    const cases: [number, number][] = [
      [1, 50], [500, 50], [501, 125], [5_000, 125], [5_001, 225], [10_000, 225], [10_001, 375], [20_000, 375],
      [20_001, 700], [50_000, 700], [50_001, 1_000], [100_000, 1_000], [100_001, 2_000], [200_000, 2_000],
      [200_001, 3_000], [300_000, 3_000], [300_001, 3_500], [500_000, 3_500], [500_001, 5_000], [750_000, 5_000],
      [750_001, 6_000], [1_000_000, 6_000], [1_000_001, 8_000], [1_500_000, 8_000], [1_500_001, 9_900], [2_000_000, 9_900],
    ];
    for (const [amount, fee] of cases) expect(withdrawalFee('MTN', amount)).toBe(fee);
  });

  it('Moov applique la même grille que MTN', () => {
    expect(FEE_GRIDS.MOOV).toBe(FEE_GRIDS.MTN);
    for (const a of [1, 500, 501, 12_345, 250_000, 2_000_000]) expect(withdrawalFee('MOOV', a)).toBe(withdrawalFee('MTN', a));
  });

  it('Celtiis a sa propre grille', () => {
    expect(withdrawalFee('CELTIIS', 500)).toBe(25);
    expect(withdrawalFee('CELTIIS', 501)).toBe(75);
    expect(withdrawalFee('CELTIIS', 2_000_000)).toBe(5_000);
  });

  it('refuse un montant invalide ou au-delà du plafond', () => {
    expect(() => withdrawalFee('MTN', 0)).toThrow(RangeError);
    expect(() => withdrawalFee('MTN', 1.5)).toThrow(RangeError);
    expect(() => withdrawalFee('MTN', 2_000_001)).toThrow(RangeError);
    expect(maxWithdrawal('MTN')).toBe(2_000_000);
  });

  it('les frais ne baissent jamais quand le montant augmente (condition de convergence du calcul)', () => {
    for (const n of MOMO_NETWORKS) {
      let prev = 0;
      for (const [max, fee] of FEE_GRIDS[n]) { expect(fee).toBeGreaterThanOrEqual(prev); prev = fee; expect(max).toBeGreaterThan(0); }
    }
  });
});

describe('montant à envoyer (prix + frais de retrait)', () => {
  it('exemples concrets MTN', () => {
    expect(amountToSend('MTN', 500)).toEqual({ sendXof: 625, feeXof: 125 }); // 500 + 50 ne suffit pas : 550 passe en tranche 125
    expect(amountToSend('MTN', 5_000)).toEqual({ sendXof: 5_225, feeXof: 225 });
    expect(amountToSend('MTN', 2_000)).toEqual({ sendXof: 2_125, feeXof: 125 });
    expect(amountToSend('MTN', 10_000)).toEqual({ sendXof: 10_375, feeXof: 375 });
  });

  it('exemple Celtiis', () => {
    expect(amountToSend('CELTIIS', 2_000)).toEqual({ sendXof: 2_075, feeXof: 75 });
  });

  it("l'organisation reçoit toujours au moins le prix, et l'acheteur ne paie jamais un franc de trop (minimalité)", () => {
    for (const n of MOMO_NETWORKS) {
      const prices = [...Array.from({ length: 6_000 }, (_, i) => i + 1), ...Array.from({ length: 400 }, (_, i) => 6_000 + i * 997)];
      for (const price of prices) {
        let r: { sendXof: number; feeXof: number };
        try { r = amountToSend(n, price); } catch (e) { expect(e).toBeInstanceOf(RangeError); continue; }
        expect(r.sendXof - withdrawalFee(n, r.sendXof)).toBeGreaterThanOrEqual(price); // l'organisation garde le prix
        expect(r.feeXof).toBe(r.sendXof - price);
        if (r.sendXof - 1 >= price) expect(r.sendXof - 1 - withdrawalFee(n, r.sendXof - 1)).toBeLessThan(price); // minimal
      }
    }
  });

  it('refuse un prix invalide', () => {
    expect(() => amountToSend('MTN', 0)).toThrow(RangeError);
    expect(() => amountToSend('MTN', 10.5)).toThrow(RangeError);
  });
});

describe('options de paiement affichées', () => {
  const env = { MOMO_MTN_NUMBER: '+2290197000001', MOMO_MOOV_NUMBER: '+2290196000002', MOMO_CELTIIS_NUMBER: undefined, MOMO_ACCOUNT_NAME: 'JCI Comé' };

  it('ne propose que les réseaux qui ont un numéro', () => {
    const o = buildPaymentOptions(env, 5_000);
    expect(o.map((x) => x.network)).toEqual(['MTN', 'MOOV']);
    expect(o[0]).toMatchObject({ number: '+2290197000001', accountName: 'JCI Comé', priceXof: 5_000, feeXof: 225, amountToSendXof: 5_225 });
  });

  it('retire un réseau dont le plafond de retrait ne couvre pas le montant', () => {
    const o = buildPaymentOptions({ ...env, MOMO_CELTIIS_NUMBER: '+2290150000003' }, 1_999_900);
    expect(o.map((x) => x.network)).not.toContain('MTN'); // 1 999 900 + frais dépasse 2 000 000
  });

  it('aucun numéro configuré = aucune option', () => {
    expect(buildPaymentOptions({ ...env, MOMO_MTN_NUMBER: undefined, MOMO_MOOV_NUMBER: undefined }, 5_000)).toEqual([]);
  });
});

describe('lecture du SMS de confirmation', () => {
  it('trouve la référence et le montant', () => {
    const r = parseConfirmationSms("Vous avez envoye 5 225 FCFA au 0197000001 (JCI COME). ID de la transaction: 1234567890. Nouveau solde: 12 000 FCFA");
    expect(r.reference).toBe('1234567890');
    expect(r.amountXof).toBe(5225);
  });

  it('ne prend jamais un mot pour une référence', () => {
    expect(parseConfirmationSms('Votre transaction effectuée avec succès pour 5000 FCFA').reference).toBeNull();
    expect(parseConfirmationSms('Transaction reussie').reference).toBeNull();
  });

  it('texte vide ou sans information', () => {
    expect(parseConfirmationSms('')).toEqual({ reference: null, amountXof: null });
    expect(parseConfirmationSms(null)).toEqual({ reference: null, amountXof: null });
    expect(parseConfirmationSms('bonjour')).toEqual({ reference: null, amountXof: null });
  });
});
