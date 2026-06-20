import { createHash } from "node:crypto";

import Decimal from "decimal.js";

import { applyFunding, closePosition, liquidatePosition, valuePosition } from "./accounting";
import { D, canonical } from "./decimal";
import type { Decision, OpenOrder, Portfolio, Position, SettlementContext, Snapshot } from "./types";

export type RejectionCode =
  | "MARKET_NOT_ELIGIBLE"
  | "POSITION_NOT_FOUND"
  | "POSITION_EXISTS"
  | "SAME_TICK_REVERSAL"
  | "LEVERAGE_LIMIT"
  | "MINIMUM_MARGIN"
  | "INVALID_MARGIN"
  | "QUANTITY_ROUNDS_TO_ZERO"
  | "INSUFFICIENT_CASH"
  | "SINGLE_POSITION_MARGIN_LIMIT"
  | "COMMITTED_MARGIN_LIMIT"
  | "POSITION_LIMIT"
  | "MATCH_ENDING"
  | "ORDER_LIMIT"
  | "INVALID_FUNDING_HOUR";

export interface Fill {
  action: "open" | "close" | "liquidate" | "final_settlement";
  orderIndex: number | null;
  market: string;
  price: string;
  side: Position["side"];
  quantity: string;
}

export interface Rejection {
  orderIndex: number;
  market: string;
  code: RejectionCode;
}

export interface AccountEvent {
  type: "position_opened" | "position_closed" | "funding" | "liquidation" | "final_settlement";
  market: string;
  amount: string;
  balanceAfter: string;
  idempotencyKey: string;
  position: Position;
  metadata: Record<string, string>;
}

export interface SettlementResult {
  portfolio: Portfolio;
  fills: Fill[];
  rejections: Rejection[];
  accountEvents: AccountEvent[];
}

export function replayAccountEvents(initial: Portfolio, events: AccountEvent[]): Portfolio {
  let portfolio = clonePortfolio(initial);
  for (const event of events) {
    if (event.type === "position_opened") {
      portfolio = {
        ...portfolio,
        cash: canonical(D(portfolio.cash).add(event.amount)),
        positions: [...portfolio.positions, { ...event.position }],
        nextPositionSequence: (portfolio.nextPositionSequence ?? 0) + 1,
      };
    } else if (event.type === "funding") {
      portfolio = {
        ...portfolio,
        positions: portfolio.positions.map((position) =>
          position.id === event.position.id ? { ...event.position } : position),
        appliedFundingKeys: [
          ...(portfolio.appliedFundingKeys ?? []),
          event.metadata.fundingKey,
        ],
      };
    } else {
      portfolio = {
        ...portfolio,
        cash: canonical(D(portfolio.cash).add(event.amount)),
        positions: portfolio.positions.filter((position) => position.id !== event.position.id),
      };
    }
  }
  return portfolio;
}

