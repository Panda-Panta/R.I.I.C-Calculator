//! Mower's shared recovery pool, admission and empty-bed planning.
//! Ported from the calculator and Mower alpha b2d9ac85fe070e805aadf0d5f44fc095c1e95253,
//! MIT, Copyright 2021 Nano. This module makes decisions on scheduling data.
//! Physical room observations, including the confirmation of a move, live in rooms.

use super::data::{Data, Dorm, Op};
use crate::{Map, Plan, Set};
use std::cmp::Ordering;

mod assignment;
mod candidates;
mod capacity;
mod isolation;
mod migration;
mod order;
mod planning;
mod policy;
mod recovery;

pub use assignment::*;
pub use candidates::*;
pub use capacity::*;
pub use isolation::*;
pub use migration::*;
pub use order::order_alpha_dorm_indices;
pub use planning::*;
pub use policy::*;
pub use recovery::alpha_prioritize_recovery;

#[derive(Clone, Debug, Default)]
pub struct Reservations {
    pub names: Set,
    pub slots: Set,
}

// Four five-place rooms fit directly in the caller's stack frame. Keep a
// dynamically sized fallback for imported layouts with additional positions.
struct BedBuffer<T> {
    local: [T; 20],
    len: usize,
    overflow: Vec<T>,
}

impl<T: Copy> BedBuffer<T> {
    fn new(len: usize, value: T) -> Self {
        let local = [value; 20];
        let overflow = if len > local.len() {
            vec![value; len]
        } else {
            Vec::new()
        };
        Self {
            local,
            len,
            overflow,
        }
    }

    fn as_mut_slice(&mut self) -> &mut [T] {
        if self.len <= self.local.len() {
            &mut self.local[..self.len]
        } else {
            &mut self.overflow
        }
    }
}

impl<T> std::ops::Deref for BedBuffer<T> {
    type Target = [T];

    fn deref(&self) -> &[T] {
        if self.len <= self.local.len() {
            &self.local[..self.len]
        } else {
            &self.overflow
        }
    }
}

impl<T: Copy> std::ops::DerefMut for BedBuffer<T> {
    fn deref_mut(&mut self) -> &mut [T] {
        self.as_mut_slice()
    }
}

pub fn alpha_position(room: &str, index: impl std::fmt::Display) -> String {
    use std::fmt::Write;
    let mut position = String::with_capacity(room.len() + 2);
    write!(position, "{room}\0{index}").expect("writing to String");
    position
}

fn key(bed: &Dorm) -> String {
    alpha_position(&bed.position.0, bed.position.1)
}

fn occupant(name: &str) -> bool {
    !matches!(name, "" | "Free" | "Current")
}

fn actual_at(op: &Op, bed: &Dorm) -> bool {
    op.current_room == bed.position.0 && op.current_index == bed.position.1 as i32
}

fn actual<'a>(data: &'a Data, bed: &Dorm) -> &'a str {
    data.current_operator(&bed.position.0, bed.position.1)
        .map_or("", |op| op.name.as_str())
}

fn effective(data: &Data, bed: &Dorm) -> bool {
    data.effective_free_slot(bed, &Set::default(), &Set::default())
}

fn at<'a>(plan: &'a Plan, room: &str, index: usize) -> Option<&'a str> {
    plan.get(room)?.get(index).map(String::as_str)
}

fn write_slot(data: &Data, plan: &mut Plan, room: &str, idx: usize, name: &str) {
    let row = match plan.get_mut(room) {
        Some(row) => row,
        None => plan
            .entry(room.into())
            .or_insert_with(|| vec!["Current".into(); data.plan[room].len()]),
    };
    if idx >= row.len() {
        row.resize(idx + 1, "Current".into());
    }
    name.clone_into(&mut row[idx]);
}

fn write_bed(data: &Data, plan: &mut Plan, bed: &Dorm, name: &str) {
    write_slot(
        data,
        plan,
        &bed.position.0,
        bed.position.1,
        if name.is_empty() { "Free" } else { name },
    );
}

fn compare_numbers(a: f64, b: f64) -> Ordering {
    a.partial_cmp(&b).unwrap_or(Ordering::Equal)
}

fn compare_keys(a: (u8, f64), b: (u8, f64)) -> Ordering {
    a.0.cmp(&b.0).then_with(|| compare_numbers(a.1, b.1))
}

#[cfg(test)]
mod tests;
