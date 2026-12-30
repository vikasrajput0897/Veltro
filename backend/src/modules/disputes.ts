import path from 'node:path';
import crypto from 'node:crypto';
import { DisputeReason, Prisma } from '@prisma/client';
import { prisma } from '../db/prisma.js';
import { env } from '../config/env.js';
import { ApiError } from '../http/errors.js';
import { custodyPartner } from './custody.js';
import { createNotification, recordAuditLog } from './audit.js';
import { appendOrderEvent } from './order-events.js';
import { processOutboxEventById } from './outbox.js';
import { decryptBuffer, encryptBuffer, generateOpaqueRef, sha256Hex } from '../security/crypto.js';
import { getEncryptedEvidenceObject, putEncryptedEvidenceObject, scanBufferWithClamAV } from './storage.js';

const MAX_EVIDENCE_BYTES = 10 * 1024 * 1024;
const ALLOWED_MIME_TYPES = new Set(['application/pdf', 'image/jpeg', 'image/png']);

function matchesMagicBytes(buf: Buffer, mimeType: string): boolean {
  if (buf.length < 4) return false;
  if (mimeType === 'application/pdf') return buf.subarray(0, 4).toString('ascii') === '%PDF';
  if (mimeType === 'image/jpeg') return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  if (mimeType === 'image/png') {
    return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  }
  return false;
}

