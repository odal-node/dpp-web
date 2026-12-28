// verify.test.ts — the browser verifier against the engine's own verdicts.
//
// public/verify/examples/ holds dossiers built with dpp-engine's own types and
// signing; verify-expected.json holds what dpp-vault's `verify_dossier_json`
// said about each one, given src/lib/verify/example-issuer-did.json as the
// issuer's published DID document. All are byte-identical to ops/demo/dossiers on dpp-engine
// v0.18.0. This test fails if the TypeScript verifier disagrees with the Rust
// one on the outcome or on any single check. A second implementation that is
// not held to the first is two verifiers that will disagree one day without
// anyone noticing; this is what notices.
//
// verify-fixtures/ holds the cases that set has none of: ECDSA keys, two
// handovers, a replaced passport, a rotated key, signatures a node refuses.
// The same node code made and judged them, with no issuer document, as the page
// runs; verify-fixtures/generate.rs says how to make them again.
//
// Run: pnpm --filter dpp-landing run test:verify
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { verifyDossierText } from "../src/lib/verify/verify.ts";
import { verdict, verifyForPage } from "../src/lib/verify/verdict.ts";
import { b64urlDecode, jcs, type Json } from "../src/lib/verify/canonical.ts";

type Expected =
  | { exit: 0 | 1 | 3; checks: { name: string; status: "pass" | "fail" | "absent" | "unconfirmed" }[] }
  | { exit: 2; error: string };

