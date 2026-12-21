import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const fillers = [
  ["src", 100],
  ["lib", 40],
  ["packages/catalog/src", 40],
  ["packages/inventory/src", 40],
  ["packages/shared/src", 40],
];
const deepFolder = "zeta-settlement/src/reconcile/ledger/audit";
const deepFile = deepFolder + "/close-ledger.ts";
const callerFile = "packages/cli/src/commands/report.ts";
const contractMarker = "wide-contract-30d";
const deepMarker = "wide-deep-audit";

const pad = (index) => String(index).padStart(3, "0");
const manifest = (name, main) => JSON.stringify({ name: "@wide/" + name, version: "1.0.0", main }, null, 2) + "\n";

function leaf(folder, index) {
  const typed = index % 2 ? "" : ": number";
  const body = index
    ? `import { step as previous } from "./step-${pad(index - 1)}";\n\nexport function step(value${typed}) {\n  return previous(value) + 1;\n}\n`
    : `export function step(value${typed}) {\n  return value + 1;\n}\n`;
  return [folder + "/step-" + pad(index) + (index % 2 ? ".js" : ".ts"), body];
}

function locate(text, needle, declaration = false) {
  const lines = text.split("\n");
  const line = lines.findIndex((item) => item.includes(needle)) + 1;
  return { line, endLine: declaration ? lines.indexOf("}", line) + 1 : line };
}

