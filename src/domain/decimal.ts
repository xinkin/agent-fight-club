import Decimal from "decimal.js";

Decimal.set({ precision: 40, rounding: Decimal.ROUND_HALF_UP });

export const D = (value: Decimal.Value): Decimal => new Decimal(value);

export const canonical = (value: Decimal.Value): string => {
  const normalized = D(value).toFixed(12).replace(/(?:\.0+|(?:(\.\d*?)0+))$/, "$1");
  return normalized === "-0" ? "0" : normalized;
};

