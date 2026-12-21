"""Local fingerprints and isolated rule changes. Never execute user code."""
import ast
import hashlib
from itertools import islice

from source_index import children, test_pair


OPERATORS = {ast.Lt: "<", ast.LtE: "<=", ast.Gt: ">", ast.GtE: ">=", ast.Eq: "==", ast.NotEq: "!="}


def literal(node):
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub) and isinstance(node.operand, ast.Constant):
        if type(node.operand.value) in (int, float) and len(repr(node.operand.value)) <= 31:
            return "-" + repr(node.operand.value)
    if isinstance(node, ast.Constant) and type(node.value) in (int, float, bool, type(None)):
        value = repr(node.value)
        if len(value) <= 32:
            return value


def fingerprint(node):
    return hashlib.sha256(ast.dump(node, include_attributes=False).encode()).hexdigest()[:32]


def field_name(node):
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name):
        return node.value.id + "." + node.attr
    if (isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "len"
            and len(node.args) == 1 and isinstance(node.args[0], ast.Name) and not node.keywords):
        return node.args[0].id + " 数量"


def branch_action(stmt):
    if isinstance(stmt, ast.Raise):
        return "抛出异常"
    if isinstance(stmt, ast.Return):
        return "返回 " + (literal(stmt.value) or ("表达式结果" if stmt.value else "None"))
    if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1:
        target = stmt.targets[0]
        if (isinstance(target, ast.Subscript) and isinstance(target.value, ast.Name)
                and isinstance(target.slice, ast.Constant) and isinstance(target.slice.value, str)
                and target.slice.value.isidentifier() and len(target.slice.value) <= 48):
            return "记录 " + target.slice.value


def branch_checks(fn):
    """Keep local predicates and the first observable action. Never copy arbitrary expressions."""
    for branch in (node for stmt in fn.body for node in children(stmt)):
        if not isinstance(branch, ast.If):
            continue
        test, first = branch.test, branch.body[0]
        conjunction = isinstance(test, ast.BoolOp) and isinstance(test.op, ast.And)
        for part in test.values if conjunction else [test]:
            if not isinstance(part, ast.Compare) or len(part.ops) != 1 or type(part.ops[0]) not in OPERATORS:
                continue
            name, rhs = field_name(part.left), part.comparators[0]
            value = literal(rhs) or field_name(rhs)
            if not name or not value or len(name) + len(value) > 96:
                continue
            check = dict(line=branch.lineno, endLine=test.end_lineno, action=first.lineno,
                         parameter=name, operator=OPERATORS[type(part.ops[0])], value=value,
                         qualified=conjunction)
            if conjunction and len(test.values) <= 6 and test.end_lineno == test.lineno:
                # Only offsets. Read qualifiers from the already visible diff.
                check["requirements"] = [[n.col_offset, n.end_col_offset] for n in test.values if n is not part]
            if len(branch.body) == 1 and not branch.orelse:
                check["branchEnd"] = branch.end_lineno
            effect = branch_action(first)
            if effect:
                check["effect"] = effect
            if isinstance(rhs, ast.Constant) and type(rhs.value) in (int, float):
                # Offsets are UTF-8 byte offsets, including in non-ASCII source.
                check["number"] = dict(line=rhs.lineno, start=rhs.col_offset, end=rhs.end_col_offset)
            yield check


