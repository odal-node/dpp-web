// verify.ts — the browser twin of dpp-vault's `verify_dossier_json`.
//
// Runs the node's checks in the node's order, each independently, so one
// tamper flips the check it touches and not the rest. Nothing is fetched and
// nothing is sent: every key comes from the DID documents embedded in the
// file, so a pass says the file is intact and not who signed it.
//
// Differences from the node, all reported or stated on the page:
//
//   - `issuer_key` comes out unconfirmed. The node can compare the keys with
//     the issuer's published DID document; this page may not fetch it. A caller
//     that already holds that document can pass it in.
//   - `qualified_seal` is not opened. The node reads a CAdES seal with a seal
//     inspector; the browser has none, which the node itself reports as
//     "not opened" rather than failed.
//   - A file the browser cannot reproduce byte for byte (an integer beyond
//     2^53) is refused as unsupported instead of checked approximately.
//
// Golden-tested against verdicts the engine's own verifier produced on
// dossiers the engine's own types built: tests/verify.test.ts.
import { contentHash, jcs, type Json } from "./canonical.ts";
import {
  Malformed,
  Unsupported,
  auditValue,
  chainValue,
  dossierValue,
  manifestValue,
  parseDossier,
  operatorJson,
  type Dossier,
  type Transfer,
  type TransferChain,
} from "./dossier.ts";
import { resolvePublicKey, verifyJwsContent, type PublicKey } from "./jws.ts";

export type CheckName =
  | "manifest_signature"
  | "content_integrity"
  | "full_view_signature"
  | "public_view_signature"
  | "audit_chain"
  | "transfer_chain"
  | "checkpoint"
  | "calc_receipts"
  | "component_graph"
  | "qualified_seal"
  | "issuer_key"
  | "input_fidelity";

export type CheckStatus = { status: "pass" } | { status: "fail" | "absent" | "unconfirmed"; detail: string };
export type Check = { name: CheckName } & CheckStatus;

export type Outcome =
  | { kind: "malformed"; message: string }
  | { kind: "unsupported"; message: string }
  /** `exit` as `odal verify` gives it: 1 a check failed, 3 intact but the signer not confirmed. */
  | { kind: "report"; exit: 0 | 1 | 3; checks: Check[]; dossier: Dossier };

const pass = (): CheckStatus => ({ status: "pass" });
const fail = (detail: string): CheckStatus => ({ status: "fail", detail });
const absent = (detail: string): CheckStatus => ({ status: "absent", detail });
const unconfirmed = (detail: string): CheckStatus => ({ status: "unconfirmed", detail });

type Obj = { [key: string]: Json };
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

// ── signatures ───────────────────────────────────────────────────────────────

/** A DID document of the file's own, never an inherited property of the object holding them. */
const documentOf = (d: Dossier, did: string): Json | undefined =>
  Object.hasOwn(d.didDocuments, did) ? d.didDocuments[did] : undefined;

async function signatureCheck(jws: string, key: PublicKey | null, noKey: string, payload: Json, wrong: string): Promise<CheckStatus> {
  if (!key) return fail(noKey);
  try {
    return (await verifyJwsContent(jws, key, payload)) ? pass() : fail(wrong);
  } catch (e) {
    return fail(`malformed signature: ${(e as Error).message}`);
  }
}

/**
 * A signed view. Its key is the one its own signature names: the manifest is
 * signed at export and the views at publish, and a key rotation may lie between.
 */
async function viewSignature(d: Dossier, jws: string, payload: Json): Promise<CheckStatus> {
  const issuer = d.manifest.issuerDid;
  const doc = documentOf(d, issuer);
  return signatureCheck(
    jws,
    doc === undefined ? null : await resolvePublicKey(jws, doc),
    doc === undefined
      ? `no DID document available for issuer ${issuer}`
      : `the signature names a key that the DID document of ${issuer} does not list`,
    payload,
    "signature invalid, or covers different content than this payload",
  );
}

