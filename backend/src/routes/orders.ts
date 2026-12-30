import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { OrderState, Prisma } from '@prisma/client';
import { prisma } from '../db/prisma.js';
import { ApiError, asyncHandler, reqId } from '../http/errors.js';
import { buildPaginationMeta, parsePagination } from '../http/pagination.js';
import { requireMember, resolveOptionalMember, resolveOptionalStaff, type AuthedRequest } from '../auth/session.js';
import { executeIdempotent, sendIdempotentJson } from '../http/idempotency.js';
import {
  cancelOrderService,
  createOrderFromQuoteService,
  OPEN_ORDER_STATES,
  releaseOrderService,
  reportOrderPaidService,
  serializeOrderForParticipant,
} from '../modules/orders.js';
import { processOutboxBatch, processOutboxForPayloadRef } from '../modules/outbox.js';
import { appendOrderEvent, detectExternalLinks } from '../modules/order-events.js';
import { buildCsv } from '../modules/csv.js';
import {
  openDisputeService,
  downloadEvidenceService,
  downloadPaymentProofService,
  uploadEncryptedEvidenceService,
  uploadPaymentProofService,
} from '../modules/disputes.js';
import { createEvidencePresignedUrl } from '../modules/storage.js';
import { buildOrderReceipt, formatUtcAndIst } from '../modules/receipts.js';
import { formatInrFromPaise, formatUsdt } from '../domain/money.js';
import { env } from '../config/env.js';

export const ordersRouter = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

