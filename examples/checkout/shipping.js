export function shippingFee(amount) {
  return amount >= 99 ? 0 : 8;
}
