//! Compile the effective scheduler roster in native plan order. Register every
//! primary before any cover, then the idle pool and any previous observations.
use super::{
    Data, Dorm, GroupBinding, MoodPolicy, Op, beds::has_free, commit_group_shifts,
    initialize_alpha_mood_limits, normalize_recovery_beds,
};
use crate::catalog::{all, restore_operator_mower_name as native_name};
use crate::compile::{plan_entries, runner};
use crate::{Bed, Map, Set, Value, World, micros, strings};

fn rows(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}
fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}
fn set(value: &Value) -> Set {
    strings(value).into_iter().collect()
}
fn names(value: &Value) -> impl Iterator<Item = &str> {
    rows(value).iter().filter_map(Value::as_str)
}

fn refresh_trading_spec(name: &str, configured: &[String]) -> (bool, Vec<String>) {
    let Some(entry) = configured
        .iter()
        .find(|entry| entry.to_lowercase().contains(name))
    else {
        return (false, Vec::new());
    };
    let rooms = entry.replace(name, "");
    (
        true,
        if rooms.is_empty() {
            Vec::new()
        } else {
            rooms.split(',').map(str::to_owned).collect()
        },
    )
}

struct Rules {
    low: Set,
    workaholic: Set,
    exhaust: Set,
    full: Set,
    standby: Set,
    single: Option<Set>,
    trading: Vec<String>,
}

impl Rules {
    fn from_config(config: &Value) -> Self {
        let rules = &config["mowerSourceRules"];
        Self {
            low: set(&rules["lowPriority"]),
            workaholic: set(&rules["workaholic"]),
            exhaust: set(&rules["exhaustRequire"]),
            full: set(&rules["restInFull"]),
            standby: set(&rules["standby"]),
            single: config["mowerSingleRecoverySkillNames"]
                .is_array()
                .then(|| set(&config["mowerSingleRecoverySkillNames"])),
            trading: names(&rules["refreshTrading"])
                .map(|id| native_name(id).to_owned())
                .collect(),
        }
    }
}

/// A new effective plan keeps observations and manager versions, but
/// re-evaluates eligibility, active columns and exhaustion from scratch.
fn carry_observation(op: &mut Op, previous: &Op) {
    op.mood = previous.mood;
    op.time_stamp_micros = previous.time_stamp_micros;
    op.depletion_rate = previous.depletion_rate;
    op.current_room.clone_from(&previous.current_room);
    op.current_index = previous.current_index;
    op.dorm_position_version = previous.dorm_position_version;
    op.dorm_recovery_room
        .clone_from(&previous.dorm_recovery_room);
    op.dorm_recovery_index = previous.dorm_recovery_index;
    op.dorm_recovery_fixed
        .clone_from(&previous.dorm_recovery_fixed);
    op.resting_from_train = previous.resting_from_train;
    op.idle_rest_check = previous.idle_rest_check;
    op.temporary_dorm_fill = previous.temporary_dorm_fill;
    op.dorm_mood_fallback
        .clone_from(&previous.dorm_mood_fallback);
    op.dorm_mood_peers.clone_from(&previous.dorm_mood_peers);
    op.rest_mood_release_limit = previous.rest_mood_release_limit;
    op.mood_is_prediction = previous.mood_is_prediction;
}

