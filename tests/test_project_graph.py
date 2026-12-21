import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "analyzer"))
from analyze import analyze

# Deliberately unrelated to the application used for desktop acceptance.
FILES = {
    "src/sample/api.py": """from fastapi import FastAPI as Service
from sample.entry import mounted
def server():
    app = Service()
    app.include_router(mounted(), prefix="/v2")
    return app
""",
    "src/sample/entry.py": """from fastapi import APIRouter
from .engine import pipeline as use
def mounted():
    entry = APIRouter(prefix="/mail")
    @entry.post("/deliver")
    async def handle(message: str, allowed: bool):
        if not allowed:
            return {}
        return await use.ainvoke({"text": message, "checked": False})
    return entry
""",
    "src/sample/engine.py": """from langgraph.graph import StateGraph as Workflow, START as FIRST, END as LAST
from .filters import classify, normalize
def make():
    g = Workflow(dict)
    g.add_node("alpha", classify)
    g.add_node("beta", normalize)
    g.add_edge(FIRST, "alpha")
    g.add_conditional_edges("alpha", lambda s: "go" if s["checked"] else "finish", {"go": "beta", "finish": LAST})
    g.add_edge("beta", LAST)
    return g.compile()
pipeline = make()
""",
    "src/sample/filters.py": """def classify(state):
    return {"checked": len(state["text"]) > 2}
def normalize(state):
    return {"text": state.get("text", "").strip()}
""",
}


def read(files):
    result = analyze(files)
    assert not result["issues"], result["issues"]
    return result["project"]


