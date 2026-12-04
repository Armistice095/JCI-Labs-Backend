import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { can, eventScope } from '../auth/access';
import { AuthUser } from '../auth/auth.types';
import { AuditService } from '../audit/audit.service';
import { AppException, conflict, invalidState, notFound, validation } from '../common/errors';
import { pageMeta } from '../common/pagination';
import { safeEqual } from '../common/tokens';
import { ENV, Env } from '../config/env';
import { PrismaService } from '../prisma/prisma.service';
import { scopeWhere } from './admin-orders.service';
import { FulfillmentService, lockOrder } from './fulfillment.service';
import { amountToSend, buildPaymentOptions, METHOD_BY_NETWORK, MomoNetwork, parseConfirmationSms } from './momo-fees';
import { PaymentProofsService } from './payment-proofs.service';
import { PaymentsService } from './payments.service';
import { ManualPaymentConfirm, ManualPaymentListQuery, ManualPaymentReject, ManualProofBody } from './sales.schemas';
import { SettingsService } from './settings.service';
import { groupLines, releaseReservation } from './stock';

/** Une commande expirée peut encore recevoir une preuve (l'acheteur a payé en retard) pendant ce délai ; au-delà, il doit contacter l'organisation. */
const LATE_PROOF_DAYS = 7;
/** Statuts de commande qui acceptent l'envoi (ou le renvoi) d'une preuve. */
const PROOF_ORDER_STATUSES = ['PENDING_PAYMENT', 'AWAITING_VERIFICATION', 'EXPIRED'];
const PROOF_PAYMENT_STATUSES = ['PENDING', 'AWAITING_VERIFICATION', 'EXPIRED'] as const;

export const MANUAL_MESSAGES = {
  AWAITING_VERIFICATION: 'Preuve de paiement reçue. Notre équipe vérifie votre dépôt : vous recevrez vos billets par e-mail dès la confirmation.',
} as const;

const fullName = (o: { buyerFirstName: string; buyerLastName: string }) => `${o.buyerFirstName} ${o.buyerLastName}`;

/**
 * Paiement par dépôt Mobile Money vérifié à la main.
 *  1. L'acheteur dépose sur un numéro de l'organisation, puis envoie la preuve (capture d'écran et/ou texte du SMS) → `submitProof`.
 *  2. L'équipe contrôle sur le compte de l'organisation que l'argent est arrivé, puis confirme ou rejette → `confirm` / `reject`.
 *  3. À la confirmation, les billets sont émis par le MÊME code que pour un paiement en ligne (`fulfillPaid`) : stock, numérotation,
 *     billets nominatifs, e-mail. Rien n'est dupliqué, rien ne peut diverger.
 */