export async function createWideProject(root) {
  const files = new Map();
  const add = (file, text) => files.set(file, text);

  for (const [folder, count] of fillers) {
    for (let index = 0; index < count; index++) add(...leaf(folder, index));
  }
  for (const name of ["catalog", "inventory", "shared"]) {
    add(`packages/${name}/package.json`, manifest(name, "./src/index.ts"));
    add(`packages/${name}/src/index.ts`, 'export { step } from "./step-000";\n');
  }

  add("package.json", JSON.stringify({ name: "wide-project", version: "1.0.0", private: true, workspaces: ["packages/*"] }, null, 2) + "\n");
  add("docs/product-contract.md", [
    "# 结算产品契约", "",
    "- 会员订单在结算时享受 10 元优惠。",
    "- 每笔结算必须附带 closeLedger 的审计结论。",
    "- 退款窗口为 30 天。", "",
    "契约标记：" + contractMarker, "",
  ].join("\n"));

  add("packages/checkout/package.json", manifest("checkout", "./src/index.ts"));
  add("packages/checkout/src/cart.ts", `export interface CartLine {\n  sku: string;\n  qty: number;\n  unitPrice: number;\n}\n\nexport function lineTotal(line: CartLine) {\n  return line.qty * line.unitPrice;\n}\n`);
  add("packages/checkout/src/pricing.ts", `import { lineTotal, type CartLine } from "./cart";\n\nexport function cartSubtotal(lines: CartLine[]) {\n  return lines.reduce((sum, line) => sum + lineTotal(line), 0);\n}\n\nexport function applyDiscount(subtotal: number, isMember: boolean) {\n  if (!isMember) return subtotal;\n  return Math.max(subtotal - 10, 0);\n}\n`);
  add("packages/checkout/src/checkout.ts", `import { applyDiscount, cartSubtotal } from "./pricing";\nimport type { CartLine } from "./cart";\n\nexport function checkout(lines: CartLine[], isMember: boolean) {\n  const subtotal = cartSubtotal(lines);\n  if (subtotal <= 0) return { total: 0, settled: false };\n  return { total: applyDiscount(subtotal, isMember), settled: true };\n}\n`);
  add("packages/checkout/src/index.ts", 'export { checkout } from "./checkout";\nexport { applyDiscount, cartSubtotal } from "./pricing";\nexport type { CartLine } from "./cart";\n');
  add("packages/checkout/src/__fixtures__/member-cart.ts", `import type { CartLine } from "../cart";\n\nexport const memberCart: CartLine[] = [\n  { sku: "wide-001", qty: 1, unitPrice: 60 },\n  { sku: "wide-002", qty: 1, unitPrice: 60 },\n];\n`);
  add("packages/checkout/src/checkout.test.ts", `import assert from "node:assert/strict";\nimport { checkout } from "./checkout";\nimport { memberCart } from "./__fixtures__/member-cart";\n\nassert.equal(checkout(memberCart, true).total, 110);\nassert.equal(checkout(memberCart, false).total, 120);\n`);
  add("packages/checkout/examples/checkout-demo.ts", `import { checkout } from "../src/checkout";\nimport { cartSubtotal } from "../src/pricing";\n\nconst demoCart = [{ sku: "demo-001", qty: 2, unitPrice: 30 }];\n\nexport function runCheckoutDemo() {\n  const subtotal = cartSubtotal(demoCart);\n  return { subtotal, total: checkout(demoCart, false).total };\n}\n`);

  add("packages/cli/package.json", JSON.stringify({
    name: "@wide/cli", version: "1.0.0", main: "./src/index.ts",
    bin: { "wide-checkout": "./src/bin/checkout.mjs", "wide-pricing": "./src/bin/pricing.mjs", "wide-report": "./src/bin/report.mjs" },
  }, null, 2) + "\n");
  add("packages/cli/src/index.ts", 'export { runCheckout } from "./commands/checkout";\nexport { runPricing } from "./commands/pricing";\nexport { runReport } from "./commands/report";\n');
  add("packages/cli/src/commands/checkout.ts", `import { checkout } from "../../../checkout/src/checkout";\nimport type { CartLine } from "../../../checkout/src/cart";\n\nexport function runCheckout(name: string, args: string[]) {\n  const lines: CartLine[] = args.map((sku, index) => ({ sku, qty: 1, unitPrice: 10 + index }));\n  const result = checkout(lines, name === "member");\n  return name + ":" + result.total + ":" + result.settled;\n}\n`);
  add("packages/cli/src/commands/pricing.ts", `import { applyDiscount, cartSubtotal } from "../../../checkout/src/pricing";\nimport type { CartLine } from "../../../checkout/src/cart";\n\nexport function runPricing(name: string, args: string[]) {\n  const lines: CartLine[] = args.map((sku, index) => ({ sku, qty: 2, unitPrice: 5 + index }));\n  const subtotal = cartSubtotal(lines);\n  return name + ":" + subtotal + ":" + applyDiscount(subtotal, name === "member");\n}\n`);
  add(callerFile, `import { closeLedger } from "../../../../${deepFolder}/close-ledger";\n\nexport function runReport(name: string, args: string[]) {\n  const entries = args.map((label, index) => ({ label, amount: index + 1 }));\n  return name + ":" + closeLedger(entries);\n}\n`);
  for (const [bin, command] of [["checkout", "runCheckout"], ["pricing", "runPricing"], ["report", "runReport"]]) {
    add(`packages/cli/src/bin/${bin}.mjs`, `#!/usr/bin/env node\nimport { ${command} } from "../commands/${bin}";\n\nconst [name = "${bin}", ...args] = process.argv.slice(2);\nprocess.stdout.write(${command}(name, args) + "\\n");\n`);
  }

  add("zeta-settlement/package.json", manifest("zeta-settlement", "./src/index.ts"));
  add("zeta-settlement/src/index.ts", `export { closeLedger } from "./reconcile/ledger/audit/close-ledger";\nexport type { LedgerEntry } from "./reconcile/ledger/audit/trial-balance";\n`);
  add(deepFolder + "/trial-balance.ts", `export interface LedgerEntry {\n  label: string;\n  amount: number;\n}\n\nexport function summarizeEntries(entries: LedgerEntry[]) {\n  return entries.reduce((total, entry) => total + entry.amount, 0);\n}\n`);
  add(deepFile, `import { summarizeEntries, type LedgerEntry } from "./trial-balance";\n\nexport function closeLedger(entries: LedgerEntry[]) {\n  const balance = summarizeEntries(entries);\n  const marker = "${deepMarker}";\n  if (balance === 0) return marker + ":balanced";\n  return marker + (balance > 0 ? ":surplus:" : ":deficit:") + Math.abs(balance);\n}\n`);

  for (const [file, text] of files) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), text);
  }

  return {
    fileCount: files.size,
    contractMarker,
    anchors: {
      rootManifest: "package.json",
      contract: "docs/product-contract.md",
      cliManifest: "packages/cli/package.json",
      cliEntryPoints: [
        "packages/cli/src/bin/checkout.mjs",
        "packages/cli/src/bin/pricing.mjs",
        "packages/cli/src/bin/report.mjs",
        "packages/cli/src/index.ts",
      ],
      checkoutEntry: "packages/checkout/src/checkout.ts",
      checkoutTest: "packages/checkout/src/checkout.test.ts",
      checkoutFixture: "packages/checkout/src/__fixtures__/member-cart.ts",
      checkoutDemo: "packages/checkout/examples/checkout-demo.ts",
      deepFolder,
      deepFeature: deepFile,
      deepCaller: callerFile,
    },
    deepEvidence: {
      file: deepFile,
      folder: deepFolder,
      symbol: "closeLedger",
      marker: deepMarker,
      declaration: locate(files.get(deepFile), "export function closeLedger", true),
      call: { file: callerFile, symbol: "runReport", ...locate(files.get(callerFile), "closeLedger(entries)") },
    },
  };
}
