import importlib.metadata
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "analyzer"))
from snapshot_evidence import Source, analyze, dispatch, pycg


def available():
    try:
        return sys.version_info >= (3, 12) and importlib.metadata.version("pycg") == "1.0.0"
    except importlib.metadata.PackageNotFoundError:
        return False


class ReturnEvidence(unittest.TestCase):
    def test_context_distinguishes_condition_effect_and_unrelated_call(self):
        src = Source("order.py", """def run(gate):
    if not gate.allow():
        log()
        raise Denied()
    obj.state = commit()
    return send()
""")
        roles = {node.lineno: src.call_role(node) for node in src.calls.values()}
        self.assertEqual(roles, {2: "condition", 3: None, 4: "block", 5: "write", 6: "return"})

    def test_direct_and_one_local_handoff(self):
        source = Source("read.py", """def use():
    rows = backend.find() if enabled else []
    return [x for x in rows if allowed(x)]
""")
        result, = source.filters()
        self.assertEqual(result["site"]["line"], 2)
        self.assertEqual(len(result["support"]), 2)
        self.assertEqual(result["targets"][0]["line"], 3)
        self.assertEqual(result["status"], "observed")
        self.assertEqual(len(result["conditions"]), 1)

    def test_order_is_not_flow(self):
        for code in ("backend.find()\nreturn [x for x in cache if ok(x)]",
                     "rows = backend.find()\nrows = []\nreturn [x for x in rows if ok(x)]",
                     "rows = backend.find()\nreturn [x for x in rows if ok(other)]"):
            self.assertFalse(list(Source("r.py", code).filters()))

    def test_submit_proves_only_callback(self):
        code = """class Worker:
    def setup(self): self.pool = ThreadPoolExecutor()
    def run(self): return self.pool.submit(self.choose)
    def choose(self): pass
    def other(self): return other.submit(self.choose)
"""
        call, = Source("job.py", code).callbacks()
        self.assertEqual(call["targets"][0]["line"], 4)
        self.assertEqual(call["status"], "candidate")

    def test_ast_offsets_are_utf8_but_editor_offsets_are_utf16(self):
        line = 'name="🙂中"; run()'
        src = Source("run.py", line + "\r\n")
        ref = src.ref(next(iter(src.calls.values())))
        self.assertEqual(ref["column"], len(line[:-5]) + 1)
        self.assertEqual(ref["endColumn"], len(line)+1)

    def test_bad_source_does_not_manufacture_paths(self):
        result = analyze({"bad.py": "def broken("}, {})
        self.assertTrue(result["warnings"])
        self.assertEqual(result["findings"], [])


@unittest.skipUnless(available(), "optional PyCG 1.0.0 environment")
class Dispatch(unittest.TestCase):
    classes = """class A:
    def __init__(self): pass
    def find(self, q): return [q]
class B:
    def __init__(self): pass
    def find(self, q): return []
"""

    def analyze(self, body):
        text = self.classes + body
        return [f for f in dispatch({"store.py": Source("store.py", text)}, pycg({"store.py": text}))
                if f["consumer"].endswith("s.find")]

    def test_same_slot_under_cli_switch(self):
        call, = self.analyze("""def run(args):
    if args.remote:
        s = B()
    else:
        s = A()
    return s.find(1)
""")
        self.assertEqual(set(call["labels"]), {"A.find", "B.find"})
        self.assertTrue(call["assembled"])
        self.assertEqual(len(call["support"]), 2)

    def test_dynamic_and_fixed_dictionary_keys(self):
        template = """import os
def run():
    factory = {"a": A, "b": B}
    s = factory[%s]()
    return s.find(1)
"""
        dynamic, = self.analyze(template % 'os.getenv("K", "a")')
        self.assertEqual(set(dynamic["labels"]), {"A.find", "B.find"})
        fixed, = self.analyze(template % '"b"')
        self.assertEqual(fixed["labels"], ["B.find"])

    def test_unknown_instance_is_not_a_name_match(self):
        calls = self.analyze("def invoke(s): return s.find(1)\n")
        self.assertFalse(any(f["targets"] for f in calls))
