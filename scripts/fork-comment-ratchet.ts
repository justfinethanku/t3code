#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - A one-shot CI check; synchronous Node APIs keep it small.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import ts from "typescript-legacy";

const DIRECTIVE =
  /^\s*(?:#!|(?:oxlint|eslint)-|@ts-|@effect-diagnostics|@public\b|@license|@vitest-environment|prettier-ignore|(?:c8|istanbul|v8)\s+ignore|\/\s*<reference|SPDX-License-Identifier)/u;

export interface Budget {
  readonly comments: number;
  readonly lines: number;
}

export const parseBudget = (entry: number | readonly [number, number]): Budget =>
  typeof entry === "number"
    ? { comments: entry, lines: entry }
    : { comments: entry[0], lines: entry[1] };

const formatBudget = ({ comments, lines }: Budget): number | [number, number] =>
  comments === lines ? comments : [comments, lines];

export function countComments(fileName: string, text: string): Budget {
  const kind = fileName.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, kind);
  const ranges = new Map<number, ts.CommentRange>();
  const collect = (found: ts.CommentRange[] | undefined) =>
    found?.forEach((range) => ranges.set(range.pos, range));
  const visit = (node: ts.Node) => {
    collect(ts.getLeadingCommentRanges(text, node.getFullStart()));
    collect(ts.getTrailingCommentRanges(text, node.getEnd()));
    node.getChildren(source).forEach(visit);
  };
  visit(source);

  let comments = 0;
  let lines = 0;
  let previous: { endLine: number; indent: number } | undefined;
  for (const range of [...ranges.values()].toSorted((a, b) => a.pos - b.pos)) {
    const body = text.slice(range.pos, range.end).replace(/^\/\/|^\/\*+|\*\/$/gu, "");
    if (DIRECTIVE.test(body)) {
      previous = undefined;
      continue;
    }
    const start = source.getLineAndCharacterOfPosition(range.pos);
    const endLine = source.getLineAndCharacterOfPosition(range.end).line;
    const isLine = range.kind === ts.SyntaxKind.SingleLineCommentTrivia;
    const continues =
      isLine && previous?.endLine === start.line - 1 && previous.indent === start.character;
    if (!continues) comments += 1;
    lines += endLine - start.line + 1;
    previous = isLine ? { endLine, indent: start.character } : undefined;
  }
  return { comments, lines };
}

export function checkBudgets(
  files: Readonly<Record<string, Budget | undefined>>,
  ratchet: Readonly<Record<string, number | readonly [number, number]>>,
) {
  const problems: string[] = [];
  for (const [file, entry] of Object.entries(ratchet)) {
    const actual = files[file];
    if (actual === undefined) {
      problems.push(`${file}: listed in the ratchet but not found`);
      continue;
    }
    const budget = parseBudget(entry);
    if (actual.comments > budget.comments || actual.lines > budget.lines) {
      problems.push(
        `${file}: ${actual.comments} comments over ${actual.lines} lines, budget ${budget.comments} over ${budget.lines}`,
      );
    }
  }
  return problems;
}

if (import.meta.main) {
  const root = NodePath.resolve(import.meta.dirname, "..");
  const ratchetPath = NodePath.join(root, ".comment-ratchet.json");
  const ratchet: { files: Record<string, number | [number, number]> } = JSON.parse(
    NodeFS.readFileSync(ratchetPath, "utf8"),
  );
  const counted = Object.fromEntries(
    Object.keys(ratchet.files).flatMap((file) => {
      const path = NodePath.join(root, file);
      return NodeFS.existsSync(path)
        ? [[file, countComments(file, NodeFS.readFileSync(path, "utf8"))] as const]
        : [];
    }),
  );
  const problems = checkBudgets(counted, ratchet.files);
  const tighten = process.argv.includes("--tighten");
  if (tighten && problems.length === 0) {
    for (const [file, actual] of Object.entries(counted))
      ratchet.files[file] = formatBudget(actual);
    NodeFS.writeFileSync(
      ratchetPath,
      `${JSON.stringify(ratchet, null, 2).replace(/\[\s+(\d+),\s+(\d+)\s+\]/gu, "[$1, $2]")}\n`,
    );
  }
  if (problems.length > 0) {
    console.error(
      `Fork comment ratchet failed. Delete the new comments, or keep a decision record to one line:\n${problems.join("\n")}`,
    );
    process.exit(1);
  }
  console.log(`Fork comment ratchet: ${Object.keys(counted).length} files within budget.`);
}