@Injectable()
export class ManualPaymentsService {
  private readonly log = new Logger(ManualPaymentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly proofs: PaymentProofsService,
    private readonly fulfillment: FulfillmentService,
    private readonly payments: PaymentsService,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  // ───────────────────────── Acheteur ─────────────────────────

  /** Enregistre (ou remplace) la preuve de dépôt d'une commande. L'acheteur est identifié par la référence + son jeton de suivi, sans compte. */
  async submitProof(reference: string, token: string, input: ManualProofBody, file: Buffer | null) {
    if (this.env.PAYMENT_MODE !== 'manual') throw invalidState("Le paiement par dépôt Mobile Money n'est pas activé.");
    if (!file && !input.smsText) {
      throw validation('Envoyez la capture d’écran du message de confirmation, ou collez le texte du message.', { proof: 'Capture d’écran ou texte du message obligatoire.' });
    }

    const order = await this.prisma.order.findUnique({ where: { reference } });
    if (!order || !order.accessToken || !safeEqual(order.accessToken, token)) throw notFound('Commande introuvable.'); // même réponse : inconnue ou mauvais jeton
    if (order.channel !== 'ONLINE') throw invalidState("Cette commande n'accepte pas de preuve de paiement.");
    if (order.status === 'PAID') throw invalidState('Cette commande est déjà payée.');
    if (!PROOF_ORDER_STATUSES.includes(order.status)) throw invalidState("Cette commande n'accepte plus de preuve de paiement. Contactez l'organisation.");

    // Réseau choisi : doit être proposé (numéro configuré) pour ce montant. Le montant à envoyer est RECALCULÉ ici, jamais pris du client.
    const option = buildPaymentOptions(this.env, order.totalXof).find((o) => o.network === input.network);
    if (!option) throw validation("Ce réseau n'est pas disponible pour cette commande.", { network: "Réseau indisponible pour ce montant." });
    const { sendXof, feeXof } = amountToSend(input.network, order.totalXof);

    const stored = file ? await this.proofs.store(order.id, file) : null; // hors transaction SQL ; supprimé si la transaction échoue
    let replacedPath: string | null = null;
    try {
      await this.prisma.$transaction(async (tx) => {
        const locked = await lockOrder(tx, order.id);
        if (!locked) throw notFound('Commande introuvable.');
        if (!PROOF_ORDER_STATUSES.includes(locked.status)) throw invalidState("Cette commande n'accepte plus de preuve de paiement.");
        if (locked.status === 'EXPIRED' && order.createdAt.getTime() < Date.now() - LATE_PROOF_DAYS * 86_400_000) {
          throw invalidState("Cette commande est trop ancienne. Contactez l'organisation avec votre preuve de paiement.");
        }

        const prior = await tx.payment.findFirst({
          where: { orderId: order.id, provider: 'MANUAL_MOMO', status: { in: [...PROOF_PAYMENT_STATUSES] } },
          orderBy: { createdAt: 'desc' },
        });
        // Un renvoi complète la précédente preuve : sans nouvelle capture, on garde l'ancienne ; sans nouveau texte, l'ancien.
        const text = input.smsText ?? prior?.proofText ?? null;
        const path = stored?.path ?? prior?.proofPath ?? null;
        const mime = stored?.mime ?? prior?.proofMime ?? null;
        const ref = parseConfirmationSms(text).reference;

        // Le même SMS ne peut pas servir deux commandes (fraude classique : réutiliser la preuve d'un autre).
        if (ref) {
          const dup = await tx.payment.findFirst({
            where: { provider: 'MANUAL_MOMO', providerReference: ref, status: { in: ['AWAITING_VERIFICATION', 'PAID'] }, ...(prior ? { id: { not: prior.id } } : {}) },
            select: { id: true },
          });
          if (dup) throw conflict("Ce message de confirmation a déjà été utilisé pour une autre commande. Si c'est une erreur, contactez l'organisation.", 'DUPLICATE_REQUEST');
        }

        const data = {
          provider: 'MANUAL_MOMO' as const, status: 'AWAITING_VERIFICATION' as const, method: METHOD_BY_NETWORK[input.network],
          expectedAmountXof: order.totalXof, feeXof, amountToSendXof: sendXof, payerPhone: input.payerPhone,
          proofText: text, proofPath: path, proofMime: mime, proofSubmittedAt: new Date(), providerReference: ref, failureReason: null,
        };
        if (prior) {
          if (stored && prior.proofPath) replacedPath = prior.proofPath;
          await tx.payment.update({ where: { id: prior.id }, data });
        } else {
          await tx.payment.create({ data: { orderId: order.id, ...data } });
        }
        // Réservation encore active : elle n'expire plus, jusqu'à la décision de l'équipe. Commande expirée : on ne reprend pas les places ici
        // (c'est la confirmation qui tentera de les reprendre ; à défaut, remboursement à faire).
        await tx.order.update({ where: { id: order.id }, data: { status: 'AWAITING_VERIFICATION', ...(locked.reservation_held ? { expiresAt: null } : {}) } });
        await this.audit.log({
          actorId: null, action: 'payment.proof_submitted', entityType: 'order', entityId: order.id,
          metadata: { network: input.network, amountToSendXof: sendXof, hasScreenshot: !!path, hasText: !!text, resubmission: !!prior && prior.status === 'AWAITING_VERIFICATION', lateAfterExpiry: !locked.reservation_held },
        }, tx);
      });
    } catch (e) {
      await this.proofs.remove(stored?.path);
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw conflict("Ce message de confirmation a déjà été utilisé pour une autre commande. Si c'est une erreur, contactez l'organisation.", 'DUPLICATE_REQUEST');
      }
      throw e;
    }
    await this.proofs.remove(replacedPath);
    return { reference: order.reference, status: 'AWAITING_VERIFICATION' as const, message: MANUAL_MESSAGES.AWAITING_VERIFICATION };
  }

