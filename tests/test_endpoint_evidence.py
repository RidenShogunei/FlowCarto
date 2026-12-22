import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "analyzer"))

try:
    import yaml  # noqa: F401

    HAS_YAML = True
except ImportError:
    HAS_YAML = False

from endpoint_evidence import endpoint_evidence


def _leaks_sensitive(payload: list[dict]) -> bool:
    blob = json.dumps(payload, ensure_ascii=False)
    forbidden = (
        "http://",
        "https://",
        "password",
        "POSTGRES",
        "image:",
        "command:",
        "exception",
        "traceback",
    )
    return any(token in blob.lower() for token in forbidden)


@unittest.skipUnless(HAS_YAML, "PyYAML not installed")
class EndpointEvidenceMatchTests(unittest.TestCase):
    def test_candidate_unique_short_port_mapping(self):
        files = {
            "src/api.py": (
                "import os\n"
                'BASE = os.getenv("BASE_URL", "http://127.0.0.1:8080")\n'
            )
        }
        configs = {
            "compose.yaml": (
                "services:\n"
                "  web:\n"
                "    ports:\n"
                "      - 8080:80\n"
            )
        }
        result = endpoint_evidence(files, configs)
        self.assertEqual(len(result), 1)
        item = result[0]
        self.assertEqual(item["kind"], "endpoint")
        self.assertEqual(item["status"], "candidate")
        self.assertEqual(item["site"]["file"], "src/api.py")
        self.assertEqual(item["site"]["line"], 2)
        self.assertEqual(item["targets"], [{"file": "compose.yaml", "line": 4, "endLine": 4}])
        self.assertEqual(item["producer"]["name"], "PyYAML")
        self.assertEqual(item["producer"]["rule"], "loopback")
        self.assertIn("未确认实际部署", item["reason"])
        self.assertFalse(_leaks_sensitive(result))

    def test_os_environ_get_default(self):
        files = {
            "app.py": 'import os\nurl = os.environ.get("SVC", "http://localhost:3000")\n',
        }
        configs = {"docker-compose.yml": "services:\n  api:\n    ports:\n      - 3000:3000\n"}
        result = endpoint_evidence(files, configs)
        self.assertEqual(result[0]["status"], "candidate")
        self.assertEqual(result[0]["site"]["line"], 2)

    def test_from_os_import_getenv(self):
        files = {"m.py": 'from os import getenv\nx = getenv("H", "http://[::1]:9000")\n'}
        configs = {"compose.yml": "services:\n  a:\n    ports:\n      - 127.0.0.1:9000:9000\n"}
        result = endpoint_evidence(files, configs)
        self.assertEqual(result[0]["status"], "candidate")

    def test_long_form_published_port(self):
        files = {"client.py": 'import os\nos.getenv("U", default="http://127.0.0.1:5500")\n'}
        configs = {
            "compose.yaml": (
                "services:\n"
                "  app:\n"
                "    ports:\n"
                "      - target: 5500\n"
                "        published: 5500\n"
            )
        }
        result = endpoint_evidence(files, configs)
        self.assertEqual(result[0]["status"], "candidate")
        self.assertEqual(result[0]["targets"][0]["line"], 5)

    def test_override_or_non_loopback_cannot_confirm_host_port(self):
        files = {"x.py": 'import os\nos.getenv("URL", "http://localhost:5000")'}
        base = "services:\n  api:\n    ports: [\"5000:80\"]\n"
        for configs in ({"compose.yaml": base, "compose.override.yml": "services: {}"},
                        {"compose.yaml": base.replace("5000:80", "192.0.2.1:5000:80")},
                        {"compose.yaml": base.replace("5000:80", "5000:80/udp")}):
            self.assertEqual(endpoint_evidence(files, configs)[0]["status"], "unknown")

    def test_conflict_two_publishers_same_port(self):
        files = {"src.py": 'import os\nos.getenv("X", "http://localhost:7000")\n'}
        configs = {
            "compose.yaml": (
                "services:\n"
                "  one:\n"
                "    ports:\n"
                "      - 7000:7000\n"
                "  two:\n"
                "    ports:\n"
                "      - 7000:1\n"
            )
        }
        result = endpoint_evidence(files, configs)
        self.assertEqual(result[0]["status"], "conflict")
        self.assertGreaterEqual(len(result[0]["targets"]), 2)
        self.assertIn("竞争", result[0]["reason"])

    def test_unknown_no_compose_port(self):
        files = {"src.py": 'import os\nos.getenv("A", "http://127.0.0.1:4141")\n'}
        configs = {"compose.yaml": "services:\n  web:\n    ports:\n      - 8080:80\n"}
        result = endpoint_evidence(files, configs)
        self.assertEqual(result[0]["status"], "unknown")
        self.assertEqual(result[0]["targets"], [])

    def test_unknown_host_network(self):
        files = {"src.py": 'import os\nos.getenv("A", "http://127.0.0.1:8888")\n'}
        configs = {
            "compose.yaml": (
                "services:\n"
                "  web:\n"
                "    network_mode: host\n"
                "    ports:\n"
                "      - 8888:8888\n"
            )
        }
        result = endpoint_evidence(files, configs)
        self.assertEqual(result[0]["status"], "unknown")
        self.assertIn("host", result[0]["reason"])

    def test_anchor_compose_ignored(self):
        files = {"src.py": 'import os\nos.getenv("A", "http://127.0.0.1:6060")\n'}
        configs = {"compose.yaml": "services: &root\n  web:\n    ports:\n      - 6060:6060\n"}
        result = endpoint_evidence(files, configs)
        self.assertEqual(result[0]["status"], "unknown")
        self.assertEqual(result[0]["targets"], [])

    def test_non_compose_config_name_skipped(self):
        files = {"src.py": 'import os\nos.getenv("A", "http://127.0.0.1:5050")\n'}
        configs = {"k8s.yaml": "services:\n  web:\n    ports:\n      - 5050:5050\n"}
        result = endpoint_evidence(files, configs)
        self.assertEqual(result[0]["status"], "unknown")

    def test_rejects_unsafe_url_default(self):
        files = {"src.py": 'import os\nos.getenv("A", "http://user:pass@127.0.0.1:5050")\n'}
        configs = {"compose.yaml": "services:\n  web:\n    ports:\n      - 5050:5050\n"}
        result = endpoint_evidence(files, configs)
        self.assertEqual(result, [])

    def test_syntax_error_python_skipped(self):
        files = {"bad.py": "def (\n", "ok.py": 'import os\nos.getenv("A", "http://127.0.0.1:7070")\n'}
        configs = {"compose.yaml": "services:\n  web:\n    ports:\n      - 7070:7070\n"}
        result = endpoint_evidence(files, configs)
        self.assertEqual(len(result), 1)
        self.assertEqual(result[0]["site"]["file"], "ok.py")


@unittest.skipUnless(HAS_YAML, "PyYAML not installed")
class EndpointEvidenceLimitTests(unittest.TestCase):
    def test_invalid_inputs_return_empty(self):
        self.assertEqual(endpoint_evidence([], {}), [])
        self.assertEqual(endpoint_evidence({"a.py": "x"}, {"c.yaml": "y"}), [])


class EndpointEvidenceImportTests(unittest.TestCase):
    @unittest.skipIf(HAS_YAML, "only meaningful without PyYAML")
    def test_returns_empty_when_pyyaml_missing(self):
        self.assertEqual(endpoint_evidence({"a.py": ""}, {}), [])


if __name__ == "__main__":
    unittest.main()
