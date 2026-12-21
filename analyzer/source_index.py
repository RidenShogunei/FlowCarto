"""Lexical definitions and evidence from Python source. Never imports the workspace."""
import ast
import importlib.util
from collections import defaultdict
from dataclasses import dataclass, field
from functools import lru_cache

FUNCTION = (ast.FunctionDef, ast.AsyncFunctionDef)
DEFINITION = (*FUNCTION, ast.ClassDef)


def expr(node):
    return ast.unparse(node) if node is not None else ""


def ref(scope, node):
    return {"file": scope.file, "line": node.lineno, "endLine": node.end_lineno}


def head(scope, node):
    return {**ref(scope, node), "endLine": node.lineno}


def children(node):
    """Walk only the current lexical scope, not nested functions or classes."""
    yield node
    if not isinstance(node, (*DEFINITION, ast.Lambda)):
        for child in ast.iter_child_nodes(node):
            yield from children(child)


def invert(text):
    if text.startswith("not (") and text.endswith(")"):
        return text[5:-1]
    return "not (" + text + ")"


def test_pair(test):
    return (expr(test), expr(test.operand)) if isinstance(test, ast.UnaryOp) and isinstance(test.op, ast.Not) else (expr(test), invert(expr(test)))


def stops(body):
    if not body:
        return False
    last = body[-1]
    return isinstance(last, (ast.Return, ast.Raise, ast.Continue, ast.Break)) or (
        isinstance(last, ast.If) and stops(last.body) and stops(last.orelse))


def statements(body, guards=()):
    """Yield expressions and statements with local branch evidence, including early exits."""
    for stmt in body:
        if isinstance(stmt, DEFINITION):
            continue
        if isinstance(stmt, ast.If):
            yes, no = test_pair(stmt.test)
            yield stmt.test, guards
            yield from statements(stmt.body, (*guards, (yes, stmt.test)))
            yield from statements(stmt.orelse, (*guards, (no, stmt.test)))
            if stops(stmt.body) and stops(stmt.orelse):
                return
            if stops(stmt.body):
                guards = (*guards, (no, stmt.test))
            elif stops(stmt.orelse):
                guards = (*guards, (yes, stmt.test))
        elif isinstance(stmt, (ast.For, ast.AsyncFor, ast.While)):
            term = stmt.test if isinstance(stmt, ast.While) else stmt.iter
            yield term, guards
            context = expr(term) if isinstance(stmt, ast.While) else expr(stmt.target) + " in " + expr(term)
            yield from statements(stmt.body, (*guards, (context, term)))
            yield from statements(stmt.orelse, guards)
        elif isinstance(stmt, (ast.Try, ast.TryStar)):
            yield from statements(stmt.body, guards)
            for handler in stmt.handlers:
                yield from statements(handler.body, (*guards, ("except " + (expr(handler.type) or "BaseException"), handler)))
            yield from statements(stmt.orelse, guards)
            yield from statements(stmt.finalbody, guards)
        elif isinstance(stmt, (ast.With, ast.AsyncWith)):
            for item in stmt.items:
                yield item.context_expr, guards
            yield from statements(stmt.body, guards)
        elif isinstance(stmt, ast.Match):
            yield stmt.subject, guards
            for case in stmt.cases:
                condition = "match " + expr(stmt.subject) + " → " + expr(case.pattern)
                if case.guard:
                    condition += " if " + expr(case.guard)
                yield from statements(case.body, (*guards, (condition, case.pattern)))
        else:
            yield stmt, guards
            if isinstance(stmt, (ast.Return, ast.Raise, ast.Break, ast.Continue)):
                return


