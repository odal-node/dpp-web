// verdict.ts — which keys the page compares a file with, and what it then says.
//
// Green means one thing: the keys that signed the file were compared with a key
// list that did not come out of the file. The page holds one such list, the
// example company's, so only a file naming that company can turn green. Anyone
// else's stays neutral: reading the list a company publishes on its own domain
// needs the node to allow other websites to, which it does not do.
import exampleIssuer from "./example-issuer-did.json" with { type: "json" };
import { verifyDossierText, type Outcome } from "./verify.ts";

type Report = Extract<Outcome, { kind: "report" }>;

export type Verdict = { tone: "ok" | "neutral" | "bad"; heading: string; body: string };

/** The check as the page runs it: with the example company's keys when the file names that company. */
export async function verifyForPage(text: string): Promise<Outcome> {
  const outcome = await verifyDossierText(text);
  if (outcome.kind !== "report" || outcome.dossier.manifest.issuerDid !== exampleIssuer.id) return outcome;
  return verifyDossierText(text, exampleIssuer);
}

/** `did:web:example.com:a` as the web address a person reads. */
const address = (did: string) => did.replace(/^did:web:/, "").replaceAll(":", "/").replace(/%3A/gi, ":");

export function verdict(report: Report): Verdict {
  const failed = report.checks.filter((c) => c.status === "fail");
  const who = address(report.dossier.manifest.issuerDid);

  if (report.exit === 0) {
    return {
      tone: "ok",
      heading: `Signed by ${who}.`,
      body: `Every check this page can run passed, and the keys are ones ${who} publishes. That shows who controls that address, not who the company is. This one is the example company of the sample files.`,
    };
  }
  // A pass is about the file, not the company: anyone can make a file that
  // passes, signed with their own keys and naming any issuer. The node calls
  // this "intact, signer not confirmed", and so does this page.
  if (report.exit === 3) {
    return {
      tone: "neutral",
      heading: "Intact. The signer is not confirmed.",
      body: "Every check this page can run passed: the file is as it was signed, with the keys it carries. That does not show who holds those keys: compare the issuer's identity with the one it publishes on its own web domain, or check the file with odal verify, version 0.18.0 or newer.",
    };
  }
  // Nothing in such a file was changed, so it must not be called tampered.
  if (failed.length === 1 && failed[0].name === "issuer_key") {
    return {
      tone: "bad",
      heading: `Not signed by ${who}.`,
      body: `The file is as it was signed, but with keys ${who} does not publish: somebody else signed it, or the key was revoked.`,
    };
  }
  return {
    tone: "bad",
    heading: `Tampered. ${failed.length} check${failed.length === 1 ? "" : "s"} failed.`,
    body: "Something in the file was changed after it was signed. The failed checks below show where.",
  };
}
