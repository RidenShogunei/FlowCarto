import { shippingFee } from "./shipping.js";

export function cartHint(amount) {
  return shippingFee(amount) === 0 ? "已包邮" : "需付运费";
}
