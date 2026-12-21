// Loaded before every test file (see the "test" script). Points the home
// directory and the adapter's state files at a throwaway folder, so tests never
// read or write the real ~/.agy-paperclip (quota cache, failure streaks,
// per-agent skill roots, MCP run folders).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "agy-test-home-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.AGY_FAILURE_STREAKS_PATH ??= path.join(home, ".agy-paperclip", "failure-streaks.json");
process.on("exit", () => {
  try {
    fs.rmSync(home, { recursive: true, force: true });
  } catch {
    // Best effort.
  }
});
