// confirm.ts — finding out who signed a file, when the visitor names the company.
//
// The file says which address signed it, and the file is not to be trusted. So
// the visitor names the company's website, and the page goes on only if the
// file's address is that website or sits under it. Otherwise a forger would get
// a green box by naming an address of their own, and a crafted file could make a
// visitor's browser call anyone.
//
// Green only for keys the page read from that address itself. A list the visitor
// adds by hand may have come from anywhere, so it never turns the box green.
import type { Json } from "./canonical.ts";
import { verifyDossierText, type Outcome } from "./verify.ts";

export type Report = Extract<Outcome, { kind: "report" }>;
export type Said = { tone: "ok" | "neutral" | "warn" | "bad"; heading: string; body: string };

/** A public host name: two labels or more, and not an IP address. */
const PUBLIC_HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/;

/** A website as a visitor types it, down to its host name, or null. */
export function companyDomain(typed: string): string | null {
  const text = typed.trim();
  if (!text || /\s/.test(text)) return null;
  try {
    const url = new URL(text.includes("://") ? text : `https://${text}`);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return null;
    const host = url.hostname.replace(/\.$/, "").replace(/^www\./, "");
    return PUBLIC_HOST.test(host) ? host : null;
  } catch {
    return null;
  }
}

/** The host a `did:web` names, where a page can ask it: a public name, no path, no port. */
export function didHost(did: string): string | null {
  const host = /^did:web:([^:%/]+)$/.exec(did)?.[1].toLowerCase();
  return host && PUBLIC_HOST.test(host) ? host : null;
}

/** `api.company.com` belongs to `company.com`; `evilcompany.com` does not. */
export const belongsTo = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);

export const keyListAddress = (host: string) => `https://${host}/.well-known/did.json`;

export const anotherAddress = (host: string, domain: string): Said => ({
  tone: "warn",
  heading: "This file names another address.",
  body: `It says it was signed under ${host}, which is not part of ${domain}. Nothing was asked of either. Ask the company which address it signs with.`,
});

export const couldNotRead = (host: string): Said => ({
  tone: "neutral",
  heading: "Intact. The signer is not confirmed.",
  body: `The page could not read the keys of ${host}. The site may be down, or may not let other websites read them.`,
});

/** Where a key list came from: read by the page at `at`, or added by the visitor. */
export type Source = { from: "address"; at: Date } | { from: "visitor" };

/**
 * The file checked against `document`, and what to say. `report` is null where
 * `document` is not this address's key list at all, which proves nothing either way.
 */
export async function confirm(
  text: string,
  document: unknown,
  host: string,
  source: Source,
): Promise<{ said: Said; report: Report | null }> {
  const listed = typeof document === "object" && document !== null && (document as { id?: unknown }).id;
  if (listed !== `did:web:${host}`) {
    const said: Said =
      source.from === "address"
        ? couldNotRead(host)
        : { tone: "warn", heading: `That is not the key list of ${host}.`, body: "Save the page at the address above and add that file." };
    return { said, report: null };
  }

  const report = await verifyDossierText(text, document as Json);
  if (report.kind !== "report") throw new Error("the file checked before can no longer be read");
  const failed = report.checks.filter((c) => c.status === "fail");

  if (failed.length === 0) {
    const said: Said =
      source.from === "address"
        ? {
            tone: "ok",
            heading: `Signed by ${host}.`,
            body: `Checked with the keys ${host} publishes, on ${source.at.toLocaleString("en-GB", { dateStyle: "long", timeStyle: "short", timeZone: "UTC" })} UTC. That shows who controls that address. Make sure it is the company you mean.`,
          }
        : {
            tone: "neutral",
            heading: "Matches the key list you added.",
            body: `If you saved that list from ${host} yourself, ${host} signed this file. This page cannot see where the list came from.`,
          };
    return { said, report };
  }

  const said: Said =
    source.from === "address"
      ? { tone: "bad", heading: `Not signed by ${host}.`, body: `The keys that signed this file are not ones ${host} publishes: somebody else signed it, or the key was revoked.` }
      : { tone: "bad", heading: "Does not match the key list you added.", body: `The keys that signed this file are not in it. If you saved it from ${host}, ${host} did not sign this file, or has revoked the key.` };
  return { said, report };
}
