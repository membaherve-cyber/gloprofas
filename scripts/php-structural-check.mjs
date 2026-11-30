/**
 * Static PHP structural validator — no PHP runtime needed.
 * Checks brace/paren/bracket balance while correctly skipping PHP
 * strings, comments, escape sequences and heredoc/nowdoc bodies
 * (<<<'X' ... X; — the body is raw text: quotes and braces in it are
 * literal, so they must not be counted as code).
 * Not a parser: catches the common porting errors (unbalanced
 * delimiters, unterminated strings/quotes/heredocs).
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
        if (c === "<" && next === "<" && src[i + 2] === "<") {
          // Heredoc/nowdoc opening: <<<LABEL, <<<'LABEL' or <<<"LABEL".
          let j = i + 3;
          while (src[j] === " " || src[j] === "\t") j++;
          let label = null;
          const q = src[j];
          if (q === "'" || q === '"') {
            const end = src.indexOf(q, j + 1);
            if (end > j + 1) {
              const cand = src.slice(j + 1, end);
              if (/^[A-Za-z_\x80-\xff][A-Za-z0-9_\x80-\xff]*$/.test(cand)) {
                label = cand;
              }
            }
          } else {
            const m = /^[A-Za-z_\x80-\xff][A-Za-z0-9_\x80-\xff]*/.exec(src.slice(j));
            if (m) label = m[0];
          }
          if (label) {
            // Body starts on the line after the opening line.
            while (i < src.length && src[i] !== "\n") i++;
            // Closer line: optional indentation, then the label followed by
            // a non-identifier char or end-of-line (PHP 7.3+ flexible syntax).
            const closer = new RegExp(`^[ \\t]*${label}([^A-Za-z0-9_\\x80-\\xff]|$)`);
            let closed = false;
            while (i < src.length) {
              if (src[i] === "\n") { line++; i++; }
              const lineStart = i;
              let nl = src.indexOf("\n", i);
              if (nl === -1) nl = src.length;
              if (closer.test(src.slice(lineStart, nl))) {
                // Resume ordinary code at the closing label (trailing chars
                // like ';' are normal code).
                i = lineStart + (src.slice(lineStart, nl).length - src.slice(lineStart, nl).trimStart().length);
                closed = true;
                break;
              }
              i = nl;
              if (i < src.length) { line++; i++; }
            }
            if (!closed) {
              errors.push(`line ${line}: unterminated heredoc/nowdoc '${label}'`);
              i = src.length;
            }
            break;
          }
        }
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
