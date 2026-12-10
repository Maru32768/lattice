import { transformSync, traverse, types as t, type NodePath } from "@babel/core";
import { reactCompilerPreset } from "@vitejs/plugin-react";
import type { Logger } from "babel-plugin-react-compiler";

export const HARMFUL_PRUNE_PASSES = new Set(["FlattenScopesWithHooksOrUseHIR", "PruneAlwaysInvalidatingScopes"]);

export interface PrunedScopeEntry {
  file: string;
  fnName: string;
  fnLine: number;
  pass: string;
  startLine: number;
  endLine: number;
  firstLine: string;
  key: string;
}

export interface PrunedAllowlistDiff {
  unexpected: PrunedScopeEntry[];
  stale: { key: string; allowed: number; actual: number }[];
  matchedCount: number;
}

/**
 * Compares observed pruned scopes against per-key allowed counts so duplicate scopes sharing a
 * key (e.g. a second `<>` scope in the same function) fail lint instead of collapsing into a Set.
 */
export function diffPrunedAllowlist(entries: PrunedScopeEntry[], allowlist: ReadonlyMap<string, number>): PrunedAllowlistDiff {
  const byKey = new Map<string, PrunedScopeEntry[]>();
  for (const entry of entries) {
    let list = byKey.get(entry.key);
    if (!list) {
      list = [];
      byKey.set(entry.key, list);
    }
    list.push(entry);
  }
  const unexpected: PrunedScopeEntry[] = [];
  let matchedCount = 0;
  for (const [key, list] of byKey) {
    const allowed = allowlist.get(key) ?? 0;
    matchedCount += Math.min(list.length, allowed);
    if (list.length > allowed) {
      unexpected.push(...list.slice(allowed));
    }
  }
  const stale: { key: string; allowed: number; actual: number }[] = [];
  for (const [key, allowed] of allowlist) {
    const actual = byKey.get(key)?.length ?? 0;
    if (actual < allowed) {
      stale.push({ key, allowed, actual });
    }
  }
  return { unexpected, stale, matchedCount };
}

export interface FileAnalysis {
  file: string;
  compiled: number;
  skipped: string[];
  prunedScopes: PrunedScopeEntry[];
  /** Functions where `prunedMemoBlocks > 0` yet `debugLogIRs` exposed no `pruned-scope` node (signals compiler IR drift). */
  unexplainedPruned: string[];
  ast: t.File | null;
}

interface RawScope {
  id?: number;
  loc?: { start?: { line: number }; end?: { line: number } } | symbol;
}

interface RawPrunedInfo {
  pass: string;
  loc: RawScope["loc"];
}

interface DebugLogEvent {
  kind?: string;
  name?: string;
  value?: { body?: unknown };
}

function findPrunedScopesInIR(root: unknown): Map<number, RawScope> {
  const seen = new WeakSet<object>();
  const found = new Map<number, RawScope>();
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const v = stack.pop();
    if (v === null || typeof v !== "object") {
      continue;
    }
    if (seen.has(v)) {
      continue;
    }
    seen.add(v);
    if (v instanceof Map) {
      for (const x of v.values()) {
        stack.push(x);
      }
      continue;
    }
    if (v instanceof Set) {
      for (const x of v) {
        stack.push(x);
      }
      continue;
    }
    if (Array.isArray(v)) {
      for (const x of v) {
        stack.push(x);
      }
      continue;
    }
    const obj = v as Record<string, unknown>;
    if (obj.kind === "pruned-scope" && obj.scope && typeof obj.scope === "object") {
      const scope = obj.scope as RawScope;
      if (typeof scope.id === "number") {
        found.set(scope.id, scope);
      }
    }
    for (const key of Object.keys(obj)) {
      if (key === "env") {
        continue;
      }
      stack.push(obj[key]);
    }
  }
  return found;
}

function firstSourceLine(lines: string[], lineNumber: number): string {
  const raw = lines[lineNumber - 1] ?? "";
  return raw.trim().slice(0, 120);
}