const dir = fileURLToPath(new URL("../public/verify/examples/", import.meta.url));
const read = (path: string) => JSON.parse(readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8"));
const expected: Record<string, Expected> = read("./verify-expected.json");
const issuerDocument = read("../src/lib/verify/example-issuer-did.json");
const fixtureDir = fileURLToPath(new URL("./verify-fixtures/", import.meta.url));
const fixtures: Record<string, Expected> = read("./verify-fixtures/expected.json");

// 🚨 A loop over an empty directory passes. The corpus must be there.
const files = readdirSync(dir).sort();
test("the golden corpus is present and fully described", () => {
  assert.ok(files.length >= 10, `expected at least 10 example dossiers, found ${files.length}`);
  assert.deepEqual(files, Object.keys(expected).sort());
});

async function agrees(path: string, want: Expected, issuer?: Json) {
  const got = await verifyDossierText(readFileSync(path, "utf8"), issuer);
  if (want.exit === 2) {
    assert.equal(got.kind, "malformed", `the engine refused this as malformed: ${want.error}`);
    return;
  }
  assert.equal(got.kind, "report", "the engine produced a report");
  if (got.kind !== "report") return;
  assert.equal(got.exit, want.exit, "overall verdict");
  assert.deepEqual(
    got.checks.map((c) => `${c.name}:${c.status}`),
    want.checks.map((c) => `${c.name}:${c.status}`),
    "every named check, in order",
  );
}

for (const file of files) {
  test(`agrees with the engine on ${file}`, () => agrees(`${dir}${file}`, expected[file], issuerDocument));
}

test("every fixture is described, and every description has its file", () => {
  const present = readdirSync(fixtureDir).filter((f) => f.endsWith(".json") && f !== "expected.json");
  assert.ok(present.length >= 17, `expected at least 17 fixtures, found ${present.length}`);
  assert.deepEqual(present.sort(), Object.keys(fixtures).sort());
});

for (const [file, want] of Object.entries(fixtures)) {
  test(`agrees with the engine on ${file}`, () => agrees(`${fixtureDir}${file}`, want));
}

// Without the issuer's document nothing can come out as confirmed: a genuine
// file is intact with the signer unconfirmed.
test("without the issuer's document a genuine file is intact and unconfirmed, not tampered", async () => {
  const got = await verifyDossierText(readFileSync(`${dir}04-valid-full-lifecycle.json`, "utf8"));
  assert.equal(got.kind, "report");
  if (got.kind !== "report") return;
  assert.equal(got.exit, 3);
  assert.deepEqual(got.checks.filter((c) => c.status === "fail"), []);
  assert.equal(got.checks.find((c) => c.name === "issuer_key")?.status, "unconfirmed");
});

// What the page says, and its colour. Green is for a confirmed signer and
// nothing else, and a file that was only signed by somebody else is not called
// tampered.
async function says(path: string) {
  const got = await verifyForPage(readFileSync(path, "utf8"));
  assert.equal(got.kind, "report");
  if (got.kind !== "report") throw new Error("no report");
  return verdict(got);
}

test("the example company's genuine file is green and names it", async () => {
  const said = await says(`${dir}04-valid-full-lifecycle.json`);
  assert.equal(said.tone, "ok");
  assert.equal(said.heading, "Signed by node.acme.example.");
});

test("a file signed by somebody else in that company's name is red, not tampered", async () => {
  for (const path of [`${dir}12-signed-by-somebody-else.json`, `${fixtureDir}es256.json`]) {
    const said = await says(path);
    assert.equal(said.tone, "bad");
    assert.equal(said.heading, "Not signed by node.acme.example.");
  }
});

test("a changed file is red and called tampered", async () => {
  const said = await says(`${dir}05-tampered-signature.json`);
  assert.equal(said.tone, "bad");
  assert.match(said.heading, /^Tampered\./);
});

test("with no key list to compare with, a genuine file is neutral, never green", async () => {
  const got = await verifyDossierText(readFileSync(`${dir}04-valid-full-lifecycle.json`, "utf8"));
  assert.equal(got.kind, "report");
  if (got.kind === "report") assert.equal(verdict(got).tone, "neutral");
});

test("the example company's keys are compared with its own files only", async () => {
  const raw = readFileSync(`${dir}04-valid-full-lifecycle.json`, "utf8");
  const got = await verifyForPage(raw.replaceAll("did:web:node.acme.example", "did:web:node.other.example"));
  assert.equal(got.kind, "report");
  if (got.kind === "report") assert.equal(got.checks.find((c) => c.name === "issuer_key")?.status, "unconfirmed");
});

// The page's own claim: a single changed character in a signed member is
// caught, and caught precisely. The edit goes into the full view, so exactly
// the full view's signature and the content hashes fail; the public view,
// untouched, still verifies. It is aimed there on purpose: the `published`
// history entry records the same payload, as a node's does, and comes first in
// the file, so the first occurrence of the model id is not in the full view.
test("a one-character edit to a signed payload is caught, and only where it happened", async () => {
  const raw = readFileSync(`${dir}04-valid-full-lifecycle.json`, "utf8");
  const at = raw.indexOf('"fullView":');
  assert.ok(at > 0, "04 has a full view");
  const text = raw.slice(0, at) + raw.slice(at).replace('"ACME-LMT-48V"', '"ACME-LMT-49V"');
  const got = await verifyDossierText(text);
  assert.equal(got.kind, "report");
  if (got.kind === "report") {
    assert.equal(got.exit, 1);
    const failed = got.checks.filter((c) => c.status === "fail").map((c) => c.name);
    assert.deepEqual(failed, ["content_integrity", "full_view_signature"]);
  }
});

// RFC 8785 §3.2.3 sorts object keys by UTF-16 code unit, not by code point and
// not by UTF-8 byte. The three agree for almost every key, so a verifier that
// sorts the wrong way passes almost everything, and the golden verdicts above
// would only report it as a bad signature. The engine's canonicalisation dossier
// carries a pair on which they disagree (engine #429): "😀" is the surrogate
// pair 0xD83D 0xDE00 and "Ａ" (fullwidth A) the single unit 0xFF21, so by code
// unit the emoji comes first and by code point it comes last. That dossier, 11,
// is not a passport and the page never offers it as one; the example passports
// carry only what a real battery passport carries (engine #431).
//
// This reads the signed bytes themselves, which is what the page checks, not
// the readable copies beside them (see the next test for those).
test("keys are canonicalised by UTF-16 code unit, as the engine signed them", () => {
  assert.equal(jcs({ "Ａ": 6, "😀": 5 }), '{"😀":5,"Ａ":6}');
  const dossier = JSON.parse(readFileSync(`${dir}11-canonicalisation-vectors.json`, "utf8"));
  const signed = new TextDecoder().decode(b64urlDecode(dossier.fullView.jws.split(".")[1]));
  assert.ok(signed.indexOf('"😀"') < signed.indexOf('"Ａ"'), "the engine signed the emoji first");
  assert.equal(jcs(JSON.parse(signed)), signed, "canonicalising the signed payload again reproduces its bytes");
});

// A dossier carries each signed view twice: the JWS, and a readable copy of its
// payload that the page shows when an example is loaded. The node used to write
// the readable copies in code-point order (a serde_json map sorts by UTF-8
// bytes), so on the pair above they disagreed with the signed bytes and read as
// the very ordering bug the pair exists to catch (dpp-engine #430). The engine
// now writes every object in signed key order (dpp-engine #431), and these
// examples are its regenerated corpus, byte for byte. Order changes no verdict,
// since the page canonicalises before it checks anything; this fails if a
// re-copy from an engine without that fix brings code-point order back.
test("every object in the examples lists its keys in the order they are signed in", () => {
  const unordered: string[] = [];
  const walk = (value: unknown, at: string): void => {
    if (Array.isArray(value)) return value.forEach((v, i) => walk(v, `${at}[${i}]`));
    if (!value || typeof value !== "object") return;
    const keys = Object.keys(value);
    // An integer-like key is listed first by any JavaScript object whatever the
    // file says, so an object holding one cannot be read for order here.
    if (!keys.some((k) => /^(0|[1-9]\d*)$/.test(k)) && keys.join("\u0000") !== [...keys].sort().join("\u0000")) {
      unordered.push(at);
    }
    for (const k of keys) walk((value as Record<string, unknown>)[k], `${at}.${k}`);
  };
  for (const file of files.filter((f) => f.endsWith(".json"))) {
    walk(JSON.parse(readFileSync(`${dir}${file}`, "utf8")), file);
  }
  assert.deepEqual(unordered, [], "objects whose keys are not in UTF-16 code-unit order");
});

test("an integer beyond 2^53 is refused, not approximated", async () => {
  const raw = readFileSync(`${dir}01-valid-simple.json`, "utf8");
  const text = raw.replace('"expectedLifetimeCycles": 1200', '"expectedLifetimeCycles": 9007199254740993');
  // An edit that finds nothing leaves a valid dossier behind, and the test
  // would then fail for the wrong reason, or pass for one after a corpus change.
  assert.notEqual(text, raw, "01 carries the integer this test enlarges");
  const got = await verifyDossierText(text);
  assert.equal(got.kind, "unsupported");
});