fn register_operators(w: &mut World, data: &mut Data, previous: Option<&Data>) {
    let config = &w.config;
    let rules = Rules::from_config(config);
    let entries = plan_entries(&config["mowerSourcePlan"]);
    let orders =
        config["mowerRunOrderEnabled"] != false && config["mowerMaintenanceRunOrderPaused"] != true;
    let mut register = |name: &str, room: &str, index: i32, slot: &Value| {
        if matches!(name, "" | "Free" | "Current") || data.operators.contains_key(name) {
            return;
        }
        let native = native_name(name);
        let morale = *w.morale.entry(name.to_owned()).or_insert_with(|| {
            if native == "菲亚梅塔" {
                16.
            } else {
                config["initialMorale"][name].as_f64().unwrap_or(24.)
            }
        });
        w.initial_morale.entry(name.to_owned()).or_insert(morale);
        let position = w
            .primary_indices
            .get(name)
            .and_then(|&i| w.positions.get(i));
        let rest_limit = config["mowerPolicy"]["restMoodLimits"][name].as_f64();
        let mut op = Op {
            name: name.to_owned(),
            native_name: native.to_owned(),
            alpha: data.alpha,
            room: room.to_owned(),
            index,
            group: text(&slot["group"]).to_owned(),
            replacement: strings(&slot["replacement"]),
            group_bindings: rows(&slot["groupBindings"])
                .iter()
                .map(|binding| GroupBinding {
                    group: text(&binding["group"]).to_owned(),
                    replacement: strings(&binding["replacement"]),
                })
                .collect(),
            operator_type: if room.is_empty() { "low" } else { "high" }.to_owned(),
            resting_priority: if room.is_empty() || rules.low.contains(name) {
                "low"
            } else {
                "high"
            }
            .to_owned(),
            workaholic: rules.workaholic.contains(name),
            exhaust_require: rules.exhaust.contains(name),
            rest_in_full: rules.full.contains(name),
            lower_limit: position.and_then(|p| p.lower_limit).unwrap_or(0.),
            upper_limit: position
                .and_then(|p| p.upper_limit)
                .or(rest_limit)
                .unwrap_or(24.),
            rest_mood_limit: rest_limit.is_some_and(|m| m != 0.),
            refresh_order_rooms: refresh_trading_spec(native, &rules.trading),
            workshop: matches!(native, "年" | "司霆惊蛰" | "九色鹿"),
            single_recovery_manager: rules.single.as_ref().map_or_else(
                || all().get(name).is_some_and(crate::dorm::has_single),
                |known| known.contains(name),
            ),
            ..Op::default()
        };
        if rules.standby.contains(name)
            && op.is_high()
            && (data.alpha || !op.group.is_empty())
            && !room.starts_with("dorm")
            && !op.workaholic
            && !op.exhaust_require
            && !op.rest_in_full
            && (data.alpha || !op.workshop)
        {
            op.resting_priority = "standby".into();
        }
        op.reset_independent_rest();
        if let Some(old) = previous.and_then(|data| data.operators.get(name)) {
            carry_observation(&mut op, old);
        }
        data.operators.insert(name.to_owned(), op);
    };
    for &(room, slots) in &entries {
        let mut row = Vec::with_capacity(rows(slots).len());
        for (index, slot) in rows(slots).iter().enumerate() {
            let name = text(&slot["agent"]);
            row.push(name.to_owned());
            register(name, room, index as i32, slot);
        }
        data.plan.insert(room.into(), row);
    }
    for (room, slots) in entries {
        let check_order = orders && room.starts_with("room");
        let trade = check_order
            && rows(&config["runOrderPolicies"])
                .iter()
                .any(|r| r["roomId"] == room);
        let mut order_room = false;
        for slot in rows(slots) {
            let charge = native_name(text(&slot["agent"])) == "菲亚梅塔";
            // Run-order markers include every column. Charge references do
            // not register as ordinary covers. Registration deduplicates IDs.
            for id in names(&slot["replacement"]).chain(
                rows(&slot["groupBindings"])
                    .iter()
                    .flat_map(|b| names(&b["replacement"])),
            ) {
                if !charge {
                    register(id, "", -1, &Value::Null);
                }
                if check_order && !order_room && runner(id, trade) {
                    order_room = true;
                }
            }
        }
        if order_room {
            data.run_order_rooms.insert(room.into());
        }
    }
    for name in names(&config["idleOperators"]) {
        register(name, "", -1, &Value::Null);
    }
    if let Some(previous) = previous {
        for name in previous.operators.keys() {
            register(name, "", -1, &Value::Null);
        }
    }
}

fn slot_index(bed: &Bed) -> usize {
    bed.id
        .rsplit('_')
        .next()
        .and_then(|slot| slot.parse().ok())
        .unwrap_or(0)
}

