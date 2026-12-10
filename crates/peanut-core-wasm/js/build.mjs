import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const target = "wasm32-unknown-unknown";
const profile = "wasm";
const targetDir = process.env.CARGO_TARGET_DIR || "../../target";

execFileSync("cargo", [
  "build", "--locked", "-p", "peanut-core-wasm", "--target", target,
  "--profile", profile, "--target-dir", targetDir,
], { stdio: "inherit" });
mkdirSync("dist", { recursive: true });
copyFileSync(join(targetDir, target, profile, "peanut_core_wasm.wasm"), "dist/peanut_core.wasm");