export function settleDecision(
  portfolio: Portfolio,
  snapshot: Snapshot,
  decision: Decision,
  context: SettlementContext,
): SettlementResult {
  let next = clonePortfolio(portfolio);
  const fills: Fill[] = [];
  const rejections: Rejection[] = [];
  const accountEvents: AccountEvent[] = [];
  const closedThisTick = new Set<string>();

  const fundingResult = applyHourlyFunding(next, snapshot, accountEvents, context);
  next = fundingResult.portfolio;
  if (fundingResult.invalid) {
    rejections.push({ orderIndex: -1, market: "*", code: "INVALID_FUNDING_HOUR" });
  }
  next = liquidateEligible(next, snapshot, fills, accountEvents, closedThisTick, context);

  decision.orders.forEach((order, orderIndex) => {
    if (orderIndex >= 2) {
      rejections.push({ orderIndex, market: order.market, code: "ORDER_LIMIT" });
      return;
    }
    const market = snapshot.markets[order.market];
    if (!market) {
      rejections.push({ orderIndex, market: order.market, code: "MARKET_NOT_ELIGIBLE" });
      return;
    }

    if (order.action === "close") {
      const position = next.positions.find((candidate) => candidate.market === order.market);
      if (!position) {
        rejections.push({ orderIndex, market: order.market, code: "POSITION_NOT_FOUND" });
        return;
      }
      const settled = closePosition({ ...position, mark: market.mark });
      next = removePositionAndCredit(next, position, settled.cashReturned);
      closedThisTick.add(position.market);
      fills.push(fillFor("close", position, market.mark, orderIndex));
      accountEvents.push(eventFor("position_closed", position, settled.cashReturned, next.cash, eventKey(context, "close", position.id), {
        closingFee: settled.closingFee,
        realizedPnl: settled.realizedPnl,
        cashReturned: settled.cashReturned,
      }));
      return;
    }

    const rejectionCode = validateOpenRequest(next, snapshot, order, closedThisTick);
    if (rejectionCode) {
      rejections.push({ orderIndex, market: order.market, code: rejectionCode });
      return;
    }

    const requestedMargin = canonical(order.margin_usd);
    const quantity = D(requestedMargin).mul(order.leverage).div(market.mark)
      .toDecimalPlaces(market.sizeDecimals ?? 12, Decimal.ROUND_DOWN);
    if (quantity.lte(0)) {
      rejections.push({ orderIndex, market: order.market, code: "QUANTITY_ROUNDS_TO_ZERO" });
      return;
    }
    const notional = quantity.mul(market.mark);
    const margin = notional.div(order.leverage);
    const openingFee = notional.mul("0.0005");
    const cashRequired = margin.add(openingFee);
    const economicsRejection = validateOpenEconomics(next, snapshot, margin, cashRequired);
    if (economicsRejection) {
      rejections.push({ orderIndex, market: order.market, code: economicsRejection });
      return;
    }
    const positionSequence = next.nextPositionSequence ?? 0;
    const position: Position = {
      id: positionUuid(context, orderIndex, positionSequence, order.market),
      market: order.market,
      side: order.side,
      quantity: canonical(quantity),
      entryPrice: canonical(market.mark),
      initialMargin: canonical(margin),
      leverage: order.leverage,
      cumulativeFunding: "0",
    };
    next = {
      ...next,
      cash: canonical(D(next.cash).minus(cashRequired)),
      positions: [...next.positions, position],
      nextPositionSequence: positionSequence + 1,
    };
    fills.push(fillFor("open", position, market.mark, orderIndex));
    accountEvents.push(eventFor("position_opened", position, cashRequired.negated(), next.cash, eventKey(context, "open", position.id), {
      margin: canonical(margin),
      openingFee: canonical(openingFee),
      notional: canonical(notional),
    }));
  });

  if (snapshot.final) {
    for (const position of [...next.positions]) {
      const market = snapshot.markets[position.market];
      if (!market) continue;
      const settled = closePosition({ ...position, mark: market.mark });
      next = removePositionAndCredit(next, position, settled.cashReturned);
      fills.push(fillFor("final_settlement", position, market.mark));
      accountEvents.push(eventFor("final_settlement", position, settled.cashReturned, next.cash, eventKey(context, "final", position.id), {
        closingFee: settled.closingFee,
        realizedPnl: settled.realizedPnl,
        cashReturned: settled.cashReturned,
      }));
    }
  }

  return { portfolio: next, fills, rejections, accountEvents };
}

function validateOpenRequest(
  portfolio: Portfolio,
  snapshot: Snapshot,
  order: OpenOrder,
  closedThisTick: Set<string>,
): RejectionCode | undefined {
  if (snapshot.final) return "MATCH_ENDING";
  if (closedThisTick.has(order.market)) return "SAME_TICK_REVERSAL";
  if (portfolio.positions.some((position) => position.market === order.market)) return "POSITION_EXISTS";
  if (!Number.isInteger(order.leverage) || order.leverage < 1 || order.leverage > 5) return "LEVERAGE_LIMIT";

  let margin: Decimal;
  try {
    margin = D(order.margin_usd);
  } catch {
    return "INVALID_MARGIN";
  }
  if (!margin.isFinite() || margin.lte(0)) return "INVALID_MARGIN";
  return undefined;
}

function validateOpenEconomics(
  portfolio: Portfolio,
  snapshot: Snapshot,
  margin: Decimal,
  cashRequired: Decimal,
): RejectionCode | undefined {
  if (margin.lt(10)) return "MINIMUM_MARGIN";
  if (cashRequired.gt(portfolio.cash)) return "INSUFFICIENT_CASH";
  const equity = accountEquity(portfolio, snapshot);
  if (margin.gt(equity.mul("0.35"))) return "SINGLE_POSITION_MARGIN_LIMIT";
  const committed = portfolio.positions.reduce((total, position) => total.add(position.initialMargin), D(0));
  if (committed.add(margin).gt(equity.mul("0.8"))) return "COMMITTED_MARGIN_LIMIT";
  if (portfolio.positions.length >= 4) return "POSITION_LIMIT";
  return undefined;
}

function accountEquity(portfolio: Portfolio, snapshot: Snapshot): Decimal {
  return portfolio.positions.reduce((total, position) => {
    const market = snapshot.markets[position.market];
    if (!market) return total;
    return total.add(valuePosition({ ...position, mark: market.mark }).equity);
  }, D(portfolio.cash));
}

