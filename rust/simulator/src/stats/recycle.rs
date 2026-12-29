//! Conversion speed for the recycle timeline and observed efficiency. Physical
//! capacity is checked before excluding exhausted or otherwise inactive staff.
use crate::{
    Frame,
    global::{is_support_operator_working, recycling_occupants},
};
use anyhow::{Result, bail, ensure};

pub fn try_recycle_efficiency(f: &Frame, boosted: bool) -> Result<f64> {
    let level = f.level("recycle");
    // Pinned support-facilities.generated.json, recycle.phases.
    let (base, capacity) = match level {
        0 => return Ok(0.),
        1 => (100., 1),
        2 => (100., 2),
        3 => (120., 2),
        _ => bail!("Invalid recycle level: {level}"),
    };
    let ids = recycling_occupants(f);
    let mut count = 0;
    let mut seen = [""; 2];
    let mut speed = base;
    for id in ids {
        if seen[..count].contains(&id.as_str()) {
            continue;
        }
        count += 1;
        ensure!(
            count <= capacity,
            "Recycle staffing exceeds facility level capacity"
        );
        seen[count - 1] = id;
        if !is_support_operator_working(f, id, Some(&f.active)) {
            continue;
        }
        speed += 1.;
        let Some(operator) = f.op(id) else {
            bail!("Unknown recycle operator: {id}")
        };
        for skill in &operator.skills {
            if skill.room_type != "RECYCLE" {
                continue;
            }
            // Validate the text as well as the ID so a new prerequisite is
            // never silently replaced by an unconditional percentage.
            let bonus = match (skill.buff_id.as_str(), skill.description.as_str()) {
                (
                    "recycle_spd&cost[000]" | "recycle_spd&cost[001]",
                    "进驻回收站时，材料转化效率+20%",
                ) => 20.,
                (
                    "recycle_spd&cost[010]" | "recycle_spd&cost[011]",
                    "进驻回收站时，材料转化效率+30%",
                ) => 30.,
                ("recycle_spd&cost[100]", "进驻回收站时，材料转化效率+20%，心情每小时消耗-0.1") => {
                    20.
                }
                ("recycle_spd&cost[110]", "进驻回收站时，材料转化效率+30%，心情每小时消耗-0.1") => {
                    30.
                }
                _ => bail!("Unquantified recycle skill: {id}/{}", skill.buff_id),
            };
            speed += bonus;
        }
    }
    if boosted {
        ensure!(level == 3, "Recycle boost requires level three");
        speed += 50.;
    }
    Ok(speed)
}

/// Production and segment frames use unboosted speed. The report sampler
/// uses the checked API above to propagate unsupported data as an error.
pub fn recycle_efficiency(f: &Frame) -> f64 {
    try_recycle_efficiency(f, false).unwrap_or(f64::NAN)
}
