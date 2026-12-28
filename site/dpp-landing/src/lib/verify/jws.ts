// jws.ts — which key a signature names, and whether it holds.
//
// The browser twin of dpp-crypto's `resolve_verification_key` and `verify_jws`.
// A signature names its key by the absolute URL of a verification method in the
// signer's DID document (`did:web:…#…`). The method has to be the document's
// own and listed for signing, and the header may only confirm the algorithm the
// key already has. There is no fallback: a signature that names no key is not
// checked against whichever one comes first.
import { b64urlDecode, bytesEqual, jcs, sha256Hex, utf8, type Json } from "./canonical.ts";
import { Unsupported, hasDuplicateKeys } from "./dossier.ts";

type Obj = { [key: string]: Json };
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

const THUMBPRINT_URI = "urn:ietf:params:oauth:jwk-thumbprint:sha-256:";

/** The key types the node signs with, by curve. `size` and `signature` are in bytes. */
const CURVES = {
  Ed25519: { kty: "OKP", size: 32, signature: 64, algs: ["EdDSA", "Ed25519"], hash: null },
  "P-256": { kty: "EC", size: 32, signature: 64, algs: ["ES256"], hash: "SHA-256" },
  "P-384": { kty: "EC", size: 48, signature: 96, algs: ["ES384"], hash: "SHA-384" },
  "P-521": { kty: "EC", size: 66, signature: 132, algs: ["ES512"], hash: "SHA-512" },
} as const;
type Curve = keyof typeof CURVES;

export type PublicKey = { curve: Curve; thumbprint: string; key: CryptoKey };

const toBase64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** RFC 7638, in the URI form of RFC 9278. */
async function thumbprintUri(members: Obj): Promise<string> {
  const hex = await sha256Hex(utf8(jcs(members)));
  const digest = Uint8Array.from(hex.match(/../g)!, (pair) => parseInt(pair, 16));
  return THUMBPRINT_URI + toBase64url(digest);
}

/** A coordinate of exactly the curve's width, or nothing. */
function coordinate(value: Json | undefined, size: number): Uint8Array | null {
  if (typeof value !== "string" || value.length !== Math.ceil((size * 4) / 3)) return null;
  try {
    return b64urlDecode(value);
  } catch {
    return null;
  }
}

/** `PublicKey::from_jwk`. */
async function publicKey(jwk: Json | undefined): Promise<PublicKey | null> {
  if (!isObj(jwk) || typeof jwk.crv !== "string" || !Object.hasOwn(CURVES, jwk.crv)) return null;
  const curve = jwk.crv as Curve;
  const { kty, size } = CURVES[curve];
  if (jwk.kty !== kty) return null;
  const x = coordinate(jwk.x, size);
  const y = kty === "EC" ? coordinate(jwk.y, size) : null;
  if (!x || (kty === "EC" && !y)) return null;
  const members: Obj = { crv: curve, kty, x: jwk.x as string, ...(y ? { y: jwk.y as string } : {}) };
  const bytes = y ? new Uint8Array([4, ...x, ...y]) : x;
  const algorithm = y ? { name: "ECDSA", namedCurve: curve } : { name: "Ed25519" };
  try {
    const key = await crypto.subtle.importKey("raw", bytes as BufferSource, algorithm, false, ["verify"]);
    return { curve, thumbprint: await thumbprintUri(members), key };
  } catch (e) {
    // A browser without the curve is not a file with a bad key.
    if ((e as Error).name === "NotSupportedError") throw new Unsupported(`this browser cannot check ${curve} signatures`);
    return null;
  }
}

/** The protected header, or null where the node cannot read it either. */
function header(segment: string): Obj | null {
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b64urlDecode(segment));
    const h: unknown = JSON.parse(text);
    return isObj(h) && !hasDuplicateKeys(text) ? h : null;
  } catch {
    return null;
  }
}

/** The key in `doc` that `jws` names, if the document lets it sign. */
export async function resolvePublicKey(jws: string, doc: Json | undefined): Promise<PublicKey | null> {
  const h = header(jws.split(".")[0]);
  if (!h || typeof h.kid !== "string" || typeof h.alg !== "string") return null;
  const kid = h.kid;
  const hash = kid.indexOf("#");
  if (hash < 0 || !isObj(doc) || typeof doc.id !== "string") return null;
  const id = doc.id;
  const fragment = kid.slice(hash + 1);
  if (!fragment || kid.slice(0, hash) !== id) return null;

  const absolute = (ref: string) => (ref.startsWith("#") ? id + ref : ref);
  if (!Array.isArray(doc.verificationMethod)) return null;
  const method = doc.verificationMethod.find((m) => isObj(m) && typeof m.id === "string" && absolute(m.id) === kid);
  if (!isObj(method) || method.controller !== id) return null;
  const signing = Array.isArray(doc.assertionMethod) ? doc.assertionMethod : [];
  if (!signing.some((ref) => typeof ref === "string" && absolute(ref) === kid)) return null;

  const jwk = method.publicKeyJwk;
  const key = await publicKey(jwk);
  if (!key) return null;
  // A fragment that claims to be a thumbprint has to be this key's.
  if (fragment.startsWith(THUMBPRINT_URI) && fragment !== key.thumbprint) return null;
  if (Object.hasOwn(jwk as Obj, "alg") && (jwk as Obj).alg !== h.alg) return null;
  if (!(CURVES[key.curve].algs as readonly string[]).includes(h.alg)) return null;
  return key;
}

/** `verify_jws`: false for a signature that does not hold; throws on anything malformed. */
async function verifyJws(jws: string, { curve, key }: PublicKey): Promise<boolean> {
  const parts = jws.split(".");
  if (parts.length !== 3) throw new Error("not a compact JWS");
  const h = header(parts[0]);
  if (!h) throw new Error("the protected header cannot be read");
  if (Object.hasOwn(h, "crit")) throw new Error("the header marks a parameter as critical");
  if (Object.hasOwn(h, "b64") && h.b64 !== true) throw new Error("the header asks for an unencoded payload");
  const { algs, hash, signature: length } = CURVES[curve];
  if (!(algs as readonly string[]).includes(h.alg as string)) throw new Error("the header names another algorithm than the key's");
  const signature = b64urlDecode(parts[2]);
  if (signature.length !== length) throw new Error(`a ${curve} signature is ${length} bytes`);
  return crypto.subtle.verify(
    hash ? { name: "ECDSA", hash } : { name: "Ed25519" },
    key,
    signature as BufferSource,
    utf8(`${parts[0]}.${parts[1]}`),
  );
}

/** `verify_jws_content`: the signature holds AND covers exactly these canonical bytes. */
export async function verifyJwsContent(jws: string, key: PublicKey, expected: Json): Promise<boolean> {
  if (!(await verifyJws(jws, key))) return false;
  return bytesEqual(b64urlDecode(jws.split(".")[1]), utf8(jcs(expected)));
}
