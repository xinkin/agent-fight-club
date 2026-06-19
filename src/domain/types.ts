export type DecimalString = string;
export type PositionSide = "long" | "short";

export interface Position {
  id: string;
  market: string;
  side: PositionSide;
  quantity: DecimalString;
  entryPrice: DecimalString;
  initialMargin: DecimalString;
  leverage: number;
  cumulativeFunding: DecimalString;
}

export interface Portfolio {
  cash: DecimalString;
  positions: Position[];
  appliedFundingKeys?: string[];
  nextPositionSequence?: number;
}

export interface MarketSnapshot {
  mark: DecimalString;
  fundingRate?: DecimalString;
  sizeDecimals?: number;
}

export interface Snapshot {
  markets: Record<string, MarketSnapshot>;
  fundingHour?: string;
  final?: boolean;
}

export interface SettlementContext {
  matchFighterId: string;
  tickId: string;
}

export interface OpenOrder {
  action: "open";
  market: string;
  side: PositionSide;
  margin_usd: number | string;
  leverage: number;
}

export interface CloseOrder {
  action: "close";
  market: string;
}

export type Order = OpenOrder | CloseOrder;

export interface Decision {
  orders: Order[];
  reasoning: string;
  trashtalk: string;
}
