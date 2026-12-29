//! Per-interval statistics for the native simulator. The physical roster is
//! sampled before advancing morale; room efficiencies use the midpoint frame.

mod clues;
mod recycle;
mod score;
#[cfg(test)]
mod tests;

pub use recycle::{recycle_efficiency, try_recycle_efficiency};
pub use score::{
    score_production, score_simulation_production, simulation_output_amounts,
    simulation_output_orders, virtual_gold_equivalent,
};

use crate::{EPS, Frame, Map, Rates, Value, World};
use anyhow::{Result, ensure};
use serde_json::json;

#[derive(Default, Clone, Copy)]
enum Role {
    #[default]
    Idle,
    Rest,
    Work {
        main: bool,
        permanent: bool,
    },
}

#[derive(Default)]
struct OperatorStats {
    initial: f64,
    main: f64,
    substitute: f64,
    work: f64,
    exhausted: f64,
    rest: f64,
    permanent: f64,
    role: Role,
}

impl OperatorStats {
    fn report(&self, id: &str, w: &World, observed: f64) -> Value {
        let mut row = json!({
            "operatorId":id,
            "operatorName":w.catalog.get(id).map_or(id, |op| op.name.as_str()),
            "mainWorkHours":self.main, "substituteWorkHours":self.substitute,
            "workHours":self.work, "exhaustedHours":self.exhausted, "restHours":self.rest,
            "idleHours":(observed-self.work-self.exhausted-self.rest).max(0.),
            "permanentPrimaryOccupancyHours":self.permanent,
            "workFraction":fraction(self.work, observed),
            "workRestRatio":if self.rest>EPS {Some(self.work/self.rest)} else {None},
            "initialMorale":w.initial_morale.get(id).copied().unwrap_or(self.initial),
        });
        if let Some(value) = w.morale.get(id) {
            row["finalMorale"] = (*value).into();
        }
        row
    }
}

fn fraction(n: f64, observed: f64) -> f64 {
    if observed == 0. { 0. } else { n / observed }
}

// All built-in production rooms have at most three positions. Keep their
// team keys inline and sort the names only when serializing the report.
// Non-standard rooms and unregistered transient occupants use the slow form.
#[derive(Hash, PartialEq, Eq)]
enum Team {
    Slots([usize; 3]),
    Names(Vec<String>),
}
const EMPTY: usize = usize::MAX;
impl Default for Team {
    fn default() -> Self {
        Self::Slots([EMPTY; 3])
    }
}
impl Team {
    fn names<'a>(&'a self, ops: &'a Map<OperatorStats>) -> Vec<&'a str> {
        match self {
            Self::Slots(slots) => slots
                .iter()
                .filter(|&&i| i != EMPTY)
                .map(|&i| ops.get_index(i).unwrap().0.as_str())
                .collect(),
            Self::Names(ids) => ids.iter().map(String::as_str).collect(),
        }
    }
}

type Teams = indexmap::IndexMap<Team, f64, rustc_hash::FxBuildHasher>;

#[derive(Default)]
struct RoomStats {
    kind: String,
    efficiency: f64,
    percent_hours: f64,
    occupied: f64,
    teams: Teams,
    next: Team,
    count: usize,
    current: usize,
    staffed: bool,
    transient: crate::Set,
}

impl RoomStats {
    fn new(kind: &str) -> Self {
        Self {
            kind: kind.into(),
            teams: Teams::with_capacity_and_hasher(16, Default::default()),
            ..Default::default()
        }
    }

    fn place(&mut self, id: &str, index: Option<usize>, ops: &Map<OperatorStats>) {
        // A name seen before its morale row must retain that representation
        // if the scheduler later registers it, or the team would be split.
        let index = if index.is_none() {
            if !self.transient.contains(id) {
                self.transient.insert(id.into());
            }
            None
        } else if !self.transient.is_empty() && self.transient.contains(id) {
            None
        } else {
            index
        };
        match (&mut self.next, index) {
            (Team::Slots(slots), Some(i)) if self.count < 3 => slots[self.count] = i,
            (Team::Names(ids), _) => ids.push(id.into()),
            _ => {
                let mut names: Vec<_> = self
                    .next
                    .names(ops)
                    .into_iter()
                    .map(str::to_owned)
                    .collect();
                names.push(id.into());
                self.next = Team::Names(names);
            }
        }
        self.count += 1;
    }

