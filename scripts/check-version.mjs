import { readFileSync } from "node:fs";

const pkg = JSON.parse(readFileSync("package.json", "utf8")).version;
const cargo = readFileSync("src-tauri/Cargo.toml", "utf8").match(
  /^version = "([^"]+)"/m,
)?.[1];
if (pkg !== cargo) {
  console.error(
    `package.json is ${pkg} but src-tauri/Cargo.toml is ${cargo}; keep them equal.`,
  );
  process.exit(1);
}
console.log("version " + pkg);
