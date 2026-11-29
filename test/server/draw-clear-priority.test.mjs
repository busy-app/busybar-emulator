// DELETE /api/display/draw while the BUSY timer runs: from 1.5.1 (736bf05b, FW-1121) the BUSY Bar answers 409 "not
// cleared due to low priority" when nothing of the canvas shows and the program in front holds a priority above the
// canvas's (canvas.c, CanvasResultLowPriority; api_display.c). Before 1.5.1 it answers 200. The emulator runs that code
// of the firmware (screen.wasm) and its BUSY program; the BUSY Bar's own answer is EMU-372's recording.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { startServer } from "../../packages/server/server.mjs";
import { finish, get, request, tempDir, until } from "./helpers.mjs";

test.after(finish);

/** The answer to DELETE /api/display/draw on `firmware` before and while the BUSY timer runs. */
async function clearWhileBusy(t, firmware) {
  const server = await startServer({ port: 0, dataDir: tempDir(t), firmware, barSpeed: false, log: () => {} });
  try {
    const clear = async () => {
      const r = await request("DELETE", `${server.url}/api/display/draw?application_name=draw-test`);
      return { status: r.status, text: r.text.trim() };
    };
    const before = await clear();
    // The selector to BUSY, then Start: the BUSY timer runs its profile.
    assert.equal((await request("POST", `${server.url}/api/input?key=busy`)).status, 200);
    await sleep(2500);
    assert.equal((await request("POST", `${server.url}/api/input?key=start`)).status, 200);
    await until("the BUSY timer to run", async () => (await get(`${server.url}/api/busy/snapshot`)).json().snapshot.type !== "NOT_STARTED", 15000);
    return { before, busy: await clear() };
  } finally {
    await server.stop();
  }
}

test("1.5.1: DELETE /api/display/draw is 409 while the BUSY timer runs; 1.4.1 answers 200", { timeout: 90_000 }, async (t) => {
  const now = await clearWhileBusy(t, "1.5.1");
  assert.deepEqual(now.before, { status: 200, text: '{"result":"OK"}' });
  assert.deepEqual(now.busy, { status: 409, text: '{"error":"not cleared due to low priority"}' });
  const then = await clearWhileBusy(t, "1.4.1");
  assert.deepEqual(then.busy, { status: 200, text: '{"result":"OK"}' });
});

