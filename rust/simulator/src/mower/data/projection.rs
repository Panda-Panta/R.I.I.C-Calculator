//! A completed shift preview can lend its buffers to the next projection on
//! the same worker. Only storage is reused. Every value, including registration
//! order and observations from a different effective plan, is overwritten.
use super::{BackupGroupTask, Data, Dorm, GroupBinding, MoodPolicy, Op, RecoveryManager};
use std::{cell::RefCell, sync::Arc};

// A backup transition may need the original preview, seed, effective plan
// and one more projected arrangement at the same time.
const MAX_SPARES: usize = 4;

thread_local! {
    static FINISHED_PREVIEWS: RefCell<Vec<Data>> = const { RefCell::new(Vec::new()) };
    // Only the worker's private shift cycle returns here. Generic projections
    // may change any field, including candidates and unregistered names.
    static FIXED_PREVIEW: RefCell<Option<Data>> = const { RefCell::new(None) };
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

    /// The worker has ruled out backup switches and shared bindings for this
    /// cycle. The retained Arc ties the scratch roster to the exact compiled
    /// configuration and registration order, even across equal-sized plans.
    pub(crate) fn clone_for_fixed_projection(&self) -> Self {
        if !self.has_fixed_roster() {
            return self.clone_for_projection();
        }
        let index = self.live_rooms.roster.as_ref().unwrap();
        if let Some(mut spare) = FIXED_PREVIEW.take()
            && spare
                .live_rooms
                .roster
                .as_ref()
                .is_some_and(|old| Arc::ptr_eq(index, old))
        {
            spare.refresh_projection(self);
            for (to, from) in spare.operators.values_mut().zip(self.operators.values()) {
                to.refresh_projection(from);
                to.prepare_projection(self.alpha);
            }
            spare.reset_projection();
            spare
        } else {
            let mut fresh = self.clone_for_projection();
            fresh.live_rooms.roster = Some(Arc::clone(index));
            fresh
        }
    }

    /// Consume only an isolated fixed shift cycle. Neither the live scheduler
    /// nor callers of copy_for_projection share this slot.
    pub(crate) fn release_fixed_projection(self) {
        if self.has_fixed_roster() {
            FIXED_PREVIEW.set(Some(self));
        } else {
            self.release_projection();
        }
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

// The same exhaustive field list defines both a full clone and a
// same-registration refresh. Only the latter skips immutable configuration
// and the fields handled by prepare_projection and reset_projection.
macro_rules! projection_record {
    ($record:ident {
        config { $($fixed:ident),+ $(,)? }
        reset { $($reset:ident),+ $(,)? }
        refresh { $($field:ident $(=> $copy:ident)?),+ $(,)? }
    }) => {
        reuse_buffers!($record {
            $($fixed,)+ $($reset,)+ $($field $(=> $copy)?,)+
        });
        impl $record {
            fn refresh_projection(&mut self, other: &Self) {
                $(reuse_buffers!(@copy &mut self.$field, &other.$field $(, $copy)?);)+
            }
        }
    };
}

projection_record!(Op {
    config {
        name,
        native_name,
        room,
        index,
        group,
        replacement,
        group_bindings,
        shift_group,
        operator_type,
        resting_priority,
        custom_mood_limit,
        single_recovery_manager,
        lower_limit,
        upper_limit,
        workaholic,
        exhaust_require,
        rest_in_full,
        rest_mood_limit,
        standby_low_priority,
        workshop,
    }
    reset {
        membership,
        alpha,
        position_generation,
        refresh_order_rooms,
    }
    refresh {
        current_room,
        current_index,
        temporary_dorm_fill,
        dorm_mood_fallback,
        dorm_mood_peers,
        rest_mood_release_limit,
        mood_is_prediction,
        dorm_recovery_observation => copy_observation,
        mood,
        dorm_position_version,
        dorm_recovery_room,
        dorm_recovery_index,
        dorm_recovery_fixed => copy_managers,
        resting_from_train,
        idle_rest_check,
        time_stamp_micros,
        depletion_rate,
        exhaust_time_micros,
    }
});

projection_record!(Data {
    config {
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
        run_order_rooms,
        policy,
        free_room,
        power_plant_count,
        group_mood_gap_threshold_minutes,
        group_rest_in_full_on_mood_gap,
        group_mood_gap_max_extra_wait_hours,
        group_mood_gap_exclusions,
        merge_interval_minutes,
        excluded_candidates,
        resting_priority_names,
        free_blacklist,
        unregistered_idle_names,
    }
    reset {
        live_rooms,
        operators,
        recovery_order_version,
        pos_mutation_epoch,
        idle_dorm_refresh_epoch,
        pending_group_transitions,
    }
    refresh {
        alpha_meta_cache,
        dorms,
        now_micros,
        party_time,
        plan_conditions,
        backup_group,
        urgent_recovery_supporters,
        group_recovery_full_members,
        group_recovery_return_micros,
        group_dorms,
        group_shift_state,
        waiting_recovery_names,
        busy_resting_names,
        recent_shift_on_by_rest_unit,
        dorm_mood_estimates,
        idle_dorm_search_exhausted,
        idle_dorm_search_stopped_at_micros,
        reserved_product_replacements,
        reserved_product_beds,
        emergency_dorm_agents,
    }
});
