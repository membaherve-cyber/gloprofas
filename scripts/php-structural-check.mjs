/**
 * Static PHP structural validator — no PHP runtime needed.
 * Checks brace/paren/bracket balance while correctly skipping PHP
 * strings, comments and escape sequences.
 * Not a parser: catches the common porting errors (unbalanced
 * delimiters, unterminated strings/quotes).
 */
import fs from "fs";
import path from "path";

function check(file) {
  const src = fs.readFileSync(file, "utf8");
  const stack = [];
  const errors = [];
  let state = "code"; // code | lineComment | blockComment | single | double
  let line = 1;
  let prev = "";

  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    const next = src[i + 1] ?? "";
    if (c === "\n") line++;

    switch (state) {
      case "code": {
        if (c === "/" && next === "/") { state = "lineComment"; i++; break; }
        if (c === "#") { state = "lineComment"; break; }
        if (c === "/" && next === "*") { state = "blockComment"; i++; break; }
        if (c === "'") { state = "single"; break; }
        if (c === '"') { state = "double"; break; }
        if (c === "{" || c === "(" || c === "[") stack.push({ c, line });
        if (c === "}" || c === ")" || c === "]") {
          const open = stack.pop();
          const expect = { "}": "{", ")": "(", "]": "[" }[c];
          if (!open || open.c !== expect) {
            errors.push(`line ${line}: unexpected '${c}' (expected closer for '${open ? open.c + "@" + open.line : "nothing"}')`);
          }
        }
        break;
      }
      case "lineComment": {
        if (c === "\n") state = "code";
        break;
      }
      case "blockComment": {
        if (c === "*" && next === "/") { state = "code"; i++; }
        break;
      }
      case "single": {
        if (c === "\\") { i++; break; }
        if (c === "'") state = "code";
        if (c === "\n") errors.push(`line ${line}: unterminated single-quoted string`);
        break;
      }
      case "double": {
        if (c === "\\") { i++; break; }
        if (c === '"') state = "code";
        break;
      }
    }
    prev = c;
  }

  if (stack.length > 0) {
    errors.push(`unclosed delimiters: ${stack.map((s) => `${s.c}@${s.line}`).join(", ")}`);
  }
  if (state !== "code") errors.push(`file ends inside ${state}`);
  if (prev === "\\") errors.push("file ends with escape");

  return { file, errors };
}

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith(".php")) out.push(p);
  }
  return out;
}

const files = process.argv[2] ? [process.argv[2]] : walk(path.join(import.meta.dirname, "..", "deploy", "lws"));
let failed = 0;
for (const f of files) {
  const { errors } = check(f);
  if (errors.length > 0) {
    failed++;
    console.log(`FAIL ${f}`);
    for (const e of errors) console.log(`  - ${e}`);
  } else {
    console.log(`ok   ${f}`);
  }
}
process.exit(failed > 0 ? 1 : 0);