    fn refresh_team(&mut self) {
        let mut key = std::mem::take(&mut self.next);
        self.staffed = self.count != 0;
        if self.count > 1 {
            match &mut key {
                Team::Slots(ids) => ids[..self.count].sort_unstable(),
                Team::Names(ids) => ids.sort_unstable(),
            }
        }
        self.count = 0;
        if self
            .teams
            .get_index(self.current)
            .is_none_or(|(prev, _)| *prev != key)
        {
            let row = self.teams.entry(key);
            self.current = row.index();
            row.or_insert(0.);
        }
    }

    fn sample(&mut self, efficiency: f64, dt: f64) {
        self.percent_hours += efficiency * dt;
        if self.staffed {
            self.occupied += dt;
        }
        self.teams[self.current] += dt;
    }

    fn report(&self, id: &str, observed: f64, ops: &Map<OperatorStats>) -> Value {
        let teams: Vec<_> = self
            .teams
            .iter()
            .map(|(team, &hours)| {
                let mut ids = team.names(ops);
                ids.sort_unstable();
                json!({"operatorIds":ids,"hours":hours,"fraction":fraction(hours,observed)})
            })
            .collect();
        json!({"roomId":id,"roomType":self.kind,
               "averageEfficiencyPercent":fraction(self.percent_hours,observed),
               "efficiencyPercentHours":self.percent_hours,
               "occupiedHours":self.occupied,"teams":teams})
    }
}

pub struct Stats {
    warmup: f64,
    observed: f64,
    operators: Map<OperatorStats>,
    rooms: Map<RoomStats>,
    clues: clues::Reception,
    roster_key: Option<(u64, u64, usize)>,
    main: Vec<usize>,
    permanent: Vec<usize>,
    substitutes: Vec<usize>,
    resting: Vec<usize>,
    room_slots: Vec<Slot>,
    efficiency_revision: u64,
}

struct Slot {
    room: Option<usize>,
    primary: Option<usize>,
    previous: Option<usize>,
}

impl Stats {
    pub fn new(w: &World) -> Self {
        let mut rooms = Map::default();
        let mut recycle = false;
        for room in w.schedule["rooms"].as_array().into_iter().flatten() {
            let kind = room["type"].as_str().unwrap_or_default();
            if matches!(kind, "manufacture" | "trading" | "power") {
                if let Some(id) = room["roomId"].as_str() {
                    rooms.insert(id.into(), RoomStats::new(kind));
                }
            } else if kind == "recycle" {
                recycle = true;
            }
        }
        if recycle {
            rooms.insert("recycle".into(), RoomStats::new("recycle"));
        }
        let mut stats = Self {
            warmup: w.options["warmupHours"].as_f64().unwrap_or(0.),
            observed: 0.,
            operators: Map::with_capacity_and_hasher(w.morale.len(), Default::default()),
            rooms,
            clues: clues::Reception::new(w.positions.len()),
            roster_key: None,
            main: Vec::with_capacity(w.positions.len()),
            permanent: Vec::with_capacity(w.positions.len()),
            substitutes: Vec::with_capacity(w.positions.len()),
            resting: Vec::with_capacity(w.positions.len() + w.bed_slots.len()),
            room_slots: Vec::with_capacity(w.positions.len()),
            efficiency_revision: 0,
        };
        stats.register(w);
        stats
    }