/** Whether the keys the three signatures were checked with are ones the issuer publishes. */
async function issuerKey(d: Dossier, published: Json | undefined): Promise<CheckStatus> {
  const did = d.manifest.issuerDid;
  if (published === undefined) {
    return unconfirmed(`nothing outside this file says that ${did} signed it: this page does not fetch the issuer's DID document`);
  }
  if (!isObj(published) || published.id !== did) return fail(`this is not the DID document of ${did}`);
  const embedded = documentOf(d, did);
  for (const [part, jws] of [["manifest", d.manifestJws], ["full view", d.fullView.jws], ["public view", d.publicView.jws]]) {
    const theirs = await resolvePublicKey(jws, published);
    const used = await resolvePublicKey(jws, embedded);
    if (!theirs || theirs.thumbprint !== used?.thumbprint) {
      return fail(`the key that signed the ${part} is not one ${did} publishes: somebody else signed it, or the key was revoked`);
    }
  }
  return pass();
}

// ── the chains ───────────────────────────────────────────────────────────────

async function auditChain(d: Dossier): Promise<CheckStatus> {
  let expected = "";
  for (const [index, e] of d.auditEntries.entries()) {
    const stored = e.prevHash ?? "";
    if (stored !== expected) {
      return fail(`broken at entry ${index}: prev_hash link broken: stored ${JSON.stringify(stored)}, expected ${JSON.stringify(expected)}`);
    }
    const recomputed = await contentHash({
      id: e.id,
      passportId: e.passportId,
      actor: e.actor,
      action: e.action,
      previousStatus: e.previousStatus,
      newStatus: e.newStatus,
      metadata: e.metadata,
      timestamp: e.timestamp,
      prevHash: expected,
    });
    if ((e.entryHash ?? "") !== recomputed) return fail(`broken at entry ${index}: entry_hash mismatch — content tampered`);
    expected = recomputed;
  }
  return pass();
}

const signingPayload = (t: Transfer): Json => ({
  transferId: t.transferId,
  passportId: t.passportId,
  fromOperator: operatorJson(t.fromOperator),
  toOperator: operatorJson(t.toOperator),
  reason: t.reason,
  initiatedAt: t.initiatedAt,
});

const acceptancePayload = (t: Transfer): Json => ({ attests: "acceptance", ...(signingPayload(t) as Obj) });

async function transferSignature(d: Dossier, jws: string, payload: Json): Promise<string | null> {
  const did = d.manifest.issuerDid;
  const doc = documentOf(d, did);
  if (doc === undefined) return `no DID document available for ${did} — cannot verify`;
  const key = await resolvePublicKey(jws, doc);
  if (!key) return `no usable assertion key found in DID document for ${did}`;
  try {
    return (await verifyJwsContent(jws, key, payload))
      ? null
      : `signature does not verify against ${did}'s key, or covers different content than the transfer terms`;
  } catch (e) {
    return `malformed signature: ${(e as Error).message}`;
  }
}

/**
 * What core refuses to read as a chain: a record for another passport, one with
 * two outcomes or completed without both signatures, one not made by whoever
 * held the passport then, or anything after a handover still pending.
 */
function chainRefusal(chain: TransferChain): string | null {
  let holder = chain.originalOperator.did;
  let pending = false;
  for (const [index, t] of chain.transfers.entries()) {
    const signed = t.fromSignature !== null && t.nodeAcceptanceAttestation !== null;
    const complete = signed && t.completedAt !== null && t.rejectedAt === null && t.cancelledAt === null;
    const reason =
      t.passportId !== chain.passportId ? "it is for another passport"
      : [t.completedAt, t.rejectedAt, t.cancelledAt].filter((at) => at !== null).length > 1 ? "it records more than one outcome"
      : t.completedAt !== null && !(signed && t.rejectedAt === null && t.cancelledAt === null) ? "it records a completion without both signatures"
      : t.fromOperator.did !== holder ? `it is from ${t.fromOperator.did}, and the passport was held by ${holder}`
      : pending ? "another handover is still pending"
      : null;
    if (reason) return `transfer ${index} of passport ${chain.passportId}: ${reason}`;
    pending = !complete && t.rejectedAt === null && t.cancelledAt === null;
    if (complete) holder = t.toOperator.did;
  }
  return null;
}

