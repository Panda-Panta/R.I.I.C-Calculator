//! Compile constant room and slot names once per effective schedule. The
//! projection updates resident vectors in place during a series of swaps.
use crate::{
    Frame, Map, World,
    projection::{self, Sessions},
};
use serde_json::json;

#[derive(Default, Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub(crate) enum Change {
    #[default]
    None,
    Temporal,
    Dorm,
    Global,
}

enum Location {
    Output(usize),
    Dorm(usize),
    Central,
    Auxiliary(&'static str),
}
struct Slots {
    keys: Vec<String>,
    dest: Location,
    product: String,
    dirty: bool,
}
#[derive(Default)]
pub(crate) struct Layout {
    rooms: Vec<Slots>,
    actual_training: bool,
    owner: Map<usize>,
    full: bool,
}
impl Layout {
    pub fn compile(w: &World) -> Self {
        let mut slots = Vec::new();
        let mut outputs = 0;
        let mut dorms = 0;
        let mut central = Vec::new();
        let mut seen = Vec::new();
        for room in w.schedule["rooms"].as_array().into_iter().flatten() {
            let id = room["roomId"].as_str().unwrap_or_default();
            let keys = room["slots"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|slot| {
                    format!(
                        "{}_{}",
                        id,
                        slot["slotIndex"].as_f64().unwrap_or(0.) as usize
                    )
                })
                .collect::<Vec<_>>();
            let dest = match room["type"].as_str().unwrap_or_default() {
                "manufacture" | "trading" | "power" => {
                    outputs += 1;
                    Location::Output(outputs - 1)
                }
                "dormitory" => {
                    dorms += 1;
                    Location::Dorm(dorms - 1)
                }
                "central" => {
                    central.extend(keys);
                    continue;
                }
                other => {
                    let name = match other {
                        "meeting" => "reception",
                        "train" => "training",
                        "factory" => "workshop",
                        "contact" => "office",
                        "recycle" => "recycle",
                        _ => continue,
                    };
                    if seen.contains(&name) {
                        continue;
                    }
                    seen.push(name);
                    Location::Auxiliary(name)
                }
            };
            slots.push(Slots {
                dirty: false,
                keys,
                dest,
                product: room["product"].as_str().unwrap_or_default().into(),
            });
        }
        slots.push(Slots {
            dirty: false,
            keys: central,
            dest: Location::Central,
            product: String::new(),
        });
        let owner = slots
            .iter()
            .enumerate()
            .flat_map(|(index, room)| room.keys.iter().cloned().map(move |k| (k, index)))
            .collect();
        Self {
            rooms: slots,
            owner,
            full: false,
            actual_training: w.options["efficiencyResources"]["trainingOperatorIds"].is_null(),
        }
    }
    pub fn invalidate(&mut self) {
        self.full = true;
    }
    /// Every physical departure is reported too, including those from a
    /// different room. Unknown slots force a conservative whole-frame refresh.
    pub fn touch(&mut self, slot: &str) -> bool {
        if let Some(&index) = self.owner.get(slot) {
            let room = &mut self.rooms[index];
            room.dirty = true;
            !matches!(room.dest, Location::Dorm(_))
        } else {
            self.full = true;
            true
        }
    }
    fn occupants(w: &World, keys: &[String], ids: &mut Vec<String>) -> bool {
        let mut n = 0;
        let mut changed = false;
        for k in keys {
            if let Some(id) = w
                .occupants
                .get(k)
                .or_else(|| w.beds.get(k))
                .filter(|s| !s.is_empty())
            {
                match ids.get_mut(n) {
                    Some(old) if old != id => {
                        old.clone_from(id);
                        changed = true;
                    }
                    Some(_) => {}
                    None => {
                        ids.push(id.clone());
                        changed = true;
                    }
                }
                n += 1;
            }
        }
        if n < ids.len() {
            ids.truncate(n);
            changed = true;
        }
        changed
    }
    pub fn refresh(
        &mut self,
        w: &World,
        f: &mut Frame,
        actual: Option<&Map<String>>,
        sessions: &Sessions,
    ) -> Change {
        let mut changed = Change::None;
        let full = std::mem::take(&mut self.full) || f.time != w.time;
        f.time = w.time;
        for room in &mut self.rooms {
            if !full && !room.dirty {
                continue;
            }
            room.dirty = false;
            let moved = match room.dest {
                Location::Central => Self::occupants(w, &room.keys, &mut f.control),
                Location::Auxiliary(name) => {
                    let result = Self::occupants(w, &room.keys, &mut f.facilities[name]);
                    if result && name == "training" && self.actual_training {
                        f.resources["trainingOperatorIds"] = json!(f.facility(name));
                    }
                    result
                }
                Location::Dorm(i) => {
                    let d = &mut f.dorms[i];
                    let old = d.operator_ids.len();
                    let result = Self::occupants(w, &room.keys, &mut d.operator_ids);
                    if result {
                        f.dorm_revisions[i] = f.revision + 1;
                    }
                    f.dormitory_occupant_count += d.operator_ids.len() as i32 - old as i32;
                    result
                }
                Location::Output(i) => {
                    let r = &mut f.rooms[i];
                    let moved = Self::occupants(w, &room.keys, &mut r.operator_ids);
                    r.power_staffed = !r.operator_ids.is_empty();
                    let current = actual
                        .and_then(|map| map.get(&r.id))
                        .and_then(|s| projection::product(s))
                        .unwrap_or(&room.product);
                    let p = if matches!(current, "fragment" | "exp") {
                        current
                    } else {
                        "gold"
                    };
                    let strategy = if current == "orundum" {
                        "orundum"
                    } else {
                        "gold"
                    };
                    if r.product != p || r.strategy != strategy {
                        r.product = p.into();
                        r.strategy = strategy.into();
                        changed = Change::Global;
                    }
                    moved
                }
            };
            if moved {
                changed = changed.max(if matches!(room.dest, Location::Dorm(_)) {
                    Change::Dorm
                } else {
                    Change::Global
                });
            }
        }
        // Mower appends observed idle cards. The same physical key order is
        // also used by the dense integration clock and serialized segments.
        let mut zero_changed = false;
        if f.morale.len() != w.morale.len() || (full && !f.morale.keys().eq(w.morale.keys())) {
            f.morale_layout_revision = f.revision + 1;
            f.morale = w.morale.clone();
            f.active = w.morale.keys().cloned().collect();
            f.zero.clear();
            changed = Change::Global;
        } else if full {
            let bands = projection::mood_bands(f);
            for (v, &m) in f.morale.values_mut().zip(w.morale.values()) {
                zero_changed |= (*v == 0.) != (m == 0.);
                *v = m;
            }
            if bands != projection::mood_bands(f) {
                changed = Change::Global;
            }
        }
        if changed == Change::Global || zero_changed {
            projection::activity(w, f);
            changed = Change::Global;
        }
        let mut temporal_changed = false;
        let previous = f.work_hours.len();
        f.work_hours.retain(|id, _| sessions.temporal(id));
        temporal_changed |= f.work_hours.len() != previous;
        for (id, start) in sessions.starts() {
            let elapsed = (w.time - start).max(0.);
            match f.work_hours.get_mut(id) {
                Some(v) => {
                    temporal_changed |= *v != elapsed;
                    *v = elapsed;
                }
                None => {
                    f.work_hours.insert(id.to_owned(), elapsed);
                    temporal_changed = true;
                }
            }
        }
        if changed == Change::Global || temporal_changed {
            for r in &f.rooms {
                let temporal = r.operator_ids.iter().any(|id| sessions.temporal(id));
                if temporal {
                    if !f.temporal.contains(&r.id) {
                        f.temporal.insert(r.id.clone());
                    }
                } else {
                    f.temporal.shift_remove(&r.id);
                }
            }
        }
        if temporal_changed {
            changed.max(Change::Temporal)
        } else {
            changed
        }
    }
}
