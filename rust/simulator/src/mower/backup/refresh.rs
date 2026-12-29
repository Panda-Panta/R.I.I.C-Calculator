//! Pending observation obligations follow merged tasks through activation.
use super::super::{
    data::Data,
    queue::{BackupRefreshRule, Task},
};

pub fn merge_refresh_rule(
    current: &BackupRefreshRule,
    previous: Option<&BackupRefreshRule>,
) -> BackupRefreshRule {
    let Some(previous) = previous else {
        return current.clone();
    };
    let (enabled, rooms) = &current.trading;
    let (old_enabled, old_rooms) = &previous.trading;
    let wildcard = (*enabled && rooms.is_empty()) || (*old_enabled && old_rooms.is_empty());
    let mut merged = Vec::new();
    if !wildcard {
        if *enabled {
            merged.clone_from(rooms);
        }
        if *old_enabled {
            for room in old_rooms {
                if !merged.contains(room) {
                    merged.push(room.clone());
                }
            }
        }
    }
    BackupRefreshRule {
        drained: current.drained || previous.drained,
        trading: (*enabled || *old_enabled, merged),
    }
}

fn inherit(task: &mut Task, name: &str, old: &BackupRefreshRule) {
    let rules = task.details.backup_refresh_rules.get_or_insert_default();
    rules.insert(name.into(), merge_refresh_rule(old, rules.get(name)));
}

pub fn inherit_refresh_rules(task: &mut Task, previous: &[Task]) {
    for old in previous {
        if let Some(rules) = &old.details.backup_refresh_rules {
            for (name, rule) in rules {
                inherit(task, name, rule);
            }
        }
    }
}

pub(super) fn capture_refresh_rules(
    task: &mut Task,
    before: &Data,
    after: &Data,
    old_drained: &[String],
    new_drained: &[String],
) {
    if task.plan.is_empty() {
        return;
    }
    let default = (false, vec![]);
    for name in before.operators.keys().chain(
        after
            .operators
            .keys()
            .filter(|n| !before.operators.contains_key(*n)),
    ) {
        let old = before
            .operators
            .get(name)
            .map_or(&default, |op| &op.refresh_order_rooms);
        let next = after
            .operators
            .get(name)
            .map_or(&default, |op| &op.refresh_order_rooms);
        let drained = old_drained.contains(name);
        if drained != new_drained.contains(name) || old != next {
            inherit(
                task,
                name,
                &BackupRefreshRule {
                    drained,
                    trading: old.clone(),
                },
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disabled_trading_is_not_a_wildcard() {
        let old = BackupRefreshRule {
            drained: true,
            trading: (false, vec![]),
        };
        let now = BackupRefreshRule {
            drained: false,
            trading: (true, vec!["A".into(), "B".into()]),
        };
        let merged = merge_refresh_rule(&now, Some(&old));
        assert!(merged.drained);
        assert_eq!(merged.trading, now.trading);
        let extra = BackupRefreshRule {
            drained: false,
            trading: (true, vec!["B".into(), "C".into()]),
        };
        assert_eq!(
            merge_refresh_rule(&now, Some(&extra)).trading.1,
            ["A", "B", "C"]
        );
        let wildcard = BackupRefreshRule {
            drained: false,
            trading: (true, vec![]),
        };
        assert_eq!(
            merge_refresh_rule(&now, Some(&wildcard)).trading,
            wildcard.trading
        );
    }
}
