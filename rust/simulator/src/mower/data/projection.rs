//! A completed shift preview can lend its buffers to the next projection on
//! the same worker. Only storage is reused. Every value, including registration
//! order and observations from a different effective plan, is overwritten.
use super::{BackupGroupTask, Data, Dorm, GroupBinding, MoodPolicy, Op, RecoveryManager};
use std::cell::RefCell;

// A backup transition may need the original preview, seed, effective plan
// and one more projected arrangement at the same time.
const MAX_SPARES: usize = 4;

thread_local! {
    static FINISHED_PREVIEWS: RefCell<Vec<Data>> = const { RefCell::new(Vec::new()) };
}

impl Data {
    pub(crate) fn copy_for_projection(&self) -> Self {
        if let Some(mut spare) = FINISHED_PREVIEWS.with_borrow_mut(Vec::pop) {
            spare.clone_from(self);
            spare
        } else {
            self.clone()
        }
    }

    // Only an owned, completed preview can return its buffers to this worker.
    pub(crate) fn release_projection(self) {
        FINISHED_PREVIEWS.with_borrow_mut(|spares| {
            if spares.len() < MAX_SPARES {
                spares.push(self);
            }
        });
    }
}

// A tuple's clone_from replaces the entire tuple, even when a room name
// already has enough storage for every other dormitory in the plan.
fn copy_position(to: &mut (String, usize), from: &(String, usize)) {
    to.0.clone_from(&from.0);
    to.1 = from.1;
}

fn copy_observation(
    to: &mut Option<(String, usize, i64, i64)>,
    from: &Option<(String, usize, i64, i64)>,
) {
    if let (Some(old), Some(new)) = (to.as_mut(), from) {
        old.0.clone_from(&new.0);
        (old.1, old.2, old.3) = (new.1, new.2, new.3);
    } else {
        to.clone_from(from);
    }
}

fn copy_managers(to: &mut Vec<RecoveryManager>, from: &[RecoveryManager]) {
    to.truncate(from.len());
    for (old, new) in to.iter_mut().zip(from) {
        old.0.clone_from(&new.0);
        (old.1, old.2) = (new.1, new.2);
    }
    to.extend_from_slice(&from[to.len()..]);
}

// Derived Clone replaces the whole record in clone_from. Giving the inner
// collections their own clone_from call lets IndexMap and Vec reuse both
// their storage and the strings inside each existing entry. The full struct
// literal keeps this list exhaustive when adding fields.
macro_rules! reuse_buffers {
    (@copy $to:expr, $from:expr) => { Clone::clone_from($to, $from) };
    (@copy $to:expr, $from:expr, $copy:ident) => { $copy($to, $from) };
    ($record:ident { $($field:ident $(=> $copy:ident)?),+ $(,)? }) => {
        impl Clone for $record {
            fn clone(&self) -> Self {
                Self { $($field: self.$field.clone()),+ }
            }
            fn clone_from(&mut self, other:&Self) {
                $(reuse_buffers!(@copy &mut self.$field, &other.$field $(, $copy)?);)+
            }
        }
    };
}

reuse_buffers!(GroupBinding { group, replacement });

reuse_buffers!(BackupGroupTask {
    group,
    action,
    mode,
});

reuse_buffers!(Dorm {
    position => copy_position,
    name,
    time_micros,
    auto_free,
});

reuse_buffers!(MoodPolicy {
    resting_threshold,
    group_resting_thresholds,
    rescue_threshold,
    experimental_dorm_logic,
    alpha,
});

reuse_buffers!(Op {
    membership,
    name,
    native_name,
    alpha,
    room,
    index,
    group,
    replacement,
    group_bindings,
    shift_group,
    current_room,
    current_index,
    operator_type,
    resting_priority,
    temporary_dorm_fill,
    dorm_mood_fallback,
    dorm_mood_peers,
    rest_mood_release_limit,
    mood_is_prediction,
    custom_mood_limit,
    dorm_recovery_observation => copy_observation,
    mood,
    dorm_position_version,
    position_generation,
    dorm_recovery_room,
    dorm_recovery_index,
    dorm_recovery_fixed => copy_managers,
    single_recovery_manager,
    resting_from_train,
    idle_rest_check,
    time_stamp_micros,
    depletion_rate,
    exhaust_time_micros,
    refresh_order_rooms,
    lower_limit,
    upper_limit,
    workaholic,
    exhaust_require,
    rest_in_full,
    rest_mood_limit,
    standby_low_priority,
    workshop,
});

reuse_buffers!(Data {
    live_rooms,
    alpha_meta_cache,
    backup_group_tasks,
    backup_explicit_tasks,
    adjust_for_run_orders,
    dorm_isolation,
    alpha,
    priority_replacement,
    free_room_exclusions,
    dorm_order,
    standby_names,
    plan,
    operators,
    dorms,
    now_micros,
    party_time,
    run_order_rooms,
    recovery_order_version,
    pos_mutation_epoch,
    idle_dorm_refresh_epoch,
    policy,
    free_room,
    power_plant_count,
    plan_conditions,
    backup_group,
    urgent_recovery_supporters,
    group_recovery_full_members,
    group_recovery_return_micros,
    group_dorms,
    pending_group_transitions,
    group_shift_state,
    group_mood_gap_threshold_minutes,
    group_rest_in_full_on_mood_gap,
    group_mood_gap_max_extra_wait_hours,
    group_mood_gap_exclusions,
    merge_interval_minutes,
    waiting_recovery_names,
    busy_resting_names,
    excluded_candidates,
    resting_priority_names,
    free_blacklist,
    recent_shift_on_by_rest_unit,
    unregistered_idle_names,
    dorm_mood_estimates,
    idle_dorm_search_exhausted,
    idle_dorm_search_stopped_at_micros,
    reserved_product_replacements,
    reserved_product_beds,
    emergency_dorm_agents,
});