ordersRouter.get(
  '/orders',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const tab = String(req.query.tab ?? 'active').toLowerCase();
    const statusParam = (req.query.status as string | undefined)?.toUpperCase() as OrderState | undefined;
    const roleParam = (req.query.role as string | undefined)?.toLowerCase();
    const orderIdQuery = (req.query.order_id as string | undefined)?.trim();
    const from = req.query.from as string | undefined;
    const to = req.query.to as string | undefined;
    const { page, limit, skip } = parsePagination(req.query, { limit: 15, maxLimit: 50 });

    const roleFilter: Prisma.OrderWhereInput =
      roleParam === 'seller'
        ? { sellerId: actor.userId }
        : roleParam === 'buyer'
          ? { buyerId: actor.userId }
          : { OR: [{ sellerId: actor.userId }, { buyerId: actor.userId }] };

    let stateFilter: Prisma.OrderWhereInput = {};
    if (statusParam && Object.values(OrderState).includes(statusParam)) {
      stateFilter = { state: statusParam };
    } else if (tab === 'active') {
      stateFilter = { state: { in: OPEN_ORDER_STATES.filter((s) => s !== 'DISPUTED') } };
    } else if (tab === 'disputed') {
      stateFilter = { OR: [{ state: 'DISPUTED' }, { disputes: { some: {} } }] };
    } else if (tab === 'history') {
      stateFilter = { state: { in: ['COMPLETED', 'CANCELLED', 'LOCK_FAILED'] } };
    }

    const createdAt: Prisma.DateTimeFilter = {};
    if (from) createdAt.gte = new Date(from);
    if (to) {
      const end = new Date(to);
      end.setUTCHours(23, 59, 59, 999);
      createdAt.lte = end;
    }

    const whereClause: Prisma.OrderWhereInput = {
      AND: [
        roleFilter,
        stateFilter,
        ...(orderIdQuery
          ? [
              {
                OR: [
                  { publicOrderId: { contains: orderIdQuery, mode: 'insensitive' as const } },
                  { id: { contains: orderIdQuery, mode: 'insensitive' as const } },
                ],
              },
            ]
          : []),
        ...(from || to ? [{ createdAt }] : []),
      ],
    };

    const [orders, totalOrders] = await Promise.all([
      prisma.order.findMany({
        where: whereClause,
        include: {
          buyer: { select: { publicRef: true, displayName: true } },
          seller: { select: { publicRef: true, displayName: true } },
          disputes: { select: { id: true, caseRef: true, status: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      prisma.order.count({ where: whereClause }),
    ]);

    res.json({
      orders: orders.map((o) => ({
        id: o.id,
        order_id: o.publicOrderId,
        role: o.sellerId === actor.userId ? 'SELLER' : 'BUYER',
        counterparty_name: o.sellerId === actor.userId ? o.buyer.displayName : o.seller.displayName,
        counterparty_ref: o.sellerId === actor.userId ? o.buyer.publicRef : o.seller.publicRef,
        state: o.state,
        version: o.version,
        quantity: formatUsdt(o.quantityUnits, 2),
        rate: o.rate.toString(),
        expected_inr: formatInrFromPaise(o.expectedPaise),
        deadline: o.deadline?.toISOString() ?? null,
        frozen_by_dispute: o.frozenByDispute,
        disputes: o.disputes,
        created_at: o.createdAt.toISOString(),
      })),
      pagination: buildPaginationMeta(page, limit, totalOrders),
    });
  })
);

ordersRouter.get(
  '/orders/export',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const tab = String(req.query.tab ?? 'all').toLowerCase();
    const statusParam = (req.query.status as string | undefined)?.toUpperCase() as OrderState | undefined;
    const roleParam = (req.query.role as string | undefined)?.toLowerCase();
    const from = req.query.from as string | undefined;
    const to = req.query.to as string | undefined;
    const { page, limit, skip } = parsePagination(req.query, { limit: 15, maxLimit: 50 });

    const roleFilter: Prisma.OrderWhereInput =
      roleParam === 'seller'
        ? { sellerId: actor.userId }
        : roleParam === 'buyer'
          ? { buyerId: actor.userId }
          : { OR: [{ sellerId: actor.userId }, { buyerId: actor.userId }] };

    let stateFilter: Prisma.OrderWhereInput = {};
    if (statusParam && Object.values(OrderState).includes(statusParam)) {
      stateFilter = { state: statusParam };
    } else if (tab === 'active') {
      stateFilter = { state: { in: OPEN_ORDER_STATES.filter((s) => s !== 'DISPUTED') } };
    } else if (tab === 'disputed') {
      stateFilter = { OR: [{ state: 'DISPUTED' }, { disputes: { some: {} } }] };
    } else if (tab === 'history') {
      stateFilter = { state: { in: ['COMPLETED', 'CANCELLED', 'LOCK_FAILED'] } };
    }

    const createdAt: Prisma.DateTimeFilter = {};
    if (from) createdAt.gte = new Date(from);
    if (to) {
      const end = new Date(to);
      end.setUTCHours(23, 59, 59, 999);
      createdAt.lte = end;
    }

    const rows = await prisma.order.findMany({
      where: { AND: [roleFilter, stateFilter, ...(from || to ? [{ createdAt }] : [])] },
      orderBy: { createdAt: 'desc' },
      take: 500,
    });
    const csv = buildCsv(
      ['order_id', 'role', 'state', 'rate', 'quantity_usdt', 'fee_usdt', 'expected_inr', 'created_utc'],
      rows.map((o) => [
        o.publicOrderId,
        o.sellerId === actor.userId ? 'SELLER' : 'BUYER',
        o.state,
        o.rate.toString(),
        formatUsdt(o.quantityUnits, 2),
        formatUsdt(o.feeUnits, 2),
        formatInrFromPaise(o.expectedPaise),
        o.createdAt.toISOString(),
      ])
    );
    res.setHeader('content-type', 'text/csv; charset=utf-8');
    res.setHeader('content-disposition', 'attachment; filename="veltro-orders.csv"');
    res.setHeader('cache-control', 'no-store');
    res.send(csv);
  })
);

ordersRouter.post(
  '/orders',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const requestId = reqId(req);
    const raw = (req.body ?? {}) as Record<string, unknown>;
    const parsed = z
      .object({
        quote_id: z.string().min(4),
        consent_version: z.string().min(2).max(40).default('2026-12-v1'),
        simulate_behavior: z
          .enum(['NORMAL', 'TIMEOUT_ON_HOLD', 'TIMEOUT_ON_RELEASE', 'FAIL_DEFINITIVE'])
          .optional(),
      })
      .parse({
        quote_id: raw.quote_id ?? raw.quoteId,
        consent_version: raw.consent_version ?? raw.consentVersion ?? '2026-12-v1',
        simulate_behavior: raw.simulate_behavior,
      });

    const idem = await executeIdempotent({
      actorId: actor.userId,
      operation: 'CREATE_ORDER',
      idempotencyKey: req.header('idempotency-key'),
      requestBody: parsed,
      handler: async () => {
        const order = await createOrderFromQuoteService({
          actorUserId: actor.userId,
          quoteId: parsed.quote_id,
          consentVersion: parsed.consent_version,
          requestId,
          simulateBehavior: parsed.simulate_behavior,
          skipInlineDispatch: true,
        });

        if (env.ENABLE_INLINE_OUTBOX_DISPATCH) {
          setImmediate(() => {
            void processOutboxBatch('express-after-order', 10);
          });
        }

        return {
          status: 202,
          body: {
            id: order.id,
            orderId: order.publicOrderId,
            order_id: order.publicOrderId,
            state: order.state, // LOCK_PENDING
            version: order.version,
            quantity: formatUsdt(order.quantityUnits, 2),
            reserved_units: formatUsdt(order.reservedUnits, 2),
            expected_inr: formatInrFromPaise(order.expectedPaise),
          },
        };
      },
    });

    return sendIdempotentJson(res, idem);
  })
);