class ProjectGraphTests(unittest.TestCase):
    def test_command_description_and_class_construction_have_static_evidence(self):
        files = {
            "shop/__main__.py": """import argparse
from .pricing import Pricing as P, Ignored
def main(flag):
    parser = argparse.ArgumentParser(prog="app",
                                     description="Calculate an invoice")
    return P() if flag else None
def shadow(P):
    return P()
""",
            "shop/pricing.py": "class Pricing: pass\nclass Ignored: pass\n",
        }
        structure = analyze(files, architecture_only=True)["pythonStructure"]
        entry = next(f for f in structure["files"] if f["file"].endswith("__main__.py"))
        self.assertEqual(entry["commandDescription"], "Calculate an invoice")
        creations = [e for e in structure["links"] if e["kind"] == "construct"]
        self.assertEqual([(e["label"], e["source"]["line"], e["target"]["file"], e["target"]["line"])
                          for e in creations], [("Pricing", 6, "shop/pricing.py", 1)])

    def test_architecture_mode_returns_the_same_routes_and_source_links(self):
        files = {**FILES, "src/sample/draft.py": "def broken(\n"}
        complete = analyze(files)
        early = analyze(files, architecture_only=True)
        self.assertEqual(early["issues"], complete["issues"])
        self.assertEqual(early["project"]["routes"], complete["project"]["routes"])
        self.assertEqual(early["pythonStructure"], complete["pythonStructure"])
        self.assertEqual(early["project"]["edges"], [])

    def test_data_handoff_evidence_resolves_sqlalchemy_aliases_and_guarded_writes(self):
        files = {
            "sample/storage.py": """from sqlalchemy import Table, MetaData
metadata = MetaData()
events = Table("events", metadata)
audit = Table("audit", metadata)
""",
            "sample/ops.py": """from sqlalchemy import insert as add, select
from .storage import events as log, audit
def publish(conn, ready):
    if ready:
        conn.execute(add(log).values(value=1))
def receive(conn, key):
    stmt = select(log.c.value).join(audit, audit.c.id == log.c.id).where(log.c.id == key)
    return conn.execute(stmt)
def unrelated(cache):
    cache.execute('UPDATE events SET value=2')
""",
        }
        accesses = read(files)["data"]
        self.assertEqual([(row["operation"], row["table"]["name"]) for row in accesses],
                         [("insert", "events"), ("select", "audit"), ("select", "events")])
        self.assertEqual(accesses[0]["conditions"], ["ready"])
        self.assertEqual(accesses[0]["table"]["source"]["file"], "sample/storage.py")
        self.assertEqual(accesses[1]["source"]["line"], 8)
        self.assertEqual(accesses[1]["proofs"][0]["line"], 7)

    def test_structure_of_a_new_project_survives_an_unrelated_syntax_error(self):
        files = {
            "mail/main.py": "from .delivery import send\n\ndef launch():\n    return send('weekly')\n\nif __name__ == '__main__':\n    launch()\n",
            "mail/delivery.py": '"""Deliver the newsletter."""\n\n\ndef send(subject):\n    return subject.strip()\n',
            "draft.py": "def broken(\n",
        }
        analysis = analyze(files)
        self.assertEqual(analysis["issues"][0]["file"], "draft.py")
        self.assertEqual(analysis["project"]["routes"], [])
        structure = analysis["pythonStructure"]
        call = next(link for link in structure["links"] if link["kind"] == "call" and link["source"]["line"] == 4)
        self.assertEqual(call["details"], ["subject ← 'weekly'"])
        self.assertEqual(call["source"]["line"], 4)
        self.assertEqual(call["target"]["file"], "mail/delivery.py")
        startup = next(link for link in structure["links"] if link["kind"] == "call" and link["source"]["line"] == 7)
        self.assertEqual(startup["target"], {"file": "mail/main.py", "line": 3, "endLine": 3})
        self.assertEqual(structure["entries"][0]["source"]["line"], 6)
        self.assertEqual(structure["files"][0]["summary"], "Deliver the newsletter.")

    def test_routes_follow_an_unambiguous_constructor_member_and_keep_a_plain_return(self):
        files = {
            "app.py": """from fastapi import FastAPI
from service import Teacher
app = FastAPI()
teacher = Teacher()
@app.post("/notes")
def submit(payload):
    return teacher.memory.record(payload)
""",
            "service.py": """from memory import Records
class Teacher:
    def __init__(self):
        self.memory = Records()
""",
            "memory.py": """class Records:
    def record(self, payload):
        return {"saved": payload}
""",
        }
        graph = read(files)
        nodes = {node["id"]: node for node in graph["nodes"]}
        route = nodes[graph["routes"][0]]
        self.assertEqual(route["exits"][0]["value"], "teacher.memory.record(payload)")
        edge = next(edge for edge in graph["edges"] if edge["kind"] == "call")
        self.assertEqual(nodes[edge["to"]]["source"]["file"], "memory.py")
        self.assertEqual(edge["data"], ["payload ← payload"])
        files["service.py"] += "\n    def change(self, memory):\n        self.memory = memory\n"
        ambiguous = read(files)
        self.assertFalse(any(edge["kind"] == "call" for edge in ambiguous["edges"]))

    def test_factory_prefix_aliased_imports_state_and_source_endpoints(self):
        graph = read(FILES)
        nodes = {n["id"]: n for n in graph["nodes"]}
        self.assertEqual([nodes[k]["title"] for k in graph["routes"]], ["POST /v2/mail/deliver"])
        invoke, = (e for e in graph["edges"] if e["kind"] == "invoke")
        self.assertEqual(invoke["conditions"], ["allowed"])
        self.assertIn("'text' ← message", invoke["data"])
        branch, = (e for e in graph["edges"] if e["kind"] == "conditional" and nodes[e["to"]]["title"] == "beta")
        self.assertIn("state['checked']", branch["conditions"][0])
        self.assertTrue(any("checked" in entry for entry in branch["data"]))
        self.assertTrue(any("text" in entry for entry in branch["data"]))
        for edge in graph["edges"]:
            for evidence in [edge["source"], *edge["proofs"], nodes[edge["to"]]["source"]]:
                self.assertTrue(0 < evidence["line"] <= evidence["endLine"] <= len(FILES[evidence["file"]].splitlines()))

    def test_identity_survives_line_shift_router_extraction_and_predicate_edit(self):
        original = read(FILES)
        changed = dict(FILES)
        old = 'lambda s: "go" if s["checked"] else "finish"'
        changed["src/sample/engine.py"] = "\n" + FILES["src/sample/engine.py"].replace(
            "def make():", 'def direction(value):\n    if value["checked"]:\n        return "go"\n    return "finish"\ndef make():').replace(old, "direction")
        refactored = read(changed)
        def branches(g):
            return {e["id"]: e["conditions"] for e in g["edges"] if e["kind"] == "conditional"}
        self.assertEqual(branches(original), branches(refactored))
        changed["src/sample/engine.py"] = changed["src/sample/engine.py"].replace('if value["checked"]:', 'if value["checked"] and value["text"]:')
        revised = branches(read(changed))
        self.assertEqual(revised.keys(), branches(original).keys())
        self.assertTrue(all("text" in c[0] for c in revised.values()))

    def test_early_return_conditions_and_origin_of_a_same_named_argument_stay_readable(self):
        files = {"api.py": """from fastapi import FastAPI
app = FastAPI()
def save(payload):
    return payload
@app.post("/process")
def handle(body, enabled):
    if body.requires_id and not body.id:
        return {}
    if not enabled:
        return {}
    payload = body.dump()
    return save(payload)
"""}
        call, = (edge for edge in read(files)["edges"] if edge["kind"] == "call")
        self.assertEqual(call["data"], ["payload ← body.dump()"])
        self.assertEqual(len(call["reasons"]), 2)
        self.assertIn("body.id 为真值", call["reasons"][0])
        self.assertIn("enabled 为真", call["reasons"][1])

    def test_typed_route_alternatives_and_source_of_an_early_return(self):
        files = dict(FILES)
        engine = "src/sample/engine.py"
        files[engine] = files[engine].replace("def make():", "class MailState(dict):\n    checked: bool\n    queue: list[str]\ndef make():").replace(
            "Workflow(dict)", "Workflow(MailState)").replace('if s["checked"]', 'if s["checked"] or not s["queue"]')
        entry = "src/sample/entry.py"
        files[entry] = files[entry].replace("        if not allowed:", "        cached, exists = cache_lookup(message)\n        if exists:\n            return cached\n        if not allowed:")
        graph = read(files)
        route = next(n for n in graph["nodes"] if n["kind"] == "route")
        cached = next(e for e in route["exits"] if e["value"] == "cached")
        self.assertEqual(cached["reasons"], ["exists 为真"])
        self.assertEqual(cached["producer"]["expression"], "cache_lookup(message)")
        self.assertLess(cached["producer"]["source"]["line"], cached["source"]["line"])
        branch = next(e for e in graph["edges"] if e["kind"] == "conditional" and e["to"].endswith(":beta"))
        self.assertEqual([a["text"] for a in branch["alternatives"]], ["checked 为真","queue 为空"])

    def test_early_return_links_a_confirmed_lookup_to_the_matching_boolean_result(self):
        text = """from fastapi import FastAPI
api = FastAPI()
def cache(token):
    match = db.execute(select(rows.c.name).where(rows.c.token == token)).mappings().first()
    if match:
        return match, False
    return {}, True
@api.get("/fetch")
def fetch(token):
    item, fresh = cache(token)
    if not fresh:
        return item
    return compute(item)
"""
        def returned(source):
            graph = read({"main.py": source})
            return next(n for n in graph["nodes"] if n["kind"] == "route")["exits"][0]["producer"]
        found = returned(text)["lookup"]
        self.assertEqual(found["fields"], ["token"])
        self.assertLess(found["query"]["line"], found["result"]["line"])
        self.assertNotIn("lookup", returned(text.replace("return {}, True", "return {}, flag")))
        self.assertNotIn("lookup", returned(text.replace("if match:", "if not match:")))

    def test_workflow_connection_keeps_identity_when_a_guard_is_added(self):
        before = read(FILES)
        updated = dict(FILES)
        path = "src/sample/engine.py"
        updated[path] = updated[path].replace('g.add_edge("beta", LAST)',
            'g.add_conditional_edges("beta", lambda s: "end" if s["checked"] else "again", {"end": LAST, "again": "alpha"})')
        after = read(updated)
        def exit_from_beta(graph):
            return next(e for e in graph["edges"] if e["from"].endswith(":beta") and e["to"].endswith(":__end__"))
        old, new = exit_from_beta(before), exit_from_beta(after)
        self.assertEqual(old["id"], new["id"])
        self.assertEqual((old["kind"], new["kind"]), ("transition", "conditional"))
        self.assertIn("checked", new["reasons"][0])

    def test_guards_inside_conditional_and_short_circuit_expressions(self):
        files = dict(FILES)
        path = "src/sample/entry.py"
        files[path] = files[path].replace("return await use.ainvoke", "return allowed and await use.ainvoke")
        files[path] = files[path].replace('{"text": message, "checked": False})', '{"text": message, "checked": False}) if message else {}')
        invoke, = (e for e in read(files)["edges"] if e["kind"] == "invoke")
        self.assertIn("message", invoke["conditions"])
        self.assertIn("allowed", invoke["conditions"])

    def test_unresolved_and_uninvoked_workflows_are_not_attached_to_an_entry(self):
        files = dict(FILES)
        files["src/sample/entry.py"] = files["src/sample/entry.py"].replace("use.ainvoke", "plugin_at_runtime().ainvoke")
        g = read(files)
        self.assertFalse(any(e["kind"] == "invoke" for e in g["edges"]))
        self.assertTrue(any(e["kind"] == "unknown" for e in g["edges"]))
        files = dict(FILES)
        files["src/sample/engine.py"] = files["src/sample/engine.py"].replace('lambda s: "go" if s["checked"] else "finish", {"go": "beta", "finish": LAST}', 'choose_at_runtime')
        self.assertTrue(any(e["kind"] == "unknown" for e in read(files)["edges"]))

    def test_dynamic_boolean_mapping_and_parallel_join(self):
        files = dict(FILES)
        files["src/sample/engine.py"] = files["src/sample/engine.py"].replace(
            'lambda s: "go" if s["checked"] else "finish", {"go": "beta", "finish": LAST}',
            'lambda x: x.get("checked"), {True: "beta", False: LAST}').replace('g.add_edge("beta", LAST)', 'g.add_edge(["alpha", "beta"], LAST)')
        edges = read(files)["edges"]
        self.assertTrue(any("state.get('checked') == True" in str(e["conditions"]) for e in edges if e["kind"] == "conditional"))
        self.assertEqual(sum("全部完成" in "".join(e["conditions"]) for e in edges), 2)