function compilerPreset(logger: Logger) {
  return reactCompilerPreset({ logger, panicThreshold: "none" }).preset;
}

/**
 * Compiles `src` with the same React Compiler preset as Vite (`vite.config.ts`) and collects
 * compile errors, harmful pruned reactive scopes, and optionally the compiled Babel AST.
 */
export function analyzeFile(file: string, src: string, options: { ast?: boolean } = {}): FileAnalysis {
  const normFile = file.replaceAll("\\", "/");
  const lines = src.split(/\r?\n/);
  const skipped: string[] = [];
  const prunedScopes: PrunedScopeEntry[] = [];
  const unexplainedPruned: string[] = [];
  let compiled = 0;

  let cur: { pruned: Map<number, RawPrunedInfo>; last: Set<number> } | null = null;
  const logger = {
    logEvent(_filename: string | null, e: Parameters<Logger["logEvent"]>[1]) {
      if (e.kind === "CompileSuccess") {
        compiled++;
        const fnName = e.fnName ?? "<anonymous>";
        const fnLine = e.fnLoc?.start.line ?? 0;
        const surviving = cur ? [...cur.pruned.entries()].filter(([id]) => cur!.last.has(id)) : [];
        if (e.prunedMemoBlocks > 0 && surviving.length === 0) {
          unexplainedPruned.push(`${normFile}:${fnLine} ${fnName} (prunedMemoBlocks=${e.prunedMemoBlocks})`);
        }
        for (const [, info] of surviving) {
          if (!HARMFUL_PRUNE_PASSES.has(info.pass)) {
            continue;
          }
          const loc = typeof info.loc === "object" && info.loc?.start && info.loc?.end ? info.loc : null;
          const startLine = loc?.start?.line ?? fnLine;
          const endLine = loc?.end?.line ?? startLine;
          const firstLine = firstSourceLine(lines, startLine);
          prunedScopes.push({
            file: normFile,
            fnName,
            fnLine,
            pass: info.pass,
            startLine,
            endLine,
            firstLine,
            key: `${normFile}::${fnName}::${info.pass}::${firstLine}`,
          });
        }
        cur = null;
      } else if (e.kind === "CompileError" || e.kind === "PipelineError") {
        const reason = e.kind === "CompileError" ? e.detail.reason : e.data;
        skipped.push(`${normFile}:${e.fnLoc?.start.line ?? "?"} ${reason}`);
        cur = null;
      }
    },
    debugLogIRs(v: DebugLogEvent) {
      if (v.name === "EnvironmentConfig") {
        cur = { pruned: new Map(), last: new Set() };
        return;
      }
      if (!cur || (v.kind !== "hir" && v.kind !== "reactive")) {
        return;
      }
      const found = findPrunedScopesInIR(v.value?.body);
      for (const [id, scope] of found) {
        if (!cur.pruned.has(id)) {
          cur.pruned.set(id, { pass: v.name ?? "unknown", loc: scope.loc });
        }
      }
      cur.last = new Set(found.keys());
    },
  } as unknown as Logger;

  const transformed = transformSync(src, {
    filename: normFile,
    babelrc: false,
    configFile: false,
    ast: Boolean(options.ast),
    code: false,
    parserOpts: { plugins: normFile.endsWith(".tsx") ? ["typescript", "jsx"] : ["typescript"] },
    presets: [compilerPreset(logger)],
  });

  return {
    file: normFile,
    compiled,
    skipped,
    prunedScopes,
    unexplainedPruned,
    ast: transformed?.ast ?? null,
  };
}

function findNamedFunction(ast: t.File, fnName: string): NodePath<t.Function> {
  let found: NodePath<t.Function> | null = null;
  traverse(ast, {
    FunctionDeclaration(path) {
      if (path.node.id?.name === fnName) {
        found = path;
        path.stop();
      }
    },
    VariableDeclarator(path) {
      if (t.isIdentifier(path.node.id, { name: fnName })) {
        const init = path.get("init");
        if (init.isFunction()) {
          found = init;
          path.stop();
        }
      }
    },
  });
  if (!found) {
    throw new Error(`Function ${fnName} not found in compiled AST`);
  }
  return found;
}

