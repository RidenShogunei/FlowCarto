"""Loopback URL defaults vs Compose published ports (candidate evidence only)."""
from __future__ import annotations

import ast
import re
from typing import Any
from urllib.parse import urlparse

try:
    import yaml
    from yaml.nodes import MappingNode, ScalarNode, SequenceNode
    from yaml.tokens import AliasToken, AnchorToken
except ImportError:  # pragma: no cover
    yaml = None  # type: ignore[assignment]

MAX_FILES, MAX_FILE_CHARS = 400, 1_000_000
MAX_CONFIGS, MAX_CONFIG_CHARS = 16, 64_000
MAX_EVIDENCE, MAX_YAML_NODES, MAX_YAML_DEPTH, MAX_PYTHON_SITES = 32, 800, 14, 200
_LOOPBACK = frozenset({"localhost", "127.0.0.1", "[::1]", "::1"})
_PORT_RE = re.compile(r"^\d{1,5}$")
_COMPOSE_EXACT = frozenset(
    {"compose.yaml", "compose.yml", "docker-compose.yaml", "docker-compose.yml"}
)
_R_CAND = "默认回环地址与发布端口匹配，未确认实际部署。"
_R_CONF = "多个发布端口与同一回环默认地址竞争，无法唯一对应。"
_R_HOST = "network_mode 为 host，发布端口映射未确认。"
_R_OV = "存在额外端口或网络配置覆盖，映射未确认。"
_R_UNK = "回环默认端口在 Compose 中无单一发布端口对应。"


def endpoint_evidence(files: dict[str, str], configs: dict[str, str]) -> list[dict]:
    if yaml is None or not isinstance(files, dict) or not isinstance(configs, dict):
        return []
    if len(files) > MAX_FILES or len(configs) > MAX_CONFIGS:
        return []
    for path, text in (*files.items(), *configs.items()):
        if not isinstance(path, str) or not isinstance(text, str):
            return []
        if len(text) > (MAX_FILE_CHARS if path in files else MAX_CONFIG_CHARS):
            return []
    producer = {"name": "PyYAML", "version": str(getattr(yaml, "__version__", "") or ""), "rule": "loopback"}
    sites = _python_sites(files)
    targets = _compose_targets(configs)
    uncertain = any(_is_override_compose(path) or _compose_root(text) is None
                    for path, text in configs.items() if _is_compose(path))
    out: list[dict] = []
    for f, ln, eln, port in sites:
        if len(out) >= MAX_EVIDENCE:
            break
        hit = [t for t in targets if t[3] == port]
        st, reason, picked = _classify(hit)
        if st == "candidate" and uncertain:
            st, reason = "unknown", _R_OV
        out.append(
            {
                "kind": "endpoint",
                "site": {"file": f, "line": ln, "endLine": eln},
                "targets": [{"file": t[0], "line": t[1], "endLine": t[2]} for t in picked],
                "status": st,
                "reason": reason,
                "producer": producer,
            }
        )
    return out


# Target tuple: file, line, end_line, port, host_net, uncertain
def _classify(hit: list[tuple[str, int, int, int, bool, bool]]) -> tuple[str | None, str, list]:
    if not hit:
        return "unknown", _R_UNK, []
    plain = [t for t in hit if not t[4] and not t[5]]
    if len(plain) != len(hit):
        return ("unknown", _R_HOST, hit[:1]) if any(t[4] for t in hit) else ("unknown", _R_OV, hit[:1])
    if len(plain) == 1:
        return "candidate", _R_CAND, plain[:1]
    return "conflict", _R_CONF, sorted(plain, key=lambda t: (t[0], t[1]))[:8]


def _python_sites(files: dict[str, str]) -> list[tuple[str, int, int, int]]:
    out: list[tuple[str, int, int, int]] = []
    for path, src in files.items():
        if not path.endswith(".py") or len(out) >= MAX_PYTHON_SITES:
            continue
        try:
            tree = ast.parse(src, filename=path)
        except SyntaxError:
            continue
        for node in ast.walk(tree):
            if len(out) >= MAX_PYTHON_SITES or not isinstance(node, ast.Call):
                continue
            d = _default_arg(node)
            p = _loopback_port(d) if d else None
            if p is None:
                continue
            end = getattr(d, "end_lineno", None) or node.lineno
            out.append((path, node.lineno, end, p))
    return out


def _default_arg(call: ast.Call) -> ast.expr | None:
    n = _call_name(call.func)
    if n not in ("getenv", "environ.get"):
        return None
    if len(call.args) >= 2:
        return call.args[1]
    return next((kw.value for kw in call.keywords if kw.arg == "default"), None)


def _call_name(func: ast.expr) -> str | None:
    if isinstance(func, ast.Name) and func.id == "getenv":
        return "getenv"
    if not isinstance(func, ast.Attribute):
        return None
    if func.attr == "getenv" and isinstance(func.value, ast.Name) and func.value.id == "os":
        return "getenv"
    v = func.value
    if (
        func.attr == "get"
        and isinstance(v, ast.Attribute)
        and v.attr == "environ"
        and isinstance(v.value, ast.Name)
        and v.value.id == "os"
    ):
        return "environ.get"
    return None


def _loopback_port(node: ast.expr) -> int | None:
    if not isinstance(node, ast.Constant) or not isinstance(node.value, str):
        return None
    text = node.value
    if len(text) > 200 or any(c in text for c in "\n\r@?") or not text.strip().startswith(("http://", "https://")):
        return None
    try:
        p = urlparse(text.strip())
        port = p.port
    except ValueError:
        return None
    if p.username or p.password or p.query or p.fragment or p.hostname not in _LOOPBACK or port is None:
        return None
    return port if 1 <= port <= 65535 else None