    // The scheduler appends newly introduced backup operators to morale.
    // Register them in insertion order without backfilling work or rest.
    fn register(&mut self, w: &World) {
        for (id, mood) in w.morale.iter().skip(self.operators.len()) {
            let initial = w
                .initial_morale
                .get(id)
                .copied()
                .or_else(|| w.config["initialMorale"][id].as_f64())
                .or_else(|| w.schedule["assumptions"]["initialMorale"].as_f64())
                .unwrap_or(*mood);
            self.operators.insert(
                id.clone(),
                OperatorStats {
                    initial,
                    ..Default::default()
                },
            );
        }
    }

    pub fn advance(&mut self, w: &World, f: &Frame, dt: f64) -> Result<()> {
        self.observe::<false>(w, f, dt, None, None)
    }

    pub fn advance_with_rates(
        &mut self,
        w: &World,
        f: &Frame,
        dt: f64,
        rates: &Rates,
    ) -> Result<()> {
        let slopes = crate::morale::derivatives(w, rates);
        self.observe::<false>(w, f, dt, Some(&slopes), None)
    }

    /// The host changes projection_revision whenever physical assignments
    /// change. Midpoint evaluations may still vary on every call.
    pub fn advance_indexed(
        &mut self,
        w: &World,
        f: &Frame,
        dt: f64,
        slopes: &Map<f64>,
        projection_revision: u64,
    ) -> Result<()> {
        self.observe::<false>(w, f, dt, Some(slopes), Some(projection_revision))
    }

    /// The simulation host keeps morale and slopes in identical, append-only
    /// order. Only a physical move, a backup switch or a new morale row can
    /// change the role of an operator. Production revisions are independent.
    pub(crate) fn advance_native(
        &mut self,
        w: &World,
        f: &Frame,
        dt: f64,
        slopes: &Map<f64>,
        physical_revision: u64,
    ) -> Result<()> {
        self.observe::<true>(w, f, dt, Some(slopes), Some(physical_revision))
    }

    fn observe<const NATIVE: bool>(
        &mut self,
        w: &World,
        f: &Frame,
        dt: f64,
        slopes: Option<&Map<f64>>,
        revision: Option<u64>,
    ) -> Result<()> {
        let end = w.time + dt;
        ensure!(
            dt.is_finite() && dt >= 0. && w.time >= 0. && end.is_finite(),
            "Invalid reception clue observation interval"
        );
        self.clues
            .observe_interval::<NATIVE>(w, f, end, dt, self.warmup, slopes)?;
        // The event clock normally splits at warmup. Keep its epsilon guard
        // for near-coincident events but use the actual dt for accumulation.
        if w.time < self.warmup - EPS || dt == 0. {
            return Ok(());
        }
        let key = revision.map(|r| (r, w.config_revision, w.morale.len()));
        if key.is_none() || key != self.roster_key {
            self.refresh_roster(w);
            self.roster_key = key;
        }
        for &index in &self.resting {
            self.operators[index].rest += dt;
        }
        // A zero-morale worker with a positive derivative is productive.
        // Standalone calls can supply externally reordered or sparse maps.
        let exhausted = |index: usize, id: &str| {
            if NATIVE {
                w.morale[index] <= 0. && slopes.unwrap()[index] <= 0.
            } else {
                w.morale.get(id).copied().unwrap_or(0.) <= 0.
                    && slopes.unwrap_or(&f.morale).get(id).copied().unwrap_or(0.) <= 0.
            }
        };
        for &index in &self.main {
            let (id, op) = self.operators.get_index_mut(index).unwrap();
            if exhausted(index, id) {
                op.exhausted += dt;
            } else {
                op.work += dt;
                op.main += dt;
            }
        }
        for &index in &self.permanent {
            let (id, op) = self.operators.get_index_mut(index).unwrap();
            op.permanent += dt;
            if exhausted(index, id) {
                op.exhausted += dt;
            } else {
                op.work += dt;
                op.main += dt;
            }
        }
        for &index in &self.substitutes {
            let (id, op) = self.operators.get_index_mut(index).unwrap();
            if exhausted(index, id) {
                op.exhausted += dt;
            } else {
                op.work += dt;
                op.substitute += dt;
            }
        }
        // Only the host guarantees that all efficiencies, including recycle,
        // stay constant for a positive frame revision.
        if !NATIVE || f.revision == 0 || f.revision != self.efficiency_revision {
            self.refresh_efficiencies(f)?;
            self.efficiency_revision = if NATIVE { f.revision } else { 0 };
        }
        for room in self.rooms.values_mut() {
            room.sample(room.efficiency, dt);
        }
        self.observed += dt;
        Ok(())
    }