ordersRouter.get(
  '/orders/:id',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const refParam = String(req.params.id);
    const pre = await prisma.order.findFirst({
      where: { OR: [{ id: refParam }, { publicOrderId: refParam }] },
      select: { id: true },
    });
    if (pre && env.ENABLE_INLINE_OUTBOX_DISPATCH) {
      await processOutboxForPayloadRef(pre.id, 'on-order-read').catch(() => {});
    }

    const order = await prisma.order.findFirst({
      where: { OR: [{ id: refParam }, { publicOrderId: refParam }] },
      include: {
        sellerMethod: true,
        paymentClaim: true,
        paymentProofs: {
          orderBy: { createdAt: 'desc' },
          select: { id: true, originalFilename: true, mimeType: true, sizeBytes: true, scanState: true, createdAt: true },
        },
        buyer: { select: { publicRef: true, displayName: true } },
        seller: { select: { publicRef: true, displayName: true } },
        messages: { orderBy: { createdAt: 'asc' } },
        events: { orderBy: { sequence: 'asc' } },
        disputes: {
          orderBy: { createdAt: 'desc' },
          include: {
            evidenceFiles: {
              select: { id: true, originalFilename: true, mimeType: true, sizeBytes: true, scanState: true, createdAt: true },
            },
          },
        },
      },
    });

    if (!order) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');
    if (order.buyerId !== actor.userId && order.sellerId !== actor.userId) {
      throw new ApiError(403, 'FORBIDDEN', 'Only order participants can inspect this order');
    }

    const base = serializeOrderForParticipant(order, actor.userId, order.sellerMethod, order.paymentClaim);
    res.json({
      ...base,
      buyer: { public_ref: order.buyer.publicRef, verified_name: order.buyer.displayName },
      seller: { public_ref: order.seller.publicRef, verified_name: order.seller.displayName },
      payment_proofs: order.paymentProofs.map((p) => {
        const times = formatUtcAndIst(p.createdAt);
        return {
          id: p.id,
          filename: p.originalFilename,
          mime_type: p.mimeType,
          size_bytes: p.sizeBytes,
          scan_state: p.scanState,
          created_at: p.createdAt.toISOString(),
          created_utc: times.utc,
          created_ist: times.ist,
        };
      }),
      messages: order.messages.map((m) => ({
        id: m.id,
        sender_role: m.senderRole,
        is_mine: m.senderId === actor.userId,
        body: m.body,
        contains_external_link: detectExternalLinks(m.body),
        created_at: m.createdAt.toISOString(),
      })),
      events: order.events.map((ev) => ({
        id: ev.id,
        sequence: ev.sequence,
        actor_role: ev.actorRole,
        event_type: ev.eventType,
        body: ev.body,
        is_mine: ev.actorId === actor.userId,
        contains_external_link: ev.body ? detectExternalLinks(ev.body) : false,
        created_at: ev.createdAt.toISOString(),
      })),
      disputes: order.disputes.map((d) => {
        const times = formatUtcAndIst(d.createdAt);
        const nextUpdateTimes = formatUtcAndIst(d.nextUpdateAt);
        return {
          id: d.id,
          case_ref: d.caseRef,
          reason: d.reason,
          status: d.status,
          is_linked_incident: d.isLinkedIncident,
          narrative: d.narrative,
          reference: d.reference,
          resolution_summary: d.resolutionSummary,
          appeal_instructions: d.appealInstructions,
          next_update_at: d.nextUpdateAt?.toISOString() ?? null,
          next_update_ist: nextUpdateTimes.ist,
          created_at: d.createdAt.toISOString(),
          created_utc: times.utc,
          created_ist: times.ist,
          evidence: d.evidenceFiles.map((e) => ({
            id: e.id,
            filename: e.originalFilename,
            mime_type: e.mimeType,
            size_bytes: e.sizeBytes,
            scan_state: e.scanState,
          })),
        };
      }),
    });
  })
);

