import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { Session } from "../src/session.ts";
import { scriptStructure } from "../src/scriptStructure.ts";
import { architecturePaths } from "../src/architecturePaths.ts";
import { responsibilityMap } from "../src/responsibilityMap.ts";
import { emptyStructure } from "../src/liveArchitecture.ts";

function save(s, source, py = false) {
  const r = s.capture(source);
  if (py) {
    const { issues, pythonStructure } = JSON.parse(
      execFileSync("python", ["-B", "analyzer/analyze.py"], {
        input: JSON.stringify({ files: source, architectureOnly: true }),
      }),
    );
    assert.deepEqual(issues, []);
    s.finishIndex(r, "python", { structure: pythonStructure, issues });
    s.finishIndex(r, "script", { structure: emptyStructure, issues: [] });
  } else {
    const { issues, ...structure } = scriptStructure(source, {});
    assert.deepEqual(issues, []);
    s.finishIndex(r, "script", { issues, structure });
    s.finishIndex(r, "python", { structure: emptyStructure, issues: [] });
  }
  s.skip(r);
  return s.architecture();
}
function orders(amount = 30) {
  return {
    "storage.py":
      "from sqlalchemy import Table, MetaData\nfrom queue import Queue\norders = Table('orders', MetaData())\nsettlements = Queue()",
    "pricing.py": "def discount():\n    return " + amount,
    "order.py": `from storage import orders as ledger
from sqlalchemy import insert
from pricing import discount
def record(conn, ready):
    due = discount()
    if ready:
        conn.execute(insert(ledger).values(amount=due, status=1))`,
    "relay.py": `from storage import orders, settlements
from sqlalchemy import select
def dispatch(conn):
    lookup = select(orders.c.amount)
    row = conn.execute(lookup).first()
    settlements.put({"debit": row.amount})`,
    "payment.py": "from storage import settlements as inbox\ndef charge():\n    return inbox.get()",
    "audit.py":
      "from storage import orders\nfrom sqlalchemy import select\ndef audit(conn):\n    return conn.execute(select(orders.c.status))",
  };
}

test("value flows from an imported price function through a SQLAlchemy projection into a queue, never through an unrelated field", () => {
  const s = new Session();
  save(s, orders(), true);
  const data = save(s, orders(7), true);
  const { handoffs } = data.lineage;
  assert.equal(handoffs.length, 3);
  const read = (name) => handoffs.find((h) => h.reader.ownerName === name);
  const dispatch = read("dispatch"),
    charge = read("charge");
  assert.deepEqual(dispatch.fields, ["amount"]);
  assert.equal(dispatch.writer.ownerName, "record");
  assert.deepEqual(dispatch.writer.conditions, ["ready"]);
  assert.equal(dispatch.writer.definition.file, "storage.py");
  assert.match(dispatch.reasons.join(" "), /discount.*amount/);
  assert.deepEqual(charge.fields, ["debit"]);
  assert.deepEqual(
    charge.writer.inputs.map((i) => i.label),
    ["first", "execute"],
  );
  assert.deepEqual(charge.upstream, [dispatch.id]);
  assert.match(charge.reasons.join(" "), /orders\.amount.*settlements\.debit/);
  assert.equal(charge.origins[0].revision, 1);
  assert.equal(read("audit").reasons.length, 0);
  assert.equal(
    data.links.some((l) => l.source.file === "order.py" && l.target?.file === "payment.py"),
    false,
  );
  assert.match(data.history.points[1].delta.labels.join(" "), /数据影响/);
  const undo = save(s, orders(), true);
  assert.ok(undo.lineage.handoffs.every((h) => !h.change && !h.reasons.length));
  assert.equal(undo.lineage.removed.length, 0);
  assert.ok(s.compareArchitecture(2, 0, 1));
  assert.equal(
    s.architecture().lineage.handoffs.find((h) => h.reader.ownerName === "charge").origins[0].revision,
    1,
  );
});

test("reading unrelated data in a writer is insufficient for chaining, and removed reads keep their original references", () => {
  const s = new Session();
  const start = orders();
  start["relay.py"] = start["relay.py"].replace("row.amount", "12");
  save(s, start, true);
  const changed = save(s, { ...start, "pricing.py": "def discount(): return 8" }, true);
  const last = changed.lineage.handoffs.find((h) => h.reader.ownerName === "charge");
  assert.deepEqual(last.upstream, []);
  assert.deepEqual(last.reasons, []);
  const cut = { ...start };
  delete cut["payment.py"];
  const removed = save(s, cut, true);
  assert.equal(removed.lineage.removed.length, 1);
  assert.equal(removed.lineage.removed[0].reader.source.revision, 0);
  assert.ok(removed.lineage.pending.some((p) => p.port.name === "settlements"));
});

