# R.I.I.C. 独立 Rust 仿真内核

Windows 工作台点击「计算产出」后，WebView2 宿主通过标准输入输出调用同目录的 `riic-simulator.exe --desktop`。网页、自动排班候选及最终复算在 Worker 中运行同一 Rust 库的 WebAssembly 版本。制造候选的工休积分也由 Rust 计算。界面、搜索策略、静态技能快照和图表仍由 TypeScript 实现。仿真失败时直接报告错误。基线见 [TypeScript v1.2.0 留档分支](https://github.com/Panda-Panta/R.I.I.C-Calculator/tree/archive/typescript-final-20261229)。

## 工作台构建

运行一次 `rustup target add wasm32-unknown-unknown`。Vite 启动、测试与构建会执行 `scripts/rust-simulation/build-wasm.mjs`，生成带内容指纹的本地模块。单独运行 Node 基准前可用 `pnpm build:wasm`。桌面完整打包用 `pnpm build:desktop`，保留原有安装不变。

原生桌面和 WebAssembly 共用 RIICIPC1 报告。元数据描述工作区、事件、房间、首行与工位变化，连续浮点列按小端编码。工作台按块传输时间线，导出时仍可恢复全部原始分段。原版 TypeScript 对照入口位于 `scripts/rust-simulation/tsReferenceBridge.ts`。

## 运行

在仓库根目录执行以下 PowerShell 命令。需要支持 Rust 2024 的稳定版工具链和本机链接器。第一次构建需下载 Cargo.lock 中的依赖。CLI 从文件读取原始 Mower JSON、工作区请求或仿真 Worker 请求。

```powershell
$manifest = "rust/simulator/Cargo.toml"
cargo build --locked --release --manifest-path $manifest
$sim = "rust/simulator/target/release/riic-simulator.exe"
$demo = "scripts/rust-simulation/minimal.json"
& $sim --input $demo --bench
& $sim --input $demo --output "report.json"
```

Linux 和 macOS 构建的程序名没有 `.exe`。当前实测平台为 Windows x64。省略 `--output` 可将完整报告写到标准输出。请给报告指定新文件，避免覆盖旧结果。报告包含输入排班和干员信息，应存放在私有目录。检查 `success`、`production.success` 和 `diagnostics`，达到事件上限时只会生成部分结果。

直接读取 Mower 文件时采用对照小样的默认参数。自定义 30 天请求可以使用工作区和参数组成的 JSON 对象。以下示例只需要 Rust 二进制、PowerShell 和公开小样。

```powershell
$plan = Get-Content -LiteralPath $demo -Raw -Encoding utf8 | ConvertFrom-Json
$request = @{
    workspace = $plan
    options = @{
        sampleHours = 720
        warmupHours = 24
        maxStepHours = 0.25
        maxEvents = 200000
        warmupModel = "hourly"
        recordSegments = $true
        production = @{ outputMode = "potential"; runOrderMode = "ideal"; droneTarget = "none"; seed = 42 }
    }
    assumptions = @{}
}
$request | ConvertTo-Json -Depth 100 | Set-Content -LiteralPath "demo-30d.json" -Encoding utf8
& $sim --input "demo-30d.json" --bench
```

## 实现范围

| 模块 | 职责 |
| --- | --- |
| `compile`、`catalog`、`request` | 解析、校验和编译排班，处理技能阶段、可用人员、库存与仿真参数 |
| `mower` | 排班状态、调度和唤醒、换班与替补、预演与回滚、宿舍安排、纠错、副表表达式及切换、理想跑单和设备耗时模型 |
| `placement`、`layout`、`projection`、`host` | 维护实际工位和床位、连续工作起点、设施投影及失效条件 |
| `global`、`efficiency`、`morale`、`moods`、`dorm` | 全局资源、同站和跨站技能、效率阶段、心情消耗与恢复、上下限和技能边界 |
| `simulation`、`clock`、`production` | 逐事件积分、生产与订单、收取、有限库存、资源结算、无人机和产品切换 |
| `stats`、`report` | 汇总逐人及设施统计、收支、事件、诊断和可选时间线 |

构建时将仓库的干员表和术语证据编入二进制。运行时不调用 JavaScript、Node 或外部调度器。每次请求重新建立世界和任务队列，复用只读数据与容器容量。订单分割积分区间时保留原有心情终点。只有标记为可复用的排班、资源或房间快照才参与内部复用。多组绑定、主副表切换、动态注册和异常任务均有单独的处理与测试。

与原版使用相同的理想跑单、设备时钟和线索观察假设。输出描述模型内的运行结果。这里没有连接游戏或实机自动操作。

## 复测与比较

Rust 测试覆盖命令行隔离、原始输入、独立复算、关闭分段后其余报告不变、库存校验和事件截断。TypeScript 只参与独立差分。比较脚本需要安装项目已有的 Node 依赖。从仓库根目录执行，每次为 `--out` 选择一个尚不存在的目录。

```powershell
cargo test --locked --manifest-path $manifest
cargo fmt --manifest-path $manifest --all --check
cargo clippy --locked --manifest-path $manifest --all-targets -- -D warnings
node scripts/rust-simulation/compare-selftest.mjs
node scripts/rust-simulation/compare.mjs --input $demo --out artifacts/demo-30d --hours 720 --warmup 24 --segments true --cold 3 --preheat 2 --warm 7
```

换成原始仿真 Worker 请求即可测试自己的排班。分别使用 `--segments true` 和 `--segments false`。比较器先在两个独立进程中执行、导出并比较完整报告，随后串行交替重算。验证失败或仿真不完整时不计速度。默认移除导出的报告，`--keep-reports` 可在本地保留。比较器按结构检查输入、离散决策、事件顺序、整数库存和计数。连续积分量容差为 `1e-9 + 1e-12 × max(|a|, |b|)`。完整 JSON 的键顺序和数字文本格式可不同。

- 首轮从新进程内第一次完整仿真计时。冷启动中位数采用多个独立进程。稳态复算在常驻进程中先执行预热请求，每轮重新读取、解析并计算。
- 内核时间从 JSON 解析之后开始，包含排班编译、仿真、统计和构建报告。进程耗时还包含读入、解析和回传简要计数，冷启动包含进程启动与退出。完整 JSON 序列化和落盘单独记录。
- 24 小时游戏时间预热属于每次仿真的工作量，与计时前的进程预热轮数分开。未开启快速筛选。公开小样与 441 人干员库使用不同排班，结果须分开看。

## 当前版本的 30 天结果

2026-12-29 对本地标准 Release 构建 `45e5575` 和前一版 `bf6f1e8` 交替测试。每版独立启动一个进程，前两次用于预热，另计七次复算。首次耗时取首个请求的内核时间，包含排班编译和报告构建，排除进程启动及 JSON 读写。沿用下文工作台输入，详细样本见 [benchmark.json](benchmark.json) 的 `rosterOptimization`。

| 30 天工作台 | 之前首轮 | 当前首轮 | 之前复算中位 | 当前复算中位 | 耗时减少 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 完整时间线 | 709.8 ms | 637.7 ms | 686.7 ms | 613.6 ms | 10.6% |
| 关闭分段 | 612.4 ms | 571.6 ms | 592.8 ms | 540.3 ms | 8.9% |

当前版本将心情和生产时钟存入连续数组，按编号查询排班，复用物理位置和预演缓冲区，分列保存工位、床位、心情及效率。保留 49,640 段、2,622 次调度事件和 10,218 次生产事件。与 TypeScript 逐字段对照，完整 30 天报告数值最大绝对误差为 0。另有 9 个固定场景、301 个规格来源用例和 70 个副表用例匹配。当前输入未达到 60 ms 或 100 ms。

## 初版 Rust 与 TypeScript 对照（bf6f1e8）

2026-12-29 在 Windows x64、Core i7-12700H 上运行，Rust 1.101.0 使用标准 Release 构建，TypeScript 由 Node 24.15.0 和 esbuild 0.28.2 执行。下表单位为毫秒。加速比取每对 TypeScript / Rust 复算耗时比的中位数。全部轮次、报告哈希、计数、比较容差和环境见 [benchmark.json](benchmark.json)。

| 排班与采样 | TS 首轮 | Rust 首轮 | TS 复算中位 | Rust 复算中位 | 配对加速 | 时间片数 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 工作台 14 天 | 1,279.4 | 304.7 | 1,000.5 | 318.9 | 3.17× | 23,060 |
| 工作台 30 天 | 4,859.1 | 1,012.8 | 2,420.5 | 710.4 | 3.30× | 49,640 |
| 工作台 30 天，关闭分段 | 2,549.8 | 758.9 | 1,598.1 | 585.5 | 2.71× | 0 |
| 工作台 60 天 | 5,944.1 | 1,693.2 | 10,562.7 | 2,390.4 | 4.43× | 99,508 |
| 公开小样 30 天 | 340.5 | 38.2 | 176.5 | 25.6 | 7.23× | 7,669 |

工作台 30 天用例来自 441 人干员库，实际报告含 75 人、9 个生产设施、2,622 个调度事件和 10,218 个生产事件。固定 24 小时预热、720 小时采样、0.25 小时最大步长、200,000 个区间上限、Mower Alpha、逐时技能、理想跑单、潜在产出、无无人机目标和种子 42。保留和关闭分段时分别计 3 个新进程、2 次预热和 7 次常驻复算。带分段的 Rust 内核冷启动中位数为 870.9 ms，首轮进程耗时为 1,185.5 ms。工作台两种模式都未达到 100 ms。公开小样只有 5 人、3 个生产设施。个人排班和报告未纳入仓库，只保留其输入指纹。

14 天与 60 天各测 2 个新进程、1 次预热和 4 次复算。60 天复算波动较大，Rust 在 1,490 至 4,159 ms 之间，TypeScript 在 6,818 至 17,852 ms 之间。该组适合检验长期数值和时序，不宜用来外推其他排班的加速比。

5 组计时用例和 9 组固定场景的完整报告逐字段一致，数值最大绝对误差为 0。固定场景含 243、252、342、副表、库存编组、回收及三种无人机目标。另用已有仿真测试构造 301 份去重的原始请求，230 份完整结果、5 份未完成报告和 66 份拒绝原因均匹配。对 42 份因电力不足被拒的副表输入另做补足供电的副本，连同 28 份合成输入再测，70 份匹配，其中 67 份完整、3 份预期失败。以上测试覆盖已检查的场景。

## 来源

Mower 兼容规则参考本仓库 TypeScript 实现及 ArkMowers/arknights-mower 提交 `c6bdbb292fe7fcd84c6dfb66154a12a1a9bc5b88`。相关授权见 [Mower 许可](../../THIRD_PARTY_MOWER_LICENSE) 和 [第三方说明](../../THIRD_PARTY_NOTICES.md)。副表所用 [Unicode 数据](src/mower/backup/expression/unicode15.txt) 包含相应许可。
