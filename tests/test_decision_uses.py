"""No project imports. Fixtures exercise both the optional engine and its fallback."""
import io
import sys
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "analyzer"))
import decision_uses as flow
from snapshot_evidence import Source, analyze


def probe(body):
    text = "def run(gate, value, on):\n" + "\n".join("    " + line for line in body.splitlines())
    src = Source("sample.py", text)
    call = next(node for node in src.calls.values() if getattr(node.func, "id", "") == "gate")
    row = {"kind": "call", "site": src.ref(call), "targets": [{"file": "gate.py", "line": 1}]}
    status = flow.enrich({src.path: src}, [row])
    return status, row


class Fallback(unittest.TestCase):
    def test_missing_and_faulty_engine_preserve_original_evidence(self):
        for error, status in [(ImportError(), "missing"), (RuntimeError(), "partial")]:
            with patch.object(flow, "load_engine", side_effect=error):
                actual, row = probe("v = gate()\nif v: return 1")
                self.assertEqual(status, actual)
                self.assertNotIn("role", row)
                self.assertTrue(row["targets"])

    def test_single_file_error_does_not_drop_calls(self):
        with patch.object(flow, "load_engine", return_value=lambda: None):
            status, row = probe("v = gate()\nif v: return 1")
        self.assertEqual(status, "partial")
        self.assertNotIn("decisionUses", row)


try:
    enabled = bool(flow.load_engine())
except ImportError:
    enabled = False


@unittest.skipUnless(enabled, "requires optional Beniget + gast")
class ResultFlow(unittest.TestCase):
    def test_alias_attribute_and_conditional_assignment(self):
        for body, expected in [
            ("v = gate()\nif v.allowed: return 1", [3]),
            ("v: bool = gate()\nother = v\nreturn 1 if other else 0", [4]),
            ("v = gate()\nif on: v = None\nif v: return 1", [4]),
            ("v = gate()\nif v.code == 1: return 1\nif v.code == 2: return 2", [3, 4]),
            ("v = gate()\nwhile v: break", [3]),
            ("v = gate()\nassert v['ok']", [3]),
        ]:
            with self.subTest(body=body):
                status, row = probe(body)
                self.assertEqual(status, "ready")
                self.assertEqual(row["role"], "condition")
                self.assertEqual([r["line"] for r in row["decisionUses"]], expected)

    def test_no_link_after_overwrite_or_non_decision_use(self):
        for tail in [
            "v = True\nif v: return 1",
            "if on: v = True\nelse: v = False\nif v: return 1",
            "print(v)\nif on: return 1",
            "def nested():\n    if v: return 1",
            "def shadow(v):\n    if v: return 1",
            "if value(v): return 1",
        ]:
            with self.subTest(tail=tail):
                _, row = probe("v = gate()\n" + tail)
                self.assertNotIn("decisionUses", row)

    def test_utf16_references_and_clean_json_channel(self):
        with redirect_stdout(io.StringIO()) as stream:
            status, row = probe("prefix='🙂'; v = gate()\nif v: return unknown")
        self.assertEqual(stream.getvalue(), "")
        self.assertEqual(status, "partial")
        self.assertEqual(row["site"]["column"], len("    prefix='🙂'; v = ") + 1)
        self.assertEqual(row["decisionUses"][0]["column"], 7)

    def test_fanout_is_bounded(self):
        status, row = probe("v = gate()\n" + "if v: pass\n" * 20)
        self.assertEqual(status, "partial")
        self.assertEqual(len(row["decisionUses"]), flow.MAX_USES)

    @unittest.skipUnless(sys.version_info >= (3, 12), "PyCG runtime")
    def test_worker_keeps_guards_separate_from_result_tests(self):
        files = {"policy.py": "class Gate:\n    def allow(self,n): return n>0\n",
                 "app.py": "from policy import Gate\ndef run(gate,n,enabled):\n"
                           "    if enabled:\n        ok=gate.allow(n)\n        if ok: return 1\n"
                           "run(Gate(),1,True)\n"}
        result = analyze(files, {})
        if not result["pycg"]:
            if any("未安装" in msg for msg in result["warnings"]):
                self.skipTest("PyCG not installed")
            self.fail(result["warnings"])
        match, = [f for f in result["findings"] if f["site"]["line"] == 4 and f["site"]["file"] == "app.py"]
        self.assertEqual(match["status"], "candidate")
        self.assertEqual([r["line"] for r in match["conditions"]], [3])
        self.assertEqual([r["line"] for r in match["decisionUses"]], [5])