def call_sites(node, guards):
    """Track conditions inside expressions as well as the enclosing statement."""
    if isinstance(node, (*DEFINITION, ast.Lambda)):
        return
    if isinstance(node, ast.Call):
        yield node, guards
    if isinstance(node, ast.IfExp):
        yield from call_sites(node.test, guards)
        yes, no = test_pair(node.test)
        yield from call_sites(node.body, (*guards, (yes, node.test)))
        yield from call_sites(node.orelse, (*guards, (no, node.test)))
    elif isinstance(node, ast.BoolOp):
        for value in node.values:
            yield from call_sites(value, guards)
            yes, no = test_pair(value)
            guards = (*guards, (yes if isinstance(node.op, ast.And) else no, value))
    elif isinstance(node, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
        for generator in node.generators:
            yield from call_sites(generator.iter, guards)
            guards = (*guards, (expr(generator.target) + " in " + expr(generator.iter), generator.iter))
            for condition in generator.ifs:
                yield from call_sites(condition, guards)
                guards = (*guards, (expr(condition), condition))
        for value in ([node.key, node.value] if isinstance(node, ast.DictComp) else [node.elt]):
            yield from call_sites(value, guards)
    else:
        for child in ast.iter_child_nodes(node):
            yield from call_sites(child, guards)


@dataclass(eq=False)
class Scope:
    key: str
    file: str
    module: str
    parent: object
    node: object
    body: list
    definitions: dict = field(default_factory=dict)
    imports: dict = field(default_factory=dict)
    values: dict = field(default_factory=lambda: defaultdict(list))
    types: dict = field(default_factory=dict)
    parameters: set = field(default_factory=set)
    returns: list = field(default_factory=list)
    calls: list = field(default_factory=list)


class Index:
    def __init__(self, modules):
        self.scopes = {}
        self.variables = {}
        self.modules = {m.name for m in modules}
        self.module_aliases = defaultdict(set)
        for name in self.modules:
            parts = name.split(".")
            for i in range(len(parts)):
                self.module_aliases[".".join(parts[i:])].add(name)
        for mod in modules:
            self._index(Scope(mod.name, mod.path, mod.name, None, None, mod.body))

    def _index(self, scope):
        self.scopes[scope.key] = scope
        package = scope.module if scope.file.endswith("/__init__.py") else scope.module.rpartition(".")[0]
        if isinstance(scope.node, FUNCTION):
            args = scope.node.args
            for arg in [*args.posonlyargs, *args.args, *args.kwonlyargs]:
                scope.parameters.add(arg.arg)
                if arg.annotation:
                    scope.types[arg.arg] = arg.annotation
        for stmt in scope.body:
            for n in children(stmt):
                if isinstance(n, DEFINITION):
                    key = scope.key + "." + n.name
                    scope.definitions[n.name] = key
                    self._index(Scope(key, scope.file, scope.module, scope, n, n.body))
                elif isinstance(n, ast.ImportFrom):
                    try:
                        origin = importlib.util.resolve_name("." * n.level + (n.module or ""), package)
                    except (ImportError, ValueError):
                        continue
                    for alias in n.names:
                        scope.imports[alias.asname or alias.name] = origin + "." + alias.name
                elif isinstance(n, ast.Import):
                    for alias in n.names:
                        first = alias.name.split(".")[0]
                        scope.imports[alias.asname or first] = alias.name if alias.asname else first
                elif isinstance(n, (ast.Assign, ast.AnnAssign)):
                    targets = n.targets if isinstance(n, ast.Assign) else [n.target]
                    for target in targets:
                        if isinstance(target, ast.Name):
                            if n.value is not None:
                                scope.values[target.id].append(n.value)
                                self.variables[scope.key + "." + target.id] = (scope, target.id)
                            if isinstance(n, ast.AnnAssign):
                                scope.types[target.id] = n.annotation
                elif isinstance(n, ast.Return) and n.value is not None:
                    scope.returns.append(n.value)
        for stmt, guards in statements(scope.body):
            scope.calls.extend(call_sites(stmt, guards))

    @lru_cache(maxsize=16000)
    def normalize(self, name):
        if name in self.scopes or name in self.variables:
            return name
        parts = name.split(".")
        for i in range(len(parts), 0, -1):
            matches = self.module_aliases.get(".".join(parts[:i]), ())
            if len(matches) == 1:
                return ".".join([next(iter(matches)), *parts[i:]])
            if matches:
                break
        return name

    def symbol(self, scope, item):
        if isinstance(item, ast.Attribute):
            parent = self.symbol(scope, item.value)
            return self.normalize(parent + "." + item.attr) if parent else ""
        if not isinstance(item, ast.Name):
            return ""
        name = item.id
        while scope:
            if name in scope.definitions:
                return scope.definitions[name]
            if name in scope.values or name in scope.parameters or name in scope.types:
                return scope.key + "." + name
            if name in scope.imports:
                return self.normalize(scope.imports[name])
            scope = scope.parent
        return name

    def binding(self, scope, item):
        return self.variables.get(self.symbol(scope, item))

    def fallback_call(self, scope, callee):
        """Only a two-name OR with a parameter and an unambiguous imported function."""
        if not (isinstance(callee, ast.BoolOp) and isinstance(callee.op, ast.Or) and len(callee.values) == 2):
            return None
        override, fallback = callee.values
        if not (isinstance(override, ast.Name) and isinstance(fallback, ast.Name)
                and override.id in scope.parameters and override.id != fallback.id):
            return None
        name = fallback.id
        owner = scope
        while owner:
            if name in owner.parameters or name in owner.definitions or name in owner.values or name in owner.types:
                return None
            if isinstance(owner.node, FUNCTION) and any(
                    arg and arg.arg == name for arg in (owner.node.args.vararg, owner.node.args.kwarg)):
                return None
            imports = []
            for stmt in owner.body:
                for node in children(stmt):
                    if (isinstance(node, ast.Name) and node.id == name and not isinstance(node.ctx, ast.Load)
                            or isinstance(node, (ast.ExceptHandler, ast.MatchAs, ast.MatchStar)) and node.name == name
                            or isinstance(node, ast.MatchMapping) and node.rest == name):
                        return None
                    if isinstance(node, (ast.ImportFrom, ast.Import)):
                        for alias in node.names:
                            if alias.name == "*":
                                return None
                            if (alias.asname or alias.name.split(".")[0]) == name:
                                if node is not stmt or not isinstance(node, ast.ImportFrom):
                                    return None
                                imports.append(node)
            if imports:
                if len(imports) != 1 or name not in owner.imports or isinstance(owner.node, ast.ClassDef):
                    return None
                if owner is scope and imports[0].lineno >= callee.lineno:
                    return None
                target = self.scopes.get(self.normalize(owner.imports[name]))
                if target and isinstance(target.node, FUNCTION) and target.node.name not in target.parent.values:
                    return target, override
                return None
            owner = owner.parent
        return None

    def function(self, scope, item, depth=0):
        if depth > 7:
            return None
        symbol = self.symbol(scope, item)
        target = self.scopes.get(symbol)
        if target and isinstance(target.node, FUNCTION):
            return target
        bound = self.variables.get(symbol)
        if bound:
            owner, name = bound
            values = owner.values[name]
            if len(values) == 1 and isinstance(values[0], (ast.Name, ast.Attribute)):
                return self.function(owner, values[0], depth + 1)
        if isinstance(item, ast.Attribute):
            cls = self.receiver_class(scope, item.value)
            candidate = self.scopes.get(cls + "." + item.attr) if cls else None
            return candidate if candidate and isinstance(candidate.node, FUNCTION) else None
        return None

    def receiver_class(self, scope, item, depth=0):
        if isinstance(item, ast.Attribute) and depth < 7:
            owner = self.receiver_class(scope, item.value, depth + 1)
            return self.initialized_member(owner, item.attr) if owner else ""
        if not isinstance(item, ast.Name):
            return ""
        base = item.id
        while scope:
            if base == "self" and scope.parent and isinstance(scope.parent.node, ast.ClassDef):
                return scope.parent.key
            if base in scope.types:
                typ = scope.types[base]
                if isinstance(typ, ast.Subscript) and expr(typ.value).endswith("Annotated"):
                    typ = typ.slice.elts[0] if isinstance(typ.slice, ast.Tuple) else typ.slice
                return self.symbol(scope, typ)
            if base in scope.values:
                values = scope.values[base]
                return self.symbol(scope, values[0].func) if len(values) == 1 and isinstance(values[0], ast.Call) else ""
            if base in scope.parameters:
                return ""
            scope = scope.parent
        return ""

    @lru_cache(maxsize=2048)
    def initialized_member(self, class_key, name):
        owner = self.scopes.get(class_key)
        if not owner or not isinstance(owner.node, ast.ClassDef) or name in owner.definitions or name in owner.values:
            return ""
        init = self.scopes.get(owner.definitions.get("__init__"))
        if not init:
            return ""

        def member(node):
            return isinstance(node, ast.Attribute) and node.attr == name and isinstance(node.value, ast.Name) and node.value.id == "self"

        writes = []
        for key in owner.definitions.values():
            method = self.scopes[key]
            if isinstance(method.node, FUNCTION):
                writes.extend(n for stmt in method.body for n in children(stmt)
                              if member(n) and isinstance(n.ctx, (ast.Store, ast.Del)))
        if len(writes) != 1:
            return ""
        for stmt in init.body:
            if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and stmt.targets[0] is writes[0]:
                value = stmt.value
            elif isinstance(stmt, ast.AnnAssign) and stmt.target is writes[0]:
                value = stmt.value
            else:
                continue
            if isinstance(value, ast.Call):
                cls = self.scopes.get(self.symbol(init, value.func))
                return cls.key if cls and isinstance(cls.node, ast.ClassDef) else ""
        return ""

    def resource(self, scope, item, resources, compiled=False, seen=frozenset()):
        """Resolve a router/builder identity through aliases, factory returns and compile()."""
        if item is None or len(seen) > 18:
            return None
        if isinstance(item, ast.Await):
            return self.resource(scope, item.value, resources, compiled, seen)
        symbol = self.symbol(scope, item)
        if symbol in resources:
            return None if compiled else symbol
        if symbol and symbol in seen:
            return None
        if symbol in self.variables:
            owner, name = self.variables[symbol]
            values = owner.values[name]
            if len(values) == 1:
                return self.resource(owner, values[0], resources, compiled, seen | {symbol})
        if isinstance(item, ast.Call):
            if compiled and isinstance(item.func, ast.Attribute) and item.func.attr == "compile":
                return self.resource(scope, item.func.value, resources, False, seen)
            fn = self.function(scope, item.func)
            if fn and fn.key not in seen and fn.returns:
                found = {self.resource(fn, ret, resources, compiled, seen | {fn.key}) for ret in fn.returns}
                return found.pop() if len(found) == 1 else None
        return None