ordersRouter.get(
  '/orders/:id/events',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const afterSeq = Math.max(0, Number(req.query.after_seq ?? 0) || 0);
    const order = await prisma.order.findFirst({
      where: { OR: [{ id: String(req.params.id) }, { publicOrderId: String(req.params.id) }] },
      select: { id: true, buyerId: true, sellerId: true, nextSequence: true, state: true, version: true },
    });
    if (!order) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');
    if (order.buyerId !== actor.userId && order.sellerId !== actor.userId) {
      throw new ApiError(403, 'FORBIDDEN', 'Only order participants can read order events');
    }
    const events = await prisma.orderEvent.findMany({
      where: { orderId: order.id, sequence: { gt: afterSeq } },
      orderBy: { sequence: 'asc' },
    });
    res.json({
      order_id: order.id,
      state: order.state,
      version: order.version,
      last_sequence: order.nextSequence,
      events: events.map((ev) => ({
        id: ev.id,
        sequence: ev.sequence,
        actor_role: ev.actorRole,
        event_type: ev.eventType,
        body: ev.body,
        is_mine: ev.actorId === actor.userId,
        contains_external_link: ev.body ? detectExternalLinks(ev.body) : false,
        created_at: ev.createdAt.toISOString(),
      })),
    });
  })
);

ordersRouter.post(
  '/orders/:id/paid',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const requestId = reqId(req);
    const raw = (req.body ?? {}) as Record<string, unknown>;
    const parsed = z
      .object({
        bank_ref: z.string().min(4).max(64),
        payer_method_id: z.string().min(4).optional(),
        sent_declaration: z.boolean().optional(),
        expected_version: z.number().int().positive(),
      })
      .parse({
        bank_ref: raw.bank_ref ?? raw.reference,
        payer_method_id: raw.payer_method_id ?? raw.payerMethodId,
        sent_declaration: raw.sent_declaration ?? raw.sentDeclaration,
        expected_version: raw.expected_version ?? raw.expectedVersion,
      });

    const target = await prisma.order.findFirst({
      where: { OR: [{ id: String(req.params.id) }, { publicOrderId: String(req.params.id) }] },
      select: { id: true },
    });
    if (!target) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');

    const idem = await executeIdempotent({
      actorId: actor.userId,
      operation: `ORDER_PAID:${target.id}`,
      idempotencyKey: req.header('idempotency-key'),
      requestBody: parsed,
      handler: async () => {
        const result = await reportOrderPaidService({
          buyerId: actor.userId,
          orderId: target.id,
          bankRef: parsed.bank_ref,
          payerMethodId: parsed.payer_method_id,
          sentDeclaration: parsed.sent_declaration,
          expectedVersion: parsed.expected_version,
          requestId,
        });
        return {
          status: 200,
          body: {
            id: result.order.id,
            order_id: result.order.publicOrderId,
            state: result.order.state,
            version: result.order.version,
            late_claim_case_ref: result.lateClaimCase?.caseRef ?? null,
          },
        };
      },
    });
    return sendIdempotentJson(res, idem);
  })
);

