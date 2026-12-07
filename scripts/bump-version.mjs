// Sets the app's version in every file that keeps it: package.json, package-lock.json,
// src-tauri/Cargo.toml and src-tauri/Cargo.lock (CI builds with --locked).
//
//   npm run bump -- 0.2.0
import { readFileSync, writeFileSync } from "node:fs";

const next = process.argv[2];
if (!/^\d+\.\d+\.\d+$/.test(next ?? "")) {
  console.error("usage: npm run bump -- <major.minor.patch>");
  process.exit(2);
}
const current = JSON.parse(readFileSync("package.json", "utf8")).version;
const parts = (v) => v.split(".").map(Number);
const newer = (a, b) => {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
};
if (!newer(parts(next), parts(current))) {
  console.error(
    `${next} is not newer than ${current}: installed copies only update to a newer version.`,
  );
  process.exit(1);
}

function edit(path, change) {
  const before = readFileSync(path, "utf8");
  const after = change(before);
  if (after === before) {
    console.error(`Found no version to change in ${path}.`);
    process.exit(1);
  }
  writeFileSync(path, after);
}
const json = (path, change) =>
  edit(path, (text) => {
    const data = JSON.parse(text);
    change(data);
    return JSON.stringify(data, null, 2) + "\n";
  });

json("package.json", (data) => (data.version = next));
json("package-lock.json", (data) => {
  data.version = next;
  data.packages[""].version = next;
});
edit("src-tauri/Cargo.toml", (text) =>
  text.replace(/^version = "[^"]+"/m, `version = "${next}"`),
);
edit("src-tauri/Cargo.lock", (text) =>
  text.replace(
    /(\[\[package\]\]\nname = "interline"\nversion = )"[^"]+"/,
    `$1"${next}"`,
  ),
);

console.log(`${current} → ${next}. To release it:

  git commit -am "Release ${next}"
  git tag v${next}
  git push origin main v${next}
`);