fn regular_dorms(w: &World, previous: Option<&Data>, alpha: bool) -> Vec<Dorm> {
    let mut managed: Vec<_> = w
        .bed_slots
        .iter()
        .filter(|bed| bed.managed_recovery)
        .collect();
    if !alpha {
        if let Some(previous) = previous {
            return previous.dorms.clone();
        }
        managed.sort_by_key(|bed| !bed.vip);
        return managed
            .into_iter()
            .map(|bed| Dorm::new(&bed.room_id, slot_index(bed)))
            .collect();
    }
    let order = if w.config["mowerDormOrder"].is_array() {
        strings(&w.config["mowerDormOrder"])
    } else {
        (1..=4).map(|n| format!("dormitory_{n}")).collect()
    };
    let mut rank = Map::default();
    for (index, name) in order
        .into_iter()
        .filter(|name| !name.ends_with("_low"))
        .enumerate()
    {
        rank.insert(name, index as i32);
    }
    managed.sort_by_key(|bed| {
        (
            rank.get(&bed.room_id).copied().unwrap_or(-1),
            slot_index(bed),
        )
    });
    let old_beds: Map<_> = previous
        .into_iter()
        .flat_map(|prev| prev.dorms.iter())
        .map(|b| (format!("{}_{}", b.position.0, b.position.1), b))
        .collect();
    managed
        .into_iter()
        .map(|bed| {
            let index = slot_index(bed);
            let slot = &w.config["mowerSourcePlan"][&bed.room_id][index];
            let old = old_beds.get(&bed.id);
            Dorm {
                position: (bed.room_id.clone(), index),
                name: old.map(|b| b.name.clone()).unwrap_or_default(),
                time_micros: old.and_then(|b| b.time_micros),
                auto_free: has_free(slot),
            }
        })
        .collect()
}

fn configured_data(w: &World, previous: Option<&Data>) -> Data {
    let config = &w.config;
    let alpha = config["mowerAlpha"] == true;
    let rules = &config["mowerSourceRules"];
    let policy = &config["mowerPolicy"];
    let mut data = Data {
        adjust_for_run_orders: config["mowerTaskScheduling"]["adjustForRunOrders"] != false,
        dorm_isolation: rows(&config["mowerDormIsolation"])
            .iter()
            .map(strings)
            .collect(),
        alpha,
        priority_replacement: strings(&rules["priorityReplacement"]),
        free_room_exclusions: strings(&rules["freeRoomExclusions"]),
        standby_names: strings(&rules["standby"]),
        dorm_order: strings(&config["mowerDormOrder"]),
        dorms: regular_dorms(w, previous, alpha),
        now_micros: micros(w.time),
        policy: MoodPolicy {
            resting_threshold: policy["restingThreshold"].as_f64().unwrap_or(0.65),
            group_resting_thresholds: policy["groupRestingThresholds"]
                .as_object()
                .into_iter()
                .flatten()
                .filter_map(|(group, limit)| limit.as_f64().map(|v| (group.clone(), v)))
                .collect(),
            rescue_threshold: policy["rescueThreshold"].as_f64().unwrap_or(0.75),
            alpha,
            ..MoodPolicy::default()
        },
        free_room: policy["freeRoom"] == true,
        group_rest_in_full_on_mood_gap: policy["groupRestInFullOnMoodGap"] != false,
        group_mood_gap_max_extra_wait_hours: policy["groupMoodGapMaxExtraWaitHours"]
            .as_f64()
            .unwrap_or(0.),
        group_mood_gap_exclusions: strings(&policy["groupMoodGapExclusions"]),
        group_mood_gap_threshold_minutes: policy["groupMoodGapThresholdMinutes"]
            .as_f64()
            .unwrap_or(60.),
        merge_interval_minutes: policy["mergeIntervalMinutes"].as_f64().unwrap_or(10.),
        power_plant_count: policy["powerPlantCount"].as_f64().unwrap_or(2.) as usize,
        resting_priority_names: strings(&policy["opeRestingPriority"]),
        free_blacklist: strings(&config["freeBlacklist"]),
        excluded_candidates: set(&config["excludedCandidates"]),
        unregistered_idle_names: strings(&config["availableIdleOperators"]),
        ..Data::default()
    };
    if let Some(previous) = previous {
        data.backup_group_tasks
            .clone_from(&previous.backup_group_tasks);
        data.backup_explicit_tasks
            .clone_from(&previous.backup_explicit_tasks);
        data.group_shift_state
            .clone_from(&previous.group_shift_state);
        data.group_recovery_full_members
            .clone_from(&previous.group_recovery_full_members);
        data.urgent_recovery_supporters
            .clone_from(&previous.urgent_recovery_supporters);
        data.group_recovery_return_micros
            .clone_from(&previous.group_recovery_return_micros);
        data.plan_conditions.clone_from(&previous.plan_conditions);
        data.backup_group.clone_from(&previous.backup_group);
        if config["mowerServices"]["enableParty"] != false {
            data.party_time.clone_from(&previous.party_time);
        }
        data.recent_shift_on_by_rest_unit
            .clone_from(&previous.recent_shift_on_by_rest_unit);
        data.waiting_recovery_names
            .clone_from(&previous.waiting_recovery_names);
        data.dorm_mood_estimates
            .clone_from(&previous.dorm_mood_estimates);
        data.idle_dorm_search_exhausted = previous.idle_dorm_search_exhausted;
        data.idle_dorm_search_stopped_at_micros = previous.idle_dorm_search_stopped_at_micros;
        data.reserved_product_replacements
            .clone_from(&previous.reserved_product_replacements);
        data.reserved_product_beds
            .clone_from(&previous.reserved_product_beds);
        data.emergency_dorm_agents
            .clone_from(&previous.emergency_dorm_agents);
    }
    data
}

