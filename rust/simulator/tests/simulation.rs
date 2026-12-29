use riic_simulator::{simulate, stats::score_simulation_production};
use serde_json::{Value, json};
use std::io::Write;
use std::process::{Command, Stdio};

fn mower() -> Value {
    serde_json::from_str(include_str!(
        "../../../scripts/rust-simulation/minimal.json"
    ))
    .unwrap()
}

fn envelope() -> Value {
    json!({"workspace":mower(),"options":{
        "sampleHours":72,"warmupHours":24,"maxStepHours":0.25,
        "warmupModel":"hourly","recordSegments":true,
        "production":{"outputMode":"potential","runOrderMode":"ideal","droneTarget":"none","seed":42}
    }})
}

fn near(x: &Value, expected: f64) {
    assert!(
        (x.as_f64().unwrap() - expected).abs() < 1e-9,
        "{x} vs {expected}"
    );
}

#[test]
fn raw_mower_to_final_ledger_and_timeline() {
    // Reference values from the unmodified schedule bridge for minimal.json.
    let report = simulate(&mower()).unwrap();
    assert_eq!(report.fields["success"], true);
    let r = serde_json::to_value(report).unwrap();
    near(&r["elapsedHours"], 96.);
    near(&r["observedHours"], 72.);
    let segments = r["segments"].as_array().unwrap();
    assert_eq!(segments.len(), 770);
    near(&segments[0]["start"], 24.);
    near(&segments.last().unwrap()["end"], 96.);
    assert!(segments.windows(2).all(|pair| {
        let a = pair[0]["end"].as_f64().unwrap();
        let b = pair[1]["start"].as_f64().unwrap();
        (a - b).abs() < 1e-9 && a > pair[0]["start"].as_f64().unwrap()
    }));
    assert_eq!(segments[0]["occupants"]["room_1_1_0"], "char_237_gravel");
    assert_eq!(
        segments[0]["bedOccupants"]["dormitory_1_0"],
        "char_284_spot"
    );
    near(&segments[0]["morale"]["char_237_gravel"], 21.16708333493056);
    near(&segments[0]["efficiencyPercent"]["room_1_1"], 136.);
    assert_eq!(r["events"].as_array().unwrap().len(), 27);
    assert_eq!(r["events"][0]["type"], "shift-off");
    near(&r["events"][0]["time"], 30.16736111326389);
    assert_eq!(r["production"]["events"].as_array().unwrap().len(), 518);
    near(&r["production"]["sample"]["net"]["gold"], 83.);
    near(&r["production"]["sample"]["net"]["lmd"], 40000.);
    near(&r["operators"][0]["mainWorkHours"], 57.18236111043466);
    assert!(score_simulation_production(&r).unwrap().is_object());
}

#[test]
fn omitting_timeline_preserves_all_other_results_and_isolation() {
    let mut request = envelope();
    let first = simulate(&request).unwrap();
    request["options"]["recordSegments"] = json!(false);
    let second = simulate(&request).unwrap();
    assert!(second.segments.is_empty());
    let production = serde_json::to_value(&first.production).unwrap();
    assert_eq!(
        production,
        serde_json::to_value(&second.production).unwrap()
    );
    let mut fields = first.fields;
    fields["inputs"]["options"]["recordSegments"] = json!(false);
    assert_eq!(fields, second.fields);
    request["options"]["production"]["seed"] = json!(1093);
    request["options"]["sampleHours"] = json!(36.);
    let different = simulate(&request).unwrap();
    near(&different.fields["elapsedHours"], 60.);
    assert_ne!(
        serde_json::to_value(&different.production).unwrap(),
        production
    );
    let reset = simulate(&envelope()).unwrap();
    assert_eq!(first.segments.len(), reset.segments.len());
    assert_eq!(reset.fields, simulate(&mower()).unwrap().fields);
}

#[test]
fn event_limit_cannot_be_counted_as_a_complete_trial() {
    let mut request = envelope();
    request["options"]["maxEvents"] = json!(1);
    let r = simulate(&request).unwrap();
    assert_eq!(r.fields["success"], false);
    assert_eq!(
        serde_json::to_value(&r.production).unwrap()["success"],
        false
    );
    assert!(r.fields["elapsedHours"].as_f64().unwrap() < 24.);
    assert!(
        r.fields["diagnostics"]
            .as_array()
            .unwrap()
            .iter()
            .any(|d| d["code"] == "SIMULATION_EVENT_LIMIT")
    );
}

#[test]
fn finite_inventory_rejects_negative_and_fractional_counts() {
    for invalid in [-1., 0.125] {
        let mut request = envelope();
        request["options"]["production"]["inventoryMode"] = json!("finite");
        request["options"]["production"]["initialResources"] = json!({"gold":invalid});
        assert!(
            simulate(&request)
                .err()
                .unwrap()
                .to_string()
                .contains("赤金")
        );
    }
}

#[test]
fn cli_needs_no_project_directory_or_script_runtime() {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../scripts/rust-simulation/minimal.json")
        .canonicalize()
        .unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_riic-simulator"))
        .current_dir(std::env::temp_dir())
        .env_remove("PATH")
        .env_remove("NODE_PATH")
        .args(["--bench", "--server", "--input"])
        .arg(path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(b"run\nrun\n")
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let text = String::from_utf8(output.stdout).unwrap();
    assert_eq!(text.lines().count(), 2);
    for line in text.lines() {
        let item: Value = serde_json::from_str(line).unwrap();
        assert_eq!(item["success"], true);
        assert_eq!(item["segments"], 770);
        assert_eq!(item["events"], 27);
        assert_eq!(item["productionEvents"], 518);
        assert!(item["engineMs"].as_f64().unwrap() > 0.);
    }
}
