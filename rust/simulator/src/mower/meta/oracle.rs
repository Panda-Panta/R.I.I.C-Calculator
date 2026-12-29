//! Public scheduler fixtures compare decisions, absolute microseconds and queue identity.
use super::*;
use crate::mower::data::{
    Dorm, dorm_candidate_mood, has_observed_full_mood, scheduling_mood_observation,
};
use crate::mower::queue::Kind;
use crate::{Map, Value, micros, strings};
use serde_json::json;

fn name(v: &Value) -> String {
    v.as_str().unwrap_or_default().to_owned()
}
fn fixture_task(src: &Value) -> Task {
    let kind = [
        Kind::NotSpecific,
        Kind::ShiftOn,
        Kind::ShiftOff,
        Kind::ReleaseDorm,
        Kind::Fiammetta,
        Kind::ExhaustOff,
        Kind::SelfCorrection,
        Kind::ReOrder,
    ]
    .into_iter()
    .find(|kind| src["type"] == kind.key())
    .unwrap();
    let due = src["timeHours"]
        .as_f64()
        .or_else(|| src["time"].as_f64())
        .unwrap();
    Task {
        plan: serde_json::from_value(src["plan"].clone()).unwrap(),
        metadata: name(&src["metadata"]),
        ..Task::new(kind, micros(due))
    }
}

fn fixture_data(input: &Value, alpha: bool) -> Data {
    let config = &input["config"];
    let global = &input["globalConfig"];
    let mut data = Data {
        alpha,
        ..Default::default()
    };
    if alpha {
        data.plan = serde_json::from_value(input["plan"].clone()).unwrap();
        data.free_room = input["freeRoom"] == true;
        if input["recentReturn"] == true {
            data.recent_shift_on_by_rest_unit
                .insert("operator:A".into(), 0);
        }
    } else {
        for (room, slots) in input["plan"].as_object().unwrap() {
            let row = slots
                .as_array()
                .unwrap()
                .iter()
                .map(|slot| name(&slot["agent"]))
                .collect();
            data.plan.insert(room.clone(), row);
        }
        data.now_micros = micros(input["nowHours"].as_f64().unwrap());
        data.policy.resting_threshold = config["resting_threshold"].as_f64().unwrap();
        data.free_room = config["free_room"] == true;
        data.power_plant_count = input["powerPlantCount"].as_u64().unwrap() as usize;
        data.plan_conditions = serde_json::from_value(input["planCondition"].clone()).unwrap();
        data.group_rest_in_full_on_mood_gap = global["group_rest_in_full_on_mood_gap"] == true;
        data.group_mood_gap_max_extra_wait_hours = global["group_mood_gap_max_extra_wait_hours"]
            .as_f64()
            .unwrap();
        data.merge_interval_minutes = global["merge_interval"].as_f64().unwrap();
    }
    for row in input[if alpha { "rows" } else { "operators" }]
        .as_array()
        .unwrap()
    {
        let id = name(&row["name"]);
        let op = Op {
            alpha,
            room: name(&row["room"]),
            index: row["index"].as_i64().unwrap_or(-1) as i32,
            current_room: name(&row["current_room"]),
            current_index: row["current_index"].as_i64().unwrap_or(-1) as i32,
            operator_type: row["operator_type"].as_str().unwrap_or("low").into(),
            resting_priority: row["resting_priority"].as_str().unwrap_or("low").into(),
            group: name(&row["group"]),
            replacement: strings(&row["replacement"]),
            mood: row["mood"].as_f64().unwrap_or(24.),
            depletion_rate: row["depletion_rate"].as_f64().unwrap_or(0.),
            upper_limit: row["upper_limit"].as_f64().unwrap_or(24.),
            lower_limit: row["lower_limit"].as_f64().unwrap_or(0.),
            rest_in_full: row["rest_in_full"] == true,
            exhaust_require: row["exhaust_require"] == true,
            workaholic: row["workaholic"] == true,
            rest_mood_limit: config["ling_xi"] == 1 && id == "令"
                || config["ling_xi"] == 2 && id == "夕",
            time_stamp_micros: if alpha {
                Some(0)
            } else {
                row["observedAtHours"].as_f64().map(micros)
            },
            exhaust_time_micros: row["exhaustAtHours"].as_f64().map(micros),
            ..Op::new(id)
        };
        data.sync_operator_registration(op);
    }
    for bed in input[if alpha { "beds" } else { "dorm" }]
        .as_array()
        .unwrap()
    {
        data.dorms.push(Dorm {
            position: (
                name(&bed["position"][0]),
                bed["position"][1].as_u64().unwrap() as usize,
            ),
            name: name(&bed["name"]),
            time_micros: bed[if alpha { "time" } else { "completedAtHours" }]
                .as_f64()
                .map(micros),
            auto_free: false,
        });
    }
    data
}

