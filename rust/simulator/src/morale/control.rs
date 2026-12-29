//! Bonuses and penalties whose source has to be on duty in control.
use super::{Kind, Worker};
use crate::{EPS, Frame};
use rustc_hash::FxHashSet;

fn index(control: &[Worker<'_>], id: &str) -> Option<usize> {
    control.iter().position(|p| p.id() == id)
}

fn has(control: &[Worker<'_>], id: &str, buff: &str) -> bool {
    index(control, id).is_some_and(|i| control[i].op.has(buff))
}

fn apply_factions(control: &mut [Worker<'_>]) {
    // Each eligible provider contributes in order, including multiple
    // providers for the same group. Keep each addition separate.
    for (provider, buff, group) in [
        ("char_010_chen", "control_mp_cost&faction[000]", "lgd"),
        ("char_1021_kroos2", "control_mp_cost&faction[900]", "alter"),
        ("char_1011_lava2", "control_mp_cost&faction[900]", "alter"),
        ("char_1024_hbisc2", "control_mp_cost&faction[900]", "alter"),
        ("char_456_ash", "control_mp_cost&faction[990]", "rainbow"),
        ("char_457_blitz", "control_mp_cost&faction[990]", "rainbow"),
        ("char_458_rfrost", "control_mp_cost&faction[990]", "rainbow"),
        ("char_459_tachak", "control_mp_cost&faction[990]", "rainbow"),
        ("char_206_gnosis", "control_mp_cost&faction[030]", "kjerag"),
        ("char_197_poca", "control_mp_cost&faction[020]", "student"),
        ("char_226_hmau", "control_mp_cost&faction2[000]", "lee"),
    ] {
        let Some(i) = index(control, provider) else {
            continue;
        };
        if !control[i]
            .op
            .skills
            .iter()
            .any(|s| s.room_type == "CONTROL" && s.buff_id == buff)
        {
            continue;
        }
        let members = control
            .iter()
            .filter(|p| match group {
                "alter" => p.op.is_alter,
                "kjerag" => p.op.faction("kjerag") || p.op.faction("karlan"),
                _ => p.op.faction(group),
            })
            .count() as f64;
        if members == 0. {
            continue;
        }
        for p in control.iter_mut() {
            p.add(-members * 0.05);
            if group == "lee" && p.op.faction("lee") {
                p.add(-members * 0.2);
            }
        }
    }
}

fn apply_ave_mujica(f: &Frame, control: &mut [Worker<'_>]) {
    let sakiko = index(control, "char_4182_oblvns");
    let mutsumi = index(control, "char_4183_mortis");
    if sakiko.is_none() && mutsumi.is_none() {
        return;
    }
    let dolris = index(control, "char_4184_dolris");
    let amoris = index(control, "char_4185_amoris");
    let mut enthusiasm = 0;
    if index(control, "char_4186_tmoris").is_some() {
        enthusiasm += 10;
    }
    if mutsumi.is_some() {
        enthusiasm += 20;
    }
    if amoris.is_some() {
        enthusiasm += 10;
    }
    if dolris.is_some() {
        let capacity = f.dorms.iter().filter(|room| room.level > 0).count() as i32 * 5;
        enthusiasm += f.dormitory_occupant_count.clamp(0, capacity);
    }
    if let Some(i) = sakiko {
        if enthusiasm >= 40 {
            control[i].add(0.05);
        }
        if dolris.is_some_and(|j| control[j].op.has("control_dorm_rec2[000]")) {
            control[i].add(-0.1);
        }
        if amoris.is_some_and(|j| control[j].op.has("control_mp&meet_spd[000]")) {
            control[i].add(0.05);
        }
    }
    if let Some(i) = mutsumi
        && (sakiko.is_none() || !control[i].op.has("control_mp_cost_reset[000]"))
    {
        control[i].add((enthusiasm / 8) as f64 * 0.01);
    }
}

// A transfer may still have the same ID in a work slot and a bed. The
// workplace mood table wins over a stale zero list in that case. Recycling
// is read last and always honors that explicit flag.
fn full_rest(f: &Frame, op: &crate::catalog::Operator) -> bool {
    let id = &op.char_id;
    if f.mood(id) < 24. - EPS {
        return false;
    }
    if !f.zero.contains(id) {
        return true;
    }
    if crate::global::recycling_occupants(f).contains(id) || !super::working(f, op, Kind::Control) {
        return false;
    }
    f.control.contains(id)
        || f.rooms.iter().any(|room| room.operator_ids.contains(id))
        || ["office", "reception"]
            .iter()
            .any(|kind| f.level(kind) > 0 && f.facility(kind).contains(id))
}

/// Exhaustion does not remove a physically present Abyssal Hunter. A resting
/// member counts once for occupying a bed and once more when fully recovered.
fn gladiia_delta(f: &Frame) -> f64 {
    let dorms: FxHashSet<&str> = f
        .dorms
        .iter()
        .flat_map(|r| &r.operator_ids)
        .map(String::as_str)
        .collect();
    let extra = f.resources["extraWorkplaceOperatorIds"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| v.as_str());
    let ordinary = f
        .rooms
        .iter()
        .flat_map(|r| &r.operator_ids)
        .chain(&f.control)
        .chain(f.dorms.iter().flat_map(|r| &r.operator_ids))
        .chain(f.facility("reception"))
        .chain(f.facility("workshop"))
        .chain(f.facility("office"))
        .chain(f.facility("training"))
        .chain(crate::global::recycling_occupants(f));
    let mut seen = FxHashSet::default();
    let mut balance = 0;
    for id in ordinary.map(String::as_str).chain(extra) {
        if !seen.insert(id) {
            continue;
        }
        let Some(op) = f.op(id).filter(|op| op.faction("abyssal")) else {
            continue;
        };
        if dorms.contains(op.char_id.as_str()) {
            balance -= 1;
            if full_rest(f, op) {
                balance -= 1;
            }
        } else {
            balance += 1;
        }
    }
    0.5 * balance as f64
}

pub(super) fn apply(f: &Frame, control: &mut [Worker<'_>]) {
    if control.is_empty() {
        return;
    }
    apply_factions(control);
    if let Some(v) = index(control, "char_4166_varkis")
        && control
            .iter()
            .any(|p| p.id() != control[v].id() && p.op.faction("sargon"))
    {
        control[v].add(0.02);
    }
    if let (Some(theresa), Some(amiya)) = (
        index(control, "char_4134_cetsyr"),
        control.iter().position(|p| p.op.name == "阿米娅"),
    ) && control[theresa].op.has("control_mp_cost_double[001]")
    {
        control[theresa].add(-0.1);
        control[amiya].add(-0.1);
    }
    if let Some(i) = index(control, "char_2024_chyue") {
        control[i].add(0.5);
    }
    apply_ave_mujica(f, control);
    if let Some(i) = index(control, "char_474_glady") {
        control[i].add(gladiia_delta(f));
    }
}

pub(super) fn apply_recovery(control: &[Worker<'_>], workers: &mut [Worker<'_>], fireworks: f64) {
    if control.is_empty() {
        return;
    }
    let mlynar = has(control, "char_4064_mlynar", "control_mp_lonely[000]");
    let expansion = if mlynar {
        control
            .iter()
            .map(|p| p.op.morale.mlynar_extensions)
            .sum::<usize>() as f64
            * 0.05
    } else {
        0.
    };
    let mut other: f64 = 0.;
    if has(control, "char_1035_wisdel", "control_mp_expand_double[000]") {
        other = if index(control, "char_4134_cetsyr").is_some() {
            0.2
        } else {
            0.1
        };
    }
    if has(control, "char_2024_chyue", "control_mp_bd_cost_expand[000]") {
        other = other.max(0.05 + (fireworks / 20.).floor() * 0.05);
    }
    if !mlynar && other == 0. {
        return;
    }
    for worker in workers {
        let bonus = match worker.kind {
            Kind::Power | Kind::Office | Kind::Reception if mlynar => expansion + 0.1,
            Kind::Control | Kind::Recycle => continue,
            _ => expansion,
        };
        let recovery = bonus.max(other);
        if recovery > 0. {
            worker.rate -= recovery;
        }
    }
}