function applyHourlyFunding(
  portfolio: Portfolio,
  snapshot: Snapshot,
  events: AccountEvent[],
  context: SettlementContext,
): { portfolio: Portfolio; invalid?: true } {
  if (!snapshot.fundingHour) return { portfolio };
  const fundingHour = canonicalFundingHour(snapshot.fundingHour);
  if (!fundingHour) return { portfolio, invalid: true };
  const applied = new Set(portfolio.appliedFundingKeys ?? []);
  const positions = portfolio.positions.map((position) => {
    const market = snapshot.markets[position.market];
    const key = `${position.id}:${fundingHour}`;
    if (!market?.fundingRate || applied.has(key)) return position;
    const funding = applyFunding({
      side: position.side,
      quantity: position.quantity,
      mark: market.mark,
      cumulativeFunding: position.cumulativeFunding,
      hourlyFundingRate: market.fundingRate,
    });
    const updated = { ...position, cumulativeFunding: funding.cumulativeFunding };
    applied.add(key);
    events.push(eventFor("funding", updated, funding.fundingPayment, portfolio.cash, `${context.matchFighterId}:funding:${key}`, {
      fundingHour,
      fundingKey: key,
      hourlyFundingRate: market.fundingRate,
      fundingPayment: funding.fundingPayment,
    }));
    return updated;
  });
  return { portfolio: { ...portfolio, positions, appliedFundingKeys: [...applied] } };
}

function liquidateEligible(
  portfolio: Portfolio,
  snapshot: Snapshot,
  fills: Fill[],
  events: AccountEvent[],
  closedThisTick: Set<string>,
  context: SettlementContext,
): Portfolio {
  let next = portfolio;
  for (const position of [...portfolio.positions]) {
    const market = snapshot.markets[position.market];
    if (!market) continue;
    const liquidation = liquidatePosition({ ...position, mark: market.mark });
    if (!liquidation.shouldLiquidate) continue;
    next = removePositionAndCredit(next, position, liquidation.cashReturned);
    closedThisTick.add(position.market);
    fills.push(fillFor("liquidate", position, market.mark));
    events.push(eventFor("liquidation", position, liquidation.cashReturned, next.cash, eventKey(context, "liquidate", position.id), {
      closingFee: liquidation.closingFee,
      liquidationPenalty: liquidation.liquidationPenalty,
      cashReturned: liquidation.cashReturned,
      realizedPnl: liquidation.realizedPnl,
      cumulativeFunding: liquidation.cumulativeFunding,
    }));
  }
  return next;
}

function removePositionAndCredit(portfolio: Portfolio, position: Position, cashReturned: string): Portfolio {
  return {
    ...portfolio,
    cash: canonical(D(portfolio.cash).add(cashReturned)),
    positions: portfolio.positions.filter((candidate) => candidate.id !== position.id),
  };
}

function fillFor(action: Fill["action"], position: Position, price: string, orderIndex: number | null = null): Fill {
  return { action, orderIndex, market: position.market, price: canonical(price), side: position.side, quantity: position.quantity };
}

function eventFor(
  type: AccountEvent["type"],
  position: Position,
  amount: Decimal.Value,
  balanceAfter: string,
  idempotencyKey: string,
  metadata: Record<string, string> = {},
): AccountEvent {
  return {
    type, market: position.market, amount: canonical(amount), balanceAfter,
    idempotencyKey, position: { ...position }, metadata,
  };
}

function clonePortfolio(portfolio: Portfolio): Portfolio {
  return {
    cash: canonical(portfolio.cash),
    positions: portfolio.positions.map((position) => ({ ...position })),
    ...(portfolio.appliedFundingKeys ? { appliedFundingKeys: [...portfolio.appliedFundingKeys] } : {}),
    ...(portfolio.nextPositionSequence !== undefined
      ? { nextPositionSequence: portfolio.nextPositionSequence }
      : {}),
  };
}

function canonicalFundingHour(value: string): string | undefined {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return undefined;
  const date = new Date(timestamp);
  date.setUTCMinutes(0, 0, 0);
  return date.toISOString();
}

function eventKey(context: SettlementContext, action: string, positionId: string): string {
  return `${context.matchFighterId}:${context.tickId}:${action}:${positionId}`;
}

const POSITION_NAMESPACE = "717c9f73-0a86-5d85-a911-72e3d831cd44";

function positionUuid(context: SettlementContext, orderIndex: number, sequence: number, market: string): string {
  return uuidV5(`${context.matchFighterId}:${context.tickId}:${orderIndex}:${sequence}:${market}`, POSITION_NAMESPACE);
}

function uuidV5(name: string, namespace: string): string {
  const namespaceBytes = Buffer.from(namespace.replaceAll("-", ""), "hex");
  const hash = createHash("sha1").update(namespaceBytes).update(name, "utf8").digest().subarray(0, 16);
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