#[test]
fn ordinary_python_metadata_matrix() {
    let fixtures: Value = serde_json::from_str(include_str!(
        "../../../../../src/scheduler/fixtures/mower-metadata-alpha-cases.json"
    ))
    .unwrap();
    for case in fixtures["cases"].as_array().unwrap() {
        let input = &case["input"];
        let mut data = fixture_data(input, false);
        let mut queue = Queue {
            tasks: input["tasks"]
                .as_array()
                .unwrap()
                .iter()
                .map(fixture_task)
                .collect(),
        };
        let originals: Vec<_> = queue.tasks.iter().map(|t| t.id).collect();
        plan_metadata(&mut data, &mut queue, None).unwrap();
        let expected = case["output"]["tasks"].as_array().unwrap();
        assert_eq!(queue.len(), expected.len(), "{}", case["id"]);
        for (task, output) in queue.iter().zip(expected) {
            let retained = originals.iter().position(|id| *id == task.id);
            assert_eq!(output["type"], task.kind.key(), "{}", case["id"]);
            assert_eq!(output["timeMicros"], task.time_micros, "{}", case["id"]);
            assert_eq!(output["plan"], json!(task.plan), "{}", case["id"]);
            assert_eq!(output["metadata"], task.metadata, "{}", case["id"]);
            assert_eq!(
                output["strictMoodLimit"], task.strict_mood_limit,
                "{}",
                case["id"]
            );
            assert_eq!(
                output["moodLimit"].as_f64(),
                task.mood_limit,
                "{}",
                case["id"]
            );
            assert_eq!(
                output["retainedInputIndex"],
                json!(retained),
                "{}",
                case["id"]
            );
        }
    }
}

#[test]
fn alpha_metadata_and_projected_migration() {
    let fixtures: Value = serde_json::from_str(include_str!(
        "../../../../../src/scheduler/fixtures/mower-alpha-metadata.json"
    ))
    .unwrap();
    for case in fixtures["metadata"].as_array().unwrap() {
        let input = &case["input"];
        let mut data = fixture_data(input, true);
        let original = data.clone();
        let mut queue = Queue::default();
        if input["pending"].is_object() {
            queue.push(fixture_task(&input["pending"]));
        }
        plan_metadata(&mut data, &mut queue, None).unwrap();
        let mut expected = case["output"].as_array().unwrap().clone();
        // The historical fixture predates ae9fc322. The current scheduler keeps
        // the independent departure even if the primary also has a return.
        if case["name"] == "individual-release" {
            expected.push(
                json!({"type":"RELEASE_DORM","time":3,"metadata":"A","strict":false,
                "plan":{"dormitory_1":["Current","Current","Free","Current","Current"]}}),
            );
        }
        assert_eq!(queue.len(), expected.len(), "{}", case["name"]);
        for (task, output) in queue.iter().zip(expected) {
            assert_eq!(output["type"], task.kind.key(), "{}", case["name"]);
            assert_eq!(
                micros(output["time"].as_f64().unwrap()),
                task.time_micros,
                "{}",
                case["name"]
            );
            assert_eq!(output["plan"], json!(task.plan), "{}", case["name"]);
            assert_eq!(output["metadata"], task.metadata, "{}", case["name"]);
            assert_eq!(output["strict"], task.strict_mood_limit, "{}", case["name"]);
        }
        for (before, after) in original.dorms.iter().zip(&data.dorms) {
            assert_eq!(
                (&before.position, &before.name, before.time_micros),
                (&after.position, &after.name, after.time_micros)
            );
        }
        for (op, after) in original.operators.values().zip(data.operators.values()) {
            assert_eq!(
                (&op.current_room, op.current_index),
                (&after.current_room, after.current_index)
            );
        }
    }
}

