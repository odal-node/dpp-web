//! Test files for the browser checker on odal-node.io/verify, made with the
//! node's own types and judged by the node's own verifier.
//!
//! Not part of the engine. To rebuild: check dpp-engine out at v0.18.0, copy
//! this file to `crates/dpp-vault/examples/` and run
//!
//!     cargo run -p dpp-vault --example generate_web_fixtures -- <out-dir>
//!
//! The keys are new on every run, so the files differ each time and the
//! verdicts do not. Everything in them is fictional.

use std::collections::BTreeMap;
use std::path::Path;

use base64::Engine;
use dpp_crypto::jws::PublicKey;
use dpp_crypto::jws::algorithm::KeyAlgorithm;
use dpp_crypto::keystore::KeyStore;
use dpp_domain::transfer::{TransferChain, TransferRecord};
use dpp_types::audit::PassportAuditEntry;
use dpp_types::evidence::{
    DossierManifest, DossierV1, SignedKeyOrder, SignedLayer, compute_content_hashes, content_hash,
};
use dpp_vault::domain::verify::{IssuerDocument, acceptance_payload, verify_dossier_json};
use serde_json::{Value, json};

const NODE: &str = "did:web:node.acme.example";
const PID: &str = "0199a3c2-7b10-7e4a-9c3d-2f1e8b6a5d40";
const REPLACED_PID: &str = "0199a3c2-7b10-7e4a-9c3d-2f1e8b6a5d41";

struct Key {
    id: &'static str,
    kid: String,
    public: PublicKey,
}

fn key(store: &KeyStore, id: &'static str, algorithm: KeyAlgorithm) -> Key {
    let public = store
        .generate_key_with(id, algorithm)
        .expect("generate key")
        .public_key();
    Key {
        id,
        kid: format!("{NODE}#{}", public.thumbprint_uri()),
        public,
    }
}

/// How one signature is made.
type Sign<'a> = &'a dyn Fn(&Value) -> String;

/// The signature a node makes.
fn node_sign<'a>(store: &'a KeyStore, k: &'a Key) -> impl Fn(&Value) -> String + 'a {
    move |payload| dpp_crypto::jws::sign(store, k.id, payload, &k.kid).expect("sign")
}

/// A signature with a header of our choosing, for the files that must fail.
fn with_header<'a>(
    store: &'a KeyStore,
    k: &'a Key,
    header: Value,
) -> impl Fn(&Value) -> String + 'a {
    let b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD;
    move |payload| {
        let body = dpp_crypto::jws::canonicalize(payload).expect("canonicalise");
        let input = format!(
            "{}.{}",
            b64.encode(serde_json::to_vec(&header).expect("header")),
            b64.encode(body)
        );
        let signature = store
            .load_key(k.id)
            .expect("load key")
            .sign(input.as_bytes())
            .expect("sign");
        format!("{input}.{}", b64.encode(signature))
    }
}

fn method(k: &Key, id: &str, jwk: Value) -> Value {
    let _ = k;
    json!({ "id": id, "type": "JsonWebKey", "controller": NODE, "publicKeyJwk": jwk })
}

fn did_doc(keys: &[&Key]) -> Value {
    let ids: Vec<&str> = keys.iter().map(|k| k.kid.as_str()).collect();
    json!({
        "@context": ["https://www.w3.org/ns/did/v1", "https://www.w3.org/ns/cid/v1"],
        "id": NODE,
        "verificationMethod": keys
            .iter()
            .map(|k| method(k, &k.kid, k.public.published_jwk()))
            .collect::<Vec<_>>(),
        "authentication": ids,
        "assertionMethod": ids,
    })
}

fn operator(did: &str, name: &str, role: &str, country: &str) -> Value {
    json!({ "did": did, "name": name, "role": role, "euOperatorId": null, "country": country })
}

fn acme() -> Value {
    operator(NODE, "Acme Zellen GmbH", "manufacturer", "DE")
}