/** The members of a dossier that hold chains, and what core refuses in them. */
function refusedChains(d: Dossier): { members: string[]; refusals: string[] } {
  const members: string[] = [];
  const refusals: string[] = [];
  for (const [name, chains] of [
    ["earlierTransferChains", d.earlierTransferChains],
    ["transferChain", d.transferChain ? [d.transferChain] : []],
  ] as const) {
    const found = chains.map(chainRefusal).filter((r): r is string => r !== null);
    if (found.length) members.push(name);
    refusals.push(...found);
  }
  return { members, refusals };
}

/**
 * The chain of this passport, and those of the passports it replaced. Both
 * signatures of a handover are the hosting node's, whoever hands over to whom,
 * so both are checked against the dossier's issuer.
 */
async function transferChain(d: Dossier): Promise<CheckStatus> {
  const chains = [...d.earlierTransferChains, ...(d.transferChain ? [d.transferChain] : [])];
  if (!chains.length) return absent("no transfer chain on this passport");
  for (const chain of chains) {
    for (const [index, t] of chain.transfers.entries()) {
      const completed = t.completedAt !== null && t.rejectedAt === null && t.cancelledAt === null;
      const broken = (leg: string, issue: string) =>
        fail(`broken at transfer ${index} of passport ${chain.passportId}: ${leg}(${JSON.stringify(issue)})`);
      if (t.fromSignature !== null) {
        const issue = await transferSignature(d, t.fromSignature, signingPayload(t));
        if (issue) return broken("From", issue);
      } else if (completed) {
        return broken("From", "completed transfer is missing the from-operator signature");
      }
      if (t.nodeAcceptanceAttestation !== null) {
        const issue = await transferSignature(d, t.nodeAcceptanceAttestation, acceptancePayload(t));
        if (issue) return broken("Acceptance", issue);
      } else if (completed) {
        return broken("Acceptance", "completed transfer is missing the node's acceptance attestation");
      }
    }
  }
  return pass();
}

// ── members that carry their own report ──────────────────────────────────────

function componentGraph(report: Json | null): CheckStatus {
  if (report === null) return absent("no component graph on this passport");
  const nodes = isObj(report) && Array.isArray(report.nodes) ? report.nodes : [];
  const unverified = nodes.filter((n) => isObj(n) && n.verified === false) as Obj[];
  if (!unverified.length) return pass();
  const bad = unverified.find((n) => typeof n.reason === "string" && ["hashMismatch", "cycle", "malformedRef"].includes(n.reason));
  if (bad) return fail(`component tree integrity violation at ${bad.path === undefined ? "unknown" : JSON.stringify(bad.path)}`);
  return absent(`${unverified.length} component(s) could not be verified at snapshot time (unreachable or beyond walk bounds)`);
}

async function contentHashes(d: Dossier): Promise<Record<string, string>> {
  const out: Record<string, string> = {
    fullView: await contentHash(d.fullView.payload),
    publicView: await contentHash(d.publicView.payload),
    auditEntries: await contentHash(d.auditEntries.map(auditValue)),
  };
  if (d.transferChain) out.transferChain = await contentHash(chainValue(d.transferChain));
  if (d.earlierTransferChains.length) out.earlierTransferChains = await contentHash(d.earlierTransferChains.map(chainValue));
  if (d.eolEvent !== null) out.eolEvent = await contentHash(d.eolEvent);
  if (d.componentGraph !== null) out.componentGraph = await contentHash(d.componentGraph);
  if (d.qualifiedSeal !== null) out.qualifiedSeal = await contentHash(d.qualifiedSeal);
  return out;
}

/** `refused`: chains core will not read, hashed as the document carries them. */
async function contentIntegrity(d: Dossier, refused: [string, Json][]): Promise<CheckStatus> {
  let recomputed: Record<string, string>;
  try {
    recomputed = await contentHashes(d);
    for (const [name, raw] of refused) recomputed[name] = await contentHash(raw);
  } catch (e) {
    return fail(`cannot canonicalise dossier members: ${(e as Error).message}`);
  }
  const committed = d.manifest.contentHashes;
  const keys = new Set([...Object.keys(recomputed), ...Object.keys(committed)]);
  if ([...keys].every((k) => recomputed[k] === committed[k])) return pass();
  const mismatched = Object.keys(recomputed).sort().filter((k) => recomputed[k] !== committed[k]);
  return fail(`content hash mismatch for: ${mismatched.join(", ")}`);
}

