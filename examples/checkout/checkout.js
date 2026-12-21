import { shippingFee } from "./shipping.js";

export function checkout(amount) {
  const fee = shippingFee(amount);
  return { fee, total: amount + fee };
}
