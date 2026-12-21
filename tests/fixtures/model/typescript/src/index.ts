import { stockLevels } from "./inventory";

export interface Order {
  sku: string;
  qty: number;
}

export function dispatch(order: Order): string {
  const levels = stockLevels();
  if ((levels[order.sku] ?? 0) < order.qty) return "backorder";
  return "shipped";
}
