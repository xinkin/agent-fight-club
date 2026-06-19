import Decimal from "decimal.js";

import { applyFunding, closePosition, liquidatePosition, openPosition, valuePosition } from "./accounting";
import { D, canonical } from "./decimal";
import type { Decision, OpenOrder, Portfolio, Position, Snapshot } from "./types";

export type RejectionCode =
  | "MARKET_NOT_ELIGIBLE"
  | "POSITION_NOT_FOUND"
  | "POSITION_EXISTS"
  | "SAME_TICK_REVERSAL"
  | "LEVERAGE_LIMIT"
  | "MINIMUM_MARGIN"
  | "INVALID_MARGIN"
  | "INSUFFICIENT_CASH"
  | "SINGLE_POSITION_MARGIN_LIMIT"
  | "COMMITTED_MARGIN_LIMIT"
  | "POSITION_LIMIT"
  | "MATCH_ENDING";

export interface Fill {
  action: "open" | "close" | "liquidate" | "final_settlement";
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
          event.idempotencyKey.replace(/^funding:/, ""),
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

export function settleDecision(portfolio: Portfolio, snapshot: Snapshot, decision: Decision): SettlementResult {
  let next = clonePortfolio(portfolio);
  const fills: Fill[] = [];
  const rejections: Rejection[] = [];
  const accountEvents: AccountEvent[] = [];
  const closedThisTick = new Set<string>();

  ({ portfolio: next } = applyHourlyFunding(next, snapshot, accountEvents));
  next = liquidateEligible(next, snapshot, fills, accountEvents, closedThisTick);

  decision.orders.forEach((order, orderIndex) => {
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
      fills.push(fillFor("close", position, market.mark));
      accountEvents.push(eventFor("position_closed", position, settled.cashReturned, next.cash, `close:${position.id}`, {
        closingFee: settled.closingFee,
        realizedPnl: settled.realizedPnl,
        cashReturned: settled.cashReturned,
      }));
      return;
    }

    const rejectionCode = validateOpen(next, snapshot, order, closedThisTick);
    if (rejectionCode) {
      rejections.push({ orderIndex, market: order.market, code: rejectionCode });
      return;
    }

    const margin = canonical(order.margin_usd);
    const opened = openPosition({ side: order.side, margin, leverage: order.leverage, mark: market.mark });
    const positionSequence = next.nextPositionSequence ?? 0;
    const position: Position = {
      id: `position:${positionSequence}:${order.market}`,
      market: order.market,
      side: order.side,
      quantity: opened.quantity,
      entryPrice: canonical(market.mark),
      initialMargin: margin,
      leverage: order.leverage,
      cumulativeFunding: "0",
    };
    next = {
      ...next,
      cash: canonical(D(next.cash).minus(opened.cashRequired)),
      positions: [...next.positions, position],
      nextPositionSequence: positionSequence + 1,
    };
    fills.push(fillFor("open", position, market.mark));
    accountEvents.push(eventFor("position_opened", position, D(opened.cashRequired).negated().toString(), next.cash, `open:${position.id}`, {
      margin,
      openingFee: opened.openingFee,
      notional: opened.notional,
    }));
  });

  if (snapshot.final) {
    for (const position of [...next.positions]) {
      const market = snapshot.markets[position.market];
      if (!market) continue;
      const settled = closePosition({ ...position, mark: market.mark });
      next = removePositionAndCredit(next, position, settled.cashReturned);
      fills.push(fillFor("final_settlement", position, market.mark));
      accountEvents.push(eventFor("final_settlement", position, settled.cashReturned, next.cash, `final:${position.id}`, {
        closingFee: settled.closingFee,
        realizedPnl: settled.realizedPnl,
        cashReturned: settled.cashReturned,
      }));
    }
  }

  return { portfolio: next, fills, rejections, accountEvents };
}

function validateOpen(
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
  if (margin.lt(10)) return "MINIMUM_MARGIN";

  const opened = openPosition({
    side: order.side, margin: canonical(margin), leverage: order.leverage,
    mark: snapshot.markets[order.market].mark,
  });
  if (D(opened.cashRequired).gt(portfolio.cash)) return "INSUFFICIENT_CASH";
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

function applyHourlyFunding(portfolio: Portfolio, snapshot: Snapshot, events: AccountEvent[]) {
  if (!snapshot.fundingHour) return { portfolio };
  const fundingHour = snapshot.fundingHour;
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
    events.push(eventFor("funding", updated, funding.fundingPayment, portfolio.cash, `funding:${key}`, {
      fundingHour,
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
    events.push(eventFor("liquidation", position, liquidation.cashReturned, next.cash, `liquidate:${position.id}`, {
      closingFee: liquidation.closingFee,
      liquidationPenalty: liquidation.liquidationPenalty,
      cashReturned: liquidation.cashReturned,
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

function fillFor(action: Fill["action"], position: Position, price: string): Fill {
  return { action, market: position.market, price: canonical(price), side: position.side, quantity: position.quantity };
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
