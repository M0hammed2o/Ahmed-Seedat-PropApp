import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getWhatsAppProvider, MAX_WHATSAPP_MEDIA_BYTES } from '@/lib/providers/whatsapp';
import { scanUpload } from '@/lib/uploadScan';
import { removeProtectedObjects, storeScannedUpload } from '@/lib/protectedStorage';

// Tenant media from WhatsApp (2026-11-22). A photo a verified tenant sends is downloaded from the
// provider, malware-scanned (fail closed: no scanner, no storage), stored in the private documents
// bucket under the ticket's org/property folder, and attached to the maintenance ticket as an
// ordinary document (documents.maintenance_ticket_id + lease_id) -- the same path the tenant-portal
// upload uses, so staff see it on the ticket and the tenant can read it back in the portal.

export const WHATSAPP_MEDIA_MIME_TYPES: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/heic': '.heic',
  'application/pdf': '.pdf',
};

export type StoreMediaOutcome =
  | { stored: true; documentId: string }
  | {
      stored: false;
      reason:
        | 'download_unavailable'
        | 'download_failed'
        | 'unsupported_type'
        | 'too_large'
        | 'scan_refused'
        | 'storage_failed';
    };

export interface TicketForMedia {
  id: string;
  org_id: string;
  property_id: string;
  lease_id: string | null;
  tenant_id: string | null;
}

export async function storeWhatsAppMediaOnTicket(
  svc: SupabaseClient,
  ticket: TicketForMedia,
  mediaId: string,
): Promise<StoreMediaOutcome> {
  const provider = getWhatsAppProvider();
  if (!provider.downloadMedia) return { stored: false, reason: 'download_unavailable' };
  let download: { bytes: Uint8Array; mimeType: string };
  try {
    download = await provider.downloadMedia(mediaId);
  } catch (err) {
    console.error('[tenantAssistant/media] download failed', {
      ticketId: ticket.id,
      message: err instanceof Error ? err.message : String(err),
    });
    return { stored: false, reason: 'download_failed' };
  }
  const mimeType = (download.mimeType.split(';')[0] ?? '').trim().toLowerCase();
  const extension = WHATSAPP_MEDIA_MIME_TYPES[mimeType];
  if (!extension) return { stored: false, reason: 'unsupported_type' };
  if (download.bytes.byteLength > MAX_WHATSAPP_MEDIA_BYTES)
    return { stored: false, reason: 'too_large' };

  const scan = await scanUpload(download.bytes);
  if (!scan.clean) return { stored: false, reason: 'scan_refused' };

  const storagePath = `${ticket.org_id}/${ticket.property_id}/${randomUUID()}${extension}`;
  const stored = await storeScannedUpload({
    verdict: scan.verdict,
    orgId: ticket.org_id,
    path: storagePath,
    contentType: mimeType,
  });
  if (!stored.ok) return { stored: false, reason: 'storage_failed' };

  const { data: category } = await svc
    .from('document_categories')
    .select('id')
    .eq('slug', 'maintenance')
    .eq('is_default', true)
    .maybeSingle();
  const { data: doc, error } = await svc
    .from('documents')
    .insert({
      org_id: ticket.org_id,
      property_id: ticket.property_id,
      category_id: (category as { id: string } | null)?.id,
      document_type: 'supporting_document',
      lease_id: ticket.lease_id,
      tenant_id: ticket.tenant_id,
      maintenance_ticket_id: ticket.id,
      uploaded_by: null,
      storage_path: storagePath,
      original_file_name: `whatsapp-photo${extension}`,
      mime_type: mimeType,
      file_size_bytes: download.bytes.byteLength,
      checksum_sha256: createHash('sha256').update(download.bytes).digest('hex'),
    })
    .select('id')
    .single();
  if (error || !doc) {
    await removeProtectedObjects([storagePath]);
    return { stored: false, reason: 'storage_failed' };
  }
  return { stored: true, documentId: (doc as { id: string }).id };
}
