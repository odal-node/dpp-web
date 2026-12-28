//! The demo company of odal-node.io/verify: one proof file and the public key
//! list that confirms it, made with the engine's own types and signing code and
//! judged by the engine's own verifier. Everything in it is invented.
//!
//! Not part of the engine. To rebuild: check dpp-engine out at v0.18.0, copy
//! this file to `crates/dpp-vault/examples/generate_demo_company.rs` and run
//!
//!     cargo run -p dpp-vault --example generate_demo_company -- \
//!         <full.json> <public.json> <out-dir>
//!
//! `full.json` and `public.json` are the passport as the two readers see it.
//! The signing key is made for the run and deleted with it, so nothing else can
//! ever be signed as the demo company. Publish both files it writes together: a
//! new run is a new key, and the old proof file stops matching.

use std::collections::BTreeMap;
use std::path::Path;

use dpp_crypto::jws::algorithm::KeyAlgorithm;
use dpp_crypto::keystore::KeyStore;
use dpp_types::audit::PassportAuditEntry;
use dpp_types::evidence::{
    DossierManifest, DossierV1, SignedKeyOrder, SignedLayer, compute_content_hashes,
};
use dpp_vault::domain::verify::{IssuerDocument, verify_dossier_json};
use serde_json::{Value, json};

const COMPANY: &str = "did:web:demo.odal-node.io";
const PID: &str = "0199a3c2-7b10-7e4a-9c3d-2f1e8b6a5d50";

fn read(path: &str) -> Value {
    serde_json::from_str(&std::fs::read_to_string(path).expect("read passport")).expect("JSON")
}

fn history() -> Vec<PassportAuditEntry> {
    let mut previous = String::new();
    [
        ("created", None, Some("draft"), "2026-12-28T09:00:00Z"),
        ("published", None, Some("active"), "2026-12-28T09:05:00Z"),
    ]
    .into_iter()
    .enumerate()
    .map(|(n, (action, from, to, at))| {
        let mut e = PassportAuditEntry::new(PID, action, "api-key", from, to);
        e.id = format!("0199a3c2-7b10-7e4a-8d2e-0000000001{n:02x}")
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

fn main() {
    let mut args = std::env::args().skip(1);
    let usage = "usage: generate_demo_company <full.json> <public.json> <out-dir>";
    let full = read(&args.next().expect(usage));
    let public = read(&args.next().expect(usage));
    let out = args.next().expect(usage);
    let out = Path::new(&out);

    let dir = tempfile::tempdir().expect("temp dir");
    let store = KeyStore::create(dir.path().join("keys"), "used-once").expect("store");
    let key = store
        .generate_key_with("demo", KeyAlgorithm::Ed25519)
        .expect("generate key")
        .public_key();
    let kid = format!("{COMPANY}#{}", key.thumbprint_uri());
    let sign = |payload: &Value| dpp_crypto::jws::sign(&store, "demo", payload, &kid).expect("sign");
    let document = json!({
        "@context": ["https://www.w3.org/ns/did/v1", "https://www.w3.org/ns/cid/v1"],
        "id": COMPANY,
        "verificationMethod": [{
            "id": kid,
            "type": "JsonWebKey",
            "controller": COMPANY,
            "publicKeyJwk": key.published_jwk(),
        }],
        "authentication": [kid],
        "assertionMethod": [kid],
    });

    let mut dossier = DossierV1 {
        manifest: DossierManifest {
            format_version: DossierManifest::format_version_of(&[]).into(),
            passport_id: PID.into(),
            issuer_did: COMPANY.into(),
            created_at: "2026-12-28T09:10:00Z".parse().expect("created_at"),
            node_version: env!("CARGO_PKG_VERSION").into(),
            core_version: dpp_domain::VERSION.into(),
            ruleset_version: None,
            content_hashes: BTreeMap::new(),
        },
        manifest_jws: String::new(),
        full_view: SignedLayer {
            jws: sign(&full),
            payload: full,
        },
        public_view: SignedLayer {
            jws: sign(&public),
            payload: public,
        },
        did_documents: BTreeMap::from([(COMPANY.to_string(), document.clone())]),
        audit_entries: history(),
        transfer_chain: None,
        earlier_transfer_chains: vec![],
        eol_event: None,
        checkpoint: None,
        calc_receipts: vec![],
        component_graph: None,
        qualified_seal: None,
    };
    dossier.manifest.content_hashes = compute_content_hashes(&dossier).expect("content hashes");
    dossier.manifest_jws =
        sign(&serde_json::to_value(&dossier.manifest).expect("manifest"));

    let value = serde_json::to_value(&dossier).expect("dossier");
    let body = serde_json::to_string_pretty(&SignedKeyOrder(&value)).expect("serialise");
    std::fs::create_dir_all(out).expect("create output directory");
    std::fs::write(out.join("demo-company.json"), &body).expect("write the proof file");
    std::fs::write(
        out.join("did.json"),
        serde_json::to_string_pretty(&document).expect("serialise") + "\n",
    )
    .expect("write the key list");

    let issuer = IssuerDocument::Known {
        document: &document,
        source: "the demo company's key list",
    };
    let report = verify_dossier_json(body.as_bytes(), issuer, None).expect("a dossier");
    println!("the node's verdict with the key list: exit {}", report.exit_code());
    assert_eq!(report.exit_code(), 0, "the node does not verify its own file");
}
