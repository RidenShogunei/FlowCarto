"""Optional intraprocedural def-use evidence. Never import the analysed program."""
import ast
from collections import deque
from importlib.metadata import version

# Limit the cost of one fan-out and the number of result uses sent to the UI.
MAX_VISITS = 512
MAX_USES = 6
SCOPES = (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda, ast.ClassDef,
          ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)
TESTS = (ast.If, ast.IfExp, ast.While, ast.Assert)


def load_engine():
    if version("beniget") != "0.5.1" or version("gast") != "0.7.0":
        return None
    from beniget import DefUseChains

    class Chains(DefUseChains):
        # Beniget normally prints diagnostics to stdout, reserved for worker JSON.
        warned = False

        def warn(self, msg, node):
            self.warned = True

    return Chains


def uses(src, call, chains):
    """Follow local assignments and aliases, stopping at calls and scope boundaries."""
    scope = next((p for p in src.parents_of(call) if isinstance(p, SCOPES)), None)
    todo, seen, hits = deque([call]), set(), {}
    if not isinstance(scope, (ast.FunctionDef, ast.AsyncFunctionDef)):
        return [], False
    while todo and len(seen) < MAX_VISITS:
        node = todo.popleft()
        if node in seen:
            continue
        seen.add(node)
        parent = src.parents.get(node)
        if isinstance(parent, TESTS) and parent.test is node:
            hits.setdefault(node.lineno, src.ref(node))
            if len(hits) >= MAX_USES:
                return list(hits.values()), bool(todo)
        elif isinstance(parent, (ast.Assign, ast.AnnAssign, ast.NamedExpr)) and parent.value is node:
            targets = parent.targets if isinstance(parent, ast.Assign) else (parent.target,)
            for target in targets:
                if not isinstance(target, ast.Name) or target not in chains:
                    continue
                for user in chains[target].users():
                    use = user.node
                    if not isinstance(use, ast.Name) or not isinstance(use.ctx, ast.Load):
                        continue
                    owner = next((p for p in src.parents_of(use) if isinstance(p, SCOPES)), None)
                    if owner is scope and use not in seen:
                        if len(todo) + len(seen) >= MAX_VISITS:
                            return list(hits.values()), True
                        todo.append(use)
        elif isinstance(parent, (ast.Compare, ast.BoolOp, ast.UnaryOp, ast.BinOp, ast.Await)):
            todo.append(parent)
        elif isinstance(parent, (ast.Attribute, ast.Subscript)) and isinstance(parent.ctx, ast.Load):
            todo.append(parent)
    return list(hits.values()), bool(todo)


def enrich(sources, records):
    """Keep the base results on missing dependencies or a per-file analysis error."""
    try:
        engine = load_engine()
    except ImportError:
        return "missing"
    except Exception:
        return "partial"
    if engine is None:
        return "missing"
    grouped = {}
    for row in records:
        if row["kind"] == "call" and row["targets"] and not row.get("role"):
            grouped.setdefault(row["site"]["file"], []).append(row)
    status = "ready"
    for file, rows in grouped.items():
        try:
            src = sources[file]
            # PyCG uses byte columns. Match the original AST using editor coordinates.
            calls = {(ref["line"], ref["column"]): node for node in src.calls.values()
                     if isinstance(src.parents.get(node), (ast.Assign, ast.AnnAssign, ast.Await, ast.NamedExpr))
                     for ref in [src.ref(node)]}
            if not calls:
                continue
            chains = engine()
            chains.visit(src.tree)
            if chains.warned:
                status = "partial"
            for row in rows:
                site = row["site"]
                call = calls.get((site["line"], site["column"]))
                if call is None or src.ref(call) != site:
                    continue
                found, truncated = uses(src, call, chains.chains)
                if truncated:
                    status = "partial"
                if found:
                    row.update(role="condition", decisionUses=sorted(found, key=lambda ref: ref["line"]))
        except Exception:
            status = "partial"
    return status