/** Resolves the compiler runtime cache array binding (e.g. `const $ = _c(42)`). */
function findCacheVarName(ast: t.File, fnPath: NodePath<t.Function>): string {
  const runtimeC = new Set<string>();
  for (const stmt of ast.program.body) {
    if (t.isImportDeclaration(stmt) && stmt.source.value === "react/compiler-runtime") {
      for (const spec of stmt.specifiers) {
        if (t.isImportSpecifier(spec) && t.isIdentifier(spec.imported, { name: "c" })) {
          runtimeC.add(spec.local.name);
        }
      }
    }
  }
  const body = fnPath.node.body;
  if (!t.isBlockStatement(body)) {
    throw new Error("Expected block body in compiled function");
  }
  for (const stmt of body.body) {
    if (!t.isVariableDeclaration(stmt)) {
      continue;
    }
    for (const decl of stmt.declarations) {
      if (
        t.isIdentifier(decl.id) &&
        t.isCallExpression(decl.init) &&
        t.isIdentifier(decl.init.callee) &&
        runtimeC.has(decl.init.callee.name) &&
        decl.init.arguments.length === 1 &&
        t.isNumericLiteral(decl.init.arguments[0])
      ) {
        return decl.id.name;
      }
    }
  }
  throw new Error("React Compiler cache binding (react/compiler-runtime c) not found");
}

function isCacheSlotMember(node: t.Node | null | undefined, cacheVar: string): number | null {
  if (t.isMemberExpression(node) && node.computed && t.isIdentifier(node.object, { name: cacheVar }) && t.isNumericLiteral(node.property)) {
    return node.property.value;
  }
  return null;
}

function expressionReadsCache(expr: t.Node, cacheVar: string): boolean {
  let reads = false;
  traverse(expr, {
    noScope: true,
    MemberExpression(path) {
      if (isCacheSlotMember(path.node, cacheVar) !== null) {
        reads = true;
        path.stop();
      }
    },
  });
  return reads;
}

/** Finds the local variable receiving `exprPath`'s value (either `x = expr` or `const x = expr`). */
function assignedVarOf(exprPath: NodePath): string | null {
  const parent = exprPath.parentPath;
  if (!parent) {
    return null;
  }
  if (parent.isAssignmentExpression() && parent.node.right === exprPath.node && t.isIdentifier(parent.node.left)) {
    return parent.node.left.name;
  }
  if (parent.isVariableDeclarator() && parent.node.init === exprPath.node && t.isIdentifier(parent.node.id)) {
    return parent.node.id.name;
  }
  return null;
}

function isStoredAndReusedInGuard(ifStmt: t.IfStatement, cacheVar: string, resultVar: string | null, exprNode: t.Node): boolean {
  const storedSlots = new Set<number>();
  const collectStores = (node: t.Node) => {
    traverse(node, {
      noScope: true,
      AssignmentExpression(path) {
        const slot = isCacheSlotMember(path.node.left, cacheVar);
        if (slot === null) {
          return;
        }
        if ((resultVar !== null && t.isIdentifier(path.node.right, { name: resultVar })) || path.node.right === exprNode) {
          storedSlots.add(slot);
        }
      },
    });
  };
  collectStores(ifStmt.consequent);
  if (storedSlots.size === 0 || !ifStmt.alternate) {
    return false;
  }
  let reused = false;
  traverse(ifStmt.alternate, {
    noScope: true,
    AssignmentExpression(path) {
      const slot = isCacheSlotMember(path.node.right, cacheVar);
      if (slot !== null && storedSlots.has(slot) && (resultVar === null || t.isIdentifier(path.node.left, { name: resultVar }))) {
        reused = true;
        path.stop();
      }
    },
  });
  return reused;
}