  // ───────────────────────── Administration ─────────────────────────

  private row(p: ManualRow) {
    const sms = parseConfirmationSms(p.proofText);
    return {
      paymentId: p.id, orderId: p.orderId, orderReference: p.order.reference, eventId: p.order.eventId, eventTitle: p.order.event.title,
      buyerName: fullName(p.order), buyerPhone: p.order.buyerPhone, payerPhone: p.payerPhone,
      network: networkOf(p.method), status: p.status,
      priceXof: p.expectedAmountXof, feeXof: p.feeXof, amountToSendXof: p.amountToSendXof,
      submittedAt: p.proofSubmittedAt, hasScreenshot: !!p.proofPath, hasText: !!p.proofText,
      providerReference: p.providerReference, smsAmountXof: sms.amountXof,
      lateSubmission: p.status === 'AWAITING_VERIFICATION' && !p.order.reservationHeld,
      verifiedAt: p.verifiedAt, failureReason: p.failureReason,
    };
  }

  /** File de vérification : par défaut les paiements en attente, du plus ancien au plus récent (les plus anciens d'abord = traités en premier). */
  async list(user: AuthUser, q: ManualPaymentListQuery) {
    const scope = scopeWhere(eventScope(user, 'payment.verify'), user.id);
    const orderWhere: Prisma.OrderWhereInput = {
      AND: [
        scope === 'ALL' ? {} : scope,
        q.eventId ? { eventId: q.eventId } : {},
        q.q ? { OR: [
          { reference: { contains: q.q, mode: 'insensitive' } },
          { buyerLastName: { contains: q.q, mode: 'insensitive' } },
          { buyerFirstName: { contains: q.q, mode: 'insensitive' } },
          { buyerPhone: { contains: q.q } },
        ] } : {},
      ],
    };
    const base: Prisma.PaymentWhereInput = { provider: 'MANUAL_MOMO', proofSubmittedAt: { not: null }, order: orderWhere };
    const where: Prisma.PaymentWhereInput = q.status === 'ALL' ? base : { ...base, status: q.status };
    const [total, rows, grouped] = await Promise.all([
      this.prisma.payment.count({ where }),
      this.prisma.payment.findMany({
        where, include: MANUAL_INCLUDE, orderBy: { proofSubmittedAt: q.status === 'AWAITING_VERIFICATION' ? 'asc' : 'desc' },
        skip: (q.page - 1) * q.pageSize, take: q.pageSize,
      }),
      this.prisma.payment.groupBy({ by: ['status'], where: base, _count: { _all: true } }),
    ]);
    const statusCounts: Record<string, number> = { ALL: 0 };
    for (const g of grouped) { statusCounts[g.status] = g._count._all; statusCounts.ALL += g._count._all; }
    return { data: rows.map((p) => this.row(p)), meta: { ...pageMeta(q.page, q.pageSize, total), statusCounts } };
  }

  /** 404 (et non 403) si la personne ne peut pas voir ce paiement : on ne révèle pas son existence. */
  private async loadAuthorized(user: AuthUser, paymentId: string) {
    const p = await this.prisma.payment.findUnique({ where: { id: paymentId }, include: { ...MANUAL_INCLUDE, order: { include: { event: true } } } });
    if (!p || p.provider !== 'MANUAL_MOMO' || !can(user, 'payment.verify', p.order.event)) throw notFound('Paiement introuvable.');
    return p;
  }

