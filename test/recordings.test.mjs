// What a comparison suite compares a scene with (own-emulator.mjs recordingOf): the firmware's own recording, else
// another firmware's that test/<suite>/<firmware>/borrowed.json lends it, else a skip with its task (EMU-371).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { recordingOf } from "./own-emulator.mjs";

test("recordingOf: own first, then a scene lent by name, then every other scene by \"*\"; awaiting skips with its task", (t) => {
  const root = mkdtempSync(join(tmpdir(), "emu-recordings-"));
  const before = process.env.EMU_RECORDINGS;
  process.env.EMU_RECORDINGS = root;
  t.after(() => {
    if (before === undefined) delete process.env.EMU_RECORDINGS;
    else process.env.EMU_RECORDINGS = before;
    rmSync(root, { recursive: true, force: true });
  });
  const dir = (firmware) => join(root, "golden", firmware);
  mkdirSync(dir("9.1.0"), { recursive: true });
  // No borrowed.json: the firmware's own folder, whatever is there.
  assert.deepEqual(recordingOf("golden", "9.1.0", "a", false), { dir: dir("9.1.0"), from: "9.1.0", lent: null, awaiting: null });
  const off = { from: "9.0.0", why: "w0", compared: "c0" };
  const all = { from: "9.0.5", why: "w", compared: "c" };
  writeFileSync(join(dir("9.1.0"), "borrowed.json"), JSON.stringify({ $comment: "x", "*": all, off, awaiting: { task: "EMU-1", changed: "abc1234 changed it" } }));
  assert.deepEqual(recordingOf("golden", "9.1.0", "a", true), { dir: dir("9.1.0"), from: "9.1.0", lent: null, awaiting: null }, "its own recording wins");
  assert.deepEqual(recordingOf("golden", "9.1.0", "a", false), { dir: dir("9.0.5"), from: "9.0.5", lent: all, awaiting: null });
  assert.deepEqual(recordingOf("golden", "9.1.0", "off", false), { dir: dir("9.0.0"), from: "9.0.0", lent: off, awaiting: null });
  assert.deepEqual(recordingOf("golden", "9.1.0", "changed", false).awaiting, "awaiting a recording of a BUSY Bar on 9.1.0 (EMU-1): abc1234 changed it");
  // The file's own keys are no scenes.
  for (const key of ["$comment", "awaiting"]) assert.deepEqual(recordingOf("golden", "9.1.0", key, false).lent, all);
});