function events(n = 30) {
  return {
    "shared.ts":
      'import {EventEmitter} from "node:events";\nexport const bus=new EventEmitter();\nexport const cache=new Map();',
    "other.ts": 'import {EventEmitter} from "node:events";\nexport const bus=new EventEmitter();',
    "orders.ts":
      'import {cache} from "./shared";\nexport function save(){cache.set("total", {price:' + n + ",status:1});}",
    "send.ts":
      'import {bus as out,cache} from "./shared";\nexport function send(ready:boolean){\n const price=cache.get("total")?.price;\n if(ready)out.emit("orders.paid",{price});\n}',
    "pay.ts":
      'import {bus} from "./shared";\nexport function charge({price}){return price;}\nbus.on("orders.paid",charge);',
    "audit.ts":
      'import {cache,bus} from "./shared";\nexport function read(){return cache.get("total")?.status;}\nbus.on("refund", e=>log(e));',
    "unrelated.ts": 'import {bus} from "./other";\nbus.on("orders.paid", e=>log(e));',
    "opaque.ts": 'import {bus} from "./shared";\nexport function publish(key){bus.emit(key,{price:120});}',
  };
}
test("shared Map keys and event topics require an identical resource, with an explicit link to the callback", () => {
  const s = new Session();
  save(s, events());
  const data = save(s, events(7));
  const { handoffs, pending } = data.lineage;
  assert.equal(handoffs.length, 3);
  const charge = handoffs.find((h) => h.reader.ownerName === "charge");
  const relay = handoffs.find((h) => h.reader.ownerName === "send");
  assert.deepEqual(charge.upstream, [relay.id]);
  assert.equal(charge.reader.owner.file, "pay.ts");
  assert.equal(charge.reader.owner.line, 2);
  assert.equal(charge.reader.source.line, 3);
  assert.deepEqual(charge.writer.conditions, ["ready"]);
  assert.deepEqual(charge.fields, ["price"]);
  assert.equal(relay.change, "edited");
  assert.equal(relay.previous.writer.source.revision, 0);
  assert.ok(relay.reasons.length && charge.reasons.length);
  assert.equal(handoffs.find((h) => h.reader.ownerName === "read").reasons.length, 0);
  assert.ok(pending.some((p) => p.port.source.file === "opaque.ts" && /运行时/.test(p.reason)));
  assert.ok(pending.some((p) => p.port.source.file === "unrelated.ts"));
  assert.ok(pending.some((p) => p.port.source.file === "audit.ts" && p.port.channel === "refund"));
  assert.ok(
    !architecturePaths(data, responsibilityMap(data)).routes.some((r) =>
      r.links.some((l) => l.source.file === "send.ts" && l.target?.file === "pay.ts"),
    ),
  );
});
test("comments and line shifts are neutral and a partial parse cannot manufacture a missing consumer", () => {
  const s = new Session();
  save(s, events());
  const source = events();
  source["orders.ts"] = "// comment\n" + source["orders.ts"];
  const neutral = save(s, source);
  assert.ok(neutral.lineage.handoffs.every((h) => !h.change && !h.reasons.length));
  const broken = s.capture({ ...source, "pay.ts": "(" });
  s.finishIndex(broken, "script", {
    issues: [{ file: "pay.ts", line: 1, message: "bad" }],
    structure: emptyStructure,
  });
  assert.ok(s.architecture().round.pending);
  assert.equal(s.architecture().lineage, undefined);
});

test("a combined projection forwards only the field actually sent to each queue", () => {
  const project = (n) => {
    const f = orders(n);
    f["storage.py"] += "\nauditQueue = Queue()";
    f["relay.py"] =
      f["relay.py"]
        .replace("orders.c.amount)", "orders.c.amount, orders.c.status)")
        .replace("orders, settlements", "orders, settlements, auditQueue") +
      '\n    auditQueue.put({"message": row.status})';
    f["audit.py"] += "\nfrom storage import auditQueue\ndef report(): return auditQueue.get()";
    return f;
  };
  const s = new Session();
  save(s, project(30), true);
  const flows = save(s, project(20), true).lineage.handoffs;
  const read = (name) => flows.find((h) => h.reader.ownerName === name);
  assert.deepEqual(read("dispatch").fields, ["amount", "status"]);
  assert.equal(read("report").reasons.length, 0);
  assert.deepEqual(read("report").transfers[0].read, ["status"]);
  assert.match(read("charge").reasons[0], /orders\.amount.*settlements\.debit/);
});

