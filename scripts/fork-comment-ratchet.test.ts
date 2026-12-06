import { expect, it } from "vite-plus/test";

import { checkBudgets, countComments, parseBudget } from "./fork-comment-ratchet.ts";

const count = (text: string) => countComments("sample.ts", text);

it("counts line, trailing and block comments", () => {
  expect(count("const a = 1; // why\n/** doc */\nconst b = 2;\n")).toEqual({
    comments: 2,
    lines: 2,
  });
  expect(count("/*\n one\n two\n*/\nconst a = 1;\n")).toEqual({ comments: 1, lines: 4 });
});

it("reads consecutive line comments at one indent as one comment", () => {
  expect(count("// one\n// two\nconst a = 1;\n")).toEqual({ comments: 1, lines: 2 });
  expect(count("// one\nconst a = 1;\n// two\n")).toEqual({ comments: 2, lines: 2 });
});

it("ignores comment markers inside strings, templates and regexes", () => {
  expect(count('const a = "// no"; const b = `/* no */ ${"//"}`; const c = /\\/\\//;\n')).toEqual({
    comments: 0,
    lines: 0,
  });
});

it("exempts tool directives", () => {
  const text = [
    "#!/usr/bin/env node",
    "// @effect-diagnostics nodeBuiltinImport:off - why",
    "// oxlint-disable-next-line t3code/no-manual-memo -- why",
    "// @ts-expect-error",
    '/// <reference types="node" />',
    "const a = 1;",
    "",
  ].join("\n");
  expect(count(text)).toEqual({ comments: 0, lines: 0 });
});

it("rejects comments past the budget and lines past the line budget", () => {
  const files = { "a.ts": { comments: 2, lines: 5 } };
  expect(checkBudgets(files, { "a.ts": 2 })).toHaveLength(1);
  expect(checkBudgets(files, { "a.ts": [1, 5] })).toHaveLength(1);
  expect(checkBudgets(files, { "a.ts": [2, 4] })).toHaveLength(1);
  expect(checkBudgets(files, { "a.ts": 0 })).toHaveLength(1);
});

it("accepts files within or below their budget", () => {
  const files = { "a.ts": { comments: 1, lines: 3 } };
  expect(checkBudgets(files, { "a.ts": [1, 3] })).toEqual([]);
  expect(checkBudgets(files, { "a.ts": [4, 9] })).toEqual([]);
});

it("reports a listed file that no longer exists", () => {
  expect(checkBudgets({}, { "gone.ts": 0 })).toEqual([
    "gone.ts: listed in the ratchet but not found",
  ]);
});

it("reads both budget forms", () => {
  expect(parseBudget(3)).toEqual({ comments: 3, lines: 3 });
  expect(parseBudget([1, 4])).toEqual({ comments: 1, lines: 4 });
});
