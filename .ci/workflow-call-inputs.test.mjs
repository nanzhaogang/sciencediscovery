// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

// A reusable workflow's `workflow_call` inputs are validated by GitHub when the
// caller is instantiated, before a single job exists. A value of the wrong type
// therefore does not fail a step: the caller job fails at startup and the called
// workflow contributes zero jobs. That is what emptied the Nightly gate (#2452):
// nightly.yml handed `needs.stamp.outputs.sign_macos` — a job output, always a
// string — to a `type: boolean` input, GitHub answered `Unexpected value
// 'false'`, and the run showed no `Gate / …` job at all.
//
// Neither a plain YAML parse nor `actionlint` catches this: the types are in two
// different files and the caller's value only looks wrong once you know the
// callee's declaration. This test joins the two, so the class fails on the PR
// that introduces it instead of on the next scheduled night.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTest } from '../test/support/tagged/compat.mjs';

const { test } = createTest(import.meta.url, { tags: ['category:ut', 'os:linux', 'arch:amd64', 'arch:arm64'] });

const WORKFLOW_DIR = fileURLToPath(new URL('../.github/workflows/', import.meta.url));

/** A job output or step output reference, and nothing else. */
const STRING_OUTPUT = /^(?:needs|steps)\.[\w-]+\.outputs\.[\w-]+$/;

/** Leading whitespace width. */
function indentOf(line) {
  return line.length - line.trimStart().length;
}

/** Blank lines and comment-only lines carry no structure. */
function isStructural(line) {
  const trimmed = line.trim();
  return trimmed !== '' && !trimmed.startsWith('#');
}

/** `key: value` of a structural line; a scalar block opener yields an empty value. */
function keyValue(line) {
  if (!isStructural(line)) return null;
  const match = /^\s*([\w.-]+):(.*)$/.exec(line.replace(/\s+$/, ''));
  return match ? { key: match[1], value: match[2].trim() } : null;
}

/** The first line at exactly `depth` whose key is `key`, scanning from `from`. */
function findLine(lines, from, key, depth) {
  for (let i = from; i < lines.length; i += 1) {
    if (!isStructural(lines[i]) || indentOf(lines[i]) !== depth) continue;
    const kv = keyValue(lines[i]);
    if (kv && kv.key === key) return i;
  }
  return -1;
}

/** The first direct child of the block opened at `parent`, or -1. */
function findChild(lines, parent, key) {
  const parentDepth = indentOf(lines[parent]);
  for (let i = parent + 1; i < lines.length; i += 1) {
    if (!isStructural(lines[i])) continue;
    const depth = indentOf(lines[i]);
    if (depth <= parentDepth) return -1;
    const kv = keyValue(lines[i]);
    if (depth === parentDepth + 2 && kv && kv.key === key) return i;
  }
  return -1;
}

/**
 * The declared type of every `on.workflow_call.inputs` entry, keyed by name.
 * Returns null when the workflow is not callable at all.
 */
function declaredInputs(text) {
  const lines = text.split('\n');
  const on = findLine(lines, 0, 'on', 0);
  if (on === -1) return null;
  const callable = findChild(lines, on, 'workflow_call');
  if (callable === -1) return null;
  const inputs = new Map();
  const inputsAt = findChild(lines, callable, 'inputs');
  if (inputsAt === -1) return inputs;
  let current = null;
  for (let i = inputsAt + 1; i < lines.length; i += 1) {
    if (!isStructural(lines[i])) continue;
    const depth = indentOf(lines[i]);
    if (depth <= 4) break;
    const kv = keyValue(lines[i]);
    if (!kv) continue;
    if (depth === 6) {
      current = kv.key;
      inputs.set(current, 'string');
    } else if (current && kv.key === 'type' && depth === 8) {
      inputs.set(current, kv.value);
    }
  }
  return inputs;
}

/** The `with:` keys and values of one job block. */
function withValues(block) {
  const at = findLine(block, 0, 'with', 4);
  const values = new Map();
  if (at === -1) return values;
  for (let i = at + 1; i < block.length; i += 1) {
    if (!isStructural(block[i])) continue;
    const depth = indentOf(block[i]);
    if (depth <= 4) break;
    if (depth !== 6) continue;
    const kv = keyValue(block[i]);
    if (kv) values.set(kv.key, kv.value === '' ? null : kv.value);
  }
  return values;
}