def _compose_targets(configs: dict[str, str]) -> list[tuple[str, int, int, int, bool, bool]]:
    out: list[tuple[str, int, int, int, bool, bool]] = []
    for path, text in configs.items():
        if len(out) >= MAX_YAML_NODES or not _is_compose(path):
            continue
        root = _compose_root(text)
        if root is not None:
            _walk_services(path, root, _is_override_compose(path), out)
    return out


def _is_compose(path: str) -> bool:
    b = path.rsplit("/", 1)[-1].lower()
    return b in _COMPOSE_EXACT or (
        b.startswith(("compose.", "docker-compose.")) and b.endswith((".yaml", ".yml"))
    )


def _is_override_compose(path: str) -> bool:
    b = path.rsplit("/", 1)[-1].lower()
    return ".override." in b or b.startswith(("compose.override.", "docker-compose.override."))


def _compose_root(text: str) -> MappingNode | None:
    assert yaml is not None
    try:
        if any(isinstance(t, (AnchorToken, AliasToken)) for t in yaml.scan(text)):
            return None
        node = yaml.compose(text, Loader=yaml.SafeLoader)
    except (yaml.YAMLError, RecursionError):
        return None
    if not isinstance(node, MappingNode):
        return None
    try:
        _limit_tree(node, 0, 0)
    except ValueError:
        return None
    return node


def _limit_tree(node: Any, depth: int, count: int) -> int:
    if depth > MAX_YAML_DEPTH:
        raise ValueError
    count += 1
    if count > MAX_YAML_NODES:
        raise ValueError
    tag = getattr(node, "tag", None)
    if tag and tag != "!" and not str(tag).startswith("tag:yaml.org,2002:"):
        raise ValueError
    if isinstance(node, ScalarNode):
        return count
    kids = node.value if isinstance(node, (SequenceNode, MappingNode)) else []
    seq = kids if isinstance(node, SequenceNode) else (x for pair in kids for x in pair)
    for child in seq:
        count = _limit_tree(child, depth + 1, count)
    return count


def _walk_services(path: str, root: MappingNode, ov_file: bool, out: list) -> None:
    services = _map_get(root, "services")
    if not isinstance(services, MappingNode):
        return
    for _, svc in services.value:
        if len(out) >= MAX_YAML_NODES or not isinstance(svc, MappingNode):
            continue
        host = _map_scalar(svc, "network_mode") == "host"
        ports = _map_get(svc, "ports")
        u = ov_file or _map_get(svc, "extends") is not None or _merge(svc)
        if isinstance(ports, SequenceNode) and any(isinstance(e, SequenceNode) for e in ports.value):
            u = True
        if ports is not None:
            _collect_ports(path, ports, host, u, out)


def _merge(node: MappingNode) -> bool:
    return any(isinstance(k, ScalarNode) and k.value == "<<" for k, _ in node.value)


def _collect_ports(path: str, ports: Any, host: bool, u: bool, out: list) -> None:
    items = [ports] if isinstance(ports, ScalarNode) else ports.value if isinstance(ports, SequenceNode) else []
    for entry in items:
        if len(out) >= MAX_YAML_NODES:
            break
        if isinstance(entry, ScalarNode):
            spec = _str(entry)
            u = u or _unexpanded(spec)
            _emit_short(path, spec, entry.start_mark.line + 1, host, u, out)
        elif isinstance(entry, MappingNode):
            pub = _map_get(entry, "published")
            if (_map_scalar(entry, "host_ip") or "0.0.0.0") not in ("0.0.0.0", "127.0.0.1", "localhost"):
                continue
            if (_map_scalar(entry, "protocol") or "tcp") != "tcp":
                continue
            if isinstance(pub, ScalarNode):
                spec = _str(pub)
                u = u or _unexpanded(spec)
                pn = _port_num(spec)
                if pn is not None:
                    ln = pub.start_mark.line + 1
                    out.append((path, ln, ln, pn, host, u))


def _unexpanded(spec: str) -> bool:
    return bool(spec and ("$" in spec or "{" in spec or "}" in spec))


def _emit_short(path: str, spec: str, line: int, host: bool, u: bool, out: list) -> None:
    if not spec or len(spec) > 80 or re.search(r"[@?#]", spec):
        return
    if "/" in spec and not spec.endswith("/tcp"):
        return
    parts = spec.removesuffix("/tcp").split(":")
    if len(parts) == 3 and parts[0] not in ("0.0.0.0", "127.0.0.1", "localhost"):
        return
    if not _port_num(parts[-1]):
        return
    hp = parts[0] if len(parts) == 2 else parts[1] if len(parts) == 3 else ""
    pn = _port_num(hp)
    if pn is not None:
        out.append((path, line, line, pn, host, u))


def _port_num(text: str) -> int | None:
    text = text.strip().strip("'\"")
    if not _PORT_RE.fullmatch(text):
        return None
    n = int(text)
    return n if 1 <= n <= 65535 else None


def _map_get(node: MappingNode, key: str) -> Any:
    return next((v for k, v in node.value if isinstance(k, ScalarNode) and k.value == key), None)


def _map_scalar(node: MappingNode, key: str) -> str | None:
    v = _map_get(node, key)
    return _str(v) if isinstance(v, ScalarNode) else None


def _str(node: Any) -> str:
    return node.value if isinstance(node, ScalarNode) and isinstance(node.value, str) else ""
