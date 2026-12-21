import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "analyzer"))
from analyze import analyze


class CheckoutSourceTests(unittest.TestCase):
    def test_rule_masks_retain_the_rest_of_the_function_and_ignore_comments(self):
        def facts(text):
            result = analyze({"query.py": text}, architecture_only=True)
            return result["pythonStructure"]["files"][0]["procedures"][0]["facts"]

        base = "def pick(days=None):\n    return days if days is not None else 30\n"
        old = facts(base)
        self.assertEqual(old["rule"]["kind"], "coalesce")
        self.assertEqual(old["rule"]["parameter"], "days")
        self.assertEqual(old["hash"], facts(base.rstrip()+"  # only a comment")["hash"])
        self.assertEqual(old["mask"], facts(base.replace("30", "7"))["mask"])
        self.assertNotEqual(old["mask"], facts(base.replace("30", "7")+"    audit()\n")["mask"])
        self.assertEqual(facts("def f(value=20): return value")["rule"]["kind"], "default")
        self.assertEqual(facts("def f(): return False")["rule"]["value"], "False")

    def test_guard_operator_changes_preserve_the_return_branch(self):
        def facts(condition):
            text = f"def validate(count):\n    if count {condition}:\n        raise ValueError()\n    return count"
            return analyze({"policy.py": text}, architecture_only=True)["pythonStructure"]["files"][0]["procedures"][0]["facts"]

        old, new = facts("< 4"), facts("<= 4")
        self.assertNotEqual(old["hash"], new["hash"])
        self.assertEqual(old["mask"], new["mask"])
        self.assertEqual(new["rule"]["operator"], "<=")
        self.assertEqual(new["rule"]["effect"], "抛出异常")

    def test_branch_return_masks_keep_the_other_outcome_and_condition(self):
        def exits(a, b, limit=18):
            text = f"def eligible(age):\n    if age < {limit}: return {a}\n    return {b}"
            result = analyze({"policy.py": text}, architecture_only=True)
            return result["pythonStructure"]["files"][0]["procedures"][0]["facts"]["exits"]

        initial = exits(False, True)
        self.assertEqual(initial[0]["mask"], exits(True, True)[0]["mask"])
        self.assertNotEqual(initial[0]["mask"], exits(False, False)[0]["mask"])
        self.assertNotEqual(initial[1]["mask"], exits(False, True, 21)[1]["mask"])
        self.assertFalse(initial[0]["rule"]["when"]["negated"])
        self.assertTrue(initial[1]["rule"]["when"]["negated"])

    def test_http_handler_branches_and_response_signals(self):
        files = {"api.py": """
from http.server import BaseHTTPRequestHandler

class Handler(BaseHTTPRequestHandler):
    def _reply(self):
        self.send_header("Content-Type", "application/json")
    def do_POST(self):
        path = self.path
        if path == "/upload":
            return self._reply()
        if path not in {"/save", "/save-v2"}:
            return
        self._reply()

class Other:
    def do_POST(self):
        if self.path == "/not-a-handler":
            return
"""}
        structure = analyze(files, architecture_only=True)["pythonStructure"]
        file, = structure["files"]
        self.assertEqual({r["title"] for r in file["requests"]}, {"POST /upload", "POST /save", "POST /save-v2"})
        self.assertEqual([(r["line"], r["endLine"]) for r in file["requests"]], [(10, 10), (13, 13), (13, 13)])
        self.assertEqual(next(fn for fn in file["procedures"] if fn["name"] == "_reply")["output"], "JSON 响应")

    def test_imported_fallback_is_a_conditional_call_in_both_graphs(self):
        files = {
            "app/renderer.py": "def render(value):\n    return str(value)",
            "app/main.py": (
                "from .renderer import render as default_format\n"
                "def display(value, formatter=None):\n"
                "    if value:\n"
                "        return (formatter or default_format)(value)"
            ),
        }
        for architecture_only in (False, True):
            result = analyze(files, architecture_only=architecture_only)
            call, = [link for link in result["pythonStructure"]["links"] if link["kind"] == "call"]
            self.assertEqual(call["conditions"], ["value", "not formatter"])
            self.assertEqual(call["proofs"], [{"label": "备用调用条件", "ref": call["source"]}])
            self.assertEqual(call["source"]["line"], 4)
            self.assertEqual(call["target"], {"file": "app/renderer.py", "line": 1, "endLine": 1})
            if not architecture_only:
                edge, = [item for item in result["project"]["edges"] if item["kind"] == "call"]
                self.assertEqual(edge["label"], "备用调用")
                self.assertEqual(edge["conditions"], call["conditions"])

    def test_skip_complex_choices_and_shadowed_defaults(self):
        for body in (
            "return (custom and render)(x)",
            "return (custom or other or render)(x)",
            "return (custom.attr or render)(x)",
            "return (custom or render.attr)(x)",
            "return (custom or unknown)(x)",
            "render = other\n    return (custom or render)(x)",
            "for render in x:\n        return (custom or render)(x)",
            "return [(custom or render)(x) for render in x]",
            "def nested(render):\n        return (custom or render)(x)",
        ):
            with self.subTest(body=body):
                result = analyze({
                    "renderer.py": "def render(x): return x",
                    "main.py": "from renderer import render\ndef run(x, custom, other):\n    " + body,
                })
                self.assertEqual(result["issues"], [])
                self.assertFalse(any(link["kind"] == "call" for link in result["pythonStructure"]["links"]))

    def test_mounted_checkout_routes_share_a_source_backed_call(self):
        fixture = ROOT / "tests" / "fixtures" / "checkout"
        files = {path.relative_to(fixture).as_posix(): path.read_text(encoding="utf-8")
                 for path in fixture.rglob("*.py")}
        result = analyze(files)
        self.assertEqual(result["issues"], [])
        graph = result["project"]
        nodes = {node["id"]: node for node in graph["nodes"]}
        self.assertEqual({nodes[route]["title"] for route in graph["routes"]},
                         {"POST /checkout/coupon", "POST /counter/coupon"})
        price_calls = [edge for edge in graph["edges"]
                       if edge["kind"] == "call" and nodes[edge["to"]]["title"] == "calculate_discount"]
        self.assertEqual({edge["source"]["file"] for edge in price_calls},
                         {"app/checkout.py", "app/counter.py"})
        self.assertTrue(all("calculate_discount" in files[edge["source"]["file"]].splitlines()[edge["source"]["line"] - 1]
                            for edge in price_calls))
        self.assertEqual({nodes[edge["to"]]["source"]["file"] for edge in price_calls}, {"app/pricing.py"})


if __name__ == "__main__":
    unittest.main()
