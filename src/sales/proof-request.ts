import type { FastifyRequest } from 'fastify';
import { AppException, validation } from '../common/errors';
import { MAX_PROOF_BYTES } from './payment-proofs.service';

/**
 * Lit la preuve de paiement envoyée par l'acheteur : soit du JSON (texte du SMS seul), soit du multipart
 * (champs texte `network`, `payerPhone`, `smsText` + un fichier image : la capture d'écran).
 * Aucune validation métier ici : le schéma Zod et le service s'en chargent.
 */
export async function readProofRequest(req: FastifyRequest): Promise<{ body: Record<string, unknown>; file: Buffer | null }> {
  if (!req.isMultipart()) return { body: (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>, file: null };

  const body: Record<string, unknown> = {};
  let file: Buffer | null = null;
  try {
    for await (const part of req.parts({ limits: { fileSize: MAX_PROOF_BYTES, files: 1, fields: 10 } })) {
      if (part.type === 'file') {
        const buf = await part.toBuffer(); // doit toujours être consommé, sinon la requête reste bloquée
        file = buf.length ? buf : null;     // formulaire envoyé sans fichier choisi : fichier vide = pas de fichier
      } else {
        body[part.fieldname] = part.value;
      }
    }
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === 'FST_REQ_FILE_TOO_LARGE') throw new AppException('VALIDATION_ERROR', 'Image trop lourde (4 Mo maximum).', 413);
    if (code === 'FST_FILES_LIMIT') throw validation('Envoyez une seule image à la fois.');
    throw e;
  }
  return { body, file };
}
