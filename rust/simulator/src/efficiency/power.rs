use super::{dorm_levels, in_rooms, present, temporal, unquantified, work_platform};
use crate::{
    Evaluation, Frame, Room,
    catalog::{Operator, Skill},
};

pub(super) fn apply(frame: &Frame, room: &Room, providers: &[&Operator], result: &mut Evaluation) {
    let mut time = temporal::Builder::new(frame, room, true);
    for op in providers {
        for skill in op.skills.iter().filter(|s| s.room_type == "POWER") {
            match bonus(frame, op, skill, &mut time) {
                Some(value) => result.skill_bonus += value,
                None => unquantified(result, op, skill),
            }
        }
    }
    time.finish(result, None, 0.);
}

fn bonus(
    frame: &Frame,
    op: &Operator,
    skill: &Skill,
    time: &mut temporal::Builder<'_>,
) -> Option<f64> {
    let id = &op.char_id;
    let buff = skill.buff_id.as_str();
    let other_power_operators = || {
        in_rooms(frame, "power")
            .filter(|other| *other != id && frame.active.contains(*other))
            .filter_map(|other| frame.op(other))
    };

    Some(match buff {
        "power_rec_spd_P2[999]" => {
            let stationed = in_rooms(frame, "manufacture")
                .any(|id| frame.op(id).is_some_and(|o| o.name == "结城理"));
            if stationed { 20. } else { 15. }
        }
        "power_rec_spd&dorm&lv[000]" => dorm_levels(frame) * 0.5,
        "power_rec_rhine[000]" => {
            let count = present(frame)
                .filter(|o| o.char_id != *id && o.identity("groupId", "rhine"))
                .take(5)
                .count();
            10. + count as f64 * 3.
        }
        _ if let Some(stable) = skill.rule.stable_power => time.value(id, buff, stable),
        // Virtual stations, Wild Mane's support, and morale are resolved separately.
        "power_count[000]"
        | "power_prod_spd_P[000]"
        | "power_rec_spd&cost[010]"
        | "power_rec_spd&cost[000]" => 0.,
        "power_rec_drone[000]" => (frame.global.drone_capacity / 10.).floor().min(25.),
        "power_rec_spd_ext&faction[000]" => {
            if other_power_operators().any(|o| o.identity("nationId", "laterano")) {
                5.
            } else {
                0.
            }
        }
        "power_rec_spd_ext&tag[000]" => {
            if other_power_operators().any(|o| work_platform(&o.char_id)) {
                5.
            } else {
                0.
            }
        }
        "power_rec_spd_P[000]" => {
            if frame
                .control
                .iter()
                .any(|id| frame.op(id).is_some_and(|o| o.name == "凯尔希"))
            {
                5.
            } else {
                0.
            }
        }
        "power_rec_spd_P[001]" => {
            let logos = frame.global.training_operator_ids.iter().any(|id| {
                matches!(id.as_str(), "char_4121_logos" | "逻各斯")
                    || frame.op(id).is_some_and(|o| o.name == "逻各斯")
            });
            if logos { 5. } else { 0. }
        }
        _ => return skill.rule.power,
    })
}
