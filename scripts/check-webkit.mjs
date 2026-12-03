// Fails when the app's code would not even parse in the WebKit of older macOS versions,
// which stops the whole page loading. Run after `npm run build`, so that dependencies are
// checked as they ship.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Syntax WebKit could not parse before the version given. */
const checks = [
  // Lookbehind in a regular expression: Safari 16.4.
  {
    pattern: /\(\?<[=!]/,
    what: "a regular expression lookbehind (Safari 16.4)",
  },
];

function files(dir, extension) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return files(path, extension);
    return entry.name.endsWith(extension) ? [path] : [];
  });
}

const found = [];
for (const file of [...files("src", ".ts"), ...files("dist/assets", ".js")]) {
  const text = readFileSync(file, "utf8");
  for (const { pattern, what } of checks)
    if (pattern.test(text)) found.push(`${file}: ${what}`);
}
if (found.length) {
  console.error("Older WebKit cannot parse:\n" + found.join("\n"));
  process.exit(1);
}
console.log("webkit ok");