ordersRouter.post(
  '/orders/:id/release',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const requestId = reqId(req);
    const parsed = z
      .object({
        challenge_id: z.string().min(4),
        expected_version: z.number().int().positive(),
        confirmed_settled_amount: z.boolean().default(true),
        confirmed_payer_match: z.boolean().default(true),
        simulate_behavior: z.enum(['NORMAL', 'TIMEOUT_ON_RELEASE', 'FAIL_DEFINITIVE']).optional(),
      })
      .parse(req.body);

    const target = await prisma.order.findFirst({
      where: { OR: [{ id: String(req.params.id) }, { publicOrderId: String(req.params.id) }] },
      select: { id: true },
    });
    if (!target) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');

    const idem = await executeIdempotent({
      actorId: actor.userId,
      operation: `ORDER_RELEASE:${target.id}`,
      idempotencyKey: req.header('idempotency-key'),
      requestBody: parsed,
      handler: async () => {
        const order = await releaseOrderService({
          sellerId: actor.userId,
          orderId: target.id,
          challengeId: parsed.challenge_id,
          expectedVersion: parsed.expected_version,
          confirmedSettledAmount: parsed.confirmed_settled_amount,
          confirmedPayerMatch: parsed.confirmed_payer_match,
          requestId,
          simulateBehavior: parsed.simulate_behavior,
        });
        return {
          status: 200,
          body: {
            id: order.id,
            order_id: order.publicOrderId,
            state: order.state,
            version: order.version,
            release_partner_ref: order.releasePartnerRef,
          },
        };
      },
    });
    return sendIdempotentJson(res, idem);
  })
);

ordersRouter.post(
  '/orders/:id/cancel',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const requestId = reqId(req);
    const parsed = z
      .object({ reason: z.string().min(3).max(240), expected_version: z.number().int().positive() })
      .parse(req.body);

    const target = await prisma.order.findFirst({
      where: { OR: [{ id: String(req.params.id) }, { publicOrderId: String(req.params.id) }] },
      select: { id: true },
    });
    if (!target) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');

    const idem = await executeIdempotent({
      actorId: actor.userId,
      operation: `ORDER_CANCEL:${target.id}`,
      idempotencyKey: req.header('idempotency-key'),
      requestBody: parsed,
      handler: async () => {
        const order = await cancelOrderService({
          actorId: actor.userId,
          orderId: target.id,
          reason: parsed.reason,
          expectedVersion: parsed.expected_version,
          requestId,
        });
        return {
          status: 200,
          body: { id: order.id, order_id: order.publicOrderId, state: order.state, version: order.version },
        };
      },
    });
    return sendIdempotentJson(res, idem);
  })
);

ordersRouter.post(
  '/orders/:id/disputes',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const requestId = reqId(req);
    const parsed = z
      .object({
        category: z.enum([
          'MISSING_CREDIT',
          'WRONG_AMOUNT',
          'NAME_MISMATCH',
          'PAID_UNRELEASED',
          'LATE_TRANSFER',
          'SUSPECTED_FRAUD',
          'OTHER',
        ]),
        narrative: z.string().min(10).max(2000),
        reference: z.string().max(120).optional(),
        evidence_ids: z.array(z.string()).optional(),
      })
      .parse(req.body);

    const target = await prisma.order.findFirst({
      where: { OR: [{ id: String(req.params.id) }, { publicOrderId: String(req.params.id) }] },
      select: { id: true },
    });
    if (!target) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');

    const idem = await executeIdempotent({
      actorId: actor.userId,
      operation: `ORDER_DISPUTE:${target.id}`,
      idempotencyKey: req.header('idempotency-key'),
      requestBody: parsed,
      handler: async () => {
        const dispute = await openDisputeService({
          actorUserId: actor.userId,
          orderId: target.id,
          reason: parsed.category,
          narrative: parsed.narrative,
          reference: parsed.reference,
          evidenceIds: parsed.evidence_ids,
          requestId,
        });
        return {
          status: 201,
          body: {
            id: dispute.id,
            case_ref: dispute.caseRef,
            status: dispute.status,
            reference: dispute.reference,
            is_linked_incident: dispute.isLinkedIncident,
            response_deadline: dispute.responseDeadline.toISOString(),
          },
        };
      },
    });
    return sendIdempotentJson(res, idem);
  })
);