fn second_life() -> Value {
    operator("did:web:secondlife.example", "Second Life Storage BV", "repurposer", "NL")
}

fn recycler() -> Value {
    operator("did:web:recycling.example", "Recycling Nord GmbH", "recycler", "DE")
}

/// A completed handover, both signatures made by the node, as a node makes them.
fn record(n: u8, passport: &str, from: &Value, to: &Value, reason: &str, sign: Sign) -> TransferRecord {
    let mut rec: TransferRecord = serde_json::from_value(json!({
        "transferId": format!("0199a3c2-7b10-7e4a-9c3d-0000000000{n:02x}"),
        "passportId": passport,
        "fromOperator": from,
        "toOperator": to,
        "reason": reason,
        "fromSignature": null,
        "nodeAcceptanceAttestation": null,
        "initiatedAt": format!("2026-09-{:02}T14:00:00Z", 10 + n),
        "completedAt": format!("2026-09-{:02}T14:30:00.123456Z", 10 + n),
        "notes": null,
    }))
    .expect("transfer record");
    rec.from_signature = Some(sign(&rec.signing_payload()));
    rec.node_acceptance_attestation = Some(sign(&acceptance_payload(&rec)));
    rec
}

fn chain(passport: &str, original: &Value, records: Vec<TransferRecord>) -> TransferChain {
    serde_json::from_value(json!({
        "passportId": passport,
        "originalOperator": original,
        "transfers": records,
    }))
    .expect("transfer chain")
}

fn two_handovers(sign: Sign) -> TransferChain {
    chain(
        PID,
        &acme(),
        vec![
            record(1, PID, &acme(), &second_life(), "repurposing", sign),
            record(2, PID, &second_life(), &recycler(), "wasteHandover", sign),
        ],
    )
}

fn history() -> Vec<PassportAuditEntry> {
    let mut previous = String::new();
    [
        ("created", None, Some("draft"), "2026-09-01T09:00:00Z"),
        ("published", None, Some("active"), "2026-09-01T09:05:00.250Z"),
    ]
    .into_iter()
    .enumerate()
    .map(|(n, (action, from, to, at))| {
        let mut e = PassportAuditEntry::new(PID, action, "api-key", from, to);
        e.id = format!("0199a3c2-7b10-7e4a-8d2e-0000000000{n:02x}")
            .parse()
            .expect("audit id");
        e.timestamp = at.parse().expect("timestamp");
        let hash = e.chain_hash(&previous).expect("hash");
        e.prev_hash = Some(previous.clone());
        e.entry_hash = Some(hash.clone());
        previous = hash;
        e
    })
    .collect()
}

struct Parts<'a> {
    views: Sign<'a>,
    manifest: Sign<'a>,
    doc: Value,
    chain: Option<TransferChain>,
    earlier: Vec<TransferChain>,
}

fn dossier(p: Parts) -> Value {
    let payload = json!({
        "id": PID,
        "productGroup": "battery",
        "productName": "Test pack",
        "status": "active",
    });
    let mut d = DossierV1 {
        manifest: DossierManifest {
            format_version: DossierManifest::format_version_of(&p.earlier).into(),
            passport_id: PID.into(),
            issuer_did: NODE.into(),
            created_at: "2026-09-25T12:00:00Z".parse().expect("created_at"),
            node_version: env!("CARGO_PKG_VERSION").into(),
            core_version: dpp_domain::VERSION.into(),
            ruleset_version: None,
            content_hashes: BTreeMap::new(),
        },
        manifest_jws: String::new(),
        full_view: SignedLayer {
            jws: (p.views)(&payload),
            payload: payload.clone(),
        },
        public_view: SignedLayer {
            jws: (p.views)(&payload),
            payload,
        },
        did_documents: BTreeMap::from([(NODE.to_string(), p.doc)]),
        audit_entries: history(),
        transfer_chain: p.chain,
        earlier_transfer_chains: p.earlier,
        eol_event: None,
        checkpoint: None,
        calc_receipts: vec![],
        component_graph: None,
        qualified_seal: None,
    };
    d.manifest.content_hashes = compute_content_hashes(&d).expect("content hashes");
    d.manifest_jws = (p.manifest)(&serde_json::to_value(&d.manifest).expect("manifest"));
    serde_json::to_value(&d).expect("dossier")
}