fn deadlines(v: &Value) -> Map<i64> {
    v.as_object()
        .into_iter()
        .flatten()
        .map(|(key, value)| (key.clone(), micros(value.as_f64().unwrap())))
        .collect()
}

#[test]
fn original_ae9fc322_group_recovery_matrix() {
    let fixtures: Value = serde_json::from_str(include_str!(
        "../../../../../src/scheduler/fixtures/mower-recovery-ae9fc322.json"
    ))
    .unwrap();
    for case in fixtures["cases"].as_array().unwrap() {
        let id = &case["name"];
        let mut d = Data {
            alpha: true,
            now_micros: micros(fixtures["nowHours"].as_f64().unwrap()),
            group_mood_gap_max_extra_wait_hours: case["maxExtraWaitHours"].as_f64().unwrap_or(0.),
            group_rest_in_full_on_mood_gap: case["gapEnabled"].as_bool().unwrap_or(true),
            group_recovery_return_micros: deadlines(&case["anchors"]),
            ..Default::default()
        };
        if case["latches"].is_object() {
            d.group_recovery_full_members =
                serde_json::from_value(case["latches"].clone()).unwrap();
        }
        for (key, estimate) in case["estimates"].as_object().into_iter().flatten() {
            d.dorm_mood_estimates.insert(
                key.clone(),
                (
                    estimate[0].as_f64().unwrap(),
                    micros(estimate[1].as_f64().unwrap()),
                ),
            );
        }
        let rows = case["operators"].as_array().unwrap();
        d.plan.insert(
            "room_1_1".into(),
            rows.iter().map(|row| name(&row["name"])).collect(),
        );
        d.plan
            .insert("dormitory_1".into(), vec!["Free".into(); rows.len()]);
        for (index, row) in rows.iter().enumerate() {
            let fixed = &row["fixedObservation"];
            let op = Op {
                room: "room_1_1".into(),
                index: index as i32,
                group: "G".into(),
                operator_type: "high".into(),
                resting_priority: "high".into(),
                current_room: row["current_room"].as_str().unwrap_or("dormitory_1").into(),
                current_index: index as i32,
                mood: row["mood"].as_f64().unwrap_or(10.),
                depletion_rate: row["depletion_rate"].as_f64().unwrap_or(0.),
                time_stamp_micros: match row.get("timestampHours") {
                    None => Some(micros(10.)),
                    Some(v) => v.as_f64().map(micros),
                },
                mood_is_prediction: row["mood_is_prediction"] == true,
                rest_in_full: row["rest_in_full"] == true,
                upper_limit: row["upper_limit"].as_f64().unwrap_or(24.),
                dorm_recovery_observation: fixed.is_array().then(|| {
                    (
                        name(&fixed[0]),
                        fixed[1].as_u64().unwrap() as usize,
                        micros(fixed[2].as_f64().unwrap()),
                        micros(fixed[3].as_f64().unwrap()),
                    )
                }),
                ..Op::new(name(&row["name"]))
            };
            d.sync_operator_registration(op);
        }
        for (name, time) in deadlines(&case["beds"]) {
            let index = d.operators[&name].current_index as usize;
            d.dorms.push(Dorm {
                position: ("dormitory_1".into(), index),
                name,
                time_micros: Some(time),
                auto_free: false,
            });
        }
        let expected = &case["expected"];
        let recovery = group_recovery_deadline(&mut d, "G");
        let op = &d.operators["A"];
        assert_eq!(
            dorm_candidate_mood(&d, "A"),
            expected["mood"].as_f64(),
            "{id}"
        );
        assert_eq!(
            scheduling_mood_observation(&d, "A").map(|obs| obs.1),
            expected["observationHours"].as_f64().map(micros),
            "{id}"
        );
        assert_eq!(
            expected["observedFull"],
            has_observed_full_mood(Some(op)) && !op.mood_is_prediction,
            "{id}"
        );
        assert_eq!(
            expected["recoveryComplete"],
            recovery_mood_complete(&d, Some(op)),
            "{id}"
        );
        assert_eq!(
            expected["requiredNames"],
            json!(recovery.required_names),
            "{id}"
        );
        // The native fixture stores hours rounded to nine decimal places.
        // The unrounded TS fixed-slot calculation is 10 h + (10/14) * 4 h.
        if id == "fixed_slot_timer_scales_personal_limit" {
            assert_eq!(recovery.time_micros, Some(46_285_714_286));
        }
        let fixture_hours = |due| (crate::hours(due) * 1e9).round_ties_even() / 1e9;
        assert_eq!(
            expected["deadlineHours"].as_f64(),
            recovery.time_micros.map(fixture_hours),
            "{id}"
        );
        assert_eq!(
            expected["latches"],
            json!(d.group_recovery_full_members),
            "{id}"
        );
        let anchors = &d.group_recovery_return_micros;
        let anchors_hours: Map<_> = anchors
            .iter()
            .map(|(g, t)| (g.clone(), fixture_hours(*t)))
            .collect();
        assert_eq!(expected["anchorsHours"], json!(anchors_hours), "{id}");
        if anchors.contains_key("G") && case["anchors"]["G"].is_null() {
            // Both generated anchors in this matrix belong to the 12 h bed.
            assert_eq!(anchors["G"], micros(12.) - EIGHT_MINUTES, "{id}");
        }
    }
}

