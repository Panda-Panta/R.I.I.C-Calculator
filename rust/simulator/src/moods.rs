//! Keep registration order separate from the hot physical values.
//! Frames and projections share the order. A new registration detaches the
//! order before appending, so snapshots retain the exact previous prefix.
use crate::Set;
use std::{
    ops::{Index, IndexMut},
    sync::Arc,
};

#[derive(Clone, Default, Debug)]
pub struct Morale {
    order: Arc<Set>,
    values: Vec<f64>,
}

impl Morale {
    pub fn len(&self) -> usize {
        self.values.len()
    }
    pub fn is_empty(&self) -> bool {
        self.values.is_empty()
    }
    pub fn as_slice(&self) -> &[f64] {
        &self.values
    }
    pub fn as_mut_slice(&mut self) -> &mut [f64] {
        &mut self.values
    }
    pub fn keys(&self) -> indexmap::set::Iter<'_, String> {
        self.order.iter()
    }
    pub fn values(&self) -> std::slice::Iter<'_, f64> {
        self.values.iter()
    }
    pub fn values_mut(&mut self) -> std::slice::IterMut<'_, f64> {
        self.values.iter_mut()
    }
    pub fn iter(&self) -> <&Self as IntoIterator>::IntoIter {
        self.keys().zip(self.values())
    }
    pub fn iter_mut(&mut self) -> impl ExactSizeIterator<Item = (&String, &mut f64)> {
        self.order.iter().zip(self.values.iter_mut())
    }
    pub fn get_index_of(&self, key: &str) -> Option<usize> {
        self.order.get_index_of(key)
    }
    pub fn contains_key(&self, key: &str) -> bool {
        self.order.contains(key)
    }
    pub fn get_index(&self, i: usize) -> Option<(&String, &f64)> {
        Some((self.order.get_index(i)?, &self.values[i]))
    }
    pub fn get(&self, key: &str) -> Option<&f64> {
        self.get_index_of(key).map(|i| &self.values[i])
    }
    pub fn get_mut(&mut self, key: &str) -> Option<&mut f64> {
        let i = self.get_index_of(key)?;
        Some(&mut self.values[i])
    }
    /// Standalone schedulers can be given reordered tables of the same length.
    pub(crate) fn cached(&self, key: &str, i: &mut usize) -> Option<&f64> {
        if self.order.get_index(*i).is_none_or(|name| name != key) {
            *i = self.get_index_of(key)?;
        }
        Some(&self.values[*i])
    }
    pub fn insert(&mut self, key: String, value: f64) -> Option<f64> {
        if let Some(current) = self.get_mut(&key) {
            return Some(std::mem::replace(current, value));
        }
        self.push(key, value);
        None
    }
    fn push(&mut self, key: String, value: f64) {
        Arc::make_mut(&mut self.order).insert(key);
        self.values.push(value);
    }
    pub fn swap_indices(&mut self, a: usize, b: usize) {
        Arc::make_mut(&mut self.order).swap_indices(a, b);
        self.values.swap(a, b);
    }
    pub fn clear(&mut self) {
        if let Some(keys) = Arc::get_mut(&mut self.order) {
            keys.clear();
        } else {
            self.order = Arc::default();
        }
        self.values.clear();
    }
    pub fn entry(&mut self, key: String) -> Registration<'_> {
        Registration { table: self, key }
    }
}

pub struct Registration<'a> {
    table: &'a mut Morale,
    key: String,
}

impl<'a> Registration<'a> {
    pub fn or_insert_with(self, f: impl FnOnce() -> f64) -> &'a mut f64 {
        let i = match self.table.get_index_of(&self.key) {
            Some(i) => i,
            None => {
                let i = self.table.len();
                self.table.push(self.key, f());
                i
            }
        };
        &mut self.table.values[i]
    }
}

impl Index<usize> for Morale {
    type Output = f64;
    fn index(&self, i: usize) -> &f64 {
        &self.values[i]
    }
}
impl IndexMut<usize> for Morale {
    fn index_mut(&mut self, i: usize) -> &mut f64 {
        &mut self.values[i]
    }
}
impl<S: AsRef<str> + ?Sized> Index<&S> for Morale {
    type Output = f64;
    fn index(&self, key: &S) -> &f64 {
        self.get(key.as_ref()).expect("unknown morale operator")
    }
}
impl<S: AsRef<str> + ?Sized> IndexMut<&S> for Morale {
    fn index_mut(&mut self, key: &S) -> &mut f64 {
        self.get_mut(key.as_ref()).expect("unknown morale operator")
    }
}
impl<'a> IntoIterator for &'a Morale {
    type Item = (&'a String, &'a f64);
    type IntoIter = std::iter::Zip<indexmap::set::Iter<'a, String>, std::slice::Iter<'a, f64>>;
    fn into_iter(self) -> Self::IntoIter {
        self.iter()
    }
}
impl FromIterator<(String, f64)> for Morale {
    fn from_iter<I: IntoIterator<Item = (String, f64)>>(iter: I) -> Self {
        let mut table = Self::default();
        for (k, v) in iter {
            table.insert(k, v);
        }
        table
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn changes_preserve_old_frame_and_stable_ordinals() {
        let mut m: Morale = [("z".into(), 24.), ("a".into(), 10.), ("z".into(), 4.)]
            .into_iter()
            .collect();
        let mut frame = m.clone();
        m["z"] = 22.;
        assert!(Arc::ptr_eq(&m.order, &frame.order));
        assert_eq!(*m.entry("a".into()).or_insert_with(|| panic!()), 10.);
        m.entry("b".into()).or_insert_with(|| 17.);
        assert_eq!(m.as_slice(), [22., 10., 17.]);
        assert_eq!(frame.as_slice(), [4., 10.]);
        assert_eq!(m.get_index_of("a"), Some(1));
        let mut pos = 1;
        frame.swap_indices(0, 1);
        assert_eq!(frame.cached("a", &mut pos), Some(&10.));
        assert_eq!(pos, 0);
        assert_eq!(m.cached("a", &mut pos), Some(&10.));
        assert_eq!(pos, 1);
        assert_eq!(m.cached("other", &mut pos), None);
        frame.clear();
        assert_eq!(
            m.keys().map(String::as_str).collect::<Vec<_>>(),
            ["z", "a", "b"]
        );
    }
}
