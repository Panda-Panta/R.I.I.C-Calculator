use super::*;

fn actor(id: &str) -> Value {
    json!({
        "id":id,"upperLimit":24.,"lowerLimit":0.,"restingPriority":"high",
        "exhaustRequire":false,"customMoodLimit":false,"restInFull":true,"recovery":2.
    })
}

fn job() -> Value {
    json!({
        "role":"main","actors":[actor("a")],"rates":[1.],"groupId":"local",
        "maxPhases":10,"exhaustMargin":10.,"policy":{"restingThreshold":0.25},
        "window":{"warmupHours":4.,"sampleHours":30.,"maxIntegrationStepHours":0.25}
    })
}

// Rates here are fixed test inputs. The client never calculates an elapsed
// time, a mood, an interval width or a score integral.
fn run(mut job: Value, score: impl Fn(f64, f64) -> f64) -> (Value, Vec<Value>, Vec<usize>) {
    let mut phases = vec![];
    let mut lengths = vec![];
    for _ in 0..50 {
        let response = evaluate(&job).unwrap();
        phases.extend_from_slice(response["phases"].as_array().unwrap());
        if !response["error"].is_null() || !response["result"].is_null() {
            return (response, phases, lengths);
        }
        job["state"] = response["state"].clone();
        job["scores"] = json!([]);
        for action in response["actions"].as_array().unwrap() {
            if action["kind"] == "scores" {
                let samples = action["samples"].as_array().unwrap();
                lengths.push(samples.len());
                job["scores"] = Value::Array(
                    samples
                        .iter()
                        .map(|item| {
                            json!(score(
                                item[0].as_f64().unwrap(),
                                item[1][0].as_f64().unwrap()
                            ))
                        })
                        .collect(),
                );
            }
        }
    }
    panic!("valuation did not finish")
}

#[test]
fn clips_the_initial_work_and_the_last_partial_cycle() {
    let (response, phases, _) = run(job(), |_, mood| 24. - mood);
    assert_eq!(
        response["result"],
        json!({"u":0.7,"score":8.5,"restHours":9.,"mainSampleHours":21.})
    );
    assert_eq!(phases.len(), 3);
    assert_eq!(phases[0]["duration"], 18.);
    assert_eq!(
        phases[1],
        json!({"role":"backup","start":18.,"duration":9.})
    );
    assert_eq!(phases[2]["duration"], 7.);
    assert_eq!(phases[2]["initial"]["a"], 24.);
}

#[test]
fn mandatory_exhaustion_can_outlast_an_inactive_teammate() {
    let mut input = job();
    input["actors"][0]["exhaustRequire"] = json!(true);
    let mut b = actor("b");
    b["upperLimit"] = json!(8.);
    input["actors"].as_array_mut().unwrap().push(b);
    input["rates"] = json!([1., 2.]);
    let (response, phases, _) = run(input, |_, _| 1.);
    assert!(response["error"].is_null());
    assert_eq!(phases[0]["duration"], 24. - 10. / 60.);
    assert_eq!(phases[0]["mandatory"], json!(["a"]));
    assert_eq!(phases[0]["marginMinutes"], 10.);
    assert!(phases[0]["duration"].as_f64().unwrap() > 8. / 2.);
}

#[test]
fn mood_gap_cap_exclusions_and_priority_use_distinct_rest_rules() {
    let mut input = job();
    let mut slow = actor("slow");
    slow["recovery"] = json!(1.);
    slow["restInFull"] = json!(false);
    input["actors"][0]["restInFull"] = json!(false);
    input["actors"].as_array_mut().unwrap().push(slow);
    input["rates"] = json!([1., 1.]);
    input["policy"]["groupRestInFullOnMoodGap"] = json!(true);
    input["policy"]["groupMoodGapMaxExtraWaitHours"] = json!(0.5);
    let rest = |args: &Value| {
        run(args.clone(), |_, _| 0.).1[1]["duration"]
            .as_f64()
            .unwrap()
    };
    assert_eq!(rest(&input), 9. - 8. / 60. + 0.5);
    input["policy"]["groupMoodGapExclusions"] = json!(["local"]);
    assert_eq!(rest(&input), 9. - 8. / 60.);
    input["actors"][0]["restingPriority"] = json!("low");
    // The high-priority member alone would need 18 hours, but the window ends at 34.
    assert_eq!(rest(&input), 16.);
}

#[test]
fn repeated_batches_keep_exact_midpoints_and_subtotals() {
    let mut input = job();
    input["actors"][0]["boundaries"] = json!([1., 3.]);
    input["window"] = json!({"warmupHours":0.,"sampleHours":1.,"maxIntegrationStepHours":1./1024.});
    let (response, phases, batches) = run(input, |hour, _| hour * hour);
    assert_eq!(phases.len(), 1);
    assert_eq!(batches, vec![512, 512]);
    let expected = 1. / 3. - 1. / (12. * 1024. * 1024.);
    assert_eq!(response["result"]["score"], expected);
}

#[test]
fn backup_must_be_full_on_every_redeployment_and_cover_the_entire_shift() {
    let mut input = job();
    input["role"] = json!("backup");
    input["actors"][0]["upperLimit"] = json!(8.);
    input["actors"][0]["recovery"] = json!(1.);
    input["window"]["warmupHours"] = json!(3.);
    input["choices"] = json!([
        {"cycleKey":"ok","phases":[
            {"role":"main","start":0.,"duration":1.},{"role":"backup","start":1.,"duration":5.}
        ]},
        {"cycleKey":"recalled","phases":[
            {"role":"backup","start":0.,"duration":4.},{"role":"main","start":4.,"duration":1.},
            {"role":"backup","start":5.,"duration":1.}
        ]},
        {"cycleKey":"tooLong","phases":[{"role":"backup","start":0.,"duration":8.0001}]},
        {"cycleKey":"idle","phases":[{"role":"main","start":0.,"duration":7.}]}
    ]);
    let (response, _, _) = run(input, |hours, mood| {
        assert_eq!(hours, 0.);
        if mood > 4. { 10. } else { 20. }
    });
    assert_eq!(
        response["result"],
        json!({
            "compatibleCycleKeys":["ok","idle"],"scoreByCycleKey":{"ok":40./3.,"idle":0.}
        })
    );
}

#[test]
fn stalled_cycles_and_phase_limits_do_not_emit_coefficients() {
    let mut input = job();
    input["maxPhases"] = json!(1);
    let (limited, _, _) = run(input.clone(), |_, _| 0.);
    assert_eq!(limited["error"]["code"], "CREW_PHASE_LIMIT");
    assert!(limited["result"].is_null());
    input["actors"][0]["customMoodLimit"] = json!(true);
    input["policy"]["restingThreshold"] = json!(1.);
    let (stalled, _, _) = run(input, |_, _| 0.);
    assert_eq!(stalled["error"]["code"], "CREW_STALLED_CYCLE");
    assert!(stalled["result"].is_null());
}

#[test]
fn a_missing_snapshot_is_not_zero_output() {
    let mut input = job();
    let init = evaluate(&input).unwrap();
    input["state"] = init["state"].clone();
    let sampling = evaluate(&input).unwrap();
    input["state"] = sampling["state"].clone();
    assert!(evaluate(&input).is_err());
}