    fn refresh_efficiencies(&mut self, f: &Frame) -> Result<()> {
        // Production evaluations follow projected output-room order.
        for (i, (id, room)) in self.rooms.iter_mut().enumerate() {
            room.efficiency = match f.evaluations.get_index(i) {
                Some((key, value)) if key == id && id != "recycle" => value.efficiency_percent,
                _ if id == "recycle" && f.level("recycle") > 0 => try_recycle_efficiency(f, false)?,
                _ => f.evaluations.get(id).map_or(0., |r| r.efficiency_percent),
            };
        }
        Ok(())
    }

    fn refresh_roster(&mut self, w: &World) {
        for op in self.operators.values_mut() {
            op.role = Role::Idle;
        }
        self.main.clear();
        self.permanent.clear();
        self.substitutes.clear();
        self.resting.clear();
        if w.morale.len() > self.operators.len() {
            self.register(w);
        }
        if self
            .roster_key
            .is_none_or(|(_, config, n)| config != w.config_revision || n != w.morale.len())
            || self.room_slots.len() != w.positions.len()
        {
            self.room_slots.clear();
            self.room_slots.extend(w.positions.iter().map(|p| Slot {
                room: self.rooms.get_index_of(&p.room_id),
                primary: self.operators.get_index_of(&p.primary),
                previous: None,
            }));
        }
        for (p, slot) in w.positions.iter().zip(&mut self.room_slots) {
            let Some(id) = w.occupants.get(&p.id).filter(|id| !id.is_empty()) else {
                continue;
            };
            // A physical swap usually changes only a handful of occupants.
            // Retain last known dense indices across unrelated moves.
            let index = if id == &p.primary {
                slot.primary
            } else if let Some(i) = slot.previous
                && self.operators.get_index(i).unwrap().0 == id
            {
                Some(i)
            } else {
                slot.previous = self.operators.get_index_of(id);
                slot.previous
            };
            if let Some(i) = index {
                let op = &mut self.operators[i];
                if p.dormitory {
                    op.role = Role::Rest;
                } else if matches!(op.role, Role::Idle) {
                    let main = slot.primary == Some(i);
                    op.role = Role::Work {
                        main,
                        permanent: main && p.permanent,
                    };
                }
            }
            if let Some(r) = slot.room {
                self.rooms[r].place(id, index, &self.operators);
            }
        }
        // During an arrangement, a bed may overlap a work slot. Rest wins
        // over the first work position, even for permanent primary duties.
        for id in w.beds.values() {
            if let Some(op) = self.operators.get_mut(id) {
                op.role = Role::Rest;
            }
        }
        for (i, op) in self.operators.values().enumerate() {
            match op.role {
                Role::Idle => (),
                Role::Rest => self.resting.push(i),
                Role::Work {
                    permanent: true, ..
                } => self.permanent.push(i),
                Role::Work { main: true, .. } => self.main.push(i),
                Role::Work { .. } => self.substitutes.push(i),
            }
        }
        for room in self.rooms.values_mut() {
            room.refresh_team();
        }
    }

    pub fn finish(&mut self, w: &World, report: &mut Value) {
        report["observedHours"] = self.observed.into();
        report["operators"] = Value::Array(
            self.operators
                .iter()
                .map(|(id, op)| op.report(id, w, self.observed))
                .collect(),
        );
        report["rooms"] = Value::Array(
            self.rooms
                .iter()
                .map(|(id, room)| room.report(id, self.observed, &self.operators))
                .collect(),
        );
        report["receptionClues"] = self.clues.report();
    }
}