ordersRouter.get(
  '/orders/:id/messages',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const order = await prisma.order.findFirst({
      where: { OR: [{ id: String(req.params.id) }, { publicOrderId: String(req.params.id) }] },
      select: { id: true, buyerId: true, sellerId: true },
    });
    if (!order) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');
    if (order.buyerId !== actor.userId && order.sellerId !== actor.userId) {
      throw new ApiError(403, 'FORBIDDEN', 'Only order participants can read chat');
    }
    const messages = await prisma.orderMessage.findMany({ where: { orderId: order.id }, orderBy: { createdAt: 'asc' } });
    res.json({
      messages: messages.map((m) => ({
        id: m.id,
        sender_role: m.senderRole,
        is_mine: m.senderId === actor.userId,
        body: m.body,
        created_at: m.createdAt.toISOString(),
      })),
    });
  })
);

ordersRouter.post(
  '/orders/:id/messages',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const { body } = z.object({ body: z.string().min(1).max(1000) }).parse(req.body);
    const order = await prisma.order.findFirst({
      where: { OR: [{ id: String(req.params.id) }, { publicOrderId: String(req.params.id) }] },
      select: { id: true, buyerId: true, sellerId: true },
    });
    if (!order) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');
    if (order.buyerId !== actor.userId && order.sellerId !== actor.userId) {
      throw new ApiError(403, 'FORBIDDEN', 'Only order participants can post chat');
    }
    if (/\b(atm\s*pin|cvv|netbanking\s*password|mpin|upi\s*pin)\b/i.test(body)) {
      throw new ApiError(422, 'SENSITIVE_CREDENTIAL_BLOCKED', 'Never ask for or share bank passwords or PINs');
    }
    const role = order.sellerId === actor.userId ? 'SELLER' : 'BUYER';
    const trimmed = body.trim();
    const { msg, event } = await prisma.$transaction(async (tx) => {
      const createdMsg = await tx.orderMessage.create({
        data: {
          orderId: order.id,
          senderId: actor.userId,
          senderRole: role,
          body: trimmed,
        },
      });
      const createdEvent = await appendOrderEvent(tx, {
        orderId: order.id,
        actorId: actor.userId,
        actorRole: role,
        eventType: 'CHAT_MESSAGE',
        body: trimmed,
      });
      return { msg: createdMsg, event: createdEvent };
    });
    res.status(201).json({
      id: msg.id,
      sequence: event.sequence,
      sender_role: msg.senderRole,
      is_mine: true,
      body: msg.body,
      contains_external_link: detectExternalLinks(msg.body),
      created_at: msg.createdAt.toISOString(),
    });
  })
);

ordersRouter.get(
  '/orders/:id/receipt',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const order = await prisma.order.findFirst({
      where: { OR: [{ id: String(req.params.id) }, { publicOrderId: String(req.params.id) }] },
    });
    if (!order) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');
    if (order.buyerId !== actor.userId && order.sellerId !== actor.userId) {
      throw new ApiError(403, 'FORBIDDEN', 'Only order participants can view this receipt');
    }
    res.json({ receipt: buildOrderReceipt(order) });
  })
);

ordersRouter.post(
  '/orders/:id/payment-proof',
  requireMember,
  upload.single('file'),
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const requestId = reqId(req);
    if (!req.file) throw new ApiError(422, 'FILE_REQUIRED', 'Payment proof file is required');
    const target = await prisma.order.findFirst({
      where: { OR: [{ id: String(req.params.id) }, { publicOrderId: String(req.params.id) }] },
      select: { id: true },
    });
    if (!target) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');

    const proof = await uploadPaymentProofService({
      uploaderUserId: actor.userId,
      orderId: target.id,
      filename: req.file.originalname,
      mimeType: req.file.mimetype,
      buffer: req.file.buffer,
      requestId,
    });
    res.status(201).json({
      proof_id: proof.id,
      order_id: proof.orderId,
      filename: proof.originalFilename,
      mime_type: proof.mimeType,
      size_bytes: proof.sizeBytes,
      scan_state: proof.scanState,
    });
  })
);