// ── the entry point ──────────────────────────────────────────────────────────

/**
 * Verify a dossier's raw text. Never throws; every outcome is a value.
 * `issuerDocument` is the issuer's DID document from somewhere other than the
 * file, for a caller that has it.
 */
export async function verifyDossierText(text: string, issuerDocument?: Json): Promise<Outcome> {
  try {
    return await verify(text, issuerDocument);
  } catch (e) {
    if (e instanceof Unsupported) return { kind: "unsupported", message: e.message };
    return { kind: "malformed", message: (e as Error).message };
  }
}

async function verify(text: string, issuerDocument: Json | undefined): Promise<Outcome> {
  const { raw, dossier: d, duplicateKey } = parseDossier(text);
  const { members, refusals } = refusedChains(d);
  // A dossier with a refused chain is read again without it, and the node
  // first refuses the whole document if any object in it repeats a key.
  if (refusals.length && duplicateKey !== undefined) throw new Malformed(`duplicate key \`${duplicateKey}\``);
  const carried = raw as Obj;
  const refused = members.map((name): [string, Json] => [name, carried[name]]);
  const without = (value: Obj) => Object.fromEntries(Object.entries(value).filter(([name]) => !members.includes(name)));

  const issuer = d.manifest.issuerDid;
  const issuerDoc = documentOf(d, issuer);

  const checks: Check[] = [
    {
      name: "manifest_signature",
      ...(await signatureCheck(
        d.manifestJws,
        issuerDoc === undefined ? null : await resolvePublicKey(d.manifestJws, issuerDoc),
        `no DID document available for issuer ${issuer}`,
        manifestValue(d.manifest),
        "manifest signature invalid, or covers different content than this manifest",
      )),
    },
    { name: "content_integrity", ...(await contentIntegrity(d, refused)) },
    { name: "full_view_signature", ...(await viewSignature(d, d.fullView.jws, d.fullView.payload)) },
    { name: "public_view_signature", ...(await viewSignature(d, d.publicView.jws, d.publicView.payload)) },
    { name: "audit_chain", ...(await auditChain(d)) },
    {
      name: "transfer_chain",
      ...(refusals.length
        ? fail(`the transfer chain is refused by dpp-core: ${refusals.join("; ")}`)
        : await transferChain(d)),
    },
    {
      name: "checkpoint",
      ...(d.checkpoint === null
        ? absent("checkpoint layer not yet implemented — audit chain integrity is checked, but nothing pins the chain head against third-party re-hash")
        : fail("checkpoint present but this verifier build does not yet check it")),
    },
    {
      name: "calc_receipts",
      ...(d.calcReceipts.length === 0
        ? absent("no calculation receipts — dpp-calc invocation is not yet wired (licensed factor data pending)")
        : fail("calc receipts present but this verifier build does not yet check them")),
    },
    { name: "component_graph", ...componentGraph(d.componentGraph) },
    {
      name: "qualified_seal",
      ...(d.qualifiedSeal === null
        ? absent("this passport carries no qualified seal")
        : absent("no seal reader was supplied, so the seal was not opened")),
    },
    { name: "issuer_key", ...(await issuerKey(d, issuerDocument)) },
    {
      name: "input_fidelity",
      ...(jcs(without(carried)) === jcs(without(dossierValue(d)))
        ? pass()
        : fail("dossier content changed after parsing — a field was likely dropped silently (e.g. an unknown field nested inside a tolerant type such as a transfer record)")),
    },
  ];

  const has = (status: CheckStatus["status"]) => checks.some((c) => c.status === status);
  return { kind: "report", exit: has("fail") ? 1 : has("unconfirmed") ? 3 : 0, checks, dossier: d };
}
