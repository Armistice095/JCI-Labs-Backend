/**
 * Paiement par dépôt Mobile Money vérifié à la main (HTTP + vraie base PostgreSQL). Supabase Auth/Storage simulés.
 * Prérequis : voir README, section « Tests ».  ⚠ Vide les tables à chaque exécution.
 */
import { randomUUID } from 'node:crypto';
import { checkContract } from './contract';
import { fakeStorage } from './fakes';

const TEST_DB = process.env.TEST_DATABASE_URL;
const d = TEST_DB ? describe : describe.skip;

// Une capture d'écran minimale : seule la signature PNG compte pour la détection du type.
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(2000, 7)]);

d('Paiement manuel (e2e)', () => {
  let app: import('@nestjs/platform-fastify').NestFastifyApplication;
  let prisma: import('../src/prisma/prisma.service').PrismaService;
  let maintenance: import('../src/sales/maintenance.service').MaintenanceService;
  const storage = fakeStorage();
  const ids = { admin: randomUUID(), organizer: randomUUID(), seller: randomUUID() };
  let slug: string; let eventId: string;
  const cat: Record<string, string> = {};

  const call = async (method: 'GET' | 'POST', url: string, opts: { as?: string; payload?: object; headers?: Record<string, string> } = {}) => {
    const res = await app.inject({ method, url: `/api/v1${url}`, headers: { ...(opts.as ? { authorization: `Bearer ${opts.as}` } : {}), ...opts.headers }, payload: opts.payload as never });
    checkContract(method, `/api/v1${url}`, res.statusCode, res.body); // le contrat OpenAPI doit refléter la réalité
    return res;
  };
  const json = (r: { body: string }) => JSON.parse(r.body);
  const key = () => `${randomUUID()}-key`;
  const buyer = { firstName: 'Koffi', lastName: 'Ahoussou', email: 'koffi@exemple.bj', phone: '+229 01 95 78 95 13' };
  const holders = (categoryId: string, n = 1) => Array.from({ length: n }, (_, i) => ({ categoryId, firstName: `Prénom${i}`, lastName: 'Nom', email: `p${i}@exemple.bj` }));
  const order = (tickets: object[]) => call('POST', `/public/events/${slug}/orders`, { headers: { 'idempotency-key': key() }, payload: { buyer, tickets, acceptedTerms: true } });
  const stock = async (name: string) => { const c = await prisma.ticketCategory.findUniqueOrThrow({ where: { id: cat[name] } }); return { sold: c.soldCount, reserved: c.reservedCount }; };
  const state = (reference: string) => prisma.order.findUniqueOrThrow({ where: { reference }, include: { payments: true, tickets: true } });

  const multipart = (fields: Record<string, string>, file?: Buffer) => {
    const b = `----t${randomUUID()}`;
    const parts: Buffer[] = Object.entries(fields).map(([k, v]) => Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
    if (file) parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="proof"; filename="capture.png"\r\nContent-Type: image/png\r\n\r\n`), file, Buffer.from('\r\n'));
    parts.push(Buffer.from(`--${b}--\r\n`));
    return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${b}` } };
  };
  const sendProof = async (ref: string, token: string, fields: Record<string, string>, file?: Buffer) => {
    const { payload, headers } = multipart(fields, file);
    const url = `/api/v1/public/orders/${ref}/payment-proof?token=${encodeURIComponent(token)}`;
    const res = await app.inject({ method: 'POST', url, headers, payload });
    checkContract('POST', url, res.statusCode, res.body);
    return res;
  };
  const proofJson = (ref: string, token: string, payload: object) =>
    call('POST', `/public/orders/${ref}/payment-proof?token=${encodeURIComponent(token)}`, { payload });
  const status = (ref: string, token: string) => call('GET', `/public/orders/${ref}?token=${encodeURIComponent(token)}`);
  const payOf = async (reference: string) => (await prisma.payment.findFirstOrThrow({ where: { order: { reference }, provider: 'MANUAL_MOMO' }, orderBy: { createdAt: 'desc' } }));

  beforeAll(async () => {
    Object.assign(process.env, {
      DATABASE_URL: TEST_DB, DIRECT_URL: TEST_DB, SUPABASE_URL: 'http://localhost:54321', SUPABASE_SERVICE_ROLE_KEY: 'x'.repeat(30),
      PUBLIC_WEB_URL: 'http://localhost:5173', ADMIN_WEB_URL: 'http://localhost:5174', RATE_LIMIT_DISABLED: 'true', JOBS_POLL_SECONDS: '0.5', PROCESS_ROLE: 'all',
      PAYMENT_MODE: 'manual', MOMO_MTN_NUMBER: '+2290197000001', MOMO_MOOV_NUMBER: '0196000002', MOMO_ACCOUNT_NAME: 'JCI Comé Test', TICKET_QR_BASE_URL: 'https://jcicomee.com/billet',
    });
    delete process.env.MOMO_CELTIIS_NUMBER;
    const { Test } = await import('@nestjs/testing');
    const { FastifyAdapter } = await import('@nestjs/platform-fastify');
    const { AppModule } = await import('../src/app.module');
    const { TokenVerifier } = await import('../src/auth/token-verifier.service');
    const { SupabaseAdminService } = await import('../src/supabase/supabase-admin.service');
    const { AllExceptionsFilter } = await import('../src/common/http-exception.filter');
    const { PrismaService } = await import('../src/prisma/prisma.service');
    const { MaintenanceService } = await import('../src/sales/maintenance.service');

    const mod = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(TokenVerifier).useValue({ verify: async (t: string) => t })
      .overrideProvider(SupabaseAdminService).useValue({ client: storage.client })
      .compile();
    app = mod.createNestApplication(new FastifyAdapter({ trustProxy: true }), { rawBody: true });
    await app.register((await import('@fastify/multipart')).default as never, { limits: { fileSize: 2 * 1024 * 1024, files: 1 } });
    app.setGlobalPrefix('api/v1');
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    prisma = app.get(PrismaService);
    maintenance = app.get(MaintenanceService);

    await prisma.$executeRawUnsafe('TRUNCATE audit_logs, payment_events, order_holders, ticket_categories, events, user_roles, profiles, counters, auth.users CASCADE');
    const roles = Object.fromEntries((await prisma.role.findMany()).map((r) => [r.code, r.id]));
    const mk = async (id: string, email: string, role: string, scoped?: string) => {
      await prisma.$executeRawUnsafe(`INSERT INTO auth.users(id,email) VALUES ('${id}','${email}')`);
      await prisma.profile.create({ data: { id, email, firstName: email.split('@')[0], lastName: 'Test' } });
      await prisma.userRole.create({ data: { userId: id, roleId: roles[role], eventId: scoped ?? null } });
    };
    await mk(ids.admin, 'admin@t.bj', 'ADMIN');
    await mk(ids.organizer, 'orga@t.bj', 'ORGANIZER');
    const ev = await prisma.event.create({
      data: {
        slug: 'leadership-impact-2026', title: 'Leadership & Impact', description: 'Une journée pour inspirer.', status: 'PUBLISHED', publishedAt: new Date(),
        startsAt: new Date(Date.now() + 20 * 86400e3), endsAt: new Date(Date.now() + 20 * 86400e3 + 9 * 3600e3), venueName: 'Centre des Congrès', city: 'Comé',
        salesOpensAt: new Date(Date.now() - 86400e3), salesClosesAt: new Date(Date.now() + 19 * 86400e3), maxPerOrder: 5, createdById: ids.admin,
      },
    });
    eventId = ev.id; slug = ev.slug;
    for (const [i, [name, price, quota]] of ([['Standard', 3000, 100], ['Rare', 2000, 3]] as const).entries()) {
      cat[name] = (await prisma.ticketCategory.create({ data: { eventId, name, priceXof: price, quota, position: i } })).id;
    }
    await mk(ids.seller, 'vendeur@t.bj', 'SELLER', eventId);
  }, 60000);

  afterAll(async () => { await app?.close(); });

  // ───────────── Acheteur ─────────────
  let ref1: string; let token1: string; let pay1: string;

  it('commande : réserve les places et renvoie les numéros de l’organisation avec prix + frais de retrait', async () => {
    const r = await order(holders(cat.Standard, 2)); // 6 000 FCFA
    expect(r.statusCode).toBe(201);
    const o = json(r);
    ref1 = o.reference; token1 = o.accessToken;
    expect(o.paymentMode).toBe('MANUAL');
    expect(o.checkoutUrl).toBeNull();
    expect(o.amountXof).toBe(6000);
    // Seuls MTN et Moov ont un numéro configuré. 6 000 + frais(6 225 → tranche 225) = 6 225. Moov : même grille.
    expect(o.paymentOptions.map((x: any) => x.network)).toEqual(['MTN', 'MOOV']);
    expect(o.paymentOptions[0]).toMatchObject({ number: '+2290197000001', accountName: 'JCI Comé Test', priceXof: 6000, feeXof: 225, amountToSendXof: 6225 });
    expect(o.paymentOptions[1].number).toBe('0196000002');
    expect(await stock('Standard')).toEqual({ sold: 0, reserved: 2 });
    const p = await payOf(ref1);
    expect(p).toMatchObject({ provider: 'MANUAL_MOMO', status: 'PENDING', expectedAmountXof: 6000 });
    pay1 = p.id;
    const window = new Date(o.reservedUntil).getTime() - Date.now();
    expect(window).toBeGreaterThan(110 * 60_000); expect(window).toBeLessThanOrEqual(120 * 60_000 + 5000); // 2 h pour envoyer la preuve
  });

  it('suivi de commande : instructions de dépôt, aucune preuve encore', async () => {
    const s = json(await status(ref1, token1));
    expect(s).toMatchObject({ status: 'PENDING_PAYMENT', paymentMode: 'MANUAL', tickets: [] });
    expect(s.manualPayment.options).toHaveLength(2);
    expect(s.manualPayment.proof).toBeNull();
  });

  it('preuve refusée : sans capture ni texte, mauvais jeton, réseau non proposé, fichier qui n’est pas une image', async () => {
    expect((await proofJson(ref1, token1, { network: 'MTN', payerPhone: '+22997000000' })).statusCode).toBe(422);
    expect((await proofJson(ref1, 'x'.repeat(30), { network: 'MTN', payerPhone: '+22997000000', smsText: 'ID 1234567890' })).statusCode).toBe(404);
    expect((await proofJson(ref1, token1, { network: 'CELTIIS', payerPhone: '+22997000000', smsText: 'ID 1234567890' })).statusCode).toBe(422); // pas de numéro Celtiis configuré
    expect((await sendProof(ref1, token1, { network: 'MTN', payerPhone: '+22997000000' }, Buffer.from('%PDF-1.4 pas une image'.padEnd(500, 'x')))).statusCode).toBe(422);
    expect((await state(ref1)).status).toBe('PENDING_PAYMENT'); // rien n'a changé
    expect(storage.bucket('payment-proofs').size).toBe(0);
  });

  it('preuve : capture + texte du SMS → en vérification, la réservation n’expire plus', async () => {
    const sms = 'Vous avez envoye 6 225 FCFA au 0197000001. ID de la transaction: 7788990011. Solde: 12 000 FCFA';
    const r = await sendProof(ref1, token1, { network: 'MTN', payerPhone: '0197123456', smsText: sms }, PNG);
    expect(r.statusCode).toBe(200);
    expect(json(r)).toMatchObject({ reference: ref1, status: 'AWAITING_VERIFICATION' });
    const o = await state(ref1);
    expect(o).toMatchObject({ status: 'AWAITING_VERIFICATION', reservationHeld: true, expiresAt: null });
    const p = o.payments.find((x) => x.provider === 'MANUAL_MOMO')!;
    expect(p).toMatchObject({ status: 'AWAITING_VERIFICATION', method: 'MOBILE_MONEY_MTN', feeXof: 225, amountToSendXof: 6225, providerReference: '7788990011' });
    expect(p.proofPath).toMatch(new RegExp(`^${o.id}/.+\\.png$`));
    expect(storage.bucket('payment-proofs').has(p.proofPath!)).toBe(true);
    const s = json(await status(ref1, token1));
    expect(s.status).toBe('AWAITING_VERIFICATION');
    expect(s.manualPayment.proof).toMatchObject({ network: 'MTN', amountToSendXof: 6225, hasScreenshot: true, hasText: true });
    expect(s.manualPayment.options).toEqual(expect.any(Array));
  });

  it('une commande en vérification garde ses places même longtemps après la fin du délai initial', async () => {
    await maintenance.run(new Date(Date.now() + 30 * 86400e3)); // un mois plus tard
    expect((await state(ref1)).status).toBe('AWAITING_VERIFICATION');
    expect(await stock('Standard')).toEqual({ sold: 0, reserved: 2 });
  });

  it('le même SMS ne peut pas servir une deuxième commande', async () => {
    const r2 = json(await order(holders(cat.Standard, 1)));
    const dup = await proofJson(r2.reference, r2.accessToken, { network: 'MOOV', payerPhone: '0196111111', smsText: 'Transfert reussi. ID de la transaction: 7788990011' });
    expect(dup.statusCode).toBe(409);
    expect(json(dup).code).toBe('DUPLICATE_REQUEST');
    expect((await state(r2.reference)).status).toBe('PENDING_PAYMENT');
  });

  // ───────────── Administration ─────────────
  it('droits : un vendeur ou un organisateur ne peut ni voir ni confirmer ; sans jeton 401', async () => {
    for (const as of [ids.seller, ids.organizer]) {
      expect((await call('GET', '/manual-payments', { as })).statusCode).toBe(403);
      expect((await call('POST', `/manual-payments/${pay1}/confirm`, { as, payload: { receivedConfirmed: true } })).statusCode).toBe(403);
    }
    expect((await call('GET', '/manual-payments')).statusCode).toBe(401);
    expect((await state(ref1)).status).toBe('AWAITING_VERIFICATION');
  });

  it('file de vérification et détail (capture, SMS, avertissements)', async () => {
    const l = json(await call('GET', '/manual-payments', { as: ids.admin }));
    expect(l.data).toHaveLength(1);
    expect(l.data[0]).toMatchObject({ paymentId: pay1, orderReference: ref1, buyerName: 'Koffi Ahoussou', payerPhone: '+2290197123456', network: 'MTN', priceXof: 6000, feeXof: 225, amountToSendXof: 6225, hasScreenshot: true, smsAmountXof: 6225, lateSubmission: false });
    expect(l.meta.statusCounts).toMatchObject({ ALL: 1, AWAITING_VERIFICATION: 1 });
    const det = await call('GET', `/manual-payments/${pay1}`, { as: ids.admin });
    expect(det.headers['cache-control']).toBe('no-store');
    const d1 = json(det);
    expect(d1.screenshotUrl).toMatch(/^http:\/\/storage\.test\/payment-proofs\//);
    expect(d1.smsText).toContain('7788990011');
    expect(d1.warnings).toEqual([]);
    expect(d1.tickets).toHaveLength(2);
    expect(d1.items).toEqual([{ category: 'Standard', quantity: 2, unitPriceXof: 3000 }]);
    expect((await call('GET', `/manual-payments/${randomUUID()}`, { as: ids.admin })).statusCode).toBe(404);
  });

  it('confirmation : exige la case cochée, refuse un montant reçu insuffisant, puis émet les billets (une seule fois)', async () => {
    expect((await call('POST', `/manual-payments/${pay1}/confirm`, { as: ids.admin, payload: { receivedConfirmed: false } })).statusCode).toBe(422);
    const low = await call('POST', `/manual-payments/${pay1}/confirm`, { as: ids.admin, payload: { receivedConfirmed: true, receivedAmountXof: 6000 } });
    expect(low.statusCode).toBe(422); // 6 225 attendus
    expect((await state(ref1)).status).toBe('AWAITING_VERIFICATION');

    const before = await stock('Standard'); // inclut la commande du test « SMS réutilisé », encore en attente
    const enqueue = jest.spyOn(app.get((await import('../src/jobs/jobs.service')).JobsService), 'enqueue');
    const ok = await call('POST', `/manual-payments/${pay1}/confirm`, { as: ids.admin, payload: { receivedConfirmed: true } });
    expect(ok.statusCode).toBe(200);
    // L'e-mail des billets est demandé (file de tâches, avec rattrapage automatique en cas d'échec d'envoi)
    expect(enqueue).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ orderId: (await state(ref1)).id }));
    expect(json(ok)).toMatchObject({ outcome: 'FULFILLED', orderStatus: 'PAID' });
    const o = await state(ref1);
    expect(o.status).toBe('PAID');
    expect(o.tickets).toHaveLength(2);
    expect(o.tickets.every((t) => t.status === 'VALID')).toBe(true);
    expect(await stock('Standard')).toEqual({ sold: 2, reserved: before.reserved - 2 }); // les 2 places passent de « réservées » à « vendues »
    const p = o.payments.find((x) => x.id === pay1)!;
    // Les recettes comptent le PRIX des billets (6 000), pas les frais de retrait.
    expect(p).toMatchObject({ status: 'PAID', confirmedAmountXof: 6000, receivedAmountXof: 6225, verifiedById: ids.admin });
    expect(p.verifiedAt).not.toBeNull();
    expect(await prisma.auditLog.count({ where: { action: 'payment.manual_confirmed', entityId: pay1 } })).toBe(1);

    // Double clic : aucun billet en plus
    const again = await call('POST', `/manual-payments/${pay1}/confirm`, { as: ids.admin, payload: { receivedConfirmed: true } });
    expect(json(again).outcome).toBe('ALREADY_PAID');
    expect(await prisma.ticket.count({ where: { orderId: o.id } })).toBe(2);
    expect(await stock('Standard')).toEqual({ sold: 2, reserved: before.reserved - 2 });

    // Une confirmation ne peut plus être rejetée
    expect((await call('POST', `/manual-payments/${pay1}/reject`, { as: ids.admin, payload: { reason: 'Erreur' } })).statusCode).toBe(409);
    const s = json(await status(ref1, token1));
    expect(s.status).toBe('PAID');
    expect(s.tickets).toHaveLength(2);
  });

  it('rejet sans annulation : l’acheteur voit le motif et peut renvoyer une preuve ; le rejet libère la référence du SMS', async () => {
    const o2 = json(await order(holders(cat.Standard, 1)));
    await proofJson(o2.reference, o2.accessToken, { network: 'MOOV', payerPhone: '0196111111', smsText: 'Transfert OK ID de la transaction: 5544332211' });
    const p2 = await payOf(o2.reference);
    expect((await call('POST', `/manual-payments/${p2.id}/reject`, { as: ids.admin, payload: { reason: 'x' } })).statusCode).toBe(422); // motif trop court

    const rj = await call('POST', `/manual-payments/${p2.id}/reject`, { as: ids.admin, payload: { reason: 'Aucun dépôt reçu de ce numéro' } });
    expect(rj.statusCode).toBe(200);
    expect(json(rj)).toMatchObject({ orderStatus: 'PENDING_PAYMENT' });
    const o = await state(o2.reference);
    expect(o.status).toBe('PENDING_PAYMENT');
    expect(o.reservationHeld).toBe(true);
    expect(o.expiresAt).not.toBeNull(); // nouveau délai pour renvoyer une preuve
    expect(o.payments.find((x) => x.id === p2.id)).toMatchObject({ status: 'FAILED', failureReason: 'Aucun dépôt reçu de ce numéro' });
    expect(o.payments.filter((x) => x.status === 'PENDING')).toHaveLength(1);

    const s = json(await status(o2.reference, o2.accessToken));
    expect(s.manualPayment.rejectionReason).toBe('Aucun dépôt reçu de ce numéro');
    expect(s.message).toMatch(/n'a pas pu être vérifié/);

    // Il renvoie une preuve (le même SMS est de nouveau utilisable puisque le premier paiement est rejeté)
    const re = await proofJson(o2.reference, o2.accessToken, { network: 'MOOV', payerPhone: '0196111111', smsText: 'Transfert OK ID de la transaction: 5544332211' });
    expect(re.statusCode).toBe(200);
    expect((await state(o2.reference)).status).toBe('AWAITING_VERIFICATION');
    expect(await prisma.payment.count({ where: { orderId: o.id, status: 'AWAITING_VERIFICATION' } })).toBe(1);
  });

  it('rejet avec annulation : la commande est annulée et les places libérées', async () => {
    const before = await stock('Standard');
    const o3 = json(await order(holders(cat.Standard, 2)));
    expect((await stock('Standard')).reserved).toBe(before.reserved + 2);
    await proofJson(o3.reference, o3.accessToken, { network: 'MTN', payerPhone: '0197123456', smsText: 'Faux message sans identifiant' });
    const p3 = await payOf(o3.reference);
    const r = await call('POST', `/manual-payments/${p3.id}/reject`, { as: ids.admin, payload: { reason: 'Fausse preuve de paiement', cancelOrder: true } });
    expect(json(r)).toMatchObject({ orderStatus: 'CANCELLED' });
    expect((await state(o3.reference)).status).toBe('CANCELLED');
    expect((await stock('Standard')).reserved).toBe(before.reserved);
    // Annulée : plus de preuve acceptée
    expect((await proofJson(o3.reference, o3.accessToken, { network: 'MTN', payerPhone: '0197123456', smsText: 'ID 9999999999' })).statusCode).toBe(409);
  });

  it('preuve tardive : commande expirée dont les places sont reprises par un autre → remboursement à faire, jamais de surbooking', async () => {
    // Il reste 3 places « Rare » : on en réserve 3, on laisse expirer, un autre acheteur les prend, puis la première preuve arrive.
    const late = json(await order(holders(cat.Rare, 3)));
    await maintenance.run(new Date(Date.now() + 3 * 3600e3)); // le délai de 2 h est passé : la commande expire, les places sont libérées
    expect((await state(late.reference)).status).toBe('EXPIRED');
    const other = json(await order(holders(cat.Rare, 3)));
    expect(other.reference).toBeDefined();

    const sent = await proofJson(late.reference, late.accessToken, { network: 'MTN', payerPhone: '0197123456', smsText: 'Transfert OK ID de la transaction: 1212121212' });
    expect(sent.statusCode).toBe(200);
    const pl = await payOf(late.reference);
    const det = json(await call('GET', `/manual-payments/${pl.id}`, { as: ids.admin }));
    expect(det.warnings).toContain('LATE_SUBMISSION');
    const c = await call('POST', `/manual-payments/${pl.id}/confirm`, { as: ids.admin, payload: { receivedConfirmed: true } });
    expect(json(c).outcome).toBe('REFUND_REQUIRED'); // l'argent est là mais les places sont parties
    expect(await prisma.ticket.count({ where: { order: { reference: late.reference } } })).toBe(0);
    const rare = await stock('Rare');
    expect(rare.sold + rare.reserved).toBeLessThanOrEqual(3);
  });

  it('paiement en ligne désactivé : la route FedaPay n’existe pas, et « réessayer le paiement » renvoie vers l’envoi de preuve', async () => {
    expect((await call('POST', '/webhooks/fedapay', { payload: { name: 'transaction.approved' } })).statusCode).toBe(404);
    const o4 = json(await order(holders(cat.Standard, 1)));
    const r = await call('POST', `/public/orders/${o4.reference}/retry-payment?token=${encodeURIComponent(o4.accessToken)}`);
    expect(r.statusCode).toBe(409);
  });
});
