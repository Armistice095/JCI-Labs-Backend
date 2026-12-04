import { Inject, Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { validation } from '../common/errors';
import { ENV, Env } from '../config/env';
import { SupabaseAdminService } from '../supabase/supabase-admin.service';

export const MAX_PROOF_BYTES = 4 * 1024 * 1024;
const SIGNED_URL_SECONDS = 600;

/** Type réel du fichier d'après ses premiers octets (jamais d'après le nom ni l'en-tête envoyés par le client). */
export function detectProofImage(b: Buffer): { mime: string; ext: string } | null {
  if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return { mime: 'image/png', ext: 'png' };
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  // WebP : « RIFF » + taille + « WEBP »
  if (b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  return null;
}

/**
 * Captures d'écran des preuves de paiement : bucket PRIVÉ (aucune URL publique). L'équipe les consulte via des liens signés de courte durée.
 * Le chemin ne contient que des identifiants techniques, jamais de nom ni de numéro de téléphone.
 */
@Injectable()
export class PaymentProofsService {
  private readonly log = new Logger(PaymentProofsService.name);

  constructor(private readonly supabase: SupabaseAdminService, @Inject(ENV) private readonly env: Env) {}

  private get bucket() { return this.supabase.client.storage.from(this.env.PAYMENT_PROOFS_BUCKET); }

  async store(orderId: string, buffer: Buffer): Promise<{ path: string; mime: string }> {
    if (!buffer.length) throw validation('Le fichier est vide.');
    if (buffer.length > MAX_PROOF_BYTES) throw validation('Image trop lourde (4 Mo maximum).');
    const type = detectProofImage(buffer);
    if (!type) throw validation('Format non accepté : envoyez une capture d’écran au format PNG, JPEG ou WebP.');
    const path = `${orderId}/${randomUUID()}.${type.ext}`;
    const { error } = await this.bucket.upload(path, buffer, { contentType: type.mime, cacheControl: '0', upsert: false });
    if (error) {
      this.log.error(`Envoi de la preuve impossible : ${error.message}`);
      throw validation("Impossible d'enregistrer l'image. Réessayez, ou collez le texte du message de confirmation.");
    }
    return { path, mime: type.mime };
  }

  /** Suppression « au mieux » : un échec ne doit jamais bloquer le paiement (le fichier orphelin est sans danger, le bucket est privé). */
  async remove(path: string | null | undefined): Promise<void> {
    if (!path) return;
    const { error } = await this.bucket.remove([path]);
    if (error) this.log.warn(`Suppression de ${path} impossible : ${error.message}`);
  }

  async signedUrl(path: string | null | undefined): Promise<string | null> {
    if (!path) return null;
    const { data, error } = await this.bucket.createSignedUrl(path, SIGNED_URL_SECONDS);
    if (error || !data?.signedUrl) {
      this.log.warn(`Lien signé impossible pour ${path} : ${error?.message ?? 'inconnu'}`);
      return null;
    }
    return data.signedUrl;
  }
}
