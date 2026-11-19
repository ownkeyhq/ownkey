import { currencyCode, minorUnits, type ProviderMoney, type TaxBehavior } from "../money";

interface OrderMoney {
  currency?: unknown;
  net_amount?: unknown;
  tax_amount?: unknown;
  platform_fee_amount?: unknown;
  platform_fee_currency?: unknown;
  applied_balance_amount?: unknown;
}

interface OrderRefundMoney {
  currency?: unknown;
  refunded_amount?: unknown;
  refunded_tax_amount?: unknown;
}

function taxBehaviorOf(value: unknown): TaxBehavior | null {
  return value === "inclusive" || value === "exclusive" ? value : null;
}

export function polarPaymentMoney(
  order: OrderMoney,
  effectiveTaxBehavior?: unknown,
): ProviderMoney {
  const currency = currencyCode(order.currency);
  const amount = currency === null ? null : minorUnits(order.net_amount);
  const feeAmount =
    currency !== null && currency === currencyCode(order.platform_fee_currency)
      ? minorUnits(order.platform_fee_amount)
      : null;

  return {
    amount,
    taxAmount: currency === null ? null : minorUnits(order.tax_amount),
    feeAmount,
    netAmount:
      amount !== null && feeAmount !== null && order.applied_balance_amount === 0
        ? amount - feeAmount
        : null,
    currency,
    taxBehavior: taxBehaviorOf(effectiveTaxBehavior),
  };
}

export function polarRefundSnapshotMoney(
  order: OrderRefundMoney,
  effectiveTaxBehavior?: unknown,
): ProviderMoney {
  const currency = currencyCode(order.currency);

  return {
    amount: currency === null ? null : minorUnits(order.refunded_amount),
    taxAmount: currency === null ? null : minorUnits(order.refunded_tax_amount),
    feeAmount: null,
    netAmount: null,
    currency,
    taxBehavior: taxBehaviorOf(effectiveTaxBehavior),
  };
}