export async function openDisputeService(params: {
  actorUserId: string;
  orderId: string;
  reason: DisputeReason;
  narrative: string;
  reference?: string;
  evidenceIds?: string[];
  requestId: string;
}) {
  if (params.narrative.trim().length < 10) {
    throw new ApiError(422, 'NARRATIVE_TOO_SHORT', 'Describe the issue in at least 10 characters');
  }

  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${params.orderId} FOR UPDATE`;
    const order = await tx.order.findUnique({ where: { id: params.orderId } });
    if (!order) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');
    if (order.buyerId !== params.actorUserId && order.sellerId !== params.actorUserId) {
      throw new ApiError(403, 'FORBIDDEN', 'Only order participants can open a dispute');
    }

    // PRD Page 15 Race Rule:
    // If release or unlock ALREADY committed (RELEASE_PENDING / UNLOCK_PENDING / COMPLETED / CANCELLED / LOCK_FAILED),
    // record a linked complaint for investigation WITHOUT mutating order state or dispatching the opposite disposition!
    const alreadyCommitted = ['RELEASE_PENDING', 'UNLOCK_PENDING', 'COMPLETED', 'CANCELLED', 'LOCK_FAILED'].includes(order.state);

    if (['AWAITING_PAYMENT', 'PAYMENT_REVIEW', 'PAID_CLAIMED'].includes(order.state)) {
      await tx.order.update({
        where: { id: order.id },
        data: { state: 'DISPUTED', frozenByDispute: true, version: { increment: 1 } },
      });
      await tx.outboxEvent.updateMany({
        where: { kind: 'EXPIRE_ORDER', payloadRef: order.id, status: { in: ['PENDING', 'FAILED'] } },
        data: { status: 'COMPLETED', processedAt: new Date(), lastError: 'Paused due to dispute' },
      });
      // Invalidate any pending release authorization challenges for this order (PRD Page 14)
      await tx.authChallenge.updateMany({
        where: { orderId: order.id, status: { in: ['PENDING', 'VERIFIED'] } },
        data: { status: 'EXPIRED' },
      });
    }

    const priority =
      params.reason === 'SUSPECTED_FRAUD' ||
      params.reason === 'NAME_MISMATCH' ||
      params.reason === 'PAID_UNRELEASED'
        ? 1
        : 2;
    const riskScore = params.reason === 'SUSPECTED_FRAUD' ? 85 : params.reason === 'NAME_MISMATCH' ? 65 : 40;

    // PRD Page 19: Pilot targets 15 min acknowledge + updates every 4 hours
    const now = Date.now();
    const responseDeadline = new Date(now + 15 * 60_000);
    const nextUpdateAt = new Date(now + 4 * 60 * 60_000);

    const dispute = await tx.disputeCase.create({
      data: {
        caseRef: generateOpaqueRef('CASE', 5),
        orderId: order.id,
        openedById: params.actorUserId,
        reason: params.reason,
        narrative: params.narrative.trim(),
        reference: params.reference?.trim() || null,
        isLinkedIncident: alreadyCommitted,
        priority,
        riskScore,
        amountPaise: order.expectedPaise,
        responseDeadline,
        nextUpdateAt,
      },
    });

    if (params.evidenceIds?.length) {
      await tx.evidenceFile.updateMany({
        where: { id: { in: params.evidenceIds }, uploaderId: params.actorUserId },
        data: { caseId: dispute.id },
      });
    }

    await appendOrderEvent(tx, {
      orderId: order.id,
      actorId: params.actorUserId,
      actorRole: 'SYSTEM',
      eventType: alreadyCommitted ? 'LINKED_CASE_OPENED' : 'DISPUTE_OPENED',
      body: alreadyCommitted
        ? `Case ${dispute.caseRef} is open for investigation (${params.reason}). The committed order state (${order.state}) remains unchanged. Next update by ${nextUpdateAt.toISOString()}.`
        : `Case ${dispute.caseRef} is open (${params.reason}). Your USDT remains on hold. We need the bank record for this payment. Next update by ${nextUpdateAt.toISOString()}.`,
      metadata: { caseRef: dispute.caseRef, nextUpdateAt: nextUpdateAt.toISOString() },
      mirrorToMessage: true,
    });

    const counterpartyId = order.buyerId === params.actorUserId ? order.sellerId : order.buyerId;
    await createNotification(tx, {
      userId: counterpartyId,
      title: `Case ${dispute.caseRef} opened on ${order.publicOrderId}`,
      body: `${params.reason} — queued for review.`,
      deepLink: `/orders/${order.id}`,
      category: 'DISPUTE',
    });

    await recordAuditLog(tx, {
      requestId: params.requestId,
      actorRole: 'MEMBER',
      actorId: params.actorUserId,
      action: alreadyCommitted ? 'LINKED_INCIDENT_OPENED' : 'DISPUTE_OPENED',
      targetType: 'DisputeCase',
      targetId: dispute.id,
      reason: params.reason,
    });

    return dispute;
  });
}

export async function uploadEncryptedEvidenceService(params: {
  uploaderUserId: string;
  caseId: string;
  filename: string;
  mimeType: string;
  buffer: Buffer;
  visibility?: 'BOTH_PARTIES' | 'STAFF_ONLY';
  requestId: string;
}) {
  if (!ALLOWED_MIME_TYPES.has(params.mimeType)) {
    throw new ApiError(422, 'UNSUPPORTED_FILE_TYPE', 'Only PDF, JPEG, and PNG files are allowed');
  }
  if (params.buffer.length === 0 || params.buffer.length > MAX_EVIDENCE_BYTES) {
    throw new ApiError(422, 'INVALID_FILE_SIZE', 'Evidence file must be <= 10 MB');
  }
  if (!matchesMagicBytes(params.buffer, params.mimeType)) {
    throw new ApiError(422, 'FILE_SIGNATURE_MISMATCH', 'File content does not match declared type');
  }

  const dispute = await prisma.disputeCase.findUnique({
    where: { id: params.caseId },
    include: { order: true },
  });
  if (!dispute) throw new ApiError(404, 'CASE_NOT_FOUND', 'Dispute case not found');
  if (dispute.order.buyerId !== params.uploaderUserId && dispute.order.sellerId !== params.uploaderUserId) {
    throw new ApiError(403, 'FORBIDDEN', 'Only order participants can upload evidence');
  }

  const scanState = await scanBufferWithClamAV(params.buffer);
  const { ciphertext, ivHex, tagHex } = encryptBuffer(params.buffer);
  const objectKey = `${dispute.id}_${crypto.randomUUID()}.enc`;

  const evidenceData = {
    caseId: dispute.id,
    uploaderId: params.uploaderUserId,
    originalFilename: path.basename(params.filename).slice(0, 120),
    mimeType: params.mimeType,
    sizeBytes: params.buffer.length,
    sha256: sha256Hex(params.buffer),
    objectKey,
    encryptionIv: ivHex,
    encryptionTag: tagHex,
    scanState,
    visibility: params.visibility ?? 'BOTH_PARTIES',
  };

  let evidence;
  if (env.EVIDENCE_STORAGE_PROVIDER === 'postgres') {
    evidence = await prisma.$transaction(
      async (tx) => {
        const created = await tx.evidenceFile.create({ data: evidenceData });
        await putEncryptedEvidenceObject({ objectKey, ciphertext }, tx);
        // PRD Page 19: Invalidate pending approval if new evidence arrives
        if (dispute.status === 'PENDING_APPROVAL') {
          await tx.disputeCase.update({
            where: { id: dispute.id },
            data: {
              status: 'UNDER_REVIEW',
              proposedOutcome: null,
              proposalInvalidatedAt: new Date(),
              invalidationReason: `New evidence (${created.originalFilename}) uploaded after proposal`,
            },
          });
          await appendOrderEvent(tx, {
            orderId: dispute.orderId,
            actorId: params.uploaderUserId,
            actorRole: 'SYSTEM',
            eventType: 'CASE_APPROVAL_INVALIDATED',
            body: `New evidence uploaded for case ${dispute.caseRef}. Pending approval invalidated; reviewer must re-check before decision.`,
            mirrorToMessage: true,
          });
        }
        return created;
      },
      { maxWait: 15_000, timeout: 60_000 }
    );
  } else {
    await putEncryptedEvidenceObject({ objectKey, ciphertext });
    evidence = await prisma.evidenceFile.create({ data: evidenceData });
    if (dispute.status === 'PENDING_APPROVAL') {
      await prisma.disputeCase.update({
        where: { id: dispute.id },
        data: {
          status: 'UNDER_REVIEW',
          proposedOutcome: null,
          proposalInvalidatedAt: new Date(),
          invalidationReason: `New evidence (${evidence.originalFilename}) uploaded after proposal`,
        },
      });
    }
  }

  await recordAuditLog(prisma, {
    requestId: params.requestId,
    actorRole: 'MEMBER',
    actorId: params.uploaderUserId,
    action: 'EVIDENCE_UPLOADED',
    targetType: 'EvidenceFile',
    targetId: evidence.id,
    metadata: { scanState, sizeBytes: params.buffer.length },
  });

  return evidence;
}

export async function downloadEvidenceService(params: {
  evidenceId: string;
  actorId: string;
  actorRole: string;
}) {
  const evidence = await prisma.evidenceFile.findUnique({
    where: { id: params.evidenceId },
    include: { disputeCase: { include: { order: true } } },
  });
  if (!evidence) throw new ApiError(404, 'EVIDENCE_NOT_FOUND', 'Evidence file not found');

  const isStaff = ['SUPPORT', 'COMPLIANCE', 'TREASURY', 'ADMIN'].includes(params.actorRole);
  if (isStaff) {
    if (params.actorRole === 'SUPPORT') {
      throw new ApiError(403, 'FORBIDDEN_ROLE', 'Support cannot access sensitive member evidence files');
    }
  } else {
    const order = evidence.disputeCase.order;
    if (order.buyerId !== params.actorId && order.sellerId !== params.actorId) {
      throw new ApiError(403, 'FORBIDDEN', 'Unrelated members cannot fetch case files');
    }
    if (evidence.visibility === 'STAFF_ONLY' && evidence.uploaderId !== params.actorId) {
      throw new ApiError(403, 'FORBIDDEN', 'This evidence file is restricted to uploader and reviewers');
    }
  }

  if (evidence.scanState === 'QUARANTINED') {
    throw new ApiError(403, 'EVIDENCE_QUARANTINED', 'File failed security scan');
  }

  await prisma.evidenceAccessLog.create({
    data: {
      evidenceId: evidence.id,
      actorId: params.actorId,
      actorRole: params.actorRole,
      action: 'DOWNLOAD',
    },
  });

  const ciphertext = await getEncryptedEvidenceObject(evidence.objectKey);
  return {
    filename: evidence.originalFilename,
    mimeType: evidence.mimeType,
    data: decryptBuffer(ciphertext, evidence.encryptionIv, evidence.encryptionTag),
  };
}

export async function uploadPaymentProofService(params: {
  uploaderUserId: string;
  orderId: string;
  filename: string;
  mimeType: string;
  buffer: Buffer;
  requestId: string;
}) {
  if (!ALLOWED_MIME_TYPES.has(params.mimeType)) {
    throw new ApiError(422, 'UNSUPPORTED_FILE_TYPE', 'Only PDF, JPEG, and PNG payment proofs are allowed');
  }
  if (params.buffer.length === 0 || params.buffer.length > MAX_EVIDENCE_BYTES) {
    throw new ApiError(422, 'INVALID_FILE_SIZE', 'Payment proof must be <= 10 MB');
  }
  if (!matchesMagicBytes(params.buffer, params.mimeType)) {
    throw new ApiError(422, 'FILE_SIGNATURE_MISMATCH', 'File content does not match declared type');
  }

  const order = await prisma.order.findUnique({ where: { id: params.orderId } });
  if (!order) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');
  if (order.buyerId !== params.uploaderUserId) {
    throw new ApiError(403, 'FORBIDDEN', 'Only the buyer can upload payment proof for this order');
  }
  if (!['AWAITING_PAYMENT', 'PAYMENT_REVIEW', 'PAID_CLAIMED', 'DISPUTED'].includes(order.state)) {
    throw new ApiError(409, 'INVALID_STATE_FOR_PROOF', `Cannot upload payment proof in state ${order.state}`);
  }

  const scanState = await scanBufferWithClamAV(params.buffer);
  const { ciphertext, ivHex, tagHex } = encryptBuffer(params.buffer);
  const safeFilename = path.basename(params.filename).slice(0, 120);
  const objectKey = `proof_${order.id}_${crypto.randomUUID()}.enc`;

  const proof = await prisma.paymentProof.create({
    data: {
      orderId: order.id,
      uploaderId: params.uploaderUserId,
      originalFilename: safeFilename,
      mimeType: params.mimeType,
      sizeBytes: params.buffer.length,
      sha256: sha256Hex(params.buffer),
      objectKey,
      encryptionIv: ivHex,
      encryptionTag: tagHex,
      scanState,
      ciphertext: new Uint8Array(ciphertext),
    },
    select: {
      id: true,
      orderId: true,
      originalFilename: true,
      mimeType: true,
      sizeBytes: true,
      scanState: true,
      createdAt: true,
    },
  });

  await prisma.$transaction(async (tx) => {
    await appendOrderEvent(tx, {
      orderId: order.id,
      actorId: params.uploaderUserId,
      actorRole: 'SYSTEM',
      eventType: 'PAYMENT_PROOF_UPLOADED',
      body: `Buyer attached payment proof "${safeFilename}" (${scanState}). A screenshot or receipt cannot authorize release—check your own bank record.`,
      mirrorToMessage: true,
    });
  });

  await createNotification(prisma, {
    userId: order.sellerId,
    title: `Payment proof uploaded on ${order.publicOrderId}`,
    body: `Buyer shared "${safeFilename}". Verify posted credit directly in your banking app.`,
    deepLink: `/orders/${order.id}`,
    category: 'ORDER',
  });

  await recordAuditLog(prisma, {
    requestId: params.requestId,
    actorRole: 'BUYER',
    actorId: params.uploaderUserId,
    action: 'PAYMENT_PROOF_UPLOADED',
    targetType: 'PaymentProof',
    targetId: proof.id,
    metadata: { orderId: order.id, scanState, sizeBytes: params.buffer.length },
  });

  return proof;
}

export async function downloadPaymentProofService(params: {
  orderId: string;
  proofId: string;
  actorId: string;
  actorRole: string;
}) {
  const proof = await prisma.paymentProof.findFirst({
    where: { id: params.proofId, orderId: params.orderId },
    include: { order: { select: { buyerId: true, sellerId: true } } },
  });
  if (!proof) throw new ApiError(404, 'PROOF_NOT_FOUND', 'Payment proof not found');

  const isStaff = ['SUPPORT', 'COMPLIANCE', 'TREASURY', 'ADMIN'].includes(params.actorRole);
  if (isStaff) {
    if (params.actorRole === 'SUPPORT') {
      throw new ApiError(403, 'FORBIDDEN_ROLE', 'Support cannot access sensitive payment proof files');
    }
  } else if (proof.order.buyerId !== params.actorId && proof.order.sellerId !== params.actorId) {
    throw new ApiError(403, 'FORBIDDEN', 'Unrelated members cannot fetch payment proofs');
  }

  if (proof.scanState === 'QUARANTINED') {
    throw new ApiError(403, 'EVIDENCE_QUARANTINED', 'File failed security scan');
  }

  await prisma.evidenceAccessLog.create({
    data: {
      paymentProofId: proof.id,
      actorId: params.actorId,
      actorRole: params.actorRole,
      action: 'DOWNLOAD',
    },
  });

  return {
    filename: proof.originalFilename,
    mimeType: proof.mimeType,
    data: decryptBuffer(Buffer.from(proof.ciphertext), proof.encryptionIv, proof.encryptionTag),
  };
}

export async function proposeCaseOutcomeService(params: {
  caseId: string;
  reviewerId: string;
  reviewerRole: string;
  proposedOutcome: 'RELEASE' | 'UNLOCK' | 'CONTINUE_INVESTIGATION';
  notes: string;
  requestId: string;
}) {
  const dispute = await prisma.disputeCase.findUnique({ where: { id: params.caseId } });
  if (!dispute) throw new ApiError(404, 'CASE_NOT_FOUND', 'Case not found');
  if (['RESOLVED_RELEASE', 'RESOLVED_UNLOCK', 'CLOSED'].includes(dispute.status)) {
    throw new ApiError(409, 'CASE_ALREADY_RESOLVED', 'Case already resolved');
  }

  const updated = await prisma.disputeCase.update({
    where: { id: dispute.id },
    data: {
      status: params.proposedOutcome === 'CONTINUE_INVESTIGATION' ? 'UNDER_REVIEW' : 'PENDING_APPROVAL',
      proposedOutcome: params.proposedOutcome,
      proposedNotes: params.notes.trim(),
      reviewerId: params.reviewerId,
      reviewedAt: new Date(),
      nextUpdateAt: new Date(Date.now() + 4 * 60 * 60_000),
    },
  });

  await recordAuditLog(prisma, {
    requestId: params.requestId,
    actorRole: params.reviewerRole,
    actorId: params.reviewerId,
    action: 'DISPUTE_PROPOSAL_RECORDED',
    targetType: 'DisputeCase',
    targetId: dispute.id,
    reason: params.notes.trim(),
    metadata: { proposedOutcome: params.proposedOutcome },
  });

  return updated;
}

export async function approveCaseOutcomeService(params: {
  caseId: string;
  approverId: string;
  approverRole: string;
  expectedOrderVersion: number;
  resolutionSummary: string;
  requestId: string;
}) {
  const txRes = await prisma.$transaction(async (tx) => {
    const dispute = await tx.disputeCase.findUnique({ where: { id: params.caseId } });
    if (!dispute) throw new ApiError(404, 'CASE_NOT_FOUND', 'Case not found');
    if (dispute.status !== 'PENDING_APPROVAL' || !dispute.proposedOutcome) {
      throw new ApiError(409, 'NO_PROPOSAL_PENDING', 'No financial proposal awaiting approval');
    }
    if (dispute.reviewerId === params.approverId) {
      throw new ApiError(
        403,
        'SELF_APPROVAL_FORBIDDEN',
        'Dual control enforced: a reviewer cannot approve their own decision'
      );
    }

    await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${dispute.orderId} FOR UPDATE`;
    const order = await tx.order.findUnique({
      where: { id: dispute.orderId },
      include: {
        buyer: { include: { riskHolds: { where: { status: 'ACTIVE' } } } },
        seller: { include: { riskHolds: { where: { status: 'ACTIVE' } } } },
      },
    });
    if (!order) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');
    if (order.version !== params.expectedOrderVersion) {
      throw new ApiError(409, 'STATE_CHANGED', 'Order version changed; refresh before approving');
    }

    // PRD Page 15: A risk freeze overrides any decision until cleared
    if (
      order.seller.riskTier === 'FROZEN' ||
      order.buyer.riskTier === 'FROZEN' ||
      order.seller.riskHolds.some((h) => h.scope === 'ALL') ||
      order.buyer.riskHolds.some((h) => h.scope === 'ALL')
    ) {
      throw new ApiError(409, 'RISK_FREEZE_ACTIVE', 'A risk freeze overrides case decisions until cleared');
    }

    if (order.holdPartnerRef) {
      await custodyPartner.lookupStatus(order.holdPartnerRef);
    }

    let outboxId: string | null = null;
    const appealInstructions = `To request review within 7 days, contact Support referencing ${dispute.caseRef}.`;

    if (dispute.isLinkedIncident || ['COMPLETED', 'CANCELLED', 'RELEASE_PENDING', 'UNLOCK_PENDING'].includes(order.state)) {
      await tx.disputeCase.update({
        where: { id: dispute.id },
        data: {
          status: 'CLOSED',
          approverId: params.approverId,
          approvedAt: new Date(),
          outcome: dispute.proposedOutcome,
          resolutionSummary: params.resolutionSummary.trim(),
          appealInstructions,
        },
      });
    } else if (dispute.proposedOutcome === 'RELEASE') {
      await tx.order.update({
        where: { id: order.id },
        data: { state: 'RELEASE_PENDING', frozenByDispute: false, version: { increment: 1 } },
      });
      const outbox = await tx.outboxEvent.create({
        data: {
          kind: 'CUSTODY_RELEASE',
          payloadRef: order.id,
          payload: { orderId: order.id, actorId: params.approverId } as Prisma.InputJsonValue,
        },
      });
      outboxId = outbox.id;
      await tx.disputeCase.update({
        where: { id: dispute.id },
        data: {
          status: 'RESOLVED_RELEASE',
          approverId: params.approverId,
          approvedAt: new Date(),
          outcome: 'RELEASE',
          resolutionSummary: params.resolutionSummary.trim(),
          appealInstructions,
        },
      });
    } else if (dispute.proposedOutcome === 'UNLOCK') {
      // PRD Page 15: Move to UNLOCK_PENDING; CANCELLED only after confirmed provider success
      await tx.order.update({
        where: { id: order.id },
        data: {
          state: 'UNLOCK_PENDING',
          cancelReason: `Dispute resolved: unlock (${dispute.caseRef})`,
          frozenByDispute: false,
          version: { increment: 1 },
        },
      });
      const outbox = await tx.outboxEvent.create({
        data: {
          kind: 'CUSTODY_UNLOCK',
          payloadRef: order.id,
          payload: { orderId: order.id, targetState: 'CANCELLED', actorId: params.approverId } as Prisma.InputJsonValue,
        },
      });
      outboxId = outbox.id;
      await tx.disputeCase.update({
        where: { id: dispute.id },
        data: {
          status: 'RESOLVED_UNLOCK',
          approverId: params.approverId,
          approvedAt: new Date(),
          outcome: 'UNLOCK',
          resolutionSummary: params.resolutionSummary.trim(),
          appealInstructions,
        },
      });
    }

    await appendOrderEvent(tx, {
      orderId: order.id,
      actorId: params.approverId,
      actorRole: 'SYSTEM',
      eventType: 'CASE_DECISION_APPROVED',
      body: `Case ${dispute.caseRef} approved (${dispute.proposedOutcome}): ${params.resolutionSummary.trim()}`,
      mirrorToMessage: true,
    });

    await recordAuditLog(tx, {
      requestId: params.requestId,
      actorRole: params.approverRole,
      actorId: params.approverId,
      action: 'DISPUTE_RESOLUTION_APPROVED',
      targetType: 'DisputeCase',
      targetId: dispute.id,
      reason: params.resolutionSummary.trim(),
      metadata: { reviewerId: dispute.reviewerId, approverId: params.approverId },
    });

    return { disputeId: dispute.id, outboxId };
  });

  if (txRes.outboxId && env.ENABLE_INLINE_OUTBOX_DISPATCH) {
    await processOutboxEventById(txRes.outboxId, 'inline-dispute-resolve');
  }

  return prisma.disputeCase.findUnique({ where: { id: txRes.disputeId } });
}
