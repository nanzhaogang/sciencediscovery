// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
// [D3 P1-3] Frozen-exe spawn contract tests: resolveVenvEntry's frozen
// short-circuit, the SD_JW_FREEZE=0 venv rail, and the entry-name map.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTest } from "../test/support/tagged/compat.mjs";
// [F2 review follow-up] os:windows stays declared for the file's pure
// layout/entry-map cases, but the two spawn-based instanceStatus cases
// skip themselves on win32 (see the comment block above them).
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:windows", "os:linux", "os:macos", "arch:amd64", "arch:arm64"] });
import { jwConfig, frozenJwExe, resolveVenvEntry, instanceStatus } from "./jiuwenswarm.mjs";

function makeTree(temporary, { withFrozen = true, withVenv = true } = {}) {
  // <temporary> plays cfg.root (.sciencediscovery-data/jiuwenswarm):
  // frozen payload at <root>/frozen/sd-jw/sd-jw.exe (P1-5 layout).
  mkdirSync(join(temporary, "frozen/sd-jw"), { recursive: true });
  if (withFrozen) {
    writeFileSync(join(temporary, "frozen/sd-jw/sd-jw.exe"), "");
  }
  if (withVenv) {
    mkdirSync(join(temporary, "src/.venv/Scripts"), { recursive: true });
    writeFileSync(join(temporary, "src/.venv/Scripts/python.exe"), "");
  }
  return join(temporary, "src/.venv");
}

test("frozen onedir short-circuits the venv entry resolution", () => {
  const temporary = join(tmpdir(), "sd-frozen-resolve-");
  const root = `${temporary}-${Date.now()}`;
  const venv = makeTree(root);
  try {
    const cfg = jwConfig({ JIUWENSWARM_ROOT: root });
    const exe = frozenJwExe(cfg);
    assert.ok(exe, "frozen exe not resolved from the P1-5 payload layout");
    assert.match(exe, /frozen[\\/]sd-jw[\\/]sd-jw\.exe$/);
    const spec = resolveVenvEntry(venv, "jiuwenswarm-start");
    assert.equal(spec.exe, exe);
    assert.deepEqual(spec.args, ["start"]);
    assert.equal(spec.frozen, true);
  } finally {
    // Keep the temp tree for failure forensics; CI tmp is ephemeral.
  }
});

test("entry name maps jiuwenswarm-<x> -> <x> through the dispatcher", () => {
  const root = `${join(tmpdir(), "sd-frozen-name-")}-${Date.now()}`;
  const venv = makeTree(root);
  for (const [script, entry] of [
    ["jiuwenswarm-start", "start"],
    ["jiuwenswarm-init", "init"],
    ["jiuwenswarm-stop", "stop"],
  ]) {
    const spec = resolveVenvEntry(venv, script);
    assert.deepEqual(spec.args, [entry], `${script} should dispatch to ${entry}`);
  }
});

test("SD_JW_FREEZE=0 forces the venv rail (dual-rail verification window)", () => {
  const root = `${join(tmpdir(), "sd-frozen-off-")}-${Date.now()}`;
  const venv = makeTree(root, { withFrozen: true, withVenv: true });
  const previous = process.env.SD_JW_FREEZE;
  process.env.SD_JW_FREEZE = "0";
  try {
    const cfg = jwConfig({ JIUWENSWARM_ROOT: root });
    assert.equal(frozenJwExe(cfg), undefined, "freeze off must disable the frozen exe");
    // venv rail: no entry_points.txt in this synthetic tree -> trampoline
    // fallback (exe may not exist; spec shape is what matters).
    const spec = resolveVenvEntry(venv, "jiuwenswarm-start");
    assert.ok(spec.exe, "venv rail must still resolve a spawn spec");
    assert.equal(spec.frozen, undefined);
  } finally {
    if (previous === undefined) delete process.env.SD_JW_FREEZE;
    else process.env.SD_JW_FREEZE = previous;
  }
});

// [W39/D3 follow-up] The frozen exe prints its --status table on STDERR
// (PyInstaller's bootloader pre-attaches a root stderr handler, so jw's
// basicConfig(stream=sys.stdout) is a no-op in the frozen build), while the
// venv rail prints it on stdout. instanceStatus must parse both rails: a
// stdout-only read made every frozen first-launch fail with
// "Could not read the instance ports" and the adapter started without its
// JiuwenSwarm endpoints.
// [F2 review follow-up] These spawn-based cases are POSIX-only: the stub
// runs through instanceStatus -> run() -> execFileAsync, and Node (>= 22,
// the repo floor) refuses .cmd/.bat without a shell — spawnService routes
// those through ComSpec for exactly that reason, run() does not. Skipping
// on win32 with a reason instead of pretending the .cmd stub (which only
// echoes to stdout anyway) exercises the parser there.
for (const [label, { stdout, stderr }] of [
  ["venv rail: status table on stdout", { stdout: "Instance: sciencediscovery\nStatus: running\nPorts:\n  gateway: 20001\n  web: 20000\n  agent_server: 19092\n", stderr: "" }],
  ["frozen rail: status table on stderr", { stdout: "", stderr: "Instance: sciencediscovery\nStatus: running\nPorts:\n  gateway: 20001\n  web: 20000\n  agent_server: 19092\n" }],
]) {
  test(`instanceStatus parses both stream rails (${label})`, async (t) => {
    if (process.platform === "win32") {
      t.skip("execFile cannot start a .cmd stub without a shell — POSIX spawn rail only (F2)");
      return;
    }
    const root = `${join(tmpdir(), "sd-frozen-status-")}-${Date.now()}`;
    const venv = makeTree(root);
    // A stub "frozen exe": a shebang + exec-bit node script — the only
    // interpreter guaranteed on the POSIX hosts these cases now run on
    // (the real exe is a PyInstaller binary that cannot be staged in a
    // unit test). argv is reserved for the dispatcher contract
    // (start --status ...), so the fixture travels through the environment.
    const fakeExe = join(root, "fake-status");
    writeFileSync(fakeExe, `#!/usr/bin/env node
      const { stdout, stderr } = JSON.parse(process.env.SD_FAKE_STATUS_STREAMS ?? "{}");
      if (stdout) process.stdout.write(stdout);
      if (stderr) process.stderr.write(stderr);
    `);
    chmodSync(fakeExe, 0o755);
    // The frozen short-circuit routes every jwEntry spawn through the exe —
    // stub it instead of faking an entry_points.txt.
    process.env.SD_JW_FROZEN_EXE = fakeExe;
    process.env.SD_FAKE_STATUS_STREAMS = JSON.stringify({ stdout, stderr });
    try {
      const cfg = jwConfig({ JIUWENSWARM_ROOT: root });
      const spec = resolveVenvEntry(venv, "jiuwenswarm-start");
      assert.equal(spec.exe, fakeExe, "stub exe must win via SD_JW_FROZEN_EXE");
      assert.deepEqual(spec.args, ["start"]);
      const status = await instanceStatus({ ...cfg, home: root });
      assert.equal(status.running, true, "Status: running must parse from either stream");
      assert.deepEqual(status.ports, { gateway: "20001", web: "20000", agent_server: "19092" });
    } finally {
      delete process.env.SD_JW_FROZEN_EXE;
      delete process.env.SD_FAKE_STATUS_STREAMS;
    }
  });
}