  async detail(user: AuthUser, paymentId: string) {
    const p = await this.loadAuthorized(user, paymentId);
    const [holders, items, screenshotUrl] = await Promise.all([
      this.prisma.orderHolder.findMany({ where: { orderId: p.orderId }, orderBy: { id: 'asc' } }),
      this.prisma.orderItem.findMany({ where: { orderId: p.orderId }, include: { category: { select: { name: true, position: true } } } }),
      this.proofs.signedUrl(p.proofPath), // lien valable 10 minutes : à recharger si la page reste ouverte
    ]);
    const sms = parseConfirmationSms(p.proofText);
    const warnings: string[] = [];
    if (p.status === 'AWAITING_VERIFICATION' && !p.order.reservationHeld) warnings.push('LATE_SUBMISSION');
    if (p.amountToSendXof != null && sms.amountXof != null && sms.amountXof !== p.amountToSendXof) warnings.push('SMS_AMOUNT_DIFFERS');
    if (!p.proofText && !p.proofPath) warnings.push('NO_PROOF');
    return {
      ...this.row(p),
      smsText: p.proofText, smsReference: sms.reference, screenshotUrl, screenshotMime: p.proofMime,
      receivedAmountXof: p.receivedAmountXof,
      orderStatus: p.order.status, buyerEmail: p.order.buyerEmail, createdAt: p.order.createdAt,
      items: [...items].sort((a, b) => a.category.position - b.category.position).map((i) => ({ category: i.category.name, quantity: i.quantity, unitPriceXof: i.unitPriceXof })),
      tickets: holders.map((h) => ({ fullName: `${h.firstName} ${h.lastName}`, email: h.email, phone: h.phone })),
      warnings,
    };
  }

  /** L'équipe a vérifié sur le compte de l'organisation que l'argent est arrivé : on émet les billets. Idempotent (double clic sans risque). */
  async confirm(user: AuthUser, paymentId: string, body: ManualPaymentConfirm, ip?: string) {
    const p = await this.loadAuthorized(user, paymentId);
    const now = new Date();
    const result = await this.prisma.$transaction(async (tx) => {
      await lockOrder(tx, p.orderId);
      const pay = await tx.payment.findUniqueOrThrow({ where: { id: paymentId } });
      if (pay.status === 'PAID') return { outcome: 'ALREADY_PAID' as const };
      if (pay.status !== 'AWAITING_VERIFICATION') throw invalidState('Ce paiement ne peut plus être confirmé (déjà traité ou annulé).');
      if (pay.amountToSendXof == null) throw invalidState("Ce paiement n'a pas de montant attendu.");

      const received = body.receivedAmountXof ?? pay.amountToSendXof;
      if (received < pay.amountToSendXof) {
        throw validation(`Le montant reçu (${received} FCFA) est inférieur au montant attendu (${pay.amountToSendXof} FCFA). Rejetez le paiement ou contactez l'acheteur.`, { receivedAmountXof: 'Inférieur au montant attendu.' });
      }

      // Même chemin que le paiement en ligne : stock, billets nominatifs, numérotation. Les recettes comptent le PRIX des billets (frais de retrait exclus).
      const r = await this.fulfillment.fulfillPaid(tx, pay.orderId, { paymentId, amountXof: pay.expectedAmountXof, method: pay.method, confirmedAt: now });
      await tx.payment.update({ where: { id: paymentId }, data: { receivedAmountXof: received, verifiedById: user.id, verifiedAt: now } });
      await this.audit.log({
        actorId: user.id, action: 'payment.manual_confirmed', entityType: 'payment', entityId: paymentId, ip,
        metadata: { orderId: pay.orderId, outcome: r.outcome, receivedAmountXof: received, amountToSendXof: pay.amountToSendXof, priceXof: pay.expectedAmountXof, network: networkOf(pay.method) },
      }, tx);
      return r;
    });
    if (result.outcome === 'FULFILLED') await this.payments.notifyFulfilled(p.orderId); // billets + e-mail (file de tâches, rattrapage automatique si échec)
    const order = await this.prisma.order.findUniqueOrThrow({ where: { id: p.orderId }, select: { status: true } });
    return { outcome: result.outcome, orderId: p.orderId, orderStatus: order.status };
  }