/// Initialize the live scheduler or swap to an effective backup plan. Real
/// morale and the stale/unknown values held by the scheduler stay separate.
pub fn make_scheduling_data(w: &mut World, previous: Option<&Data>) -> Data {
    let count = rows(&w.config["beds"]).len();
    normalize_recovery_beds(&mut w.config);
    for bed in &rows(&w.config["beds"])[count..] {
        w.bed_slots.push(Bed {
            id: text(&bed["id"]).to_owned(),
            room_id: text(&bed["roomId"]).to_owned(),
            vip: false,
            managed_recovery: true,
        });
    }
    let mut data = configured_data(w, previous);
    register_operators(w, &mut data, previous);
    data.track_live_rooms();
    data.initialize_group_dorms();
    data.initialize_shift_groups();
    if data.alpha {
        let previous_limits = previous
            .into_iter()
            .flat_map(|d| d.operators.values())
            .map(|op| (op.name.clone(), op.upper_limit))
            .collect();
        let mode = w.config["mowerSourceRules"]["lingMode"]
            .as_f64()
            .unwrap_or(0.) as i32;
        initialize_alpha_mood_limits(
            &mut data,
            mode,
            &w.config["mowerMoodLimits"],
            &previous_limits,
        );
        if w.config["mowerInitialMorale"]["fromUpperLimit"] == true {
            let explicit = set(&w.config["mowerInitialMorale"]["explicitOperators"]);
            for op in data.operators.values_mut() {
                if previous.is_some_and(|p| p.operators.contains_key(&op.name))
                    || explicit.contains(&op.name)
                    || op.native_name == "菲亚梅塔"
                {
                    continue;
                }
                op.mood = op.upper_limit;
                w.morale.insert(op.name.clone(), op.upper_limit);
                w.initial_morale.insert(op.name.clone(), op.upper_limit);
            }
        }
    }
    if let Some(previous) = previous {
        for bed in &mut data.group_dorms {
            if let Some(old) = previous
                .group_dorms
                .iter()
                .find(|b| b.position == bed.position)
            {
                bed.name.clone_from(&old.name);
                bed.time_micros = old.time_micros;
            }
        }
        if data.alpha {
            commit_group_shifts(&mut data, &Map::default());
        }
        if previous.live_rooms.roster.is_some() {
            data.index_roster();
        }
    }
    data
}
