import {
  ALLOWED_ASSISTANT_TOOLS,
  executeConfirmedAction,
  runPredefinedTool,
} from '../ai/pantryAssistant.ts';
import type { OperationActor } from '../neonHandlers.ts';
import { recordAuditLog } from '../security/auditLog.ts';
import {
  cancelPendingConfirmation,
  consumePendingConfirmation,
} from '../security/confirmations.ts';
import { AppError } from '../security/errors.ts';

export const CHATGPT_ALLOWED_OPERATIONS = [
  ...ALLOWED_ASSISTANT_TOOLS,
  'confirm_action',
  'cancel_action',
] as const;

export type ChatGptOperation = (typeof CHATGPT_ALLOWED_OPERATIONS)[number];

export interface ChatGptActionRequest {
  operation: ChatGptOperation;
  params?: Record<string, unknown>;
}

/**
 * Executes a strictly validated ChatGPT Action operation.
 * Read operations return grounded database records immediately.
 * Write/void operations ALWAYS return a pending confirmation token first;
 * actual mutation occurs ONLY when `confirm_action` is invoked with that token.
 */
export async function handleChatGptAction(
  body: unknown,
  actor: OperationActor
): Promise<Record<string, unknown>> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new AppError(400, 'Request body must be a JSON object.', 'VALIDATION_ERROR');
  }

  const raw = body as Record<string, unknown>;
  const operation = typeof raw.operation === 'string' ? raw.operation.trim() : '';

  if (!CHATGPT_ALLOWED_OPERATIONS.includes(operation as ChatGptOperation)) {
    throw new AppError(
      400,
      `Unsupported operation "${operation}". Allowed: ${CHATGPT_ALLOWED_OPERATIONS.join(', ')}.`,
      'VALIDATION_ERROR'
    );
  }

  const params =
    raw.params && typeof raw.params === 'object' && !Array.isArray(raw.params)
      ? (raw.params as Record<string, unknown>)
      : {};

  if (operation === 'confirm_action') {
    const token = typeof params.confirmation_token === 'string' ? params.confirmation_token : '';
    const pending = await consumePendingConfirmation(token, 'chatgpt', actor.actorId);
    const executed = await executeConfirmedAction(pending, actor);
    return {
      ok: true,
      operation: 'confirm_action',
      confirmed_action: executed.actionType,
      message: executed.message,
      result: executed.result,
    };
  }

  if (operation === 'cancel_action') {
    const token = typeof params.confirmation_token === 'string' ? params.confirmation_token.trim() : '';
    if (!token) {
      throw new AppError(400, 'params.confirmation_token is required.', 'VALIDATION_ERROR');
    }
    const cancelled = await cancelPendingConfirmation(token, 'chatgpt', actor.actorId);
    await recordAuditLog({
      actorType: actor.actorType,
      actorId: actor.actorId,
      action: 'chatgpt.confirmation_cancelled',
      targetType: 'pending_confirmation',
      targetId: token,
      status: cancelled ? 'success' : 'failed',
      ipAddress: actor.ipAddress,
    });
    return {
      ok: true,
      operation: 'cancel_action',
      cancelled,
    };
  }

  const execution = await runPredefinedTool(
    { name: operation, args: params },
    { channel: 'chatgpt', actor }
  );

  if (execution.status === 'rejected') {
    const errObj = (execution.result ?? {}) as { error?: string; code?: string };
    const status = errObj.code === 'PRODUCT_NOT_FOUND' || errObj.code === 'RECEIPT_NOT_FOUND' ? 404 : 400;
    throw new AppError(status, errObj.error || 'Operation rejected.', errObj.code || 'VALIDATION_ERROR');
  }

  await recordAuditLog({
    actorType: actor.actorType,
    actorId: actor.actorId,
    action: `chatgpt.${operation}`,
    status: execution.status === 'confirmation_required' ? 'pending' : 'success',
    ipAddress: actor.ipAddress,
    details: {
      requires_confirmation: execution.status === 'confirmation_required',
    },
  });

  return {
    ok: true,
    operation,
    status: execution.status,
    data: execution.result,
  };
}
