use super::*;
use serde_json::json;

fn world() -> World {
    World::new(
        json!({}),
        json!({"positions":[],"beds":[]}),
        json!({}),
        Default::default(),
    )
    .unwrap()
}

fn test(s: &str) -> Result<bool> {
    Expression::compile(&json!(s))?.evaluate(&world(), None, 0.)
}

#[test]
fn source_values_and_precedence() {
    for s in [
        "5 // 2 == 2 and -5 // 2 == -3 and 5 % -2 == -1 and -5 % 2 == 1",
        "-2 ** 2 == -4 and (-2) ** 2 == 4 and 2**True==2",
        "1.0 // 0.1 == 9 and (1.0 % 0.1) == 0.09999999999999995",
        "2 ** 64 + 1 > 2 ** 64 and 9007199254740993 > 9007199254740992.0",
        "((2 ** 32) ** 64) / ((2 ** 32) ** 64) == 1",
        "0x_FF == 255 and 0o20 == 0b1_0000 and 1_0.0_0e+0_1 == 100",
        "1 if False else 2 if True else 1 / 0",
        "not [] and (True in [0, 1]) and 2 not in [3,4]",
        "1 < 2 < 3 and not (3 < 1 < 1 / 0)",
        "max(1, min(2,3), 1) == 2 and abs(-3) == 3",
        "sum([1e16,1.0,-1e16]) == 1 and sum([1e16,1,-1e16]) == 0",
        "sum([[1],[2]],[]) == [1,2] and all([]) and not any([])",
        "abs(1j) == 1 and (1j ** 2) == -1 and 1j * 2 == 2j",
        "1e308 * 1e308 > 0 and any([1e309 % 1e309])",
        r"u'a' 'b' == 'ab' and r'\x31' == '\\x31' and b'\x61\400'[0] == 97",
        r"'\N{LATIN CAPITAL LETTER A}\N{CJK UNIFIED IDEOGRAPH-4E2D}' == 'A中'",
        "['a','b'][-1] == 'b' and '😀中'[0] == '😀' and 'b' in 'abc' and 97 in b'abc'",
        "True or (1 / 0) or abs(1,2) or max() or op_data.inventory_count('unknown')",
        "(False and any(1,2)) is False and (1 if True else sum([1],0,0)) == 1",
        "'%s' % -1j == '(-0-1j)' and '%.2f' % 2.675 == '2.67' and '%05d' % -3 == '-0003'",
        "'%#.0g' % 10.0 == '1.e+01' and '%.2e' % 999.5 == '1.00e+03'",
        "b'%s' % b'a' == b'a' and '%d' % 18446744073709551617 == '18446744073709551617'",
        r#"'%a' % '中😀' == "'\\u4e2d\\U0001f600'""#,
        "('%100001s' % 'x')[-1] == 'x' and ((True and 'x') * 100001)[-1] == 'x'",
    ] {
        assert!(test(s).unwrap_or_else(|e| panic!("{s} failed: {e}")), "{s}");
    }
}

#[test]
fn compiler_rejects_forbidden_syntax_but_delays_runtime_failures() {
    for s in [
        "+1",
        "2 ** 65",
        "2 ** -1",
        "2 ** (1 + 2)",
        "2 ** op_data.inventory_count('赤金')",
        "True or ('a' * 2)",
        "True or ('a' ** 2)",
        "012",
        "()",
        "[1][0:1]",
        "all([True)",
        "True or op_data.operators['芬'].mood",
        "max([1]).constructor",
        "abs(__import__('os'))",
        "sum([1 for x in [1]])",
        "(2 ** 33) ** 64",
        "b'中'",
        "1 +",
    ] {
        assert!(Expression::compile(&json!(s)).is_err(), "{s}");
    }
    for s in [
        "1/0",
        "any([True,1/0])",
        "abs(1,2)",
        "max([])",
        "[][1]",
        "2j//1",
        "op_data.major_maintenance_remaining_hours('>=',True)",
        "op_data.facility_type('bad')",
        "op_data.operators['芬'].current_index()",
        "op_data.operators['unknown'].is_resting()",
    ] {
        let expr = Expression::compile(&json!(s)).unwrap();
        assert!(expr.evaluate(&world(), None, 0.).is_err(), "{s}");
    }
}

#[test]
fn expression_resource_limits() {
    assert!(test(&vec!["True"; 125].join(" and ")).unwrap());
    assert!(test(&vec!["True"; 126].join(" and ")).is_err());
    assert!(test(&format!("'{}'", "😀".repeat(513))).is_err());
    assert!(test(&format!("0x1{}", "0".repeat(64))).is_err());
    assert!(test(&format!("{}1", " ".repeat(2048))).is_err());
    assert!(test(&format!("{}1{}", "abs(".repeat(42), ")".repeat(42))).unwrap());
    assert!(test(&format!("{}1{}", "abs(".repeat(43), ")".repeat(43))).is_err());
}

#[test]
fn nested_calls_keep_observation_dependencies_even_when_short_circuited() {
    let mut w = world();
    let expr=Expression::compile(&json!({"left":{"function":"max","args":["op_data.inventory_count('赤金')",
        {"function":"sum","args":[{"left":"3","operator":"+","right":"4"},"8"]}]},"operator":">20","right":""})).unwrap();
    assert!(expr.flags.inventory);
    w.inventory.insert("赤金".into(), 10.);
    assert!(!expr.evaluate(&w, None, 0.).unwrap());
    w.inventory.insert("赤金".into(), 30.);
    assert!(expr.evaluate(&w, None, 0.).unwrap());
    let flags=Expression::compile(&json!("True or all([op_data.facility_product_type_count()>0, op_data.facility_is_protected(train), op_data.group_max_mood('absent')>0, op_data.major_maintenance_remaining_hours()>0])")).unwrap().flags;
    assert!(
        flags.mastery && flags.product && flags.mood && flags.maintenance && !flags.operators_only
    );
    let worker = Expression::compile(&json!(
        "op_data.operators['德'+'克萨斯' if 1<2 else 1/0].current_mood() > 0"
    ))
    .unwrap();
    assert!(worker.names.contains("char_102_texas") && worker.flags.operators_only);
    w.morale.insert("char_102_texas".into(), 7.);
    assert!(worker.evaluate(&w, None, 0.).unwrap());
    let dynamic=Expression::compile(&json!("op_data.operators['芬' if op_data.operators['德克萨斯'].is_resting() else '德克萨斯'].current_room")).unwrap();
    assert!(!dynamic.flags.operators_only);
}

#[test]
fn maintenance_duration_is_distinct_from_remaining_lead_time() {
    let mut w = world();
    w.config["majorMaintenanceStartHours"] = json!(1.);
    w.config["majorMaintenanceDurationHours"] = json!(6.);
    let expr = Expression::compile(&json!(
        "op_data.major_maintenance_remaining_hours('>=',6) < 0.5"
    ))
    .unwrap();
    assert!(!expr.evaluate(&w, None, 0.).unwrap());
    assert!(expr.evaluate(&w, None, 0.75).unwrap());
    assert!(!expr.evaluate(&w, None, 1.).unwrap());
    w.config["majorMaintenanceDurationHours"] = json!(5.);
    assert!(!expr.evaluate(&w, None, 0.75).unwrap());
}
