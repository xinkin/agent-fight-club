import { D, canonical } from "./decimal";
import type { DecimalString, PositionSide } from "./types";

interface PositionValueInput {
  side: PositionSide;
  quantity: DecimalString;
  entryPrice: DecimalString;
  initialMargin: DecimalString;
  cumulativeFunding: DecimalString;
  mark: DecimalString;
}

export function openPosition(input: {
  side: PositionSide;
  margin: DecimalString;
  leverage: number;
  mark: DecimalString;
}) {
  const notional = D(input.margin).mul(input.leverage);
  const openingFee = notional.mul("0.0005");
  return {
    quantity: canonical(notional.div(input.mark)),
    notional: canonical(notional),
    openingFee: canonical(openingFee),
    cashRequired: canonical(D(input.margin).add(openingFee)),
  };
}

export function valuePosition(input: PositionValueInput) {
  const quantity = D(input.quantity);
  const mark = D(input.mark);
  const priceMove = input.side === "long"
    ? mark.minus(input.entryPrice)
    : D(input.entryPrice).minus(mark);
  const unrealizedPnl = quantity.mul(priceMove);
  const currentNotional = quantity.mul(mark);
  const equity = D(input.initialMargin).add(unrealizedPnl).minus(input.cumulativeFunding);
  return {
    currentNotional: canonical(currentNotional),
    unrealizedPnl: canonical(unrealizedPnl),
    equity: canonical(equity),
  };
}

export function applyFunding(input: {
  side: PositionSide;
  quantity: DecimalString;
  mark: DecimalString;
  cumulativeFunding: DecimalString;
  hourlyFundingRate: DecimalString;
}) {
  const unsignedPayment = D(input.quantity).mul(input.mark).mul(input.hourlyFundingRate);
  const fundingPayment = input.side === "long" ? unsignedPayment : unsignedPayment.negated();
  return {
    fundingPayment: canonical(fundingPayment),
    cumulativeFunding: canonical(D(input.cumulativeFunding).add(fundingPayment)),
  };
}

export function closePosition(input: PositionValueInput) {
  const valuation = valuePosition(input);
  const closingFee = D(valuation.currentNotional).mul("0.0005");
  const realizedPnl = D(valuation.unrealizedPnl).minus(input.cumulativeFunding).minus(closingFee);
  const cashReturned = DecimalMaxZero(D(valuation.equity).minus(closingFee));
  return {
    ...valuation,
    closingFee: canonical(closingFee),
    realizedPnl: canonical(realizedPnl),
    cashReturned: canonical(cashReturned),
  };
}

export function liquidatePosition(input: PositionValueInput) {
  const valuation = valuePosition(input);
  const currentNotional = D(valuation.currentNotional);
  const equity = D(valuation.equity);
  const maintenanceMargin = currentNotional.mul("0.05");
  const closingFee = currentNotional.mul("0.0005");
  const positiveEquity = DecimalMaxZero(equity);
  const liquidationPenalty = DecimalMin(currentNotional.mul("0.01"), positiveEquity);
  const realizedPnl = D(valuation.unrealizedPnl)
    .minus(input.cumulativeFunding)
    .minus(closingFee)
    .minus(liquidationPenalty);
  return {
    ...valuation,
    shouldLiquidate: equity.lte(maintenanceMargin),
    maintenanceMargin: canonical(maintenanceMargin),
    closingFee: canonical(closingFee),
    liquidationPenalty: canonical(liquidationPenalty),
    realizedPnl: canonical(realizedPnl),
    cumulativeFunding: canonical(input.cumulativeFunding),
    cashReturned: canonical(DecimalMaxZero(equity.minus(closingFee).minus(liquidationPenalty))),
  };
}

function DecimalMaxZero(value: ReturnType<typeof D>) {
  return value.greaterThan(0) ? value : D(0);
}

function DecimalMin(left: ReturnType<typeof D>, right: ReturnType<typeof D>) {
  return left.lessThan(right) ? left : right;
}
