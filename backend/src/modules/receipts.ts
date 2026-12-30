import { formatInrFromPaise, formatUsdt } from '../domain/money.js';

export function formatUtcAndIst(date: Date | null | undefined) {
  if (!date) return { utc: null, ist: null };
  const utc = date.toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
  const ist =
    new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(date) + ' IST';
  return { utc, ist };
}

export function buildOrderReceipt(order: {
  id: string;
  publicOrderId: string;
  rate: { toString(): string };
  quantityUnits: bigint;
  feeUnits: bigint;
  reservedUnits: bigint;
  grossPaise: bigint;
  withholdingPaise: bigint;
  expectedPaise: bigint;
  state: string;
  holdPartnerRef: string | null;
  releasePartnerRef: string | null;
  completedAt: Date | null;
  createdAt: Date;
  snapshotJson: unknown;
}) {
  const snapshot = (order.snapshotJson ?? {}) as Record<string, unknown>;
  const createdTimes = formatUtcAndIst(order.createdAt);
  const settledTimes = formatUtcAndIst(order.completedAt ?? order.createdAt);
  const lockedByBid = Boolean(snapshot.lockedByBid);
  const buyerFeeUnits = lockedByBid ? order.feeUnits : 0n;
  const netReceivedUnits = lockedByBid ? order.quantityUnits - buyerFeeUnits : order.quantityUnits;

  return {
    receipt_number: `RCPT-${order.publicOrderId}`,
    order_id: order.publicOrderId,
    internal_id: order.id,
    asset: 'USDT',
    fiat: 'INR',
    rate: order.rate.toString(),
    quantity: formatUsdt(order.quantityUnits, 2),
    seller_fee: formatUsdt(lockedByBid ? 0n : order.feeUnits, 2),
    buyer_fee: formatUsdt(buyerFeeUnits, 2),
    net_received_usdt: formatUsdt(netReceivedUnits, 2),
    total_reserved: formatUsdt(order.reservedUnits, 2),
    gross_inr: formatInrFromPaise(order.grossPaise),
    withholding_deductions_inr: formatInrFromPaise(order.withholdingPaise),
    expected_inr: formatInrFromPaise(order.expectedPaise),
    payment_method_type: snapshot.paymentMethodType ?? 'UPI',
    seller_account_mask: snapshot.sellerReceivingMask ?? null,
    buyer_account_mask: snapshot.buyerPayingMask ?? null,
    hold_partner_ref: order.holdPartnerRef,
    release_partner_ref: order.releasePartnerRef,
    final_status: order.state,
    created_utc: createdTimes.utc,
    created_ist: createdTimes.ist,
    settled_utc: settledTimes.utc,
    settled_ist: settledTimes.ist,
  };
}
