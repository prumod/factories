// Vite plugin, used only for a measurement run, over MEASURE_ROOT/apps/backend/src.
// For each `if`, records at runtime:
//   - that its THEN branch ran           -> {id, hit: true}
//   - each value a `return X` / `throw X` inside that branch produced, reduced to comparable keys
//                                          -> {id, kind, msg}
// `kind` and `msg` are the two equality rules the measure compares:
//   kind: errors by class; objects by sorted keys + kind/status/phase tag; primitives exactly.
//   msg:  like kind, but errors by class + message with every digit-bearing token replaced by <id>.
// Ids are `<path below src>:<line>:<start offset>`, the same as measure.cjs computes from the file on disk.
const ts = require(require.resolve("typescript", { paths: [process.env.MEASURE_ROOT] }));

const SRC = `${process.env.MEASURE_ROOT}/apps/backend/src/`;
const isFn = (n) => ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isConstructorDeclaration(n) || ts.isGetAccessor(n) || ts.isSetAccessor(n);

const HELPER = `
const __kfs = globalThis.process.getBuiltinModule("node:fs");
const __kseen = (globalThis.__kseen ??= new Set());
const __kput = (rec) => { const line = JSON.stringify(rec); if (__kseen.has(line) || !process.env.VALUES_OUT) return; __kseen.add(line); __kfs.appendFileSync(process.env.VALUES_OUT, line + "\\n"); };
const __kkeys = (v) => {
  if (v instanceof Error) {
    const cls = "throw " + v.constructor.name;
    return { kind: cls, msg: cls + ": " + String(v.message).replace(/\\S*\\d\\S*/g, "<id>") };
  }
  if (v === null || typeof v !== "object") {
    const t = typeof v;
    const s = t === "string" ? (v.length > 40 ? "string/long" : JSON.stringify(v)) : t === "function" ? "function" : String(v);
    return { kind: s, msg: s };
  }
  const tag = v.kind ?? v.status ?? v.phase;
  const s = (Array.isArray(v) ? "[array]" : "{" + Object.keys(v).sort().join(",") + "}") + (typeof tag === "string" ? " " + JSON.stringify(tag) : "");
  return { kind: s, msg: s };
};
const __kh = (id) => __kput({ id, hit: true });
const __kv = (id, v) => __kput({ id, ...__kkeys(v) });
const __kr = (id, v) => { if (v && typeof v.then === "function") v.then((x) => __kv(id, x), (e) => __kv(id, e)); else __kv(id, v); return v; };
const __kt = (id, e) => { __kv(id, e); return e; };
`;

module.exports = function recordReturns() {
  return {
    name: "record-returns",
    enforce: "pre",
    transform(code, file) {
      if (!file.startsWith(SRC) || !/\.tsx?$/.test(file) || /\.d\.ts$/.test(file)) return null;
      const src = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      const rel = file.slice(SRC.length);
      const edits = [];
      // thenOf: id of the innermost `if` whose THEN branch encloses n, within the current function.
      const visit = (n, thenOf) => {
        if (isFn(n)) return ts.forEachChild(n, (c) => visit(c, null));
        if (ts.isIfStatement(n)) {
          visit(n.expression, thenOf);
          const id = `${rel}:${src.getLineAndCharacterOfPosition(n.getStart()).line + 1}:${n.getStart()}`;
          const t = n.thenStatement;
          if (ts.isBlock(t)) edits.push({ at: t.getStart() + 1, text: `__kh(${JSON.stringify(id)});` });
          else {
            // Pushed before the inner edits: at an equal offset, edits applied later land in front.
            edits.push({ at: t.getEnd(), text: ` }` });
            edits.push({ at: t.getStart(), text: `{ __kh(${JSON.stringify(id)}); ` });
          }
          visit(t, id);
          if (n.elseStatement) visit(n.elseStatement, thenOf);
          return;
        }
        if (thenOf && ts.isReturnStatement(n)) {
          if (n.expression) {
            edits.push({ at: n.expression.getStart(), text: `__kr(${JSON.stringify(thenOf)}, (` });
            edits.push({ at: n.expression.getEnd(), text: `))` });
          } else edits.push({ at: n.getStart(), end: n.getEnd(), text: `return __kr(${JSON.stringify(thenOf)}, undefined);` });
        }
        if (thenOf && ts.isThrowStatement(n)) {
          edits.push({ at: n.expression.getStart(), text: `__kt(${JSON.stringify(thenOf)}, (` });
          edits.push({ at: n.expression.getEnd(), text: `))` });
        }
        ts.forEachChild(n, (c) => visit(c, thenOf));
      };
      visit(src, null);
      if (!edits.length) return null;
      let out = code;
      // Descending offset; at an equal offset, a replacement first, then inserts in push order.
      const order = edits.map((e, i) => ({ ...e, i })).sort((a, b) => b.at - a.at || (b.end ?? b.at) - (a.end ?? a.at) || a.i - b.i);
      for (const e of order) out = out.slice(0, e.at) + e.text + out.slice(e.end ?? e.at);
      return { code: HELPER + out, map: null };
    },
  };
};