  /** Dépôt introuvable ou insuffisant. Par défaut l'acheteur peut renvoyer une preuve ; sinon la commande est annulée et les places libérées. */
  async reject(user: AuthUser, paymentId: string, body: ManualPaymentReject, ip?: string) {
    const p = await this.loadAuthorized(user, paymentId);
    const now = new Date();
    const window = await this.settings.manualProofWindowMinutes();
    const next = await this.prisma.$transaction(async (tx) => {
      const locked = await lockOrder(tx, p.orderId);
      if (!locked) throw notFound('Commande introuvable.');
      const pay = await tx.payment.findUniqueOrThrow({ where: { id: paymentId } });
      if (pay.status !== 'AWAITING_VERIFICATION') throw invalidState('Ce paiement ne peut plus être rejeté (déjà traité).');

      await tx.payment.update({ where: { id: paymentId }, data: { status: 'FAILED', failureReason: body.reason, verifiedById: user.id, verifiedAt: now } });
      const lines = async () => groupLines((await tx.orderItem.findMany({ where: { orderId: p.orderId } })).map((i) => ({ categoryId: i.categoryId, eventId: locked.event_id, qty: i.quantity })));

      let orderStatus: 'CANCELLED' | 'PENDING_PAYMENT' | 'EXPIRED';
      if (body.cancelOrder) {
        if (locked.reservation_held) await releaseReservation(tx, await lines());
        await tx.order.update({ where: { id: p.orderId }, data: { status: 'CANCELLED', reservationHeld: false, cancelledAt: now, cancelReason: `Paiement rejeté : ${body.reason}`.slice(0, 500) } });
        orderStatus = 'CANCELLED';
      } else if (locked.reservation_held) {
        // Places toujours réservées : l'acheteur a un nouveau délai pour renvoyer une preuve correcte.
        await tx.order.update({ where: { id: p.orderId }, data: { status: 'PENDING_PAYMENT', expiresAt: new Date(now.getTime() + window * 60_000) } });
        await tx.payment.create({ data: { orderId: p.orderId, provider: 'MANUAL_MOMO', status: 'PENDING', expectedAmountXof: pay.expectedAmountXof } });
        orderStatus = 'PENDING_PAYMENT';
      } else {
        // Preuve arrivée après l'expiration (places déjà libérées) : l'acheteur doit refaire sa commande.
        await tx.order.update({ where: { id: p.orderId }, data: { status: 'EXPIRED' } });
        orderStatus = 'EXPIRED';
      }
      await this.audit.log({
        actorId: user.id, action: 'payment.manual_rejected', entityType: 'payment', entityId: paymentId, ip,
        metadata: { orderId: p.orderId, reason: body.reason, cancelOrder: body.cancelOrder, orderStatus },
      }, tx);
      return orderStatus;
    });
    return { orderId: p.orderId, orderStatus: next };
  }
}

// ───────────────────────── Helpers ─────────────────────────

const MANUAL_INCLUDE = { order: { include: { event: { select: { id: true, title: true, createdById: true } } } } } satisfies Prisma.PaymentInclude;
type ManualRow = Prisma.PaymentGetPayload<{ include: typeof MANUAL_INCLUDE }>;

function networkOf(method: string): MomoNetwork | null {
  return method === 'MOBILE_MONEY_MTN' ? 'MTN' : method === 'MOBILE_MONEY_MOOV' ? 'MOOV' : method === 'MOBILE_MONEY_CELTIIS' ? 'CELTIIS' : null;
}

export type { AppException };
