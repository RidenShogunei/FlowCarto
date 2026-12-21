import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { checkSceneRelation } from "../src/sceneRelations.ts";

test("scene arrows and shared dependencies follow indexed Python calls and writes", () => {
  const files = {
    "work/store.py": "from sqlalchemy import Table, MetaData\nrows = Table('rows', MetaData())",
    "work/common.py": "def query(text):\n    return text.strip()",
    "work/receive.py": [
      "from sqlalchemy import select",
      "from .store import rows",
      "from .common import query",
      "def receive(conn):",
      "    query('consume')",
      "    return conn.execute(select(rows))",
    ].join("\n"),
    "work/relay.py": "from .receive import receive\ndef relay(conn):\n    return receive(conn)",
    "work/publish.py": [
      "from sqlalchemy import insert",
      "from .store import rows",
      "from .common import query",
      "from .relay import relay",
      "from .receive import receive",
      "def publish(conn):",
      "    query('publish')",
      "    conn.execute(insert(rows).values(value=1))",
      "    relay(conn)",
      "    return receive(conn)",
    ].join("\n"),
  };
  const analysis = JSON.parse(
    execFileSync("python", ["-B", "analyzer/analyze.py"], {
      input: JSON.stringify({ files }),
      encoding: "utf8",
    }),
  );
  const revision = {
    id: 4,
    files,
    analysis,
    indexes: { python: { revision: 4, structure: analysis.pythonStructure } },
  };
  const [publish, receive, relay, common] = ["publish", "receive", "relay", "common"].map(
    (name) => "work/" + name + ".py",
  );
  const ref = (file, line, endLine = line) => ({ file, line, endLine });
  const from = [ref(publish, 6, 10)],
    to = [ref(receive, 4, 6)];
  const hop = (file, line, toFile, toLine) => ({ source: ref(file, line), target: ref(toFile, toLine) });
  const direct = hop(publish, 10, receive, 4);
  const path = [hop(publish, 9, relay, 2), hop(relay, 3, receive, 4)];
  const callers = [hop(publish, 7, common, 1), hop(receive, 5, common, 1)];
  const check = (kind, hops, evidence = [...from, ...to]) =>
    checkSceneRelation(revision, { kind, hops, evidence }, from, to, (file) => file in files);

  assert.equal(check("call", [direct]).status, "verified");
  assert.equal(check("indirect", path).status, "verified");
  assert.equal(check("indirect", [path[0], direct]).status, "pending");
  assert.equal(check("call", [hop(publish, 7, receive, 4)]).status, "pending");
  assert.equal(check("event", [direct]).status, "pending");
  const handoff = check("data", [], [ref(publish, 8), ref(receive, 6)]);
  assert.equal(handoff.status, "verified");
  assert.equal(handoff.name, "rows");
  assert.equal(handoff.producer.line, 8);
  assert.equal(handoff.consumer.line, 6);
  const shared = check("shared", callers);
  assert.equal(shared.status, "verified");
  assert.equal(shared.name, "query");
});