#[test]
fn ordinary_future_and_overdue_groups() {
    let fixtures: Value = serde_json::from_str(include_str!(
        "../../../../../src/scheduler/fixtures/mower-return-two-groups-alpha.json"
    ))
    .unwrap();
    for case in fixtures["cases"].as_array().unwrap() {
        let mut d = Data::default();
        let mut batches = dorm_tasks::Batches::default();
        for (idx, (worker, room)) in [("H", "room_1_2"), ("K", "room_2_1")]
            .into_iter()
            .enumerate()
        {
            let full = idx == 0 && case["firstFullAndExhaust"] == true;
            d.sync_operator_registration(Op {
                room: room.into(),
                index: 0,
                operator_type: "high".into(),
                group: worker.to_lowercase(),
                current_room: format!("dormitory_{}", idx + 1),
                current_index: 0,
                exhaust_require: full,
                ..Op::new(worker)
            });
            d.plan.insert(room.into(), vec![worker.into()]);
            let due = micros(case["rawDeadlinesHours"][idx].as_f64().unwrap());
            batches.shift(due, [worker.to_owned()], full);
        }
        let tasks = batches.generate(&d, &Map::default(), &[]);
        let expected = case["tasks"].as_array().unwrap();
        assert_eq!(expected.len(), tasks.len());
        for (sample, task) in expected.iter().zip(tasks) {
            assert_eq!(sample["plan"], json!(task.plan));
            assert_eq!(
                micros(sample["delayHours"].as_f64().unwrap()),
                task.time_micros
            );
        }
    }
}