/** Every `uses: ./.github/workflows/<x>.yml` job in a workflow. */
function callSites(text) {
  const lines = text.split('\n');
  const jobsAt = findLine(lines, 0, 'jobs', 0);
  if (jobsAt === -1) return [];
  const sites = [];
  let i = jobsAt + 1;
  while (i < lines.length) {
    if (!isStructural(lines[i]) || indentOf(lines[i]) !== 2) {
      i += 1;
      continue;
    }
    const job = keyValue(lines[i]);
    let end = i + 1;
    while (end < lines.length && !(isStructural(lines[end]) && indentOf(lines[end]) <= 2)) end += 1;
    const block = lines.slice(i + 1, end);
    i = end;
    const usesAt = findLine(block, 0, 'uses', 4);
    if (usesAt === -1) continue;
    const match = /^\.\/\.github\/workflows\/([\w.-]+\.ya?ml)$/.exec(keyValue(block[usesAt]).value);
    if (!match) continue;
    sites.push({ job: job.key, target: match[1], inputs: withValues(block) });
  }
  return sites;
}

/** The body of a `${{ … }}` value, or null when the value is not an expression. */
function expressionBody(value) {
  const match = /^\$\{\{([\s\S]*)\}\}$/.exec(value.trim());
  return match ? match[1].trim() : null;
}

/**
 * Why `value` cannot satisfy a declared input type, or null when it can.
 *
 * GitHub validates a `workflow_call` input against its declared type at startup,
 * so a boolean or number input accepts a literal of that type or an expression
 * that evaluates to one. A job or step output is always a string: it has to be
 * compared (`== 'true'`) or converted (`fromJSON(...)`), never passed through.
 */
function typeProblem(type, value) {
  if (value === null) return null;
  if (type === 'string' || type === 'choice') return null;
  const body = expressionBody(value);
  if (body === null) {
    const literal = value.toLowerCase();
    if (type === 'boolean' && (literal === 'true' || literal === 'false')) return null;
    if (type === 'number' && /^-?\d+(?:\.\d+)?$/.test(value)) return null;
    if (/^['"][^'"]*['"]$/.test(value)) return `receives the string literal ${value} for a ${type} input`;
    return `receives ${value}, which is not a ${type}`;
  }
  if (STRING_OUTPUT.test(body)) {
    return `receives ${body} raw, but job and step outputs are always strings — compare it`
      + ` ('true') or convert it (fromJSON(...)) before passing it to a ${type} input`;
  }
  if (/^['"][^'"]*['"]$/.test(body)) {
    return `receives the string literal ${body} for a ${type} input`;
  }
  return null;
}

/** Every caller/callee mismatch across a set of `{ name, text }` workflows. */
function collectProblems(workflows) {
  const declarations = new Map();
  for (const { name, text } of workflows) declarations.set(name, declaredInputs(text));
  const problems = [];
  for (const { name, text } of workflows) {
    for (const site of callSites(text)) {
      if (!declarations.has(site.target)) continue;
      const declared = declarations.get(site.target);
      if (declared === null) {
        problems.push(`${name}: job ${site.job} calls ./${site.target}, which declares no workflow_call trigger`);
        continue;
      }
      for (const [key, value] of site.inputs) {
        const type = declared.get(key);
        if (type === undefined) {
          problems.push(`${name}: job ${site.job} passes '${key}' to ./${site.target}, which declares no such workflow_call input`);
          continue;
        }
        const problem = typeProblem(type, value);
        if (problem) problems.push(`${name}: job ${site.job} -> ./${site.target} input '${key}' (${type}) ${problem}`);
      }
    }
  }
  return problems;
}

/** The repository's own workflows, as `{ name, text }`. */
function repositoryWorkflows() {
  return readdirSync(WORKFLOW_DIR)
    .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
    .sort()
    .map((name) => ({ name, text: readFileSync(join(WORKFLOW_DIR, name), 'utf8') }));
}

