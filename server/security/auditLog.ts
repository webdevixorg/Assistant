import { dbQuery } from '../db/client.ts';
import { logSecurityEvent, redactSensitiveData } from './errors.ts';

export interface AuditEntry {
  actorType: 'web_session' | 'whatsapp' | 'chatgpt' | 'system';
  actorId: string;
  action: string;
  targetType?: string;
  targetId?: string;
  status: 'success' | 'denied' | 'failed' | 'pending';
  details?: Record<string, unknown>;
  ipAddress?: string;
}

/**
 * Records a security or database-mutation event into public.security_audit_log
 * and emits a redacted structured server log.
 * Never throws or logs raw secrets.
 */
export async function recordAuditLog(entry: AuditEntry): Promise<void> {
  const safeDetails = (redactSensitiveData(entry.details ?? {}) ?? {}) as Record<string, unknown>;

  logSecurityEvent(entry.status === 'failed' || entry.status === 'denied' ? 'warn' : 'info', 'audit', {
    actorType: entry.actorType,
    actorId: entry.actorId,
    action: entry.action,
    targetType: entry.targetType ?? null,
    targetId: entry.targetId ?? null,
    status: entry.status,
    ipAddress: entry.ipAddress ?? null,
    details: safeDetails,
  });

  if (!process.env.DATABASE_URL?.trim()) return;

  try {
    await dbQuery(
      `
      INSERT INTO public.security_audit_log (
        actor_type, actor_id, action, target_type, target_id, status, details_json, ip_address
      ) VALUES ($1, $2, $3, $4, $5, $6, $7::JSONB, $8)
      `,
      [
        entry.actorType,
        entry.actorId.slice(0, 120),
        entry.action.slice(0, 80),
        entry.targetType?.slice(0, 50) ?? null,
        entry.targetId?.slice(0, 120) ?? null,
        entry.status,
        JSON.stringify(safeDetails),
        entry.ipAddress?.slice(0, 64) ?? null,
      ]
    );
  } catch {
    // Do not break primary user operation if migration 002 has not been applied yet;
    // structured console log above still preserves the audit event.
  }
}
