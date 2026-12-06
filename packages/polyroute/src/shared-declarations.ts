import { createHash } from "node:crypto";
import { parseAst } from "vite";
import { PolyrouteError } from "./errors.js";

// Each route's bindings embed their own copy of jco's runtime: about 250
// top-level functions and constants, the same text in every route. A build
// moves the ones that can't reach per-route state into modules keyed by their
// content, so the server bundle carries one copy, however many routes use it.
//
// A declaration is shared when it's a function, or a `const` that holds a
// primitive, a function, or a frozen object of those, that nothing in the
// bindings reassigns or adds properties to, and when everything it refers to
// is shared too. jco keeps each instance's state in objects `instantiate`
// creates, so a shared declaration behaves the same in every route.
//
// A module's key hashes its text and the keys of the modules it imports, so
// two routes share a module only when its code and everything it reaches are
// the same text. Declarations that refer to each other share one module.

/** Bump when the shape of a shared module changes. */
const FORMAT = 1;

interface Node {
  type: string;
  start: number;
  end: number;
  [key: string]: unknown;
}

export interface SharedDeclarations {
  /** The route's own bindings, which import the declarations they share. */
  code: string;
  /** The modules declaring what the bindings share, by key. */
  modules: Map<string, string>;
}

interface Statement {
  node: Node;
  text: string;
  names: string[];
  /** Other top-level declarations this statement refers to. */
  refs: Set<Statement>;
  /** The key of the module that declares it, once it's in one. */
  key?: string;
}

