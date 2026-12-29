//! A scheduled row can be observed by the queue, the running action, a
//! preview and its rollback journal at the same time. Share the ordered
//! rows until a writer changes a placement. Every writer still sees its
//! own independent plan and iteration always follows insertion order.
use crate::Map;
use serde::{Deserialize, Serialize};
use std::{
    ops::{Deref, DerefMut},
    sync::{Arc, LazyLock},
};

type Rows = Map<Vec<String>>;

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Plan(Arc<Rows>);

impl Default for Plan {
    fn default() -> Self {
        static EMPTY: LazyLock<Arc<Rows>> = LazyLock::new(Default::default);
        Self(Arc::clone(&EMPTY))
    }
}

impl Deref for Plan {
    type Target = Rows;
    fn deref(&self) -> &Rows {
        &self.0
    }
}
impl DerefMut for Plan {
    fn deref_mut(&mut self) -> &mut Rows {
        Arc::make_mut(&mut self.0)
    }
}
impl FromIterator<(String, Vec<String>)> for Plan {
    fn from_iter<I: IntoIterator<Item = (String, Vec<String>)>>(rows: I) -> Self {
        Self(Arc::new(rows.into_iter().collect()))
    }
}
impl IntoIterator for Plan {
    type Item = <Rows as IntoIterator>::Item;
    type IntoIter = <Rows as IntoIterator>::IntoIter;
    fn into_iter(self) -> Self::IntoIter {
        Arc::unwrap_or_clone(self.0).into_iter()
    }
}
impl<'a> IntoIterator for &'a Plan {
    type Item = <&'a Rows as IntoIterator>::Item;
    type IntoIter = <&'a Rows as IntoIterator>::IntoIter;
    fn into_iter(self) -> Self::IntoIter {
        self.iter()
    }
}
impl<'a> IntoIterator for &'a mut Plan {
    type Item = <&'a mut Rows as IntoIterator>::Item;
    type IntoIter = <&'a mut Rows as IntoIterator>::IntoIter;
    fn into_iter(self) -> Self::IntoIter {
        self.iter_mut()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rollback_retains_row_order_and_original_names() {
        let original: Plan = serde_json::from_str(r#"{"room2":["a","b"],"room1":["c"]}"#).unwrap();
        let mut edit = original.clone();
        assert!(Arc::ptr_eq(&edit.0, &original.0));
        edit["room2"][0] = "d".into();
        edit.shift_remove("room1");
        assert_eq!(
            serde_json::to_string(&original).unwrap(),
            r#"{"room2":["a","b"],"room1":["c"]}"#
        );
        assert_eq!(
            serde_json::to_string(&edit).unwrap(),
            r#"{"room2":["d","b"]}"#
        );
        assert_eq!(original.clone().into_iter().count(), 2);
        assert_eq!(edit.into_iter().count(), 1);
    }
}