test("an event callback writing a second topic must use the actual incoming parameter", () => {
  function pipeline(body, n = 7) {
    return {
      "bus.ts": 'import {EventEmitter} from "node:events";export const bus=new EventEmitter()',
      "create.ts": 'import {bus} from "./bus";\nexport function send(){bus.emit("incoming",{total:' + n + "})}",
      "relay.ts": 'import {bus} from "./bus";\nfunction relay({total}){' + body + '}\nbus.on("incoming",relay)',
      "charge.ts": 'import {bus} from "./bus";\nfunction charge({debit}){return debit;}\nbus.on("pay",charge)',
    };
  }
  for (const [body, expected] of [
    ['bus.emit("pay",{debit:total});', true],
    ['bus.emit("pay",{debit:5});', false],
    ['total=15;bus.emit("pay",{debit:total});', false],
  ]) {
    const s = new Session();
    save(s, pipeline(body, 30));
    const end = save(s, pipeline(body)).lineage.handoffs.find((h) => h.reader.ownerName === "charge");
    assert.equal(!!end.upstream.length, expected);
    assert.equal(!!end.reasons.length, expected);
    if (expected) assert.deepEqual(end.transfers[0].read, ["total"]);
  }
});

test("data consumers expose their actual HTTP callers without creating producer to reader call edges", () => {
  const source = (n) => ({
    ...orders(n),
    "api.py": `from http.server import BaseHTTPRequestHandler
from payment import charge
from audit import audit
class Api(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/pay":
            return charge()
        if self.path == "/status":
            return audit(self.db)
`,
  });
  const s = new Session();
  save(s, source(30), true);
  const d = save(s, source(7), true);
  const info = d.lineage.handoffs.find((h) => h.reader.ownerName === "charge");
  assert.deepEqual(
    info.consumers.map((c) => c.title),
    ["GET /pay"],
  );
  assert.equal(info.consumers[0].links.length, 1);
  assert.equal(info.consumers[0].links[0].source.file, "api.py");
  assert.ok(!graphMislinks(d));
  function graphMislinks(view) {
    return architecturePaths(view, responsibilityMap(view)).routes.some((r) =>
      r.links.some((l) => l.target?.file === "order.py"),
    );
  }
});

test("object aliases preserve field changes and separate inline callbacks on the same line", () => {
  const project = (amount) => ({
    "bus.ts": 'import {EventEmitter} from "node:events";export const bus=new EventEmitter()',
    "send.ts":
      'import {bus} from "./bus";\nexport function send(){const payload={revision:' +
      amount +
      ',note:1}; bus.emit("order",payload); bus.emit("other",{revision:1})}',
    "relay.ts":
      'import {bus} from "./bus";\nbus.on("order", x=>bus.emit("pay",{debit:x.revision})); bus.on("other", x=>bus.emit("audit",{id:x.revision}))',
    "read.ts": 'import {bus} from "./bus";\nbus.on("pay", ({debit})=>debit); bus.on("audit", ({id})=>id);',
  });
  const s = new Session();
  save(s, project(20));
  const flows = save(s, project(7)).lineage.handoffs;
  const item = (key) => flows.find((h) => h.writer.channel === key);
  assert.match(item("order").reasons.join(" "), /revision/);
  assert.deepEqual(item("pay").upstream, [item("order").id]);
  assert.deepEqual(item("audit").upstream, [item("other").id]);
  assert.ok(item("pay").reasons.length);
  assert.equal(item("audit").reasons.length, 0);
});

test("queue payloads defined in a separate Python module retain their own field evidence", () => {
  const project = (n) => ({
    "objects.py": 'from queue import Queue\nout = Queue()\nbody = {"amount": ' + n + ', "status": 1}',
    "order.py": "from objects import out, body\ndef save(): out.put(body)",
    "billing.py": "from objects import out\ndef charge(): return out.get()",
  });
  const s = new Session();
  save(s, project(20), true);
  const h = save(s, project(8), true).lineage.handoffs[0];
  assert.deepEqual(h.fields, ["amount", "status"]);
  assert.match(h.reasons.join(" "), /amount/);
  assert.equal(h.writer.proofs.find((p) => p.label === "写入内容").ref.file, "objects.py");
});
