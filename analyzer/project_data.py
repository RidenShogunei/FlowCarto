"""Find tables read and written by statically resolved SQLAlchemy Core queries."""
import ast

from source_index import expr, ref


def sqlalchemy(index, scope, function):
    symbol = index.symbol(scope, function)
    return symbol.rsplit(".", 1)[-1] if symbol.startswith("sqlalchemy.") else ""


def tables(index):
    found = {}
    for symbol, (scope, name) in index.variables.items():
        values = scope.values[name]
        if len(values) != 1:
            continue
        value = values[0]
        if not isinstance(value, ast.Call) or sqlalchemy(index, scope, value.func) != "Table":
            continue
        name = value.args[0] if value.args else None
        if isinstance(name, ast.Constant) and isinstance(name.value, str):
            found[symbol] = {"id": symbol, "name": name.value, "source": ref(scope, value)}
    return found


def resolve_value(index, scope, value, seen=frozenset()):
    symbol = index.symbol(scope, value)
    if symbol in index.variables and symbol not in seen and len(seen) < 8:
        owner, name = index.variables[symbol]
        if len(owner.values[name]) == 1:
            return resolve_value(index, owner, owner.values[name][0], seen | {symbol})
    return scope, value


def table_reference(index, catalog, scope, node, seen=frozenset()):
    if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Attribute) and node.value.attr == "c":
        node = node.value.value
    symbol = index.symbol(scope, node)
    if symbol in catalog:
        return symbol
    if symbol in index.variables and symbol not in seen and len(seen) < 8:
        owner, name = index.variables[symbol]
        values = owner.values[name]
        if len(values) == 1 and isinstance(values[0], (ast.Name, ast.Attribute)):
            return table_reference(index, catalog, owner, values[0], seen | {symbol})
    return None


def query_tables(index, catalog, scope, query):
    joins = []
    current = query
    while isinstance(current, ast.Call):
        op = sqlalchemy(index, scope, current.func)
        if op in {"insert", "update"}:
            target = current.args[0] if current.args else None
            table = table_reference(index, catalog, scope, target)
            return op, [table] if table else []
        if op == "select":
            references = (*current.args, *joins)
            found = {table_reference(index, catalog, scope, node)
                     for value in references for node in ast.walk(value)}
            return op, sorted(found - {None})
        if not isinstance(current.func, ast.Attribute):
            break
        method = current.func.attr
        if method in {"join", "outerjoin", "select_from", "join_from", "outerjoin_from"}:
            joins.extend(current.args if method == "select_from" else
                         current.args[:2] if method.endswith("join_from") else current.args[:1])
        current = current.func.value
    return "", []


def data_accesses(index, nodes):
    catalog = tables(index)
    if not catalog:
        return []
    results = []
    for scope in index.scopes.values():
        owner = "fn:" + scope.key
        if owner not in nodes:
            continue
        for call, guards in scope.calls:
            if not isinstance(call.func, ast.Attribute) or call.func.attr != "execute":
                continue
            statement = call.args[0] if call.args else next(
                (kw.value for kw in call.keywords if kw.arg == "statement"), None)
            if statement is None:
                continue
            query_scope, query = resolve_value(index, scope, statement)
            operation, referenced = query_tables(index, catalog, query_scope, query)
            if not referenced:
                continue
            text = expr(query)
            if len(text) > 500:
                text = text[:499] + "…"
            source = ref(scope, call)
            proofs = [ref(query_scope, query), *(ref(scope, test) for _, test in guards)]
            for table in referenced:
                results.append({"owner": owner, "table": catalog[table], "operation": operation,
                                "query": text, "conditions": [condition for condition, _ in guards],
                                "source": source, "proofs": proofs})
    return results
