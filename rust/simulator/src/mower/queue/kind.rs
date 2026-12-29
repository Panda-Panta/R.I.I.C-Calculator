// Native values include historical spellings. Only display names are parsed as task selectors.
macro_rules! kinds {
    ($($(#[$attr:meta])* $variant:ident => ($key:literal,$value:literal,$display:literal)),+ $(,)?) => {
        #[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
        pub enum Kind { $($(#[$attr])* $variant),+ }
        impl Kind {
            pub fn key(self) -> &'static str { match self {$(Self::$variant => $key),+} }
            pub fn value(self) -> &'static str { match self {$(Self::$variant => $value),+} }
            pub fn display_value(self) -> &'static str { match self {$(Self::$variant => $display),+} }
            #[cfg(test)] pub(super) fn from_key(s: &str) -> Self { match s { $($key => Self::$variant,)+ _=>panic!("unexpected task key {s}") } }
            pub fn from_display(input: &str) -> Self {
                $(if input.eq_ignore_ascii_case($display) {return Self::$variant;})+
                Self::NotSpecific
            }
        }
    };
}

kinds! {
    RunOrder      => ("RUN_ORDER","run_order","跑单"),
    SwitchProduct => ("SWITCH_PRODUCT","switch_product","切换产物/订单"),
    Fiammetta     => ("FIAMMETTA","菲亚梅塔","肥鸭"),
    ShiftOff      => ("SHIFT_OFF","shifit_off","下班"),
    ShiftOn       => ("SHIFT_ON","shifit_on","上班"),
    ExhaustOff    => ("EXHAUST_OFF","exhaust_on","用尽下班"),
    SelfCorrection=> ("SELF_CORRECTION","self_correction","纠错"),
    ClueParty     => ("CLUE_PARTY","Impart","趴体"),
    Clue          => ("CLUE","clue","线索任务"),
    MaaMall       => ("MAA_MALL","maa_Mall","MAA信用购物"),
    #[default]
    NotSpecific   => ("NOT_SPECIFIC","","空任务"),
    Recruit       => ("RECRUIT","recruit","公招"),
    Skland        => ("SKLAND","skland","森空岛签到"),
    ReOrder       => ("RE_ORDER","宿舍排序","宿舍排序"),
    ReleaseDorm   => ("RELEASE_DORM","释放宿舍空位","释放宿舍空位"),
    FillDorm      => ("FILL_DORM","宿舍补位","宿舍补位"),
    RefreshTime   => ("REFRESH_TIME","强制刷新任务时间","强制刷新任务时间"),
    SkillUpgrade  => ("SKILL_UPGRADE","技能专精","技能专精"),
    SwapSupport   => ("SWAP_SUPPORT","换协助位","换协助位"),
    Depot         => ("DEPOT","仓库扫描","仓库扫描"),
    Workshop      => ("WORKSHOP","加工材料","加工材料"),
    Furniture     => ("FURNITURE","分解所有重复家具","分解所有重复家具"),
}

impl Kind {
    pub fn priority(self) -> u8 {
        if self == Self::RunOrder { 1 } else { 2 }
    }
    pub fn is_run_order(self) -> bool {
        matches!(self, Self::RunOrder | Self::RefreshTime)
    }
}
