import { spawnSync } from "node:child_process";
import path from "node:path";

const home = process.env.USERPROFILE || process.env.HOME || "";
const cargoBin = path.join(home, ".cargo", "bin");
const env = {
  ...process.env,
  PATH: `${cargoBin}${path.delimiter}${process.env.PATH || ""}`,
};

const args = ["node_modules/@tauri-apps/cli/tauri.js", ...process.argv.slice(2)];
const res = spawnSync(process.execPath, args, { stdio: "inherit", env });
process.exit(res.status ?? 1);