/**
 * Verifies that `targetPath` sits inside the miss branch (`consequent`) of a memo cache guard
 * within the same function (never crossing into nested callbacks) and that its output is saved
 * to a cache slot and read back on the hit branch (`alternate`).
 */
function verifyGuardedInSameFunction(targetPath: NodePath, fnPath: NodePath<t.Function>, cacheVar: string): boolean {
  const resultVar = assignedVarOf(targetPath);
  let cur: NodePath | null = targetPath;
  while (cur && cur !== fnPath) {
    const parent: NodePath | null = cur.parentPath;
    if (!parent) {
      break;
    }
    if (parent.isFunction() && parent !== fnPath) {
      return false;
    }
    if (parent.isIfStatement() && parent.node.consequent === cur.node) {
      if (expressionReadsCache(parent.node.test, cacheVar) && isStoredAndReusedInGuard(parent.node, cacheVar, resultVar, targetPath.node)) {
        return true;
      }
    }
    cur = parent;
  }
  return false;
}

function callbackProducesJsx(callbackNode: t.Node, ast: t.File, fnPath: NodePath<t.Function>, jsxName: string): boolean {
  const hasJsx = (root: t.Node): boolean => {
    let matched = false;
    traverse(root, {
      noScope: true,
      JSXOpeningElement(path) {
        if (t.isJSXIdentifier(path.node.name, { name: jsxName })) {
          matched = true;
          path.stop();
        }
      },
    });
    return matched;
  };
  const seen = new Set<string>();
  const resolve = (node: t.Node | null | undefined): boolean => {
    if (!node) {
      return false;
    }
    if (t.isFunction(node)) {
      return hasJsx(node);
    }
    if (!t.isIdentifier(node)) {
      return false;
    }
    const name = node.name;
    if (seen.has(name)) {
      return false;
    }
    seen.add(name);

    const candidates: t.Node[] = [];
    fnPath.traverse({
      Function(nested) {
        if (nested !== fnPath) {
          if (nested.isFunctionDeclaration() && nested.node.id?.name === name) {
            candidates.push(nested.node);
          }
          nested.skip();
        }
      },
      AssignmentExpression(path) {
        if (t.isIdentifier(path.node.left, { name })) {
          candidates.push(path.node.right);
        }
      },
      VariableDeclarator(path) {
        if (t.isIdentifier(path.node.id, { name }) && path.node.init) {
          candidates.push(path.node.init);
        }
      },
    });
    for (const stmt of ast.program.body) {
      if (t.isFunctionDeclaration(stmt) && stmt.id?.name === name) {
        candidates.push(stmt);
      } else if (t.isVariableDeclaration(stmt)) {
        for (const decl of stmt.declarations) {
          if (t.isIdentifier(decl.id, { name }) && decl.init) {
            candidates.push(decl.init);
          }
        }
      }
    }
    return candidates.some((c) => resolve(c));
  };
  return resolve(callbackNode);
}

export type MemoTarget = { kind: "call"; callee: string } | { kind: "mapJsx"; object: string; jsxName: string } | { kind: "jsx"; jsxName: string };

export interface MemoCheckResult {
  label: string;
  ok: boolean;
  reason?: string;
}

/**
 * Checks in compiled AST form that every target operation inside `fnName` is unambiguously found
 * and executes inside a same-function memo cache guard whose result is cached and reused.
 */
