import { cartHint } from "./cart.js";
import { checkout } from "./checkout.js";

for (const amount of [98, 99, 109, 128, 129]) {
  const { fee, total } = checkout(amount);
  console.log(`商品 ${amount} 元 · ${cartHint(amount)} · 运费 ${fee} 元 · 应付 ${total} 元`);
}