test('every reusable-workflow call passes an input the callee declares', () => {
  const problems = collectProblems(repositoryWorkflows()).filter((problem) => problem.includes('declares no such'));
  assert.deepEqual(problems, [], `a with: key reaches a callee that does not declare it:\n${problems.join('\n')}`);
});

test('every boolean and number input gets a value of that type, never a raw output', () => {
  const problems = collectProblems(repositoryWorkflows()).filter((problem) => !problem.includes('declares no such'));
  assert.deepEqual(problems, [],
    'a reusable workflow rejects a mistyped input before any job exists, so the caller fails at startup'
    + ` and the called workflow contributes no jobs (#2452):\n${problems.join('\n')}`);
});

test('the Nightly gate hands ci.yml a boolean, because sign_macos is a string', () => {
  const nightly = readFileSync(join(WORKFLOW_DIR, 'nightly.yml'), 'utf8');
  const gate = callSites(nightly).find((site) => site.job === 'gate');
  assert.ok(gate, 'nightly.yml has no gate job calling a reusable workflow');
  assert.equal(gate.target, 'ci.yml');
  assert.equal(gate.inputs.get('macos-signed'), "${{ needs.stamp.outputs.sign_macos == 'true' }}");
});

test('the guard rejects an output passed straight into a boolean input', () => {
  const problems = collectProblems([
    {
      name: 'callee.yml',
      text: [
        'on:',
        '  workflow_call:',
        '    inputs:',
        '      sign:',
        '        description: "sign the build"',
        '        type: boolean',
        '        default: false',
        'jobs:',
        '  build:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: "true"',
      ].join('\n'),
    },
    {
      name: 'caller.yml',
      text: [
        'jobs:',
        '  stamp:',
        '    runs-on: ubuntu-latest',
        '    outputs:',
        '      sign: ${{ steps.decide.outputs.sign }}',
        '    steps:',
        '      - id: decide',
        '        run: echo "sign=false" >> "$GITHUB_OUTPUT"',
        '  gate:',
        '    needs: stamp',
        '    uses: ./.github/workflows/callee.yml',
        '    with:',
        '      sign: ${{ needs.stamp.outputs.sign }}',
      ].join('\n'),
    },
  ]);
  assert.equal(problems.length, 1, problems.join('\n'));
  assert.match(problems[0], /needs\.stamp\.outputs\.sign raw/);
});

test('the guard rejects an undeclared input and a string literal for a boolean', () => {
  const callee = {
    name: 'callee.yml',
    text: [
      'on:',
      '  workflow_call:',
      '    inputs:',
      '      sign:',
      '        type: boolean',
      '        default: false',
      'jobs:',
      '  build:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - run: "true"',
    ].join('\n'),
  };
  const caller = (key, value) => ({
    name: 'caller.yml',
    text: ['jobs:', '  gate:', '    uses: ./.github/workflows/callee.yml', '    with:', `      ${key}: ${value}`].join('\n'),
  });
  assert.match(collectProblems([callee, caller('sign', "'false'")]).join('\n'), /string literal 'false'/);
  assert.match(collectProblems([callee, caller('signed', 'false')]).join('\n'), /declares no such workflow_call input/);
});

test('the guard accepts literals, comparisons and conversions', () => {
  const callee = {
    name: 'callee.yml',
    text: [
      'on:',
      '  workflow_call:',
      '    inputs:',
      '      sign:',
      '        type: boolean',
      '        default: false',
      '      workers:',
      '        type: number',
      '        default: 2',
      '      version:',
      '        type: string',
      '        default: ""',
      'jobs:',
      '  build:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - run: "true"',
    ].join('\n'),
  };
  const caller = {
    name: 'caller.yml',
    text: [
      'jobs:',
      '  gate:',
      '    uses: ./.github/workflows/callee.yml',
      '    with:',
      '      sign: ${{ needs.stamp.outputs.sign == \'true\' }}',
      '      workers: ${{ fromJSON(inputs.max-parallel || 2) }}',
      '      version: ${{ needs.stamp.outputs.version }}',
      '  other:',
      '    uses: ./.github/workflows/callee.yml',
      '    with:',
      '      sign: false',
    ].join('\n'),
  };
  assert.deepEqual(collectProblems([callee, caller]), []);
});
