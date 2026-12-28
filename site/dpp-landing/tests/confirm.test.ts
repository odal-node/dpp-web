// confirm.test.ts — who signed a file, when the visitor names the company.
//
// Run: pnpm --filter dpp-landing run test:verify
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { belongsTo, companyDomain, confirm, didHost } from "../src/lib/verify/confirm.ts";
import { verifyForPage } from "../src/lib/verify/verdict.ts";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const example = (file: string) => read(`../public/verify/examples/${file}`);
const keys = JSON.parse(read("../src/lib/verify/example-issuer-did.json"));
const genuine = example("04-valid-full-lifecycle.json");
const forged = example("12-signed-by-somebody-else.json");
const host = "node.acme.example";
const at = new Date("2026-12-28T12:00:00Z");

test("a website is reduced to its host, and anything else is refused", () => {
  for (const [typed, want] of [
    ["company.com", "company.com"],
    [" https://www.Company.com/about?x=1 ", "company.com"],
    ["company.com.", "company.com"],
    ["bücher.de", "xn--bcher-kva.de"],
  ]) {
    assert.equal(companyDomain(typed), want, typed);
  }
  for (const typed of ["", "com", "localhost", "192.168.1.10", "[::1]", "a company.com", "ftp://company.com", "https://me@company.com"]) {
    assert.equal(companyDomain(typed), null, typed);
  }
});

test("a page asks a public host only: no path, no port, no address", () => {
  assert.equal(didHost("did:web:api.company.com"), "api.company.com");
  for (const did of ["did:web:company.com:users:7", "did:web:localhost%3A8001", "did:web:127.0.0.1", "did:web:localhost", "did:key:z6Mk"]) {
    assert.equal(didHost(did), null, did);
  }
});

test("an address belongs to the website or to a name under it, never a lookalike", () => {
  assert.ok(belongsTo("company.com", "company.com"));
  assert.ok(belongsTo("api.company.com", "company.com"));
  assert.ok(!belongsTo("evilcompany.com", "company.com"));
  assert.ok(!belongsTo("company.com.evil.example", "company.com"));
  assert.ok(!belongsTo("company.com", "api.company.com"));
});

test("keys read from the address turn a genuine file green, naming the address and the time", async () => {
  const { said } = await confirm(genuine, keys, host, { from: "address", at });
  assert.equal(said.tone, "ok");
  assert.equal(said.heading, "Signed by node.acme.example.");
  assert.match(said.body, /28 December 2026 at 12:00 UTC/);
});

test("keys read from the address turn a file somebody else signed red", async () => {
  const { said } = await confirm(forged, keys, host, { from: "address", at });
  assert.equal(said.tone, "bad");
  assert.equal(said.heading, "Not signed by node.acme.example.");
});

test("a list added by hand never turns the box green", async () => {
  const matched = await confirm(genuine, keys, host, { from: "visitor" });
  assert.equal(matched.said.tone, "neutral");
  assert.equal(matched.said.heading, "Matches the key list you added.");
  const refused = await confirm(forged, keys, host, { from: "visitor" });
  assert.equal(refused.said.tone, "bad");
});

test("a file that is not this address's key list proves nothing either way", async () => {
  for (const document of [null, {}, [], "did:web:node.acme.example", { ...keys, id: "did:web:other.example" }]) {
    for (const source of [{ from: "address" as const, at }, { from: "visitor" as const }]) {
      const { said, report } = await confirm(forged, document, host, source);
      assert.ok(said.tone === "neutral" || said.tone === "warn", `${JSON.stringify(document)} from ${source.from}`);
      assert.equal(report, null);
    }
  }
});

// The demo company: two files published apart, which have to stay a pair.
test("the demo company's file is confirmed by the key list its address publishes", async () => {
  const file = read("../public/verify/demo/demo-company.json");
  const list = JSON.parse(read("../../demo/public/.well-known/did.json"));

  const first = await verifyForPage(file);
  assert.equal(first.kind, "report");
  if (first.kind === "report") assert.equal(first.exit, 3, "no built-in keys: it starts neutral");

  const demo = didHost(list.id)!;
  assert.equal(demo, "demo.odal-node.io");
  assert.ok(belongsTo(demo, companyDomain("odal-node.io")!));
  const { said } = await confirm(file, list, demo, { from: "address", at });
  assert.equal(said.heading, "Signed by demo.odal-node.io.");

  assert.match(read("../../demo/public/_headers"), /\n\/\.well-known\/did\.json\n  Access-Control-Allow-Origin: \*\n/);
});

test("the demo file's public view holds no field that has a narrower audience", () => {
  const shown = JSON.parse(read("../public/verify/demo/demo-company.json")).publicView.payload;
  const narrower = JSON.parse(read("../src/data/product-groups/battery.json")).disclosure;
  const leaked = [...Object.keys(shown), ...Object.keys(shown.productGroupData)].filter((k) => k in narrower);
  assert.deepEqual(leaked, []);
});

// ── the frame that makes the request ─────────────────────────────────────────

/** The script of /keys-reader/ run as written, with a stand-in network. */
function frame(respond: () => Response | Promise<Response>) {
  const script = /<script>([\s\S]*)<\/script>/.exec(read("../public/keys-reader/index.html"))![1];
  const asked: { url: string; init: RequestInit }[] = [];
  const sent: { host: string; text: string | null }[] = [];
  let hear: (event: unknown) => Promise<void> = async () => {};
  // Copied out of the script's realm, so plain equality can read it.
  const parent = { postMessage: (message: unknown) => sent.push(JSON.parse(JSON.stringify(message))) };
  runInContext(
    script,
    createContext({
      parent,
      Blob,
      AbortSignal,
      addEventListener: (_: string, listener: typeof hear) => (hear = listener),
      fetch: async (url: string, init: RequestInit) => {
        asked.push({ url, init });
        return respond();
      },
    }),
  );
  return { asked, sent, say: (data: unknown, source: unknown = parent) => hear({ data, source }) };
}

test("the frame asks one address, with no cookies, no referrer and no redirect", async () => {
  const f = frame(() => new Response('{"id":"x"}'));
  await f.say({ host: "api.company.com" });
  assert.equal(f.asked.length, 1);
  const [{ url, init }] = f.asked;
  assert.equal(url, "https://api.company.com/.well-known/did.json");
  assert.deepEqual(
    [init.credentials, init.referrerPolicy, init.redirect, init.cache, init.method, init.body],
    ["omit", "no-referrer", "error", "no-store", undefined, undefined],
  );
  assert.deepEqual(f.sent, [{ host: "api.company.com", text: '{"id":"x"}' }]);
});

test("the frame asks nothing for a name that is not a public host, or for a stranger", async () => {
  const f = frame(() => new Response("{}"));
  for (const host of ["localhost", "127.0.0.1", "company.com/x", "company.com@evil.example", "evil.example?d=", 7, undefined]) {
    await f.say({ host });
  }
  await f.say({ host: "api.company.com" }, {});
  assert.deepEqual(f.asked, []);
  assert.deepEqual(f.sent, []);
});

test("an answer that fails, or is over 1 MiB, comes back as nothing read", async () => {
  for (const respond of [
    () => new Response("no", { status: 404 }),
    () => new Response("x".repeat(1024 * 1024 + 1)),
    () => Promise.reject(new TypeError("Failed to fetch")),
  ]) {
    const f = frame(respond);
    await f.say({ host: "api.company.com" });
    assert.deepEqual(f.sent, [{ host: "api.company.com", text: null }]);
  }
});
