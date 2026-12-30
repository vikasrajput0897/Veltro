export const USDT_DECIMALS = 6;
export const USDT_SCALE = 1_000_000n;
export const MIN_TRADE_USDT_UNITS = 1_000_000n; // Minimum 1.00 USDT for both buying and selling
export const TOKEN_QUOTE_STEP_UNITS = 10_000n; // 0.01 USDT step when flooring from INR
export const PAISE_SCALE = 100n;
export const RATE_DECIMALS = 4;
export const RATE_SCALE = 10_000n;
const GROSS_DENOM = 100_000_000n;

export class MoneyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MoneyError';
  }
}

export function parseDecimalToBigInt(
  raw: string | number,
  decimals: number,
  options: { allowZero?: boolean } = {}
): bigint {
  const str = String(raw).trim();
  if (!/^\d+(\.\d+)?$/.test(str)) {
    throw new MoneyError(`Invalid decimal amount: "${str}"`);
  }
  const [intPart, fracPart = ''] = str.split('.');
  if (fracPart.length > decimals) {
    throw new MoneyError(`Precision exceeds maximum ${decimals} decimal places: "${str}"`);
  }
  const paddedFrac = fracPart.padEnd(decimals, '0');
  const combined = `${intPart}${paddedFrac}`.replace(/^0+(?=\d)/, '');
  const result = BigInt(combined || '0');
  if (!options.allowZero && result <= 0n) {
    throw new MoneyError(`Amount must be greater than zero: "${str}"`);
  }
  return result;
}

export function parseUsdtToUnits(raw: string | number, options?: { allowZero?: boolean }): bigint {
  return parseDecimalToBigInt(raw, USDT_DECIMALS, options);
}

export function parseInrToPaise(raw: string | number, options?: { allowZero?: boolean }): bigint {
  return parseDecimalToBigInt(raw, 2, options);
}

export function parseRateToScaled(raw: string | number): bigint {
  return parseDecimalToBigInt(raw, RATE_DECIMALS, { allowZero: false });
}

export function formatBigIntDecimal(
  amount: bigint,
  decimals: number,
  minFractionDigits = 2
): string {
  const negative = amount < 0n;
  const abs = negative ? -amount : amount;
  const factor = 10n ** BigInt(decimals);
  const whole = abs / factor;
  const frac = (abs % factor).toString().padStart(decimals, '0');

  let trimmed = frac.replace(/0+$/, '');
  if (trimmed.length < minFractionDigits) {
    trimmed = trimmed.padEnd(minFractionDigits, '0');
  }
  const sign = negative ? '-' : '';
  return trimmed.length > 0 ? `${sign}${whole}.${trimmed}` : `${sign}${whole}`;
}

export function formatUsdt(units: bigint, minFractionDigits = 2): string {
  return formatBigIntDecimal(units, USDT_DECIMALS, minFractionDigits);
}

export function formatInrFromPaise(paise: bigint): string {
  return formatBigIntDecimal(paise, 2, 2);
}

export function divRoundHalfUp(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) throw new MoneyError('Denominator must be positive');
  if (numerator < 0n) throw new MoneyError('Numerator must be non-negative');
  const quotient = numerator / denominator;
  const remainder = numerator % denominator;
  return remainder * 2n >= denominator ? quotient + 1n : quotient;
}

export function calculateBuyFeeUnits(quantityUnits: bigint, buyerFeeBps: number): {
  buyerFeeUnits: bigint;
  netReceiveUnits: bigint;
} {
  if (quantityUnits <= 0n) throw new MoneyError('Quantity must be positive');
  if (buyerFeeBps < 0) throw new MoneyError('Buyer fee basis points cannot be negative');
  const buyerFeeUnits = divRoundHalfUp(quantityUnits * BigInt(buyerFeeBps), 10_000n);
  return {
    buyerFeeUnits,
    netReceiveUnits: quantityUnits - buyerFeeUnits,
  };
}

export function computeGrossPaise(quantityUnits: bigint, rateStr: string): bigint {
  if (quantityUnits <= 0n) throw new MoneyError('Quantity must be positive');
  const rateScaled = parseRateToScaled(rateStr);
  return divRoundHalfUp(quantityUnits * rateScaled, GROSS_DENOM);
}

export function ceilUsdtFromPaise(
  targetPaise: bigint,
  rateStr: string,
  stepUnits: bigint = TOKEN_QUOTE_STEP_UNITS
): { quantityUnits: bigint; recalculatedGrossPaise: bigint } {
  if (targetPaise <= 0n) throw new MoneyError('INR amount must be positive');
  const rateScaled = parseRateToScaled(rateStr);
  const numerator = targetPaise * GROSS_DENOM;
  const rawUnits = (numerator + rateScaled - 1n) / rateScaled;
  const quantityUnits = ((rawUnits + stepUnits - 1n) / stepUnits) * stepUnits;
  if (quantityUnits <= 0n) {
    throw new MoneyError('INR amount is too small for minimum supported token precision');
  }
  const recalculatedGrossPaise = computeGrossPaise(quantityUnits, rateStr);
  return { quantityUnits, recalculatedGrossPaise };
}

export function floorUsdtFromPaise(
  targetPaise: bigint,
  rateStr: string,
  stepUnits: bigint = TOKEN_QUOTE_STEP_UNITS
): { quantityUnits: bigint; recalculatedGrossPaise: bigint } {
  if (targetPaise <= 0n) throw new MoneyError('INR amount must be positive');
  const rateScaled = parseRateToScaled(rateStr);
  const rawUnits = (targetPaise * GROSS_DENOM) / rateScaled;
  const quantityUnits = (rawUnits / stepUnits) * stepUnits;
  if (quantityUnits <= 0n) {
    throw new MoneyError('INR amount is too small for minimum supported token precision');
  }
  const recalculatedGrossPaise = computeGrossPaise(quantityUnits, rateStr);
  return { quantityUnits, recalculatedGrossPaise };
}

export interface QuoteMathInput {
  quantityUnits: bigint;
  rateStr: string;
  sellerFeeBps: number;
  withholdingBps: number;
}

export interface QuoteMathResult {
  quantityUnits: bigint;
  feeUnits: bigint;
  requiredUnits: bigint;
  grossPaise: bigint;
  withholdingPaise: bigint;
  expectedPaise: bigint;
  netEffectivePaisePerUsdt: bigint;
}

export function calculateQuoteAmounts(input: QuoteMathInput): QuoteMathResult {
  if (input.quantityUnits <= 0n) {
    throw new MoneyError('Quantity must be greater than zero');
  }
  if (input.sellerFeeBps < 0 || input.withholdingBps < 0) {
    throw new MoneyError('Fee/withholding basis points cannot be negative');
  }

  const grossPaise = computeGrossPaise(input.quantityUnits, input.rateStr);
  const feeUnits = divRoundHalfUp(input.quantityUnits * BigInt(input.sellerFeeBps), 10_000n);
  const requiredUnits = input.quantityUnits + feeUnits;
  const withholdingPaise = divRoundHalfUp(grossPaise * BigInt(input.withholdingBps), 10_000n);
  const expectedPaise = grossPaise - withholdingPaise;
  const netEffectivePaisePerUsdt = divRoundHalfUp(expectedPaise * 1_000_000n, requiredUnits);

  return {
    quantityUnits: input.quantityUnits,
    feeUnits,
    requiredUnits,
    grossPaise,
    withholdingPaise,
    expectedPaise,
    netEffectivePaisePerUsdt,
  };
}