export function inspectMemoizedTargets(file: string, src: string, fnName: string, targets: MemoTarget[]): MemoCheckResult[] {
  const analysis = analyzeFile(file, src, { ast: true });
  if (analysis.skipped.length > 0) {
    throw new Error(`React Compiler skipped ${file}: ${analysis.skipped.join("; ")}`);
  }
  if (!analysis.ast) {
    throw new Error(`Compiled AST missing for ${file}`);
  }
  const fnPath = findNamedFunction(analysis.ast, fnName);
  const cacheVar = findCacheVarName(analysis.ast, fnPath);

  return targets.map((target) => {
    const matches: NodePath[] = [];
    if (target.kind === "call") {
      fnPath.traverse({
        Function(nested) {
          if (nested !== fnPath) {
            nested.skip();
          }
        },
        CallExpression(path) {
          if (t.isIdentifier(path.node.callee, { name: target.callee })) {
            matches.push(path);
          }
        },
      });
    } else if (target.kind === "mapJsx") {
      fnPath.traverse({
        Function(nested) {
          if (nested !== fnPath) {
            nested.skip();
          }
        },
        CallExpression(path) {
          if (
            t.isMemberExpression(path.node.callee) &&
            !path.node.callee.computed &&
            t.isIdentifier(path.node.callee.object, { name: target.object }) &&
            t.isIdentifier(path.node.callee.property, { name: "map" }) &&
            path.node.arguments.length >= 1 &&
            callbackProducesJsx(path.node.arguments[0], analysis.ast!, fnPath, target.jsxName)
          ) {
            matches.push(path);
          }
        },
      });
    } else {
      fnPath.traverse({
        Function(nested) {
          if (nested !== fnPath) {
            nested.skip();
          }
        },
        JSXElement(path) {
          if (t.isJSXIdentifier(path.node.openingElement.name, { name: target.jsxName })) {
            matches.push(path);
          }
        },
      });
    }

    const label =
      target.kind === "call" ? `${target.callee}()` : target.kind === "mapJsx" ? `${target.object}.map(<${target.jsxName}>)` : `<${target.jsxName}>`;
    if (matches.length !== 1) {
      return { label, ok: false, reason: `expected 1 occurrence in ${fnName}, found ${matches.length}` };
    }
    const ok = verifyGuardedInSameFunction(matches[0], fnPath, cacheVar);
    return ok ? { label, ok: true } : { label, ok: false, reason: `${label} is not cached and reused inside a same-function memo guard` };
  });
}

function isAlwaysFreshAlloc(node: t.Node | null | undefined): boolean {
  if (!node) {
    return false;
  }
  if (
    t.isArrowFunctionExpression(node) ||
    t.isFunctionExpression(node) ||
    t.isObjectExpression(node) ||
    t.isArrayExpression(node) ||
    t.isJSXElement(node) ||
    t.isJSXFragment(node) ||
    t.isNewExpression(node)
  ) {
    return true;
  }
  if (t.isConditionalExpression(node)) {
    return isAlwaysFreshAlloc(node.consequent) || isAlwaysFreshAlloc(node.alternate);
  }
  if (t.isLogicalExpression(node)) {
    return isAlwaysFreshAlloc(node.left) || isAlwaysFreshAlloc(node.right);
  }
  if (t.isTSAsExpression(node) || t.isTSTypeAssertion(node) || t.isParenthesizedExpression(node)) {
    return isAlwaysFreshAlloc(node.expression);
  }
  return false;
}

export interface BoundaryAuditResult {
  jsxGuarded: boolean;
  unstableProps: string[];
}

/**
 * Verifies that `<boundaryJsx>` inside `fnName` is itself memo-guarded and receives no prop
 * allocated freshly on every render (either inline or via a variable bound inside a pruned scope
 * outside any memo guard).
 */
