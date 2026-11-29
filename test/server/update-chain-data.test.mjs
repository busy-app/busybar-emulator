// The checks of the update chain on the data folder (EMU-341; packages/app/test/update-chain/data-checks.mjs), on the
// folders the releases wrote (data-folders/): they read what a person keeps, see none of it lost when the folder is
// moved to this format, and name what an update lost.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { lostInUpdate, readState } from "../../packages/app/test/update-chain/data-checks.mjs";
import { openDataFolder } from "../../packages/server/data-folder.mjs";
import { layOut, releasedFolders } from "./data-folders/fixtures.mjs";

function folder(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "emu-update-chain-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A folder a release wrote, laid out in a temporary folder: { root, projects }. */
function released(t, release) {
  const fixture = releasedFolders().find((f) => f.release === release);
  assert.ok(fixture, `no folder of ${release} recorded`);
  const dir = folder(t);
  const root = path.join(dir, "data");
  layOut(fixture, root, path.join(dir, "projects"));
  return { fixture, root };
}

test("the data checks: what beta.5 and beta.6 kept is read from their folders, and the move to this format loses none of it", async (t) => {
  for (const release of ["beta.5", "beta.6"]) {
    const { fixture, root } = released(t, release);
    const before = readState(root);
    assert.equal(before.format, fixture.format);
    assert.deepEqual(Object.keys(before.apps).sort(), fixture.format === 1 ? ["app.chain.probe"] : ["app.chain.other", "app.chain.probe"]);
    assert.deepEqual(before.apps["app.chain.probe"].settings, { minutes: 40, tree: "sakura", sound: false });
    assert.deepEqual(Object.keys(before.apps["app.chain.probe"].data), ["progress.json"]);
    assert.equal(before.chosenFirmware, fixture.format === 1 ? null : "1.3.1");
    assert.equal(before.projects.length, 1);
    assert.deepEqual(before.trusted.map((p) => p.how), ["created"]);
    assert.equal(before.welcomed, true);
    assert.equal(before.windowStorage, true);
    assert.equal(before.install.version, fixture.version);

    const opened = await openDataFolder(root, { record: { port: 1 } });
    opened.release();
    const after = readState(root);
    assert.deepEqual(lostInUpdate(before, after), [], release);
    // install.json is the app's to rewrite at its start; the checks hold the new version to naming itself.
    assert.deepEqual(lostInUpdate(before, after, { version: "0.1.0" }), [`install.json names version ${fixture.version}, not 0.1.0`]);
  }
});

test("the data checks name what an update lost: an app, its settings, its data, a project, the trust, the answer, the chosen firmware", (t) => {
  const { root } = released(t, "beta.6");
  const before = readState(root);
  const ext = path.join(root, "bar", "ext");
  unlinkSync(path.join(ext, "apps_data", "js_apps", "app.chain.probe", "progress.json"));
  writeFileSync(path.join(ext, "apps_data", "jsrunner", "app.chain.probe.settings.json"), '{"version":1,"values":{"minutes":25}}');
  rmSync(path.join(ext, "user_assets", "app.chain.other"), { recursive: true });
  writeFileSync(path.join(root, "projects", "registry.json"), '{"version":1,"projects":[]}');
  writeFileSync(path.join(root, "projects", "trusted.json"), '{"version":2,"projects":[]}');
  writeFileSync(path.join(root, "app-settings.json"), "{}");
  writeFileSync(path.join(root, "bar", "chosen-firmware.json"), '{"version":"1.4.1"}');
  rmSync(path.join(root, "shell"), { recursive: true });
  const lost = lostInUpdate(before, readState(root));
  for (const line of [
    /^app\.chain\.probe: its data progress\.json is gone$/,
    /^app\.chain\.probe: its settings were .*"minutes":40.*, now \{"minutes":25\}$/,
    /^the app app\.chain\.other is no longer on the BUSY Bar$/,
    /^the projects were /,
    /^the trusted folders were /,
    /^the first question is no longer answered$/,
    /^the firmware chosen was 1\.3\.1, now 1\.4\.1$/,
    /^the windows' storage \(shell\/\) is gone$/,
  ]) assert.ok(lost.some((l) => line.test(l)), `${line} in ${JSON.stringify(lost, null, 1)}`);
  assert.deepEqual(lostInUpdate(before, readState(root), { firmwareMayChange: true }).filter((l) => l.startsWith("the firmware")), []);
  assert.ok(!existsSync(path.join(root, "shell")));
});


// The firmware a BUSY Bar runs after an update (EMU-371). 0.1.0-beta.6 and beta.7 recorded every choice by its
// number, their latest (1.4.1) too: such a BUSY Bar follows this release's latest. Their previous (1.3.1) stays, and
// a firmware switched to here is pinned by its number, the latest by no record at all.
test("a BUSY Bar of beta.6 or beta.7 on their latest runs this release's latest after the update; one on 1.3.1 stays on it", { timeout: 120_000 }, async (t) => {
  const { startServer } = await import("../../packages/server/server.mjs");
  const { firmwareChoices } = await import("../../packages/server/firmware.mjs");
  const { latest } = firmwareChoices();
  const chosenFile = (root) => path.join(root, "bar", "chosen-firmware.json");
  const runs = async (root) => {
    const lines = [];
    const server = await startServer({ port: 0, dataDir: root, barSpeed: false, log: (line) => lines.push(line) });
    try {
      const said = await fetch(`${server.control.url}/_emu/firmware`, { headers: server.controlHeaders() }).then((r) => r.json());
      return { firmware: server.firmware.name, notice: said.notice ?? null, server };
    } catch (e) {
      await server.stop();
      throw e;
    }
  };
  // beta.6's folder, switched to its previous, 1.3.1: it stays.
  const kept = released(t, "beta.6");
  assert.equal(readState(kept.root).chosenFirmware, "1.3.1");
  const onOld = await runs(kept.root);
  assert.deepEqual([onOld.firmware, onOld.notice], ["1.3.1", null]);
  await onOld.server.stop();
  // The same folder as beta.6 or beta.7 left it after `firmware use latest`: their latest's number, not pinned.
  writeFileSync(chosenFile(kept.root), '{"version":"1.4.1"}\n');
  const onLatest = await runs(kept.root);
  assert.deepEqual([onLatest.firmware, onLatest.notice], [latest, null]);
  // Switched to 1.4.1 here: pinned; back to the latest: no record.
  const control = async (version) => (await fetch(`${onLatest.server.control.url}/_emu/firmware`, { method: "POST", headers: { ...onLatest.server.controlHeaders(), "Content-Type": "application/json" }, body: JSON.stringify({ version }) })).status;
  assert.equal(await control("1.4.1"), 200);
  assert.deepEqual(JSON.parse(readFileSync(chosenFile(kept.root), "utf8")), { version: "1.4.1", pinned: true });
  assert.equal(await control("latest"), 200);
  assert.equal(existsSync(chosenFile(kept.root)), false);
  await onLatest.server.stop();
  // A pinned 1.4.1 is 1.4.1 at the next start.
  writeFileSync(chosenFile(kept.root), '{"version":"1.4.1","pinned":true}\n');
  const pinned = await runs(kept.root);
  assert.deepEqual([pinned.firmware, pinned.notice], ["1.4.1", null]);
  await pinned.server.stop();
});