export function shareDeclarations(
  bindings: string,
  label: string,
  moduleId: (key: string) => string,
): SharedDeclarations {
  let program: { body: Node[] };
  try {
    program = parseAst(bindings) as unknown as { body: Node[] };
  } catch (error) {
    throw new PolyrouteError(
      "BUILD_FAILED",
      `polyroute couldn't parse the bindings of \`${label}\`: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const statements = program.body.map((node): Statement => ({
    node,
    text: bindings.slice(node.start, node.end),
    names: declaredNames(node),
    refs: new Set(),
  }));
  const owner = new Map<string, Statement>();
  for (const statement of statements) {
    for (const name of statement.names) owner.set(name, statement);
  }
  for (const statement of statements) {
    walk(statement.node, null, null, (child, parent, key) => {
      if (child.type !== "Identifier" || !isReference(parent, key)) return;
      const declaration = owner.get(child.name as string);
      if (declaration !== undefined && declaration !== statement) statement.refs.add(declaration);
    });
  }

  const mutated = mutatedNames(statements.map((statement) => statement.node));
  const shared = new Set(
    statements.filter(
      (statement) =>
        isShareable(statement.node) && statement.names.every((name) => !mutated.has(name)),
    ),
  );
  // Drop each declaration that refers to one that isn't shared, until none do.
  for (let changed = true; changed;) {
    changed = false;
    for (const statement of shared) {
      if ([...statement.refs].some((declaration) => !shared.has(declaration))) {
        shared.delete(statement);
        changed = true;
      }
    }
  }
  // Constants and aliases are copied into each module that uses them rather
  // than given modules of their own. The bundler prints a comment naming each
  // module, which would cost more than the constant.
  const copied = new Set([...shared].filter((statement) => isCopyable(statement.node)));
  const moved = [...shared].filter((statement) => !copied.has(statement));

  const modules = new Map<string, string>();
  for (const group of stronglyConnected(moved, (statement) => reached(statement, copied))) {
    const inside = new Set(group);
    const body = [...group, ...copies(group, copied)].sort((a, b) => a.node.start - b.node.start);
    const imports = importLines(body, inside, moduleId);
    const texts = body.map((statement) => statement.text);
    const key = createHash("sha256")
      .update(`${FORMAT}\0${texts.join("\0")}\0${imports.join("\0")}`)
      .digest("hex")
      .slice(0, 20);
    for (const statement of group) statement.key = key;
    if (modules.has(key)) continue;
    const names = body
      .filter((statement) => inside.has(statement))
      .flatMap((statement) => statement.names);
    modules.set(key, [...imports, ...texts, `export { ${names.join(", ")} };`, ""].join("\n"));
  }

  // The route keeps everything else where it was, copied constants included.
  const parts: string[] = [];
  let from = 0;
  for (const statement of moved.sort((a, b) => a.node.start - b.node.start)) {
    parts.push(bindings.slice(from, statement.node.start));
    from = statement.node.end;
  }
  parts.push(bindings.slice(from));
  const kept = new Set(statements.filter((statement) => statement.key === undefined));
  const imports = importLines([...kept], kept, moduleId);
  return { code: [...imports, parts.join("")].join("\n"), modules };
}

/** The moved declarations `statement` refers to, directly or through copied ones. */
function reached(statement: Statement, copied: ReadonlySet<Statement>): Statement[] {
  const found = new Set<Statement>();
  const seen = new Set<Statement>([statement]);
  const pending = [...statement.refs];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (seen.has(next)) continue;
    seen.add(next);
    if (copied.has(next)) pending.push(...next.refs);
    else found.add(next);
  }
  return [...found];
}

/** The copied declarations `group` refers to, directly or through each other. */
function copies(group: Statement[], copied: ReadonlySet<Statement>): Statement[] {
  const found = new Set<Statement>();
  const pending = group.flatMap((statement) => [...statement.refs]);
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (!copied.has(next) || found.has(next)) continue;
    found.add(next);
    pending.push(...next.refs);
  }
  return [...found];
}

/** `import` statements for what `body` refers to in modules other than its own. */
function importLines(
  body: Statement[],
  own: ReadonlySet<Statement>,
  moduleId: (key: string) => string,
): string[] {
  const byKey = new Map<string, Set<string>>();
  for (const statement of body) {
    for (const declaration of statement.refs) {
      if (own.has(declaration) || declaration.key === undefined) continue;
      const names = byKey.get(declaration.key) ?? new Set();
      for (const name of declaration.names) names.add(name);
      byKey.set(declaration.key, names);
    }
  }
  return [...byKey]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(
      ([key, names]) =>
        `import { ${[...names].sort().join(", ")} } from ${JSON.stringify(moduleId(key))};`,
    );
}

function isShareable(node: Node): boolean {
  // `import.meta` and `new.target` mean something else in another module.
  let meta = false;
  walk(node, null, null, (child) => {
    if (child.type === "MetaProperty") meta = true;
  });
  if (meta) return false;
  if (node.type === "FunctionDeclaration") return true;
  if (node.type !== "VariableDeclaration" || node.kind !== "const") return false;
  return (node.declarations as Node[]).every(
    (declarator) =>
      (declarator.id as Node).type === "Identifier" &&
      declarator.init != null &&
      isInert(declarator.init as Node),
  );
}

/** Whether a `const` holds a constant or another name for a declaration. */
function isCopyable(node: Node): boolean {
  return (
    node.type === "VariableDeclaration" &&
    (node.declarations as Node[]).every((declarator) => isConstant(declarator.init as Node))
  );
}

function isConstant(node: Node): boolean {
  switch (node.type) {
    case "Literal":
    case "Identifier":
      return true;
    case "TemplateLiteral":
      return (node.expressions as Node[]).length === 0;
    case "UnaryExpression":
      return node.operator !== "delete" && isConstant(node.argument as Node);
    case "BinaryExpression":
    case "LogicalExpression":
      return isConstant(node.left as Node) && isConstant(node.right as Node);
    default:
      return false;
  }
}

// Conversions that always return a primitive.
const PRIMITIVE_CALLS = new Set(["Boolean", "Number", "String"]);

/** Whether a `const` initializer holds no state a route could change. */
function isInert(node: Node): boolean {
  switch (node.type) {
    case "Literal":
    case "Identifier":
    case "ArrowFunctionExpression":
    case "FunctionExpression":
      return true;
    case "TemplateLiteral":
      return (node.expressions as Node[]).every(isInert);
    case "UnaryExpression":
      return node.operator !== "delete" && isInert(node.argument as Node);
    case "BinaryExpression":
    case "LogicalExpression":
      return isInert(node.left as Node) && isInert(node.right as Node);
    case "ConditionalExpression":
      return [node.test, node.consequent, node.alternate].every((part) => isInert(part as Node));
    case "CallExpression": {
      const callee = node.callee as Node;
      const args = node.arguments as Node[];
      if (callee.type === "Identifier" && PRIMITIVE_CALLS.has(callee.name as string)) {
        return args.every(isRead);
      }
      const [object] = args;
      return (
        isMember(callee, "Object", "freeze") &&
        args.length === 1 &&
        object?.type === "ObjectExpression" &&
        (object.properties as Node[]).every(
          (property) =>
            property.type === "Property" &&
            property.computed !== true &&
            isInert(property.value as Node),
        )
      );
    }
    default:
      return false;
  }
}

/** Whether an expression only reads values. */
function isRead(node: Node): boolean {
  switch (node.type) {
    case "Literal":
    case "Identifier":
      return true;
    case "ChainExpression":
      return isRead(node.expression as Node);
    case "MemberExpression":
      return (
        isRead(node.object as Node) && (node.computed !== true || isRead(node.property as Node))
      );
    default:
      return false;
  }
}

function isMember(node: Node, object: string, property: string): boolean {
  return (
    node.type === "MemberExpression" &&
    node.computed !== true &&
    (node.object as Node).type === "Identifier" &&
    (node.object as Node).name === object &&
    (node.property as Node).name === property
  );
}

function declaredNames(node: Node): string[] {
  switch (node.type) {
    case "FunctionDeclaration":
    case "ClassDeclaration":
      return node.id == null ? [] : [(node.id as Node).name as string];
    case "VariableDeclaration":
      return (node.declarations as Node[]).flatMap((declarator) =>
        patternNames(declarator.id as Node),
      );
    case "ImportDeclaration":
      return (node.specifiers as Node[]).map(
        (specifier) => (specifier.local as Node).name as string,
      );
    case "ExportNamedDeclaration":
    case "ExportDefaultDeclaration":
      return node.declaration == null ? [] : declaredNames(node.declaration as Node);
    default:
      return [];
  }
}

function patternNames(node: Node): string[] {
  switch (node.type) {
    case "Identifier":
      return [node.name as string];
    case "ObjectPattern":
      return (node.properties as Node[]).flatMap((property) =>
        patternNames(
          (property.type === "RestElement" ? property.argument : property.value) as Node,
        ),
      );
    case "ArrayPattern":
      return (node.elements as (Node | null)[]).flatMap((element) =>
        element === null ? [] : patternNames(element),
      );
    case "RestElement":
      return patternNames(node.argument as Node);
    case "AssignmentPattern":
      return patternNames(node.left as Node);
    case "MemberExpression":
      return rootName(node);
    default:
      return [];
  }
}

function rootName(node: Node): string[] {
  let object = node;
  while (object.type === "MemberExpression" || object.type === "ChainExpression") {
    object = (object.type === "ChainExpression" ? object.expression : object.object) as Node;
  }
  return object.type === "Identifier" ? [object.name as string] : [];
}

const MUTATING_CALLS = new Map<string, ReadonlySet<string>>([
  [
    "Object",
    new Set([
      "assign",
      "defineProperty",
      "defineProperties",
      "setPrototypeOf",
      "freeze",
      "seal",
      "preventExtensions",
    ]),
  ],
  [
    "Reflect",
    new Set(["set", "defineProperty", "deleteProperty", "setPrototypeOf", "preventExtensions"]),
  ],
]);

/**
 * Names anything in the bindings assigns, or whose properties it assigns,
 * deletes, or defines. Shadowing isn't tracked, so a local that shares a name
 * with a top-level declaration keeps that declaration in the route.
 */
function mutatedNames(body: Node[]): Set<string> {
  const names = new Set<string>();
  const add = (target: Node) => {
    for (const name of patternNames(target)) names.add(name);
  };
  for (const node of body) {
    walk(node, null, null, (child) => {
      switch (child.type) {
        case "AssignmentExpression":
          add(child.left as Node);
          break;
        case "UpdateExpression":
          add(child.argument as Node);
          break;
        case "UnaryExpression":
          if (child.operator === "delete") add(child.argument as Node);
          break;
        case "ForInStatement":
        case "ForOfStatement":
          if ((child.left as Node).type !== "VariableDeclaration") add(child.left as Node);
          break;
        case "CallExpression": {
          const callee = child.callee as Node;
          const [target] = child.arguments as Node[];
          if (
            callee.type === "MemberExpression" &&
            callee.computed !== true &&
            (callee.object as Node).type === "Identifier" &&
            MUTATING_CALLS.get((callee.object as Node).name as string)?.has(
              (callee.property as Node).name as string,
            ) === true &&
            target !== undefined
          ) {
            for (const name of rootName(target)) names.add(name);
          }
          break;
        }
      }
    });
  }
  return names;
}

function isReference(parent: Node | null, key: string | null): boolean {
  switch (parent?.type) {
    case "MemberExpression":
      return key !== "property" || parent.computed === true;
    case "Property":
    case "MethodDefinition":
    case "PropertyDefinition":
    case "AccessorProperty":
      return key !== "key" || parent.computed === true;
    case "LabeledStatement":
    case "BreakStatement":
    case "ContinueStatement":
      return key !== "label";
    case "MetaProperty":
      return false;
    default:
      return true;
  }
}

const SKIPPED_KEYS = new Set(["type", "start", "end", "loc", "range"]);

function walk(
  value: unknown,
  parent: Node | null,
  key: string | null,
  enter: (node: Node, parent: Node | null, key: string | null) => void,
): void {
  if (Array.isArray(value)) {
    for (const item of value) walk(item, parent, key, enter);
    return;
  }
  if (value === null || typeof value !== "object" || typeof (value as Node).type !== "string") {
    return;
  }
  const node = value as Node;
  enter(node, parent, key);
  for (const child of Object.keys(node)) {
    if (!SKIPPED_KEYS.has(child)) walk(node[child], node, child, enter);
  }
}

/**
 * Tarjan's algorithm. Returns the groups of statements that reach each other,
 * each group after every group it reaches.
 */
function stronglyConnected(
  statements: Statement[],
  edges: (statement: Statement) => Statement[],
): Statement[][] {
  const index = new Map<Statement, number>();
  const low = new Map<Statement, number>();
  const stack: Statement[] = [];
  const onStack = new Set<Statement>();
  const groups: Statement[][] = [];
  const visit = (statement: Statement) => {
    const own = index.size;
    index.set(statement, own);
    low.set(statement, own);
    stack.push(statement);
    onStack.add(statement);
    for (const target of edges(statement)) {
      if (!index.has(target)) {
        visit(target);
        low.set(statement, Math.min(low.get(statement)!, low.get(target)!));
      } else if (onStack.has(target)) {
        low.set(statement, Math.min(low.get(statement)!, index.get(target)!));
      }
    }
    if (low.get(statement) !== own) return;
    const group: Statement[] = [];
    let member: Statement;
    do {
      member = stack.pop()!;
      onStack.delete(member);
      group.push(member);
    } while (member !== statement);
    groups.push(group);
  };
  for (const statement of statements) if (!index.has(statement)) visit(statement);
  return groups;
}