export function inspectBoundaryProps(file: string, src: string, fnName: string, boundaryJsx: string): BoundaryAuditResult {
  const analysis = analyzeFile(file, src, { ast: true });
  if (analysis.skipped.length > 0) {
    throw new Error(`React Compiler skipped ${file}: ${analysis.skipped.join("; ")}`);
  }
  if (!analysis.ast) {
    throw new Error(`Compiled AST missing for ${file}`);
  }
  const fnPath = findNamedFunction(analysis.ast, fnName);
  const cacheVar = findCacheVarName(analysis.ast, fnPath);

  // Collect variables bound to fresh allocations outside any memo guard in the compiled output.
  const unstableVars = new Set<string>();
  const recordIfUnstable = (name: string, initPath: NodePath) => {
    if (isAlwaysFreshAlloc(initPath.node) && !verifyGuardedInSameFunction(initPath, fnPath, cacheVar)) {
      unstableVars.add(name);
    }
  };
  fnPath.traverse({
    Function(nested) {
      if (nested !== fnPath) {
        if (nested.isFunctionDeclaration() && nested.node.id && !verifyGuardedInSameFunction(nested, fnPath, cacheVar)) {
          unstableVars.add(nested.node.id.name);
        }
        nested.skip();
      }
    },
    VariableDeclarator(path) {
      if (t.isIdentifier(path.node.id) && path.node.init) {
        recordIfUnstable(path.node.id.name, path.get("init") as NodePath);
      }
    },
    AssignmentExpression(path) {
      if (t.isIdentifier(path.node.left)) {
        recordIfUnstable(path.node.left.name, path.get("right"));
      }
    },
  });

  // Propagate simple aliases (`const b = a`).
  let changed = true;
  while (changed) {
    changed = false;
    fnPath.traverse({
      Function(nested) {
        if (nested !== fnPath) {
          nested.skip();
        }
      },
      VariableDeclarator(path) {
        if (t.isIdentifier(path.node.id) && t.isIdentifier(path.node.init) && unstableVars.has(path.node.init.name) && !unstableVars.has(path.node.id.name)) {
          unstableVars.add(path.node.id.name);
          changed = true;
        }
      },
      AssignmentExpression(path) {
        if (
          t.isIdentifier(path.node.left) &&
          t.isIdentifier(path.node.right) &&
          unstableVars.has(path.node.right.name) &&
          !unstableVars.has(path.node.left.name)
        ) {
          unstableVars.add(path.node.left.name);
          changed = true;
        }
      },
    });
  }

  let boundaryPath: NodePath<t.JSXElement> | null = null;
  fnPath.traverse({
    Function(nested) {
      if (nested !== fnPath) {
        nested.skip();
      }
    },
    JSXElement(path) {
      if (t.isJSXIdentifier(path.node.openingElement.name, { name: boundaryJsx })) {
        if (boundaryPath !== null) {
          throw new Error(`Expected single <${boundaryJsx}> in ${fnName}, found multiple`);
        }
        boundaryPath = path;
      }
    },
  });
  if (!boundaryPath) {
    throw new Error(`<${boundaryJsx}> not found in ${fnName}`);
  }
  const bp: NodePath<t.JSXElement> = boundaryPath;
  const jsxGuarded = verifyGuardedInSameFunction(bp, fnPath, cacheVar);
  const unstableProps: string[] = [];

  const checkPropValue = (label: string, expr: t.Node) => {
    if (isAlwaysFreshAlloc(expr)) {
      unstableProps.push(`${label} (inline fresh allocation)`);
    } else if (t.isIdentifier(expr) && unstableVars.has(expr.name)) {
      unstableProps.push(`${label} (from uncached ${expr.name})`);
    }
  };

  for (const attr of bp.node.openingElement.attributes) {
    if (t.isJSXSpreadAttribute(attr)) {
      const arg = attr.argument;
      if (t.isObjectExpression(arg)) {
        for (const prop of arg.properties) {
          if (t.isObjectProperty(prop)) {
            const propName = t.isIdentifier(prop.key) ? prop.key.name : t.isStringLiteral(prop.key) ? prop.key.value : "<computed>";
            checkPropValue(propName, prop.value);
          } else if (t.isSpreadElement(prop)) {
            checkPropValue("...spread", prop.argument);
          }
        }
      } else {
        checkPropValue("...spread", arg);
      }
      continue;
    }
    if (!t.isJSXAttribute(attr) || !t.isJSXIdentifier(attr.name) || !t.isJSXExpressionContainer(attr.value)) {
      continue;
    }
    checkPropValue(attr.name.name, attr.value.expression);
  }

  return { jsxGuarded, unstableProps };
}