def facts(fn):
    result = {"hash": fingerprint(fn)}
    checks = list(islice(branch_checks(fn), 32))
    if checks:
        result["checks"] = checks
    positional = [*fn.args.posonlyargs, *fn.args.args]
    params = {p.arg for p in [*positional, *fn.args.kwonlyargs]}
    body = fn.body[1:] if ast.get_docstring(fn, clean=False) is not None else fn.body
    first = body[0] if body else None
    direct = not fn.decorator_list and not (params & {"self", "cls"})

    def mark(kind, node, value, **fields):
        text = literal(value)
        if text is None or not isinstance(value, ast.Constant):
            return False
        result["rule"] = dict(kind=kind, line=node.lineno, endLine=node.end_lineno,
                              value=text, direct=direct, **fields)
        # Mask only this AST leaf. Any second edit prevents an isolated-rule claim.
        old = value.value
        operator = node.ops[0] if kind == "guard" else None
        try:
            if operator is not None:
                node.ops[0] = ast.Eq()
            value.value = "<masked numeric or boolean literal>"
            result["mask"] = fingerprint(fn)
        finally:
            value.value = old
            if operator is not None:
                node.ops[0] = operator
        return True

    def outcome(action):
        if isinstance(action, ast.Raise):
            return "抛出异常"
        if isinstance(action, ast.Return):
            return "返回 " + (literal(action.value) or ("表达式结果" if action.value else "None"))

    if isinstance(first, ast.Return) and isinstance(first.value, ast.Compare):
        test = first.value
        if (isinstance(test.left, ast.Name) and test.left.id in params and len(test.ops) == 1
                and type(test.ops[0]) in OPERATORS):
            if mark("guard", test, test.comparators[0], parameter=test.left.id,
                    operator=OPERATORS[type(test.ops[0])], effect="返回 True", otherwise="返回 False"):
                return result
    if isinstance(first, (ast.If, ast.Return)):
        expr = first if isinstance(first, ast.If) else first.value
        if isinstance(expr, (ast.If, ast.IfExp)) and isinstance(expr.test, ast.Compare):
            test = expr.test
            if isinstance(test.left, ast.Name) and test.left.id in params and len(test.ops) == 1:
                name, op, rhs = test.left.id, test.ops[0], test.comparators[0]
                if isinstance(rhs, ast.Constant) and rhs.value is None:
                    if isinstance(expr, ast.IfExp) and isinstance(op, (ast.Is, ast.IsNot)):
                        value, other = (expr.body, expr.orelse) if isinstance(op, ast.Is) else (expr.orelse, expr.body)
                        if isinstance(other, ast.Name) and other.id == name:
                            if mark("coalesce", expr, value, parameter=name):
                                return result
                    if isinstance(expr, ast.If) and isinstance(op, ast.Is):
                        action = expr.body[0]
                        if isinstance(action, ast.Return) or (isinstance(action, ast.Assign)
                                and len(action.targets) == 1 and isinstance(action.targets[0], ast.Name)
                                and action.targets[0].id == name):
                            if mark("coalesce", action, action.value, parameter=name):
                                return result
                if isinstance(expr, ast.If) and type(op) in OPERATORS:
                    action = expr.body[0]
                    fields = {}
                    otherwise = expr.orelse or body[1:]
                    if outcome(action):
                        fields["effect"] = outcome(action)
                    if otherwise and outcome(otherwise[0]):
                        fields["otherwise"] = outcome(otherwise[0])
                    if mark("guard", test, rhs, parameter=name, operator=OPERATORS[type(op)], **fields):
                        if isinstance(action, (ast.Raise, ast.Return)):
                            for stmt, negated in [(action, False), (otherwise[0] if otherwise else None, True)]:
                                if not isinstance(stmt, ast.Return) or not isinstance(stmt.value, ast.Constant):
                                    continue
                                value = literal(stmt.value)
                                if value is None:
                                    continue
                                old = stmt.value.value
                                try:
                                    stmt.value.value = "<masked return literal>"
                                    mask = fingerprint(fn)
                                finally:
                                    stmt.value.value = old
                                rule = dict(kind="return", value=value, line=stmt.value.lineno, direct=direct,
                                            endLine=stmt.value.end_lineno, when=dict(parameter=name, operator=OPERATORS[type(op)],
                                                                                    value=literal(rhs), negated=negated))
                                result.setdefault("exits", []).append(dict(rule=rule, mask=mask))
                        return result
    defaults = fn.args.defaults
    for arg, val in [*zip(positional[len(positional)-len(defaults):], defaults),
                     *zip(fn.args.kwonlyargs, fn.args.kw_defaults)]:
        if mark("default", val, val, parameter=arg.arg):
            return result
    if isinstance(first, ast.Return):
        mark("return", first.value, first.value)
    return result


