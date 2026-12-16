//! Runs the verifier against NIST ACVP sigVer vectors (ML-DSA-44, external, pure), Wycheproof
//! and against signatures made by @noble/post-quantum (the browser library).
use assetclaw_pq_verifier::verify_ml_dsa_44;
use serde::Deserialize;

#[derive(Deserialize)]
struct Case { case: String, pk: String, msg: String, ctx: String, sig: String, valid: bool }

fn run(file: &str) -> (usize, usize) {
    let data = std::fs::read_to_string(format!("{}/tests/{}", env!("CARGO_MANIFEST_DIR"), file)).unwrap();
    let cases: Vec<Case> = serde_json::from_str(&data).unwrap();
    let mut valid = 0;
    for c in &cases {
        let got = verify_ml_dsa_44(
            &hex::decode(&c.pk).unwrap(),
            &hex::decode(&c.msg).unwrap(),
            &hex::decode(&c.ctx).unwrap(),
            &hex::decode(&c.sig).unwrap(),
        );
        assert_eq!(got, c.valid, "{file}: case {} expected {} got {}", c.case, c.valid, got);
        if got { valid += 1; }
    }
    (cases.len(), valid)
}

#[test]
fn nist_acvp_sigver() {
    let (n, v) = run("acvp-mldsa44-sigver.json");
    assert_eq!(n, 15);
    println!("ACVP: {n} cases, {v} valid, all matched NIST's expected result");
}

#[test]
fn noble_browser_signatures() {
    let (n, v) = run("noble-vectors.json");
    println!("noble: {n} cases, {v} valid, all matched");
    assert!(n > 100);
}

#[test]
fn wycheproof_verify() {
    // Google/C2SP Wycheproof ML-DSA-44 verification cases (Apache-2.0), including wrong key and
    // signature lengths, bad hint encodings, norm violations and over-long contexts.
    let (n, v) = run("wycheproof-mldsa44-verify.json");
    assert_eq!(n, 180);
    println!("Wycheproof: {n} cases, {v} valid, all matched");
}