ordersRouter.get(
  '/orders/:id/payment-proof/:proofId',
  asyncHandler(async (req, res) => {
    const actor = (await resolveOptionalMember(req)) ?? (await resolveOptionalStaff(req));
    if (!actor) throw new ApiError(401, 'UNAUTHORIZED', 'Authentication required');
    const target = await prisma.order.findFirst({
      where: { OR: [{ id: String(req.params.id) }, { publicOrderId: String(req.params.id) }] },
      select: { id: true },
    });
    if (!target) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');

    const file = await downloadPaymentProofService({
      orderId: target.id,
      proofId: String(req.params.proofId),
      actorId: actor.userId,
      actorRole: actor.role,
    });
    res.setHeader('content-type', file.mimeType);
    res.setHeader('content-disposition', `attachment; filename="${file.filename.replace(/"/g, '')}"`);
    res.setHeader('cache-control', 'no-store');
    res.send(file.data);
  })
);

ordersRouter.post(
  '/disputes/:caseId/evidence',
  requireMember,
  upload.single('file'),
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const requestId = reqId(req);
    if (!req.file) throw new ApiError(422, 'FILE_REQUIRED', 'File is required');
    const evidence = await uploadEncryptedEvidenceService({
      uploaderUserId: actor.userId,
      caseId: String(req.params.caseId),
      filename: req.file.originalname,
      mimeType: req.file.mimetype,
      buffer: req.file.buffer,
      requestId,
    });
    res.status(201).json({
      evidence_id: evidence.id,
      case_id: evidence.caseId,
      filename: evidence.originalFilename,
      scan_state: evidence.scanState,
    });
  })
);

ordersRouter.get(
  '/evidence/:evidenceId',
  asyncHandler(async (req, res) => {
    const actor = (await resolveOptionalMember(req)) ?? (await resolveOptionalStaff(req));
    if (!actor) throw new ApiError(401, 'UNAUTHORIZED', 'Authentication required');
    const file = await downloadEvidenceService({
      evidenceId: String(req.params.evidenceId),
      actorId: actor.userId,
      actorRole: actor.role,
    });
    res.setHeader('content-type', file.mimeType);
    res.setHeader('content-disposition', `attachment; filename="${file.filename.replace(/"/g, '')}"`);
    res.setHeader('cache-control', 'no-store');
    res.send(file.data);
  })
);

ordersRouter.get(
  '/evidence/:evidenceId/presigned',
  asyncHandler(async (req, res) => {
    const actor = (await resolveOptionalMember(req)) ?? (await resolveOptionalStaff(req));
    if (!actor) throw new ApiError(401, 'UNAUTHORIZED', 'Authentication required');
    if (actor.role === 'SUPPORT') {
      throw new ApiError(403, 'FORBIDDEN_ROLE', 'Support cannot access sensitive member evidence');
    }

    const ev = await prisma.evidenceFile.findUnique({
      where: { id: String(req.params.evidenceId) },
      include: { disputeCase: { include: { order: true } } },
    });
    if (!ev) throw new ApiError(404, 'EVIDENCE_NOT_FOUND', 'Evidence not found');
    if (
      !['COMPLIANCE', 'TREASURY', 'ADMIN'].includes(actor.role) &&
      ev.disputeCase.order.buyerId !== actor.userId &&
      ev.disputeCase.order.sellerId !== actor.userId
    ) {
      throw new ApiError(403, 'FORBIDDEN', 'Unauthorized evidence access');
    }
    if (ev.scanState === 'QUARANTINED') {
      throw new ApiError(403, 'EVIDENCE_QUARANTINED', 'File failed antivirus scan');
    }

    const url = await createEvidencePresignedUrl(ev.objectKey, 120);
    await prisma.evidenceAccessLog.create({
      data: {
        evidenceId: ev.id,
        actorId: actor.userId,
        actorRole: actor.role,
        action: 'PRESIGNED',
      },
    });
    res.json({
      evidence_id: ev.id,
      storage_provider: env.EVIDENCE_STORAGE_PROVIDER,
      presigned_url: url,
      fallback_download_path: `/v1/evidence/${ev.id}`,
      expires_in_seconds: url ? 120 : null,
    });
  })
);