/// One key, one handover pair, everything signed the same way.
fn plain(sign: Sign, doc: Value) -> Value {
    dossier(Parts {
        views: sign,
        manifest: sign,
        doc,
        chain: Some(two_handovers(sign)),
        earlier: vec![],
    })
}

fn main() {
    let out = std::env::args()
        .nth(1)
        .expect("usage: generate_web_fixtures <out-dir>");
    let out = Path::new(&out);
    std::fs::create_dir_all(out).expect("create output directory");

    let dir = tempfile::tempdir().expect("temp dir");
    let store = KeyStore::create(dir.path().join("keys"), "demo-fixtures-only").expect("store");
    let ed = key(&store, "ed", KeyAlgorithm::Ed25519);
    let newer = key(&store, "newer", KeyAlgorithm::Ed25519);
    let p256 = key(&store, "p256", KeyAlgorithm::EcdsaP256);
    let p384 = key(&store, "p384", KeyAlgorithm::EcdsaP384);
    let p521 = key(&store, "p521", KeyAlgorithm::EcdsaP521);

    let mut files: Vec<(&str, Value)> = Vec::new();

    for (name, k) in [
        ("two-handovers.json", &ed),
        ("es256.json", &p256),
        ("es384.json", &p384),
        ("es512.json", &p521),
    ] {
        let sign = node_sign(&store, k);
        files.push((name, plain(&sign, did_doc(&[k]))));
    }

    // Published under the old key, exported after the key was rotated.
    let old = node_sign(&store, &ed);
    let new = node_sign(&store, &newer);
    files.push((
        "rotated-key.json",
        dossier(Parts {
            views: &old,
            manifest: &new,
            doc: did_doc(&[&ed, &newer]),
            chain: None,
            earlier: vec![],
        }),
    ));

    // A passport that replaced one which had already changed hands: format 2.
    let sign = node_sign(&store, &ed);
    files.push((
        "replaced-passport.json",
        dossier(Parts {
            views: &sign,
            manifest: &sign,
            doc: did_doc(&[&ed]),
            chain: None,
            earlier: vec![chain(
                REPLACED_PID,
                &acme(),
                vec![record(3, REPLACED_PID, &acme(), &second_life(), "sale", &sign)],
            )],
        }),
    ));

    // The later roles, and operators that carry a typed identifier.
    let mut lei = acme();
    lei["identifier"] = json!({ "scheme": "icd", "icd": "0199", "value": "529900T8BM49AURSDO55" });
    let mut gln = operator(
        "did:web:scheme.example",
        "Ruecknahme System eG",
        "producerResponsibilityOrganisation",
        "DE",
    );
    gln["identifier"] = json!({ "scheme": "gs1", "ai": "417", "gln": "4000001000005" });
    let mut newer_scheme = operator(
        "did:web:treatment.example",
        "Treatment Sud SAS",
        "wasteManagementOperator",
        "FR",
    );
    newer_scheme["identifier"] = json!({ "scheme": "notYetKnown", "value": "1" });
    files.push((
        "operator-identifiers.json",
        dossier(Parts {
            views: &sign,
            manifest: &sign,
            doc: did_doc(&[&ed]),
            chain: Some(chain(
                PID,
                &lei,
                vec![
                    record(1, PID, &lei, &gln, "wasteHandover", &sign),
                    record(2, PID, &gln, &newer_scheme, "wasteHandover", &sign),
                ],
            )),
            earlier: vec![],
        }),
    ));

    // A method listed by a relative id, which names the same method.
    let fragment = ed.kid.split_once('#').expect("fragment").1.to_string();
    let relative = format!("#{fragment}");
    let mut doc = did_doc(&[&ed]);
    doc["verificationMethod"][0]["id"] = json!(relative);
    doc["assertionMethod"] = json!([relative]);
    files.push(("relative-method-id.json", plain(&sign, doc)));

    // The other registered name of the same algorithm, by a key that declares none.
    let mut doc = did_doc(&[&ed]);
    doc["verificationMethod"][0]["publicKeyJwk"] = ed.public.jwk();
    let renamed = with_header(&store, &ed, json!({ "alg": "Ed25519", "kid": ed.kid }));
    files.push(("alg-named-ed25519.json", plain(&renamed, doc)));

    // From here on, files a node would refuse.
    let mut doc = did_doc(&[&ed]);
    doc["assertionMethod"] = json!([]);
    files.push(("key-not-for-signing.json", plain(&sign, doc)));

    let mut doc = did_doc(&[&ed]);
    doc["verificationMethod"][0]["controller"] = json!("did:web:someone.example");
    files.push(("key-controlled-by-another.json", plain(&sign, doc)));

    // The method is named by another key's thumbprint.
    let misnamed = Key {
        id: ed.id,
        kid: newer.kid.clone(),
        public: ed.public.clone(),
    };
    let sign_misnamed = node_sign(&store, &misnamed);
    files.push((
        "thumbprint-of-another-key.json",
        plain(&sign_misnamed, did_doc(&[&misnamed])),
    ));

    for (name, header) in [
        ("header-without-kid.json", json!({ "alg": "EdDSA" })),
        (
            "header-with-crit.json",
            json!({ "alg": "EdDSA", "kid": ed.kid, "crit": ["exp"], "exp": 1 }),
        ),
        (
            "header-with-b64-false.json",
            json!({ "alg": "EdDSA", "kid": ed.kid, "b64": false }),
        ),
        (
            "alg-of-another-key-type.json",
            json!({ "alg": "ES256", "kid": ed.kid }),
        ),
    ] {
        let odd = with_header(&store, &ed, header);
        files.push((name, plain(&odd, did_doc(&[&ed]))));
    }

    // Signed correctly throughout, but the second handover is not by whoever
    // held the passport after the first.
    let mut broken = plain(&sign, did_doc(&[&ed]));
    broken["transferChain"]["transfers"][1] = serde_json::to_value(record(
        2,
        PID,
        &recycler(),
        &second_life(),
        "sale",
        &sign,
    ))
    .expect("record");
    broken["manifest"]["contentHashes"]["transferChain"] =
        json!(content_hash(&broken["transferChain"]).expect("chain hash"));
    broken["manifestJws"] = json!(sign(&broken["manifest"]));
    files.push(("broken-operator-order.json", broken));

    let mut expected = serde_json::Map::new();
    for (name, value) in &files {
        let body = serde_json::to_string_pretty(&SignedKeyOrder(value)).expect("serialise");
        std::fs::write(out.join(name), &body).expect("write dossier");
        // What the node says with no issuer document from outside the file,
        // which is all a page that fetches nothing can ever have.
        let issuer = IssuerDocument::Unknown("nothing was fetched");
        let verdict = match verify_dossier_json(body.as_bytes(), issuer, None) {
            Ok(report) => json!({
                "exit": report.exit_code(),
                "checks": serde_json::to_value(&report.checks).expect("checks"),
            }),
            Err(e) => json!({ "exit": 2, "error": e.to_string() }),
        };
        let failed: Vec<&str> = verdict["checks"]
            .as_array()
            .map(|checks| {
                checks
                    .iter()
                    .filter(|c| c["status"] == "fail")
                    .filter_map(|c| c["name"].as_str())
                    .collect()
            })
            .unwrap_or_default();
        println!("{name}: exit {} failed {failed:?}", verdict["exit"]);
        expected.insert((*name).into(), verdict);
    }
    std::fs::write(
        out.join("expected.json"),
        serde_json::to_string_pretty(&Value::Object(expected)).expect("serialise verdicts") + "\n",
    )
    .expect("write expected.json");
}
