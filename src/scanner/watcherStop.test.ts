import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ComponentScanner } from "./componentScanner.js";

/**
 * The function watch() returns to stop watching only set a flag: the OS file
 * watches stayed open until the next file event (forever, on a quiet tree).
 * Each restart of the watcher (server_info refresh) left a full set behind.
 */

const openWatches = () => process.getActiveResourcesInfo().filter((r) => /FSEvent/i.test(r)).length;

test("stopping the watcher releases its file watches", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "atlas-watch-")));
  try {
    for (const dir of ["src/components", "src/services"]) fs.mkdirSync(path.join(root, dir), { recursive: true });
    const scanner = new ComponentScanner(root, {
      scanTargets: [
        { dir: "src/components", extensions: [".vue"], type: "component" },
        { dir: "src/services", extensions: [".ts"], type: "service" },
      ],
    });
    const before = openWatches();
    let changes = 0;
    const stop = await scanner.watch(() => changes++);
    assert.equal(openWatches() - before, 3, "src/ and the two scan targets");

    fs.writeFileSync(path.join(root, "src/services/a.ts"), "export const a = 1;\n");
    for (let i = 0; i < 30 && changes === 0; i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(changes > 0, "a change is reported while watching");

    stop();
    for (let i = 0; i < 20 && openWatches() > before; i++) await new Promise((r) => setTimeout(r, 25));
    assert.equal(openWatches(), before, "no watch is left open");
    const seen = changes;
    fs.writeFileSync(path.join(root, "src/services/b.ts"), "export const b = 1;\n");
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(changes, seen, "nothing is reported after stop");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
