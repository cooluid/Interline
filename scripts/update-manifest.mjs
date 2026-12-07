// Checks a release's update archive against the app's own public key, then writes the
// `latest.json` the updater reads. A key mismatch, or a signature without the version the
// app requires it to carry, would leave every installed copy unable to update, so the
// release stops here instead.
//
//   node scripts/update-manifest.mjs <archive> <signature> <download URL> <output>
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const [archive, signatureFile, url, output] = process.argv.slice(2);
if (!output) {
  console.error(
    "usage: update-manifest.mjs <archive> <signature> <download URL> <output>",
  );
  process.exit(2);
}
const fail = (message) => {
  console.error("::error::" + message);
  process.exit(1);
};

const version = JSON.parse(readFileSync("package.json", "utf8")).version;
const config = JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8"));
const updater = config.plugins?.updater ?? {};
if (!updater.pubkey)
  fail(
    "src-tauri/tauri.conf.json has no updater public key (plugins.updater.pubkey).",
  );

// Tauri keeps minisign files base64-encoded: a comment line, then the key or signature.
const lines = (base64) =>
  Buffer.from(base64.trim(), "base64").toString("utf8").trim().split("\n");
const decode = (line) => Buffer.from(line.trim(), "base64");

// Public key: "Ed", 8-byte key id, 32-byte Ed25519 key.
const key = decode(lines(updater.pubkey)[1]);
const keyId = key.subarray(2, 10);
const publicKey = createPublicKey({
  key: {
    kty: "OKP",
    crv: "Ed25519",
    x: key.subarray(10, 42).toString("base64url"),
  },
  format: "jwk",
});

// Signature: "ED" (BLAKE2b-512 of the file) or "Ed" (the file itself), 8-byte key id,
// 64-byte signature; then a trusted comment and a signature over both.
const signatureText = readFileSync(signatureFile, "utf8");
const [, signatureLine, trustedLine, globalLine] = lines(signatureText);
const signature = decode(signatureLine);
const algorithm = signature.subarray(0, 2).toString("latin1");
if (!signature.subarray(2, 10).equals(keyId))
  fail(
    "The update was signed with another key than the one in tauri.conf.json: " +
      "TAURI_SIGNING_PRIVATE_KEY and plugins.updater.pubkey must be a pair.",
  );
const file = readFileSync(archive);
const message =
  algorithm === "ED" ? createHash("blake2b512").update(file).digest() : file;
if (!verify(null, message, publicKey, signature.subarray(10, 74)))
  fail("The update archive does not match its signature.");

const trusted = trustedLine.replace(/^trusted comment: /, "");
const signedTrusted = Buffer.concat([
  signature.subarray(10, 74),
  Buffer.from(trusted, "utf8"),
]);
if (!verify(null, signedTrusted, publicKey, decode(globalLine)))
  fail("The signature's trusted comment was altered.");
if (updater.requireSignedVersion) {
  const signed = trusted
    .split("\t")
    .find((pair) => pair.startsWith("version:"))
    ?.slice("version:".length);
  if (signed !== version)
    fail(
      `The signature carries version ${signed ?? "(none)"}, not ${version}; ` +
        "installed copies would refuse this update.",
    );
}

const platform = { signature: signatureText.trim(), url };
const manifest = {
  version,
  pub_date: new Date().toISOString(),
  // One universal app serves both kinds of Mac.
  platforms: { "darwin-aarch64": platform, "darwin-x86_64": platform },
};
writeFileSync(output, JSON.stringify(manifest, null, 2) + "\n");
console.log(`Update ${version} verified; wrote ${output}`);
