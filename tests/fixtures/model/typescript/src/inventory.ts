export type StockLevels = Record<string, number>;

export function stockLevels(): StockLevels {
  return {
    "A-1": 5,
    "B-2": 0,
    "C-3": 12,
  };
}
