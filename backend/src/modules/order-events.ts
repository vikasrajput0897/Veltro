import { Prisma } from '@prisma/client';

export async function appendOrderEvent(
  tx: Prisma.TransactionClient,
  params: {
    orderId: string;
    actorId?: string | null;
    actorRole: string;
    eventType: string;
    body?: string | null;
    metadata?: Record<string, unknown>;
    mirrorToMessage?: boolean;
  }
) {
  const bumped = await tx.order.update({
    where: { id: params.orderId },
    data: { nextSequence: { increment: 1 } },
    select: { nextSequence: true },
  });

  const event = await tx.orderEvent.create({
    data: {
      orderId: params.orderId,
      sequence: bumped.nextSequence,
      actorId: params.actorId ?? null,
      actorRole: params.actorRole,
      eventType: params.eventType,
      body: params.body ?? null,
      metadata: (params.metadata ?? undefined) as Prisma.InputJsonValue | undefined,
    },
  });

  if (params.mirrorToMessage && params.body) {
    await tx.orderMessage.create({
      data: {
        orderId: params.orderId,
        senderId: params.actorId ?? null,
        senderRole: params.actorRole,
        body: params.body,
      },
    });
  }

  return event;
}

export async function recordOperationStatus(
  tx: Prisma.TransactionClient,
  params: {
    partnerRef: string;
    orderId?: string | null;
    withdrawalId?: string | null;
    kind: 'HOLD' | 'RELEASE' | 'UNLOCK' | 'WITHDRAW';
    amountUnits: bigint;
    status: 'PENDING' | 'CONFIRMED' | 'FAILED';
    lastError?: string | null;
  }
) {
  return tx.operation.upsert({
    where: { partnerRef: params.partnerRef },
    update: {
      status: params.status,
      lastError: params.lastError ?? null,
    },
    create: {
      partnerRef: params.partnerRef,
      orderId: params.orderId ?? null,
      withdrawalId: params.withdrawalId ?? null,
      kind: params.kind,
      amountUnits: params.amountUnits,
      status: params.status,
      lastError: params.lastError ?? null,
    },
  });
}

export function detectExternalLinks(text: string): boolean {
  return /(https?:\/\/|www\.|t\.me\/|wa\.me\/|telegram|whatsapp)/i.test(text);
}
