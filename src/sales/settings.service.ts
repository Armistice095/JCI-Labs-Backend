import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class SettingsService {
  private cache: { ttl: number; at: number } | null = null;
  private proofCache: { minutes: number; at: number } | null = null;
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Paiement manuel : temps laissé à l'acheteur pour envoyer sa preuve de dépôt (défaut 2 h, borné à 15 min – 24 h).
   * Une fois la preuve envoyée, la réservation n'expire plus : elle dure jusqu'à la décision de l'équipe.
   */
  async manualProofWindowMinutes(): Promise<number> {
    if (this.proofCache && Date.now() - this.proofCache.at < 60_000) return this.proofCache.minutes;
    const row = await this.prisma.appSetting.findUnique({ where: { key: 'manual_proof_window_minutes' } });
    const raw = typeof row?.value === 'number' ? row.value : Number(row?.value);
    const minutes = Number.isFinite(raw) ? Math.min(1440, Math.max(15, Math.round(raw))) : 120;
    this.proofCache = { minutes, at: Date.now() };
    return minutes;
  }

  /** Durée de réservation des places pendant le paiement (défaut 15 min, bornée à 5–60). */
  async reservationTtlMinutes(): Promise<number> {
    if (this.cache && Date.now() - this.cache.at < 60_000) return this.cache.ttl;
    const row = await this.prisma.appSetting.findUnique({ where: { key: 'reservation_ttl_minutes' } });
    const raw = typeof row?.value === 'number' ? row.value : Number(row?.value);
    const ttl = Number.isFinite(raw) ? Math.min(60, Math.max(5, Math.round(raw))) : 15;
    this.cache = { ttl, at: Date.now() };
    return ttl;
  }
}
