import { posix as path } from "node:path";
import ts from "typescript";
export { scriptBlocks } from "./scriptBlocks.ts";
import { parentPort, workerData } from "node:worker_threads";
import type { IndexResult } from "./liveArchitecture";
import type {
  HttpRewrite,
  SourceStructure,
  StructureEntry,
  StructureFile,
  StructureLink,
  StructureSymbol,
} from "./architecture";
import type { SourceRef } from "./model";
import type { Files } from "./session";
import { dataInspector } from "./scriptData.ts";
import { callInspector, parameterWrites } from "./scriptFlow.ts";
import { scriptFacts } from "./scriptRules.ts";

export function parseScript(file: string, text: string) {
  return ts.createSourceFile("/" + file, text, ts.ScriptTarget.Latest, true);
}

export type ScriptTiming = { parseMs: number; programMs: number; walkMs: number };

export function scriptStructure(
  inputs: Files,
  settings: Files,
  parse = parseScript,
  reusable?: Map<string, StructureFile>,
  measure?: (time: ScriptTiming) => void,
): SourceStructure & { issues: IndexResult["issues"] } {
  const start = performance.now();
  const sources = new Map(Object.entries(inputs).map(([file, text]) => ["/" + file, parse(file, text)]));
  const parsed = performance.now();
  const options: ts.CompilerOptions = {
    allowJs: true,
    noLib: true,
    noEmit: true,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.Preserve,
  };
  const directories = new Set(["/"]);
  for (const file of sources.keys()) {
    for (let dir = path.dirname(file); !directories.has(dir); dir = path.dirname(dir)) directories.add(dir);
  }
  const resolver: ts.ModuleResolutionHost = {
    fileExists: (file) => sources.has(file),
    readFile: (file) => sources.get(file)?.text,
    directoryExists: (dir) => directories.has(dir),
    getCurrentDirectory: () => "/",
    useCaseSensitiveFileNames: true,
  };
  const configured = new Map<string, ts.CompilerOptions>();
  for (const [file, text] of Object.entries(settings)) {
    if (!/(^|\/)(tsconfig|jsconfig)\.json$/i.test(file)) continue;
    const folder = path.dirname("/" + file);
    if (configured.has(folder) && path.basename(file).toLowerCase() === "jsconfig.json") continue;
    const config = ts.parseConfigFileTextToJson(file, text);
    const raw = config.config?.compilerOptions;
    if (raw && typeof raw === "object") {
      const { options: local } = ts.convertCompilerOptionsFromJson(raw, folder, file);
      configured.set(folder, {
        ...options,
        baseUrl: local.baseUrl ?? (local.paths ? folder : undefined),
        paths: local.paths,
      });
    }
  }
  function resolve(specifier: string, file: string) {
    let folder = path.dirname(file);
    while (folder !== "/" && !configured.has(folder)) folder = path.dirname(folder);
    return ts.resolveModuleName(specifier, file, configured.get(folder) ?? options, resolver).resolvedModule;
  }
  const host: ts.CompilerHost = {
    ...resolver,
    useCaseSensitiveFileNames: () => true,
    getSourceFile: (name) => sources.get(name),
    getDefaultLibFileName: () => "/lib.d.ts",
    getCanonicalFileName: (name) => name,
    getCurrentDirectory: () => "/",
    getNewLine: () => "\n",
    writeFile: () => {},
    resolveModuleNames: (names, file) => names.map((name) => resolve(name, file)),
  };
  const program = ts.createProgram([...sources.keys()], options, host);
  const checker = program.getTypeChecker();
  const bound = performance.now();
  const reassigned = parameterWrites();
  const inspectCall = callInspector(checker, reassigned);
  const inspectData = dataInspector(checker, definition, position, reassigned);
  const ports: NonNullable<SourceStructure["ports"]> = [];
  const files: StructureFile[] = [];
  const links: StructureLink[] = [];
  const entries: StructureEntry[] = [];
  const rewrites: HttpRewrite[] = [];
  function position(file: ts.SourceFile, node?: ts.Node): SourceRef {
    return {
      file: file.fileName.slice(1),
      line: node ? file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1 : 1,
      endLine: node
        ? file.getLineAndCharacterOfPosition(Math.max(node.getEnd() - 1, node.getStart(file))).line + 1
        : 1,
    };
  }
  function callSource(file: ts.SourceFile, node: ts.Node): SourceRef {
    const start = file.getLineAndCharacterOfPosition(node.getStart(file));
    const end = file.getLineAndCharacterOfPosition(node.getEnd());
    return {
      file: file.fileName.slice(1),
      line: start.line + 1,
      endLine: end.line + 1,
      column: start.character,
      endColumn: end.character,
    };
  }
  const compact = (node: ts.Node, file: ts.SourceFile) => node.getText(file).replace(/\s+/g, " ").slice(0, 150);
  function definition(symbol: ts.Symbol | undefined) {
    return (
      symbol && (symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol).valueDeclaration
    );
  }
  function indexedSource(file: ts.SourceFile) {
    return sources.has(file.fileName) && !/\.d\.ts$/i.test(file.fileName);
  }
  function signatureSurface(node: ts.Node) {
    return (
      ts.isMethodSignature(node) ||
      ts.isCallSignatureDeclaration(node) ||
      ts.isConstructSignatureDeclaration(node) ||
      ts.isIndexSignatureDeclaration(node) ||
      ts.isFunctionTypeNode(node) ||
      ts.isTypeLiteralNode(node)
    );
  }
  function isAbstractMember(node: ts.Node) {
    return (
      (ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node)) &&
      !!node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.AbstractKeyword)
    );
  }
  function bodyDecl(symbol: ts.Symbol) {
    const root = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
    return root.declarations?.find(
      (item): item is ts.FunctionLikeDeclaration => ts.isFunctionLike(item) && "body" in item && !!item.body,
    );
  }
  function implementationOf(decl: ts.Declaration) {
    const name = ts.isFunctionLike(decl) || ts.isMethodSignature(decl) ? decl.name : undefined;
    const symbol = checker.getSymbolAtLocation(name ?? decl);
    if (!symbol) return decl;
    return bodyDecl(symbol) ?? decl;
  }
  function executableDecl(decl: ts.Node | undefined, attempt = new Set<ts.Node>()): ts.Node | undefined {
    if (!decl || attempt.has(decl)) return;
    attempt.add(decl);
    if (!indexedSource(decl.getSourceFile()) || signatureSurface(decl) || isAbstractMember(decl)) return;
    if (ts.isArrowFunction(decl)) return decl;
    if (ts.isFunctionLike(decl)) {
      if ("body" in decl && decl.body) return decl;
      const impl = implementationOf(decl as ts.FunctionLikeDeclaration);
      return impl !== decl && ts.isFunctionLike(impl) && "body" in impl && impl.body ? impl : undefined;
    }
    if (ts.isVariableDeclaration(decl)) {
      return decl.initializer ? executableDecl(decl.initializer, attempt) && decl : undefined;
    }
    if (ts.isPropertyAssignment(decl) || ts.isPropertyDeclaration(decl)) {
      return decl.initializer ? executableDecl(decl.initializer, attempt) && decl : undefined;
    }
    if (ts.isShorthandPropertyAssignment(decl)) {
      return executableDecl(definition(checker.getSymbolAtLocation(decl.name)), attempt);
    }
    return;
  }
  function ambiguousUnionCall(call: ts.CallExpression) {
    const type = checker.getTypeAtLocation(call.expression);
    if (!type.isUnion()) return false;
    let members = 0;
    for (const part of type.types) {
      if (part.getCallSignatures().length) members++;
    }
    return members > 1;
  }
  function callEndpoint(call: ts.CallExpression, symbol: ts.Symbol | undefined) {
    const attempt = new Set<ts.Node>();
    const tryDecl = (decl: ts.Node | undefined) => {
      if (!decl || attempt.has(decl)) return;
      const impl =
        ts.isFunctionLike(decl) || ts.isMethodSignature(decl) ? implementationOf(decl as ts.Declaration) : decl;
      return executableDecl(impl, attempt) ?? executableDecl(decl, attempt);
    };
    if (ambiguousUnionCall(call)) return;
    const fromSignature = tryDecl(checker.getResolvedSignature(call)?.getDeclaration());
    if (fromSignature) return fromSignature;
    const root = symbol && (symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol);
    return tryDecl(root && bodyDecl(root)) ?? tryDecl(root?.valueDeclaration) ?? tryDecl(definition(symbol));
  }
  function conditionsAt(node: ts.Node, file: ts.SourceFile) {
    const conditions: string[] = [];
    for (
      let child = node, parent = node.parent;
      parent && !ts.isFunctionLike(parent);
      child = parent, parent = parent.parent
    ) {
      if (ts.isIfStatement(parent)) {
        if (child === parent.thenStatement) conditions.unshift(compact(parent.expression, file));
        else if (child === parent.elseStatement) conditions.unshift("!(" + compact(parent.expression, file) + ")");
      } else if (ts.isConditionalExpression(parent)) {
        if (child === parent.whenTrue) conditions.unshift(compact(parent.condition, file));
        else if (child === parent.whenFalse) conditions.unshift("!(" + compact(parent.condition, file) + ")");
      } else if (ts.isBinaryExpression(parent) && child === parent.right) {
        if (parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
          conditions.unshift(compact(parent.left, file));
        if (parent.operatorToken.kind === ts.SyntaxKind.BarBarToken)
          conditions.unshift("!(" + compact(parent.left, file) + ")");
      }
    }
    return conditions.length ? conditions : undefined;
  }
  function parentVisibility(node: ts.Node, file: ts.SourceFile) {
    for (let parent = node.parent; parent && !ts.isFunctionLike(parent); parent = parent.parent) {
      if (!ts.isJsxElement(parent) || parent.openingElement === node) continue;
      const tag = parent.openingElement.tagName;
      if (!ts.isIdentifier(tag) || !/^[a-z]/.test(tag.text)) continue;
      const hidden = parent.openingElement.attributes.properties.find(
        (item) => ts.isJsxAttribute(item) && item.name.getText(file) === "hidden",
      );
      if (hidden && ts.isJsxAttribute(hidden)) {
        return (
          "父容器 hidden ← " +
          (hidden.initializer && ts.isJsxExpression(hidden.initializer) && hidden.initializer.expression
            ? compact(hidden.initializer.expression, file)
            : (hidden.initializer?.getText(file) ?? "true"))
        );
      }
    }
  }
  for (const file of sources.values()) {
    const name = file.fileName.slice(1);
    const cached = reusable?.get(name);
    const symbols: StructureSymbol[] = [];
    const routeFactories = new Set(
      file.statements.filter(ts.isImportDeclaration).flatMap((statement) => {
        const { moduleSpecifier, importClause } = statement;
        const bindings = importClause?.namedBindings;
        if (
          !ts.isStringLiteral(moduleSpecifier) ||
          moduleSpecifier.text !== "@tanstack/react-router" ||
          importClause?.isTypeOnly ||
          !bindings ||
          !ts.isNamedImports(bindings)
        )
          return [];
        return bindings.elements
          .filter((item) => !item.isTypeOnly && (item.propertyName ?? item.name).text === "createFileRoute")
          .map((item) => item.name.text);
      }),
    );
    const procedures: NonNullable<StructureFile["procedures"]> = [];
    const add = (
      name: ts.Node,
      kind: StructureSymbol["kind"],
      declaration: ts.Node = name,
      displayName = name.getText(file),
    ) => {
      if (cached) return;
      const source = { ...position(file, declaration), line: position(file, name).line };
      symbols.push({ name: displayName, kind, source });
      if (kind !== "function") return;
      const fn = ts.isVariableDeclaration(declaration) ? declaration.initializer : declaration;
      procedures.push({
        name: displayName,
        line: source.line,
        endLine: source.endLine,
        facts:
          fn && (ts.isFunctionDeclaration(fn) || ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))
            ? scriptFacts(fn, file)
            : undefined,
      });
    };
    for (const stmt of file.statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name) add(stmt.name, "function", stmt);
      else if (ts.isClassDeclaration(stmt) && stmt.name) {
        add(stmt.name, "class", stmt);
        for (const member of stmt.members) {
          if (
            !(
              ts.isMethodDeclaration(member) ||
              ts.isConstructorDeclaration(member) ||
              ts.isGetAccessorDeclaration(member) ||
              ts.isSetAccessorDeclaration(member)
            )
          )
            continue;
          const memberName = ts.isConstructorDeclaration(member) ? "constructor" : member.name.getText(file);
          add(
            ts.isConstructorDeclaration(member) ? member : member.name,
            "function",
            member,
            stmt.name.text + "." + memberName,
          );
        }
      } else if (ts.isTypeAliasDeclaration(stmt) || ts.isInterfaceDeclaration(stmt)) add(stmt.name, "type");
      else if (ts.isVariableStatement(stmt))
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name))
            add(decl.name, decl.initializer && ts.isFunctionLike(decl.initializer) ? "function" : "value", decl);
          if (
            !routeFactories.size ||
            !ts.isIdentifier(decl.name) ||
            decl.name.text !== "Route" ||
            !stmt.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ||
            !decl.initializer ||
            !ts.isCallExpression(decl.initializer)
          )
            continue;
          const factory = decl.initializer.expression;
          if (
            !ts.isCallExpression(factory) ||
            !ts.isIdentifier(factory.expression) ||
            !routeFactories.has(factory.expression.text)
          )
            continue;
          const id = factory.arguments[0];
          if (id && ts.isStringLiteralLike(id) && id.text.startsWith("/")) {
            entries.push({ title: "页面路由 " + id.text, kind: "page", source: position(file, decl) });
          }
        }
    }
    function link(specifier: ts.StringLiteralLike, kind: StructureLink["kind"], description?: string) {
      const value = specifier.text;
      const dest = sources.get(resolve(value, file.fileName)?.resolvedFileName ?? "");
      if (dest === file) return;
      links.push({
        source: position(file, specifier),
        target: dest && position(dest),
        kind,
        label: value,
        details: description ? [description] : undefined,
        unresolved: !dest && (value.startsWith(".") || value.startsWith("/") || value.startsWith("@/")),
      });
    }
    const configExport = /(^|\/)next\.config\.[cm]?[jt]s$/.test(name)
      ? file.statements.find(ts.isExportAssignment)
      : undefined;
    let config = configExport?.expression;
    if (config && ts.isIdentifier(config)) {
      const declaration = checker.getSymbolAtLocation(config)?.valueDeclaration;
      config = declaration && ts.isVariableDeclaration(declaration) ? declaration.initializer : undefined;
    }
    const propertyName = (name: ts.PropertyName | undefined) =>
      name && (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) ? name.text : undefined;
    function visit(node: ts.Node) {
      if (node.parent === config && ts.isMethodDeclaration(node) && propertyName(node.name) === "rewrites") {
        for (const statement of node.body?.statements ?? []) {
          if (
            !ts.isReturnStatement(statement) ||
            !statement.expression ||
            !ts.isArrayLiteralExpression(statement.expression)
          )
            continue;
          for (const rule of statement.expression.elements) {
            if (!ts.isObjectLiteralExpression(rule)) continue;
            const literal = (name: string) => {
              const property = rule.properties.find((item) => propertyName(item.name) === name);
              if (property && ts.isPropertyAssignment(property) && ts.isStringLiteralLike(property.initializer))
                return property.initializer.text;
              return undefined;
            };
            const source = literal("source"),
              destination = literal("destination");
            if (source?.startsWith("/") && destination)
              rewrites.push({ source, destination, evidence: position(file, rule) });
          }
        }
      }
      if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
        const clause = node.importClause;
        const bindings = clause?.namedBindings;
        const onlyType =
          clause?.isTypeOnly ||
          (!clause?.name &&
            bindings &&
            ts.isNamedImports(bindings) &&
            bindings.elements.length > 0 &&
            bindings.elements.every((e) => e.isTypeOnly));
        link(node.moduleSpecifier, onlyType ? "type" : "import", clause?.getText(file));
      } else if (
        ts.isExportDeclaration(node) &&
        node.moduleSpecifier &&
        ts.isStringLiteralLike(node.moduleSpecifier)
      ) {
        link(node.moduleSpecifier, node.isTypeOnly ? "type" : "export", node.exportClause?.getText(file));
      } else if (
        ts.isImportEqualsDeclaration(node) &&
        ts.isExternalModuleReference(node.moduleReference) &&
        node.moduleReference.expression &&
        ts.isStringLiteralLike(node.moduleReference.expression)
      ) {
        link(node.moduleReference.expression, "import", node.name.text);
      } else if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const tag = node.tagName;
        const name = ts.isPropertyAccessExpression(tag) ? tag.name : tag;
        const endpoint =
          ts.isIdentifier(tag) && /^[a-z]/.test(tag.text)
            ? undefined
            : definition(checker.getSymbolAtLocation(name));
        const destination = endpoint?.getSourceFile();
        if (endpoint && destination && sources.has(destination.fileName)) {
          const details = node.attributes.properties.map((prop) => {
            if (ts.isJsxSpreadAttribute(prop)) return "展开属性 ← " + compact(prop.expression, file);
            const name = prop.name.getText(file);
            if (!prop.initializer) return name + " ← true";
            const value = ts.isJsxExpression(prop.initializer) ? prop.initializer.expression : prop.initializer;
            return name + " ← " + (value ? compact(value, file) : "{}");
          });
          const visibility = parentVisibility(node, file);
          if (visibility) details.unshift(visibility);
          links.push({
            source: position(file, node),
            target: position(destination, endpoint),
            kind: "render",
            label: tag.getText(file),
            conditions: conditionsAt(node, file),
            details,
          });
        }
      } else if (ts.isCallExpression(node)) {
        if (ts.isPropertyAccessExpression(node.expression)) {
          const port = inspectData(node, conditionsAt(node, file));
          if (port) ports.push(port);
        }
        const callee = node.expression;
        const symbol = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(callee) ? callee.name : callee);
        const first = node.arguments[0];
        if (
          first &&
          ts.isStringLiteralLike(first) &&
          (callee.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(callee) && callee.text === "require" && !symbol?.declarations?.length))
        ) {
          link(first, "import");
        } else {
          const endpoint = callEndpoint(node, symbol);
          const destination = endpoint?.getSourceFile();
          if (endpoint && destination && indexedSource(destination)) {
            const callable =
              ts.isVariableDeclaration(endpoint) ||
              ts.isPropertyAssignment(endpoint) ||
              ts.isPropertyDeclaration(endpoint)
                ? endpoint.initializer
                : endpoint;
            const args = node.arguments.map((arg, i) => {
              const parameter =
                callable && ts.isFunctionLike(callable)
                  ? callable.parameters[i]?.name.getText(destination)
                  : undefined;
              return (parameter ? parameter + " ← " : "") + compact(arg, file);
            });
            const proofs = node.arguments.flatMap((arg) => {
              if (!ts.isIdentifier(arg)) return [];
              const local = definition(checker.getSymbolAtLocation(arg));
              return local &&
                ts.isVariableDeclaration(local) &&
                local.initializer &&
                local.getSourceFile() === file
                ? [{ label: "参数 " + arg.text + " 的定义", ref: position(file, local) }]
                : [];
            });
            const label =
              node.expression.getText(file) +
              (first && ts.isStringLiteralLike(first) && first.text.startsWith("/")
                ? "(" + compact(first, file) + ")"
                : "");
            links.push({
              source: callSource(file, node),
              target: position(destination, endpoint),
              kind: "call",
              flow: inspectCall(node, callable),
              label,
              conditions: conditionsAt(node, file),
              details: args,
              proofs: proofs.length ? proofs : undefined,
            });
          } else if (
            symbol?.declarations?.some(
              (d) =>
                sources.has(d.getSourceFile().fileName) &&
                (signatureSurface(d) ||
                  isAbstractMember(d) ||
                  ambiguousUnionCall(node) ||
                  ts.isFunctionDeclaration(d)),
            )
          ) {
            links.push({
              kind: "call",
              source: callSource(file, node),
              unresolved: true,
              label: compact(node.expression, file),
              details: ["类型声明或多个签名无法确定可执行实现"],
            });
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(file);
    const language = /\.[cm]?tsx?$/.test(name) ? "TypeScript" : "JavaScript";
    files.push(cached ?? { file: name, language, symbols, procedures });
  }
  const layouts = new Map<string, { file: ts.SourceFile; declaration: ts.Declaration }>();
  const pages: { root: string; folder: string; url: string; source: SourceRef }[] = [];
  for (const [file, text] of Object.entries(settings)) {
    if (!/(^|\/)package\.json$/i.test(file)) continue;
    const manifest = ts.parseConfigFileTextToJson(file, text).config;
    if (typeof (manifest?.dependencies?.next ?? manifest?.devDependencies?.next) === "string") {
      const project = path.dirname("/" + file);
      const root = path.join(project, directories.has(path.join(project, "app")) ? "app" : "src/app");
      for (const script of sources.values()) {
        if (!script.fileName.startsWith(root + "/")) continue;
        const relative = script.fileName.slice(root.length + 1);
        const special = relative.match(/(?:^|\/)(page|layout)\.[jt]sx?$/);
        if (!special) continue;
        const module = checker.getSymbolAtLocation(script);
        const exported = module && checker.getExportsOfModule(module).find((symbol) => symbol.name === "default");
        const declaration = definition(exported);
        if (!declaration || declaration.getSourceFile() !== script) continue;
        const folder = path.dirname(script.fileName);
        const segments = relative.split("/").slice(0, -1);
        if (segments.some((segment) => /^(?:_|@|\(\.\))/i.test(segment) || segment.startsWith("(..)"))) continue;
        if (special[1] === "layout") {
          layouts.set(folder, { file: script, declaration });
        } else {
          const url = "/" + segments.filter((segment) => !/^\(.+\)$/.test(segment)).join("/");
          const source = position(script, declaration);
          entries.push({ title: "页面 " + url, kind: "page", source });
          pages.push({ root, folder, url, source });
        }
      }
    }
    const field =
      typeof manifest?.main === "string" ? "main" : typeof manifest?.module === "string" ? "module" : undefined;
    if (!field) continue;
    const entry = manifest[field];
    const relative = entry.startsWith(".") ? entry : "./" + entry;
    const location = path.resolve(path.dirname("/" + file), relative);
    const target = sources.get(location) ?? sources.get(resolve(relative, "/" + file)?.resolvedFileName ?? "");
    if (target) entries.push({ title: "package.json · " + field, kind: "manifest", source: position(target) });
  }
  const composed = new Set<string>();
  for (const page of pages) {
    let child = page.source;
    let layoutChild = false;
    for (
      let folder = page.folder;
      folder === page.root || folder.startsWith(page.root + "/");
      folder = path.dirname(folder)
    ) {
      const layout = layouts.get(folder);
      if (!layout) continue;
      const source = position(layout.file, layout.declaration);
      const key = JSON.stringify([source.file, child.file]);
      if (!composed.has(key)) {
        composed.add(key);
        const description = layoutChild ? "子布局" : "页面 " + page.url;
        links.push({
          source,
          target: child,
          kind: "render",
          label: "布局承载" + description,
          details: ["children ← " + description, "由 Next.js App Router 的文件约定连接"],
        });
      }
      child = source;
      layoutChild = true;
    }
  }
  const issues = program.getSyntacticDiagnostics().map((diagnostic) => ({
    file: diagnostic.file?.fileName.slice(1) ?? "",
    line: diagnostic.file ? diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1 : 1,
    message: ts.flattenDiagnosticMessageText(diagnostic.messageText, " "),
  }));
  measure?.({
    parseMs: Math.round(parsed - start),
    programMs: Math.round(bound - parsed),
    walkMs: Math.round(performance.now() - bound),
  });
  return { files, links, entries, rewrites, issues, ...(ports.length ? { ports } : {}) };
}

if (parentPort && workerData?.type === "architecture") {
  let timing: ScriptTiming | undefined;
  const { issues, ...structure } = scriptStructure(
    workerData.files,
    workerData.settings,
    parseScript,
    undefined,
    (result) => {
      timing = result;
    },
  );
  parentPort.postMessage({ structure, issues, timing } satisfies IndexResult & { timing?: ScriptTiming });
}
