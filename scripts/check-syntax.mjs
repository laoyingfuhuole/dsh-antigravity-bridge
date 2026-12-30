import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const files = ["index.js"];
for (const dir of ["src", "bin", "scripts", "test"]) {
  for (const name of readdirSync(dir, { recursive: true })) {
    if (/\.[cm]?js$/.test(name)) files.push(join(dir, name));
  }
}
for (const file of files) execFileSync(process.execPath, ["--check", file], { stdio: "inherit" });
console.log(`Checked ${files.length} JavaScript files`);