def owner_info(owner):
    """Reject any possibly rebound parameter, even inside a conditional."""
    if owner is None:
        return set(), set()
    params = {p.arg for p in [*owner.args.posonlyargs, *owner.args.args, *owner.args.kwonlyargs]}
    returns = set()
    for stmt in owner.body:
        for n in children(stmt):
            if isinstance(n, ast.Return):
                returns.add(n.value.value if isinstance(n.value, ast.Await) else n.value)
            if isinstance(n, ast.Name) and isinstance(n.ctx, (ast.Store, ast.Del)):
                params.discard(n.id)
            if isinstance(n, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef, ast.ExceptHandler,
                              ast.MatchAs, ast.MatchStar)):
                params.discard(n.name)
            if isinstance(n, ast.alias):
                params.discard(n.asname or n.name.split(".")[0])
            if isinstance(n, ast.MatchMapping):
                params.discard(n.rest)
    for n in ast.walk(owner):
        if isinstance(n, ast.Nonlocal):
            params.difference_update(n.names)
    return params, returns


def call_flow(owner, call, fn, guards, cache):
    """Use AST objects from the exact call, including repeated calls on one line."""
    if owner not in cache:
        cache[owner] = owner_info(owner)
    names, returns = cache[owner]
    result = {"arguments": [], "returned": call in returns}
    positional = [*fn.args.posonlyargs, *fn.args.args]
    params = [*positional, *fn.args.kwonlyargs]
    if (fn.decorator_list or any(p.arg in {"self", "cls"} for p in positional)
            or any(isinstance(a, ast.Starred) for a in call.args)
            or any(k.arg is None for k in call.keywords)):
        return {**result, "uncertain": True}
    values = {p.arg: arg for p, arg in zip(positional, call.args)}
    for k in call.keywords:
        if k.arg in values or k.arg in {p.arg for p in fn.args.posonlyargs}:
            return {**result, "uncertain": True}
        values[k.arg] = k.value
    defaults = {p.arg: v for p, v in [*zip(positional[len(positional)-len(fn.args.defaults):], fn.args.defaults),
                                       *zip(fn.args.kwonlyargs, fn.args.kw_defaults)] if v is not None}
    for p in params:
        slot = {"parameter": p.arg}
        if p.arg in defaults:
            slot["defaultValue"] = literal(defaults[p.arg])
        arg = values.get(p.arg)
        if arg is None:
            slot["omitted"] = True
        elif literal(arg) is not None:
            slot["literal"] = literal(arg)
        elif isinstance(arg, ast.Name) and arg.id in names:
            slot["from"] = arg.id
        elif isinstance(arg, ast.IfExp) and isinstance(arg.test, ast.Compare):
            test = arg.test
            if (isinstance(test.left, ast.Name) and test.left.id in names and len(test.ops) == 1
                    and literal(test.comparators[0]) == "None" and isinstance(test.ops[0], (ast.Is, ast.IsNot))):
                kept, other = (arg.body, arg.orelse) if isinstance(test.ops[0], ast.IsNot) else (arg.orelse, arg.body)
                if isinstance(kept, ast.Name) and kept.id == test.left.id and literal(other) is not None:
                    slot.update({"from": kept.id, "fallback": literal(other)})
        result["arguments"].append(slot)
    for text, test in guards:
        if (isinstance(test, ast.Compare) and len(test.ops) == 1 and type(test.ops[0]) in OPERATORS
                and isinstance(test.left, ast.Name) and test.left.id in names
                and literal(test.comparators[0]) is not None and text in test_pair(test)):
            result.setdefault("gates", []).append({"parameter": test.left.id, "operator": OPERATORS[type(test.ops[0])],
                                                    "value": literal(test.comparators[0]), "negated": text == test_pair(test)[1]})
    return result
