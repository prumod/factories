// Repeated-condition measure, static text + runtime values combined.
//
// For each function: two of its `if` blocks match when
//   (a) their THEN bodies are identical text (measure 1), or
//   (b) both produced the same returned/thrown value while the test suite ran (measure 2),
//       under one equality rule: `kind` or `msg` (see record-returns-plugin.cjs).
// For each match group, count how many of its `if` blocks contain each condition atom
// (`a && b`, `a || b` -> atoms a, b). The function's score is the largest count (ideal: 1).
//
// Every group of 2+ gets a label:
//   confirmed by running            - the blocks produced the same value at runtime (b)
//   same text, ran                  - identical bodies (a), and every block's THEN branch ran
//   same text, tests never ran this - identical bodies (a), but at least one block never ran
//
// Usage: MEASURE_ROOT=<repo> node measure.cjs <values.jsonl> [kind|msg]
const fs = require("fs");
const path = require("path");
const ROOT = process.env.MEASURE_ROOT;
const ts = require(require.resolve("typescript", { paths: [ROOT] }));
const SRC = `${ROOT}/apps/backend/src/`;
const [valuesFile, rule = "kind"] = process.argv.slice(2);

const norm = (text) => text.replace(/\s+/g, " ").replace(/;\s*$/, "").trim();
function atomsOf(expr, out = []) {
  while (ts.isParenthesizedExpression(expr)) expr = expr.expression;
  if (ts.isBinaryExpression(expr) && (expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken || expr.operatorToken.kind === ts.SyntaxKind.BarBarToken)) {
    atomsOf(expr.left, out);
    atomsOf(expr.right, out);
  } else out.push(norm(expr.getText()));
  return out;
}
function bodyOf(stmt) {
  if (ts.isBlock(stmt) && stmt.statements.length === 1) stmt = stmt.statements[0];
  return norm(stmt.getText());
}
const isFn = (n) => ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isConstructorDeclaration(n) || ts.isGetAccessor(n) || ts.isSetAccessor(n);
function nameOf(fn) {
  if (fn.name) return fn.name.getText();
  const p = fn.parent;
  if (p && (ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p))) return p.name.getText();
  return "(anonymous)";
}

// --- runtime data
const hits = new Set();
const values = new Map(); // id -> Set of values under the chosen rule
for (const line of fs.readFileSync(valuesFile, "utf8").split("\n")) {
  if (!line) continue;
  const r = JSON.parse(line);
  if (r.hit) hits.add(r.id);
  else {
    if (!values.has(r.id)) values.set(r.id, new Set());
    values.get(r.id).add(r[rule]);
  }
}

// --- static walk + grouping
const LABELS = ["confirmed by running", "same text, ran", "same text, tests never ran this"];
const functions = [];
const knownIds = new Set();
function analyzeFile(file) {
  const src = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const rel = file.slice(SRC.length);
  const lineOf = (n) => src.getLineAndCharacterOfPosition(n.getStart()).line + 1;
  const visitFunction = (fn) => {
    const ifs = [];
    const walk = (n) => {
      if (n !== fn && isFn(n)) return visitFunction(n); // nested functions are measured on their own
      if (ts.isIfStatement(n)) {
        const id = `${rel}:${lineOf(n)}:${n.getStart()}`;
        knownIds.add(id);
        ifs.push({ id, line: lineOf(n), atoms: [...new Set(atomsOf(n.expression))], body: bodyOf(n.thenStatement) });
      }
      ts.forEachChild(n, walk);
    };
    ts.forEachChild(fn, walk);
    if (!ifs.length) return;
    // keys: "text:<body>" always; "val:<value>" for each value the block produced at runtime
    const groups = new Map(); // key + atom -> ifs
    for (const f of ifs) {
      const keys = [`text:${f.body}`, ...[...(values.get(f.id) ?? [])].map((v) => `val:${v}`)];
      for (const key of keys) for (const atom of f.atoms) {
        const k = key + "\u0000" + atom;
        if (!groups.has(k)) groups.set(k, { key, atom, ifs: [] });
        groups.get(k).ifs.push(f);
      }
    }
    // one entry per distinct set of ifs, keeping the strongest label
    const found = new Map();
    for (const g of groups.values()) {
      if (g.ifs.length < 2) continue;
      const label = g.key.startsWith("val:") ? 0 : g.ifs.every((f) => hits.has(f.id)) ? 1 : 2;
      const setKey = g.ifs.map((f) => f.id).sort().join("|");
      const prev = found.get(setKey);
      if (!prev || label < prev.label) found.set(setKey, { ...g, label, count: g.ifs.length });
    }
    const list = [...found.values()].sort((a, b) => b.count - a.count || a.label - b.label);
    functions.push({ file: rel, fn: nameOf(fn), fnLine: lineOf(fn), ifs: ifs.length, score: list[0]?.count ?? 1, groups: list });
  };
  const top = (n) => (isFn(n) ? visitFunction(n) : ts.forEachChild(n, top));
  top(src);
}
function collect(target) {
  if (fs.statSync(target).isDirectory()) for (const e of fs.readdirSync(target)) collect(path.join(target, e));
  else if (/\.tsx?$/.test(target) && !/\.d\.ts$/.test(target)) analyzeFile(target);
}
collect(SRC);

// --- report
const unknown = [...hits, ...values.keys()].filter((id) => !knownIds.has(id));
const flagged = functions.filter((f) => f.score >= 2).sort((a, b) => b.score - a.score || a.groups[0].label - b.groups[0].label);
console.log(`rule: ${rule} | functions with an if: ${functions.length} | if branches that ran: ${hits.size} | ifs with a recorded value: ${values.size} | runtime ids not found statically: ${unknown.length}`);
console.log(`functions with score >= 2: ${flagged.length}`);
for (const l of [0, 1, 2]) console.log(`  ${LABELS[l]}: ${flagged.filter((f) => f.groups.some((g) => g.label === l)).length}`);
for (const f of flagged) {
  console.log(`\n${f.score}  ${f.file}:${f.fnLine}  ${f.fn}`);
  for (const g of f.groups) {
    const what = g.key.length > 100 ? g.key.slice(0, 100) + "…" : g.key;
    console.log(`   [${LABELS[g.label]}] lines ${g.ifs.map((i) => i.line + (hits.has(i.id) ? "" : "(never ran)")).join(", ")}`);
    console.log(`      atom: ${g.atom}`);
    console.log(`      ${what}`);
  }
}
