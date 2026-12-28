# 2026-12-28 单次及长周期仿真内核（三阶段验证完成，待合入与安装）

## 基线与分工

- 按要求优先提升准确仿真。以 70a4572 为对照，程序内容与已安装的 9611f1d 相同。沿用自有 codex/simulation-core-20261228 专项分支和普通 PR，原有本地修改留在原检出。原始源码备份 artifacts/core-20261228/backup/70a4572.zip 已校验 2,152 项，SHA-256 为 1220338c04f651462a56f543e4c0c070a4f40dde1b26387fac08163b0e8e31c0。暂停时的 43 个改动文件和记录另存为 paused-20261228-1217.zip，SHA-256 为 698bcc2daf661ceea6a1414aa2c9cb68b09a078a30c1009a99516fa0502073b1。
- 前期由 GPT-6.3 Astra Max 的 A 至 G 分别处理预演、房间安排、心情、事件、分段记录、普通班和收发。61ed84c 缩短调度与生产路径，f334533 在工作台接收端校验完成后按需展开完整轨迹。所有快照保留双精度、独立对象和原有键序。轻量导出和预制时间轴不读取完整轨迹，完整报告在首次读取时展开。默认公共接口仍即时返回普通数组。
- 按用户要求同时推进三阶段，主代理整合共享文件、复用与扩展原有基准、安排独立复核并交付。H、I、J、N 优化预演、普通班、回读和唤醒。K、L、O、Q 优化心情、生产事件、恢复目标和暖机会话。M、P、R 处理设备等待续跑、角色和位置索引、失败重试与低频分支。未采用额外全局资源索引、改写工时累加顺序、整表答案重放或减少步数的方案。
- 外部可修改的名单按当前内容读取。保留组目标更新的返回值和公开任务失败标记的删除行为。恢复后用公开入口复现过期满心情空闲床位导致外部在岗心情由 22 变为 20 时漏读的问题。只允许仿真独占名单复用相应期限，新增重读和期限测试。三个阶段使用相同修正，按修正后的候选重新计时。未混用暂停前或修复前的轮次。

## 验证范围

- 每个阶段分别与原版比较 48 个固定场景和 180 个变化输入，结果、时间轴与错误一致。每版 218 个正常完成，8 个触及事件上限、1 个副表执行失败、1 个缺少跑单输入。覆盖同站和全局联动、阵营、心情边界、低练度、分组替补、正义骑士号等级、主副表、回收站和无人机。60 天报告保持 5,271 个事件和 99,508 段，26,840 个端点生成的时间轴与全量一致。
- 另在 228 个输入上验证工作线程的 4、16、64、128、512 KiB 分块上限，234,255 段完整恢复，436,310 批全部确认。默认样例 3、14、60 天分别为 46、205、814 批。441 名显式闲置干员的样例默认仍 31 批，自定义 128 KiB 上限从 165 变为 170 批。自带 72 小时样例从 38 变为 39 批，完整 4,012 段保留。
- Chrome 复查取消后重算、同一工作线程连续五次计算、30 → 29 → 30 级联动、旧设置与多宽度设施快捷切换。轻量和完整 JSON 各两次下载均与旧版逐字节相同。CLI 的 --report 分列接收和完整首读，合计包含首读。
- 类型、结构索引、离线后勤资料、生产构建、启动器 13 项和安全同步 15 项通过。并发对照为耗时用例预留余量，最终执行 node node_modules/vitest/vitest.mjs run --no-color --maxWorkers=3 --testTimeout=120000，通过 6,538 项。1 项外部历史审计缺少两份排班 JSON，现有部分报告与旧版相同。主班 48 通过、24 差异、9 不可用，替补 49 通过、23 差异、9 不可用。没有实机游戏验证。

## 配对结果

主样例固定 243 排班、441 名干员、种子 42、预热 24 小时、最大步长 0.25 小时，预热曲线按小时，理想跑单，关闭无人机。独立串行配对。纯仿真关闭分段，每周期按五版轮换先后顺序各 10 轮。首次合计为五版 10 轮和另一次三版对照的 12 轮。首次用新进程，复算复用进程并使用新输入副本。Chrome 每周期 8 对，从点击到结果写入 DOM。未计入并行寻优。秒数分别取每版中位数，倍率和变化先按同一轮计算再取中位数，两者可能略有出入。

| 入口 | 周期 | 旧版秒数 | 新版秒数 | 配对倍率 | 配对耗时变化 | 新版更快 |
|---|---:|---:|---:|---:|---:|---:|
| 首次合计 22 轮 | 3 天 | 0.746 | 0.631 | 1.175× | 减少 14.89% | 21/22 |
| 首次合计 22 轮 | 14 天 | 2.061 | 1.727 | 1.240× | 减少 19.34% | 22/22 |
| 首次合计 22 轮 | 60 天 | 6.664 | 5.169 | 1.293× | 减少 22.63% | 21/22 |
| 首次五版本 10 轮 | 3 天 | 0.775 | 0.609 | 1.171× | 减少 14.62% | 9/10 |
| 首次五版本 10 轮 | 14 天 | 2.030 | 1.674 | 1.221× | 减少 18.09% | 10/10 |
| 首次五版本 10 轮 | 60 天 | 8.327 | 5.169 | 1.380× | 减少 27.54% | 10/10 |
| 复算纯仿真 | 3 天 | 0.435 | 0.336 | 1.245× | 减少 19.54% | 9/10 |
| 复算纯仿真 | 14 天 | 1.573 | 1.296 | 1.232× | 减少 18.85% | 10/10 |
| 复算纯仿真 | 60 天 | 5.912 | 4.530 | 1.303× | 减少 23.27% | 10/10 |
| 点击至结果显示 | 3 天 | 1.703 | 1.404 | 1.162× | 减少 13.95% | 8/8 |
| 点击至结果显示 | 14 天 | 4.797 | 3.401 | 1.272× | 减少 21.37% | 8/8 |
| 点击至结果显示 | 60 天 | 12.258 | 11.325 | 1.182× | 减少 15.38% | 6/8 |

阶段表中斜线左侧为相对上版主线的倍率，右侧为相对上一步的倍率。超过 1 表示加快。先列首次仿真，再列复算。目标为 1.3–1.5 倍、累计 2–3 倍、争取 5 倍以上。三阶段的纯仿真均未达到目标。第三阶段是局部内核重构，负载和样例不同会导致波动。

### 首次调用

| 纯仿真阶段 | 3 天 | 14 天 | 60 天 |
|---|---:|---:|---:|
| 前期优化 | 1.048× / 1.048× | 1.045× / 1.045× | 1.089× / 1.089× |
| ① 调度与换人 | 1.081× / 1.018× | 1.116× / 1.074× | 1.198× / 1.069× |
| ② 增量与事件 | 1.098× / 1.035× | 1.167× / 1.037× | 1.180× / 0.934× |
| ③ 内核及全部优化 | 1.171× / 1.065× | 1.221× / 1.033× | 1.380× / 1.118× |

### 同进程复算

| 纯仿真阶段 | 3 天 | 14 天 | 60 天 |
|---|---:|---:|---:|
| 前期优化 | 1.018× / 1.018× | 1.084× / 1.084× | 1.068× / 1.068× |
| ① 调度与换人 | 1.163× / 1.019× | 1.160× / 1.097× | 1.191× / 1.100× |
| ② 增量与事件 | 1.105× / 0.957× | 1.180× / 0.963× | 1.219× / 0.999× |
| ③ 内核及全部优化 | 1.245× / 1.070× | 1.232× / 1.082× | 1.303× / 1.084× |

### 交叉对照与完整报告

首次对照中，60 天第二阶段单独加入时用时增加。另用独立进程复测 12 轮，对照上版主线、去掉第二阶段五个业务文件的版本以及完整版本，检查在第三阶段启用时第二阶段的影响。第二阶段在 60 天复测中 6 胜 6 负、主线程用时基本持平，长周期独立收益不稳定。

| 周期 | 第二阶段加入第一阶段后 | 第二阶段加入第一和第三阶段后 | 后者更快 | 后者主线程倍率 | 整合版对原版复测 | 22 轮合并 | 22 轮更快 |
|---|---:|---:|---:|---:|---:|---:|---:|
| 3 天 | 1.035× | 1.035× | 9/12 | 0.987× | 1.175× | 1.175× | 21/22 |
| 14 天 | 1.037× | 1.009× | 7/12 | 1.010× | 1.248× | 1.240× | 22/22 |
| 60 天 | 0.934× | 0.988× | 6/12 | 1.001× | 1.268× | 1.293× | 21/22 |

同进程模拟收发另计 6 对，60 天完整读取分段的首次耗时为 0.351 秒，包含首读的合计从 9.138 秒降至 7.553 秒。独立回收内存测试中，60 天接收后的堆和缓冲区增量从 630.7 MB 降至 283.1 MB，完整展开后为 462.5 MB。以上内存数据为独立 Node 进程实测。

另测 14 天的 252、342、副表、无人机加速赤金和回收站，每份 4 轮。除副表外的四个样例耗时下降 15.7% 至 17.9%。副表样例仅下降 1.4%，2 胜 2 负，收益不稳定。

## 内核复核

同一 60 天输入含预热共推进 100,719 步。与 f334533 相比，通用调度入口由 69,584 次减为 32,762 次，36,822 次直接继续先前的等待，按步计算的状态摘要、房间回读 47,264 次及换班预演 2,332 次一致。最终版本的调度与房间操作在首次、复算采样中约占 64.5%、61.8%，心情推进函数约占 1.6%、3.0%。另在测试目录用真实数值比较原生标量与 AVX2 乘加截断，核对 197,296 项结果，仅用于判断后续投入方向，未并入程序。新内核方案尚未实施。

本地证据在 artifacts/core-20261228，保留原始计时、独立结果对照、复核与源码备份。生产构建有大文件提示，未改动排班搜索、生成副表策略或游戏数据。

# 2026-12-27 分阶段实现单次与长周期仿真提速（已合入并安装，已暂停）

- 个人维护。按用户要求，八个阶段各交一名 GPT-6.3 Astra Max 子代理实施。origin/main 已拉取到 5698fb0，origin/test 落后主线 25 个提交。在独立工作树的自有 codex/simulation-stages-20261227 分支实施，不移动原检出、同级 RIICC 和其他分支。源码备份 artifacts/phase-impl-20261227/backup/5698fb0.zip 已检查共 2,152 项，SHA-256 8b6603be09e73c61ccb49c27eefdd056701ad49a06fa5e3d2a6b0178cfa3cfe8。
- 目标为减少一次准确仿真和完整报告的等待时间。以实际工作台设置和纯计算分别配对，不把并行排班搜索吞吐算成单次提速。不改排班优先级、技能、预热、随机数、步长、预算、事件及错误语义，不重放整份报告。60 天固定样例没有完全重复的日程，保留全部调度唤醒与事件。
- 复用 artifacts/phase-study-20261227 的分阶段采样、两份独立补丁、工作台请求和对照工具，结合 artifacts/solo-20261227/bench 的固定场景。现有 benchmark-auto-roster 只适合完整搜索，补充同输入多进程配对和工作台点击计时。新脚本、独立源码副本与实测证据统一置于 artifacts/phase-impl-20261227。由主代理整合经验证的差异，统一维护共享文件、结构、测试和交付。
- 各自目录按 A 启动和准备、B 调度队列与预演、C 房间安排与心情回读、D 时间推进与事件、E 心情和恢复、F 生产和干员技能、G 报告分段与时间轴、H 传输与界面分开。每位代理在本阶段副本中改源码和定向用例，协同文件由主代理逐段合入；调度与回读、传输分别对照上轮原型，整次没有改善或风险超出收益的试验不合入。
- 交付检查覆盖 243、252、342、主副表、绑组、低练度、心情归零与恢复、无人机、跨站、技能时间边界、分段和时间轴。核对报告、事件顺序及错误，配对 3、14、60 天，验证中断和重算。候选需独立审查、类型、测试、构建和结构校验。普通 PR 合并后拉取核树，再按既有脚本预览、备份和安装，保留干员库、浏览器数据及排班。

## 实现选择与初验

- 启动与进度展示保留原始心跳，重复的整理标签无需重新渲染。使用本次新解析的练度记录，仍隔离响应式会话数据和孑的临时覆盖。
- 调度保留普通任务同刻优先、合并释放、失败重试和特殊优先级。理想跑单的常规队列减少排序，无普通休息候选时省去名单分配。只在实际使用时创建预演否决与临时刷新字段，克隆或回滚保留显式空值；保留队列中原任务身份。按房间已有索引回读心情，冲突、换房或失效时重新扫描，空房仍实读。完整换班预演及每次观测均保留。
- 原生调度保留最早回班和技能时点、工作会话与占位变化，特殊时钟走相应的原有路径。恢复保持目标重选与顺序变更，复用未变的技能、恢复结果及当前步心情导数查询表。切分期间仍独立持有旧的活跃名单和终值。生产按在岗与最终资源值复用相同求值，中枢、跨站、等级和混合依赖分别受限。每站保留至多 32 项，开单按原顺序抽取并保留一次快照。
- 分段按密集心情数值覆盖变化项，每段仍有独立映射。时间轴复用位置查找，保留多槽及读数缺失处理。工作线程在等确认时预整理下一批，保持单条在途、每批 512 KiB 结构预算，另可持有一批及边界记录。确认异常后不发布完成结果。
- 未采用分组校验捷径、单步宿舍排序、跳过部分预演和跨模块共享占位枚举。初验的 48 组固定和 90 组变体逐份一致，含 129 组成功、8 组事件上限、1 组合成副表不收敛，共 134,981 段、6,714 条事件。三组独立审查覆盖调度、恢复与生产、报告和传输。首轮 428 项定向测试通过，类型检查发现两处新测试使用的 Array.at 超出当前库目标，已改下标。最终结果见下。

## 验收与安装

- [PR #57](https://github.com/Panda-Panta/R.I.I.C-Calculator/pull/57) 合入 9611f1d。候选 8ff9467 与实际主线的树 8d47ef1 一致。独立工作树已快进，1,858 个构建输入、214 个基准模块输入与 1,025 个前端产物复核通过。
- 类型、生产构建、结构索引和领域包检查通过，Vite 提示部分大文件。Vitest 6,466 项通过、1 项外部审计跳过。启动器 13 项及安装脚本 15 项通过。旧审计缺两份排班，现有九份静态投影仍有主班 24、替补 23 处差异，与上版一致。未连接游戏。
- 48 组固定和 180 组变体输入的输出及时间轴一致。包含 218 组正常完成、8 组事件上限、1 组副表失败和 1 组缺跑单条件。另核对 60 天完整报告的 99,508 段、5,271 条事件和 26,840 个时间轴端点。
- 对照 5698fb0，以逐对用时降幅的中位数统计。纯仿真每档 10 对，3、14、60 天分别减少 7.28%、11.93%、2.35%，分别有 9、9、5 对更快。Chrome 从确认计算到指标出现，3 天、14 天各完成 5 对，分别减少 10.23%、29.01%。60 天完成 4 对，仅 1 对更快，传输用时减少 16.96%，整次用时增加 4.63%。负载波动较大，60 天未证明稳定提速。按用户要求提前收尾，排除 1 次未配对测量，停止后续跑分。
- 预览后完整备份 1,055 个安装文件，验证 1,026 个受管文件和 28 个保留文件。原外壳、练度目录和 WebView2 用户目录哈希不变。临时用户目录启动安装版，核对 14 天取消重算、切换无人机、等级边界与甘特图。发布网页的 3 天结果与本地一致。验收材料见 artifacts/phase-impl-20261227 和 artifacts/install-sync/phases-20261227-verified。清理仅涉及本地试验副本及缓存。

# 2026-12-27 正义骑士号制造站联动的解锁条件（已合入并安装）

- 按用户确认，在纯提速版完成同输入对照和安装验收后另开修复。主线 815cc93 已拉取并核树，test 落后 20 个提交，使用独立 codex/justice-knight-stage-20261227 分支。源码备份 artifacts/justice-20261227/backup/815cc93.zip，2,152 条，SHA-256 e28f2f5992e2c9d8fcb42795ec526ec0fd20dc320791c8237f9c3ba2d9275b25。保持原工作区和用户数据不变。
- 由主 agent 在 src/engine/operatorRules.ts 复用实际技能判断，核实 src/domain/operatorContext.ts 和 src/simulator/scheduleSimulation.ts 的练度解析、工作状态和缓存依赖。补充 src/engine/skillProviderBoundaries.spec.ts 的可手算回归和长周期对照。独立只读 agent 复核跨站触发与失效条件、练度、工作和心情边界。数据、排班、搜索策略、库存和其他技能保持原口径。
- 先对照技能表并在修复前复现，再核对 1、29、30 级与默认满练，发电站无人机加成、无关房间、疲劳或离岗、换班以及有无记录时间轴。检查两种 Mower 模式、无低练度差异场景、全套测试、类型、构建、结构、独立审查、普通 PR、拉取核树和安装前后验证。预期变化限于原先提前获得加成的场景及其后续联动。

- 联动复核发现 src/optimizer/staffingQuality.ts 有跨配置保留的理论分和控制中枢评分。补查仅改变正义骑士号练度后是否沿用旧分。justice_cache 在 artifacts/justice-20261227/optimizer 下通过公开入口独立复现，不改共享源码。主 agent 仅对可证实影响的键补正、回归并整合，保留候选生成和搜索流程。

## 修复与对照

- 本地 v080 的 power_rec_spd[000] 在 1 级解锁，power_prod_spd_P[000] 在 30 级解锁。共享判定读取实际技能、发电站位置与有效工作状态，供静态产出、仿真帧和跨练度评分使用。无练度记录沿用满练口径。制造站单人分和含中枢效果的房间分此前均可复用错值，已分别复现并修正，不改变候选生成和排序策略。
- 引擎和模拟器修复前有五项针对性断言失败，仅改引擎后另有四项排序回归失败。修复后 161 项聚焦测试通过。四个评分场景的 16 组升降级和离岗序列，原有 8 组与新进程不一致，修复后全部一致。已独立复核共享判定、同站归零和复制、发电站充能及制造、中枢两处评分依赖。
- 9.4 小时边界样例中，野鬃持续在岗，正义骑士号 6 小时后心情归零，29 和 30 级分别完成 9 与 10 根赤金。243 副手替班样例的 3 天和 14 天输出，30 级保持原报告，29 级与只关闭该 5% 的对照逐份哈希一致。14 天该站产出件数由 253 修正到 252，生产完成及后续换班时点可随之变化。7a2629b 首轮全量中只有 engine-protection.spec.ts 仍指向原技能文件。逐项复核源码与原始条件后只更新 operatorRules.ts 的 LF 归一摘要，保留所有保护断言，并对最终提交重跑全套。

## 交付验收

- [PR #55](https://github.com/Panda-Panta/R.I.I.C-Calculator/pull/55) 单独合入等级规则修复，候选 3980931。拉取后的主线 c1daf7b 与候选的完整树均为 0ec921999d3b8106a86933b5159bdfa443c281a4。候选最终仅补充保护摘要与计划，214 个桌面仿真构建输入未变化。类型、生产构建、结构与领域校验通过，Vite 提示部分构建文件较大。全量 6,386 项通过，1 项因缺少两份历史排班跳过。现有 9 份历史排班的局部审计与 #54 相同，保留既有差异。
- Windows Release 和 Pages 成功，发布标签指向 c1daf7b。网页与本地浏览器同输入的 3 天计算结果一致。按预览备份原有 1,055 个文件后，核验 1,026 个受管文件及 28 个原有非受管文件。原练度、WebView2 目录及外壳摘要未变。安装版以临时用户目录验证 14 天仿真中断、重算、甘特图和练度切换。30 级降至 29 级再恢复，日评分从 93,428.6 降为 93,357.1 并恢复。验证范围为仿真与工作台，未进行游戏实测。
- 本机详见 artifacts/justice-20261227/delivery.md 和 artifacts/install-sync/justice-20261227-verified。验收记录单独补入计划，原主线备份 artifacts/phase-study-20261227/backup/c1daf7b.zip。后续各阶段提速试验完全隔离，未计入本次修复或安装。

# 2026-12-27 仿真核心提速（已合入并安装）

- 按用户追加要求，以当前安装且已合入的 354c804 为起点，优先优化单次和长周期精确仿真。外部 10 倍实现没有可比源码或基准，按相同输入和结果验证改善，不改高优搜索或副表生成。test 落后 18 个提交，复用隔离工作树，在自有 codex/precise-simulation-20261227 分支实施。备份 artifacts/core-speed-20261227/backup/354c804.zip（2,151 条，SHA-256 77021FC5E0990DF6E96AD88676126AECE3B23B558DAD76CB195356654F0B09F4）。保留原工作区、同级 RIICC、用户配置、排班和干员库。
- 同级 RIICC 前四轮已在主线，未提交第五轮的 7 个仿真相关文件只作静态参照，其基线 411cfc6 缺后续 Mower 规则和工作台改动。按本版 336 小时采样，调度结算约占 59%，编排约 20%，生产帧和速率各约 7–8%。复用上轮 bench 的固定输入、对照脚本和 profiling，输出隔离到 artifacts/core-speed-20261227，按模块独立试验并选择有效部分，不跑他处未审查的构建命令。
- 独立工作包只写本轮同名试验子目录。core_planning 负责计划元数据、失败、唤醒和调度数据，core_rooms 负责设备观察和换房，core_frames 负责生产帧及全局上下文，core_projection 负责换班投影和预演。主 agent 负责主循环、事件与状态共享、跨模块优化、统一集成和同机计时。试验报告与源码分开，不直接写共同文件。保留 Current 回读、纠错与回调，确保跨房、进站、替补、床位、心情、技能、回收及副表不变。
- 按 243、252、342、切表、无人机、回收、无库存和库存、不同步长暖机、边界及错误路径逐项核对基线报告和时间轴。分别比较全新进程、同进程再次调用、真实工作台和长周期。禁用改变精度、重放相同输入整份结果或减少搜索预算来计算提速。验收包括独立审查、必要测试、类型、源码索引、构建、普通 PR、拉取核树、安装备份与真实运行。

- 补充试验。工作台每次重新生成计算线程，需要再次装载和编译。worker_reuse 负责在本轮独立目录提供 calculationWorker.ts、useWorkbenchCalculation.ts 和对应测试的候选，在一次成功后限时复用线程，单次请求重建所有状态。失败、中断、卸载立即释放，核对旧消息、分块和切换排班。主 agent 对比首次和连续计算、工作线程内存及释放，验证之后决定是否采用。额外只读审查由 audit_fidelity 与 audit_equivalence 分别复核生产心情和调度等价性。

- 14 天完整计算的 23,060 段中，时间轴重复合并相同岗位、床位和心情状态的区间。主 agent 在模拟器和工作台桥接层为当前请求建立临时时间轴索引，只为甘特图读取保留连续区间首尾，完整原始分段与传输仍逐段保存。scripts/benchmark-simulation.mjs 在 --report 下计入相同的索引路径，在计时后对照逐段时间轴，同时兼容无索引旧源码。验证暖机边界、心情归零、换岗和空席、恢复、无人机及中断。另在纠错及排班元数据消除重复的动态枚举读取。针对仍占主要耗时的原生换房、全局上下文，分别由 room_path 和 frame_path 从当前候选进一步试验，只写同名独立目录，主 agent 按配对结果筛选。

- 首轮集成和代码审查已完成。采用房间观察、任务与计划元数据、投影、工作速率和宿舍恢复历史、已核实的跨房与设施依赖、生产状态读取及时间轴索引。范围限定在单次仿真，工作和宿舍历史分别设置 192 与 512 项上限。工作空位出现实际操作员、心情边界及特殊依赖时保守回退。独立复核发现的中间 Current 空席、临时回调属性和代理读取差异均已修正。连续重算仅在成功、编号匹配的工作线程上复用，空闲 45 秒回收，组名缓存封顶 256 项。不同请求重新模拟，分块序号与请求编号同时核对。中止、失败、卸载和运行中换表立即释放。
- 预验收的 48 组完整报告、逐段及索引时间轴与基线深比较、哈希一致。40 组正常，8 组按预期达到事件上限。记录 28,964 段、1,283 条事件及 17 次切表。补充上限与心情归零测试，最终提交按实际源码再次验收。另复现正义骑士号 30 级前提前生效的既有误差，按用户确认，先验收纯性能改动，随后另开修复，单独记录结果变化。

## 提速验收与交付

- 最终提交 5e4de62 经普通 PR #54 合入 815cc93。实际主线的双亲和代码树 2686a1c 与受测候选一致。全量测试通过 6,373 项，跳过 1 项缺两份输入的历史布局审计，可用九份的审计摘要不变。类型、生产构建、结构索引与领域 skill 校验通过，保留已有的大包提醒。
- 48 组固定输入和 90 组变体的报告及时间轴深比较和哈希均一致。包括 8 组按预期触发事件上限及一组两版均未收敛的 Mower 任务链。18 个额外场景对生产、工作心情和宿舍恢复分别逐次核对 116,394、5,581、31,329 次。60 天 99,508 段与 5,271 条事件完整保留，时间轴索引读取 26,840 段，与全量结果一致。
- 以已装 354c804 为对照，243 布局、24 小时暖机、种子 42、最大步长 0.25 小时。Chrome 各三轮从确认到结果的中位数，3/14/30/60 天分别从 1.458/4.209/7.619/16.666 秒降到 1.319/4.095/6.740/14.496 秒。连续交替目标的后续 12 次中位数从 2.294 秒降至 1.102 秒，空闲约 45 秒回收。Node 全新进程六轮的 3 天中位数增加 2.7%，14/30/60 天分别缩短 17.2%/7.1%/22.2%。同进程 30 天中位数增加 3.5%，限定性能核心复测首次 3 天及 30 天则分别缩短 8.8% 和 9.2%。保留波动，没有验证 10 倍提速。
- 已预览、备份并同步 Tools。1,055 个备份文件的合并摘要 8e589bd5，1,025 个前端文件的合并摘要 d579dc46，1,026 个受管文件逐项通过，保留 28 个非受管文件。原外壳、5 份干员练度和 408 个原 WebView2 资料文件未变。独立 WebView2 实测第 9 批后取消，再计算 14 天、切换目标和展开时间轴，与 Chrome 一致。Pages 部署和线上 3 天样例通过。Windows Release 及标签提交核验通过，便携包摘要 d83c2e64。已按清单清理 1,085 个试验构建和临时文件，保留受测构建、还原材料、对照脚本与验收记录 artifacts/core-speed-20261227/delivery.md。未连接游戏。

# 2026-12-27 单次与长周期仿真提速、排班表及库存入口简化（已交付）

- 本轮个人开发从已核实的 main c2ac1ba 开始，test 落后 16 个提交。原 910be79 工作区的 138 项改动不动，复用上次干净的隔离工作树，按项目约定在自有 codex/simulation-hotpaths-20261227 专项分支工作。已备份 artifacts/solo-20261227/backup/c2ac1ba.zip，SHA256 BC3D900A360D1D78F685D5C8F13818F2B47BD7399746C78447788F66AB81B609。
- 目标是降低单次计算、336 小时及更长周期的完整耗时。原有搜索基准混入候选生成和线程等待，复用上轮 artifacts/speed 中的固定请求与打包方法，在本轮独立目录 bench 扩展 720 小时、独立进程和连续对照，验证同一工作台入口完整报告及事件。保留步长、暖机、采样、精度、设备时延、所有结算和用户策略，不动排班搜索预算、模型及干员数据。
- 初测调度结算约占六成、其余有生产帧、心情与统计开销。主 agent 负责仿真循环、调度唤醒和实际代码集成、对照基准、审查及交付。独立试验按目录分工，arrange 负责设备房间编排与回读，frames 负责生产帧和全局上下文，preview 负责换班预演与保护，morale 负责心情导数和统计。各自在 artifacts/solo-20261227 同名子目录验证并提供独立差异，避免争写共用入口以及引入未证实收益。主 agent 在独占计时窗口筛选后落入源码并补充回归。
- 实际计算工作线程开启逐段记录，区别于排班搜索。首轮 720 小时有 49640 段，原始报告约 202 MB。按实际瓶颈追加时间轴、快照及返回路径的优化。timeline 负责 timelineModel.ts 与对应测试，主 agent 负责逐段生成、工作线程和结果传输。保留完整分段、时间轴、未定义值、属性顺序、分块确认和错误处理，验证大报告与中断清理。
- 针对无分段单次计算，主 agent 实测调度与状态投影，arrange 复核房间观察和纠错路径，frames 复核心情或全局速率刷新。两者仅在忽略目录内给出隔离试验供集成，不跳过事件、近似心情或缩短采样。
- 主 agent 增加 scripts/benchmark-simulation.mjs，复用仓库已有 Mower 排班，允许替换输入、源码树和观测时长，单独计时无分段仿真、带分段仿真、时间轴和本机分块往返并校验哈希。对照本机 Chrome 和安装版另记实际读数。
- 追加界面要求，修改前已复核隔离树并备份当前源码至 artifacts/solo-20261227/backup/before-ui.zip，SHA256 665e937947698ca1ab2259755167001dcbf475017f4b759567ea2f02e90ff59d。map_ui 负责移除主排班表 BaseMap 的竖屏缩放、工具栏、监听及相关断言，保留固定 980px、局部横向滚动、换房及导出。inventory_ui 负责计算弹窗和设置说明，移除有限物品库存选项、编辑器及初始值。用户已确认保留设施快速切换。主 agent 负责计算请求、旧存储、UI 整合及实测。保留已有干员库、导入配置、带库存触发器的模拟语义与无界面显式有限库存。实测仅分组查询库存时，旧弹窗代为补零，去掉输入后引擎遗漏组触发器。主 agent 负责复用同一库存条件判断和组级实际仿真回归。覆盖横竖窗口、重载、排班表导出、输入清理、副表触发、完整构建与安装验证。
- 检查普通 243、252、342、频繁切表、无人机专站和不同窗口，在冷进程和连续调用下交错计时。核对人员、心情、床位、技能联动、产出、事件与诊断，完整报告不一致即定位。复查类型、测试、结构、构建和 UI，独立审查后按常规 PR 合并、拉取核树、备份和同步 Tools，验证安装版和用户数据。

## 变更与候选验收

- 工作用时按仿真入口和实际计算窗口分别对照。减少 Mower 房间回读、宿舍同伴筛选和无效换班预演，按当前人员与在岗状态复用生产计算，保留进站重算、回收、菲亚梅塔、心情和技能联动。时间轴按事件顺序构建。长报告分批传输连续快照与变化值，保留双精度数值、事件顺序、完整分段、取消和向后兼容。固定场景可用 `node scripts/benchmark-simulation.mjs --hours 720 --report` 复测。
- 按用户确认，主排班表移除自动缩放及缩放工具栏，保留设施快速切换、980px 画布、局部横向滚动和完整导出。计算产出及设置移除有限物品库存输入和旧初始值，其他偏好保留。普通计算沿用潜在产出，含库存条件的副表或非默认分组从零结算，无界面调用仍支持显式初始资源。
- 已独立复核调度、生产、时间轴、传输、界面和分组条件。基线与候选的 48 组输入完整报告及时间轴逐项相同，含 40 组正常完成与 8 组按设定触发事件上限。另验证仅分组查库存与原显式零库存等价。Chrome 实测 1440、720、390 三种宽度的设施切换、横向滚动、旧设置迁移和计算，两种宽度导出图片内容相同。
- 全量 Vitest 6356 项通过，跳过 1 项依赖本地历史排班的审计。11 份中实有 9 份、81 个房间，主选 48 一致、24 差异、9 不可用，替补 49 一致、23 差异、9 不可用，与原报告哈希一致。缺少 252 四赤金的 31 贸和 22 贸两份历史输入。类型、生产构建、结构和领域 skill 离线校验通过，保留既有大包提醒。未更换游戏数据或发布 skill，未连接游戏。
- 功能提交 dac5279 经普通 PR #53 合入 354c804，双亲和代码树 37e47cb 与受测候选一致。Windows Release 与 Pages 均成功。Chrome 243 同输入、每版各三次，从确认到结果的中位数，3/14/30/60 天分别由 1.716/8.549/15.743/26.599 秒降到 1.341/5.323/10.233/13.933 秒，60 天 99,508 段全部保留。纯仿真首轮有波动，限定性能核心六轮配对的 3 天首次耗时增加 3.8%，14 天和 30 天各缩短 11.9% 和 10.8%。不据此承诺所有调用均加快。
- 线上 3 天和本机安装版 WebView2 14 天实测通过。已预览、备份 1,055 个安装文件，核验 1,026 个受管文件，保留 28 个非受管文件。前端逐文件 SHA-256 汇总 8543434a8e4ec6f8ebfae998056b40ce094678e76b973a9b854a1cd4b38de41e。原外壳、5 个练度文件和 408 个浏览器数据文件哈希未变。安装版第 5 批取消，重算 205 批，23,060 段，展开甘特图并核对显示和存储摘要。perf_evidence 独立复核 120 行计时，delivery_checks 编写只读验收脚本，主 agent 补充滚动条可用宽度实测并完成严格复核。回执见本机 artifacts/solo-20261227/delivery.md，安装备份见 artifacts/install-sync/solo-20261227-verified/backup。

# 2026-12-27 Mower 调度核对、主副排班与性能（已交付）

## 本轮交付结果

- 自有分支 codex/mower-20261227 经过独立增量审查，最终候选 e0aea40c8f265d3694f1734fb9c0cdb330d3067f 通过 [PR #51](https://github.com/Panda-Panta/R.I.I.C-Calculator/pull/51) 合入 32176a450f7f40fb65173d639e09bb0e87260d26。已拉取并快进，实际树 b9d446a32643e124556df0658412885120704e6a 与验证和构建一致。原工作区的未提交清单未变。
- 固定 243、种子 42、并发 4、预热 24 小时和采样 72 小时，最终版与 6ac4fff 单轮交叉复测。主副表 4 加 4 次仿真从 27.114 秒降到 10.233 秒，其中 4 次副表比较从 3.905 秒降到 1.283 秒。默认模式两次仿真从 1.403 秒到 1.425 秒。输入与输出排班哈希逐对相同，均为 93266.67 分/日且无实体和工休错误。该次耗时仅供本机参考。
- 类型、构建、源码索引、领域校验、独立 Chrome 与安装版 WebView2 通过。经 scripts/sync-tools.ps1 预览并完整备份原有 1055 文件后，核验 1026 个管理文件，保留 28 个既有文件，清理 5 个未改变的旧资源。前端 1025 个文件逐个一致，本次前端清单 SHA256 为 43a61cc5e23ce939fc7e81c82cabf0762cbe94aa52643bd5674cbf7482f6327b。安装目录另有 18 个不在本次清单的旧散列资源，均为同步前已有文件，按原规则保留。证据保存在隔离工作树 artifacts/install-sync/verified 与 artifacts/qa。
- 使用独立浏览器资料夹运行已安装程序，复核高优搜索、神经排序、条件副表、分组互斥和无人机设置。安装前后与关闭测试后核对干员练度、用户 WebView2 数据和外壳哈希不变。未进行游戏实机测试。网页部署已通过，[Windows 发布](https://github.com/Panda-Panta/R.I.I.C-Calculator/actions/runs/52014106326) 由主线推送触发，发布状态以平台为准。

## 开发记录

- 个人项目，自有仓库专项分支 codex/mower-20261227，自最新 main 6ac4fff 起步，test 落后 8 提交。原工作区 910be79 及其未提交改删、实验和配置保留，源码与差异备份位于原项目 artifacts/mower-20261227/backup，基线 ZIP SHA256 DC5D63BBCA7EAC705F4A8688D0AA973C3F082573E395C12B74C457DD0D4BC271。
- 目的为核对 Mower alpha 721c6c3 相对 a891b81 的实际排班行为，定位已支持路径偏差、重复仿真和无效候选。区分 main a45297c、设备操作和本地理想跑单等约定。不改用户干员库、锁位、权重、原有副表、默认开关和模拟时长来换速度。
- 并行归属为副表条件与原生切表（conditions，scheduler 条件求值及查询），调度（shifts，scheduler 普通轮换及相关用例），副表搜索（backups，optimizer/jointBackup*），主班搜索（rosters，optimizer/mainRoster*）。新增并发分组互斥（主 agent 调度、group_editor 编辑界面）与强制上班（forced_work 策略、shifts 休息、主 agent 执行守卫）分项。各自先查相关入口、复现差异再改，公共契约、仿真性能、集成审查、文档与交付归主 agent。必要跨界修改先协调。追加按实测分工。主 agent 修复菲亚名单引起的 342 反复异常并优化初始化，shifts 核对唯一正常绑组，manufacture 独占制造队伍模型与恢复策略复用，sources 只读核对公开快照。复用现有 Vitest、benchmark-auto-roster.mjs、诊断输入和 sync-tools，专项探针与计时在忽略的 artifacts 内隔离，避免重写历史输出。
- 验收用固定库存、种子、暖机和采样对照精确仿真与同预算搜索，核对同站/全局、技能阶段与类别、心情床位、替班绑组、主副切换、原表保留和长期产出，区分原生片段、静态、仿真与实机范围。执行受影响回归、全套测试、类型、索引和构建，完成独立审查后通过自有 PR 合入，再拉取核树、按既有流程预览及备份同步 Tools、核验安装。规则说明按实际变化维护。

- 追加目标为可选高优搜索与本地神经网络排序，已隔离备份 artifacts/compare/pre-hq-source.zip。沿用现有生成器、同窗仿真、合格判定、取消保留和 benchmark-auto-roster，缺少跨候选扩展、模型与同预算评估，补充可重复的合成样本训练/留出对照。高优模式保留快速起点，在额外次数与时间内并行比较，有限枚举仅对固定主表的指定顺序范围给出结论。默认保持原开关，锁、库存、配置和已有副表保护不放宽，模型仅建议顺序，无合格证据的分数不晋升。
- 分工为 high_ui 独占高优与模型设置及其界面、透传用例，high_moves 独占 optimizer/highQualityProposals 及用例，high_exact 独占 optimizer/chargeOrderSearch 与用例。主 agent 负责 SmartRoster 公共契约、精确预算与去重、主副联搜、网络特征与训练、对照和交付。使用同一次数预算比较启停模型、不同持有库和多布局的合格分、成本与劣化，实测未确认稳健增益时仅保留可选实验功能。

- 进展为已核对 Mower alpha 50e58583（相对 721c6c32 的 36 个排班相关文件内容一致），修复副表并行、互斥、条件、策略覆盖、强制上班与菲亚目标检查等差异。独立 skill PR #7 已合并至 6d1dc3c，26 文件及离线包核对一致。实际 GameData 已有 80.4.0，和本地 80.0.0 的差异未改变干员表，未把旧快照标作整体最新。
- 高优模式使用同一仿真缓存、最多 4 个并行任务及 1–96 次独立预算。首轮 96 个不同合成库（编号 100–195）的 1834 次候选结果形成 13092 对训练数据，重复训练权重 SHA256 均为 DF35E0A0F20407DC5D2985693BCB332AB1202B3AA7B4442BCF36317817A9E3DC。脚本与范围见 docs/automatic-roster-search.md。中期审查落实跑单和普通替补分离、库存变更即时失效、首批和子线程中断时保留已确认结果、区分中断派发数与回报数。首轮提交 8bb0b42 已跑全套测试，428 个文件通过，6285 项通过、1 项外部审计跳过。

- 首候选 8bb0b42 的 6 次留出试验在 24 组中有 3 组双方仍不合格。训练样本 104/116 复现生产与辅助跨站组末次休息延后，单增床位无效，改用同次未恢复成员的菲亚完整名单能修复。追加只在起点不合格时派发的恢复提案，仍在原预算内，原始锁、全部用户策略、无人机目标及质量门槛不变。主 agent 归口仿真报告精简提示和队列、high_exact 归口 optimizer/highQualityRecovery.ts 与测试。另用独立编号复测，同步保持既有精确结果和选项行为。

- 补充原生跑单专岗检查。合成库 176 出现中枢唯一替补是可露希尔，仿真普通疲劳 56 人时。对照 Mower alpha operators.py 中四名原生跑单与维护例外，自动分配主班和普通替补按岗位过滤。保留手工锁、导入、维护路径、计算器独立的 U-Official 贸易覆盖。主 agent 维护共享判定、普通替补、仿真和留出验证，rosters 负责优化器自动主班入口与回归。复查原样本指纹并按受影响范围重新采集模型用例，之后用其他编号作盲测。

- 追加有限制造估值的等价复用。4 百万操作探针中 4167 个主班行仅有 1551 种组别和座次。主 agent 只复用同次估值内可互换空制造站的干员工休参数，房间与产物投影、各次采样、实际全时钟和预算保持独立。按逐行哈希、多产物和无缓存对照决定是否保留。同步校正中断时当前批次的已完成统计和未合格草案的界面提示（high_ui）。工作区未涉及个人数据。

- 第二轮已复核 Mower alpha 109d422b2abddbaa869afce76de270816a1553f7，排班与回收站来源清单共 39 项、36 个文件逐字节一致。4 百万操作对照的 320616 次投影及 15246 行结果和诊断哈希无变化。可取得的 9 套旧排班、81 个房间与改动前的审计报告相同，主班和替班各有 24、23 个历史差异，9 个房间缺比对依据。另两份本机旧文件缺失，未通过全量外部历史审计。
- 修复跑单和工休后重采原 96 组训练数据，9 组样本变化。1834 份候选中 1460 份合格，训练样本为 14181 对，重复训练的权重文件 SHA256 均为 37991F07EB1FDF9463704EB1EE14A1F1B0B417A3FD467779571E27CEF74549C5。用全新编号 400–423 做 6 和 24 次对照。该阶段尚未合并，最终结果见本轮交付记录。

- 提交 5c41e9c 的独立复核发现两种导入可能让高优搜索没有可用候选。主 agent 处理缺省会客室等尾部空位、仅有普通替补的贸易站，验证不截断已有人员、不改变替补优先级。scheduler_review 检查副表撤销跑单后状态清理和 U-Official 适用范围，核对原生、维护及手动例外。继续以同种子、同预算比较，既有配置保留，复核改动后的交付候选。

- 根据用户新要求，优先缩短仿真本身的执行时间。暂停新增训练和搜索范围，已发出的独立留出对照和测试收集完成。5c41e9c 作仿真对照基线，固定输入、种子、时长、时间步长、无人机策略与实际算法，单独测量冷、热执行以及带副表的主替切换，校验完整报告、关键计数、产出及相同输入端到端速度。主 agent 负责 CPU 采样、基准、热点优化、联动与集成，manufacture 仅在忽略区验证静态房间缓存，hq_review 接手三项导入问题。所有优化以结果等价和有可测收益为采纳依据。
- 首轮计数发现 243 副表比较的 4 个独立仿真原来逐个进入调度线程，已创建的候选线程空闲。backups 负责 jointBackupSearch 派发、缓存、失败和保留快照，主 agent 负责并发上限透传、单份后续仿真复用与对照。shifts 只读核对同一时钟的下次调度查询复用条件。本轮完成回归和交付后暂停。
- 跑完 400–423 两档完整留出。6 次预算下神经排序 8 胜 16 平，24 次为 6 胜 15 平 3 负，双方每组均合格。20 份合格起点中 24 次预算下两种排序均有 19 组提分，另 4 组均修复工休。合成样本结论仅适用于给定窗口和种子。
- 中期验证共通过 6333 项，跳过 1 项依赖外部文件的历史审计。补齐原生导入缺省设施、仅有替补的贸易站和自动新增工位导出，修复副表退出后失效的跑单估计以及 U-Official 非贸易岗位的分组检查。副表并行和候选线程复用已跑 89 项聚焦测试。
- 真实排班导入、专岗和副表条件处理后，锁定 5c41e9c 以后的规则版本作为速度对照。同一候选的 243、252、342 与 21 次切换的副表固定预热 24、采样 72、步长上限 0.25 小时。三种实现轮换 6 轮，144 次完整报告一致，8 次仿真的单轮中位总时间由 5.246 秒降至 4.959 秒。单独修改调度状态字段的收益不稳定，移除无稳定收益的唤醒缓存。另测 20 次长周期和无人机目标、96 次混合窗口均和基线逐字节一致，混合场景 336 小时样例由 1.930 秒升至 2.085 秒。以单独新进程复验，不将短周期效果外推。336 小时新进程 6 轮三种实现共 18 次报告一致。优化前中位 2.531 秒，组合版本 2.565 秒，未观测到该长周期稳定提速。
- 仿真提速候选 6e4eb6f 通过 6345 项测试，1 项依赖外部文件跳过。133f99e 修正测试目标库兼容性。独立复核在额外绑组列复现了 U-Official 被当作普通替补上班的问题。对照 Mower utils/plan.py 的 all_replacements，逐席按声明顺序合并专岗并去重，各列普通替补仍各自独立。新增回归先复现错误占岗 1 小时，再验证由黑角接班、跨设施排除和跑单顺序。修复后受影响的 189 项测试通过，9 类固定仿真完整报告和基线一致，旧排班审计未新增差异。

# 2026-12-26 仿真与自动排班性能优化第四波（完成并全量验证，待审阅/PR/同步）

- 目标：在第三波（`a6d545f`）基础上，针对第四波 V8 CPU 剖析定位的精确模式微步循环、高频闭包分配、未覆盖调度/桥接热点继续深挖，同步拉升 `243`/`252`/`342` 精确模式、`fastScreening` 及全仓测试速度，保持 100% Mower 精确语义与全部既有测试通过。
- 并行实施汇总（4 个路径完全互斥子代理 WP13-A ~ WP13-D，主 agent 统一集成、交错中位数基准对拍与全仓回归）：
  - **WP13-A（`mowerBackupRefresh.ts`, `mowerExhaustPolicy.ts`, `mowerAlphaCandidates.ts`, `mowerShiftCycle.ts`）**：消除 `captureMowerBackupRefreshRules` 每调用 150× `JSON.stringify`；`mowerExhaustGroups` 零分配静态缓存 + `csvContains` 去 `.split(',')`；`alphaFill` 短路 360 名未注册闲置干员扫描与无空床快退；`prepareMowerShiftCycle` 单轮收敛跳过 75 人 `seen` 键拼接、`recordMowerDormAdmissionSingle` O(1) 早退与内联探测（173 文件 / 2,683 用例通过）。
  - **WP13-B（`productionTimeline.ts`, `scheduleSimulation.ts`）**：`productionTimeline.synchronize` 改为逐房容量记忆化 + `nextStep` 上界跳过；主循环跨步去重 `nextRosterActionHours`；零分配 `frameAtMidTemporalFast`（`frameAtSlow(offset !== 0)` 2,003 → 0）并顺手修正既有 `cachedTemporalEvalTime >= maxTemporalCapTime` 暖机封顶残留误差；`observeReceptionClues` 局部驻员快路径（-52%）；`nextMoraleEventCapped` 逐干员边界缓存与 18s 内零分配守卫；`updateRatesSlow` 移除 `buildRiicGlobalContext`、原地更新 `cachedRecovery` 并以模块级集合加速 `countPresentFlagCapped4`（-82%）。
  - **WP13-C（`mowerSourceRuntime.ts`, `mowerReplacementCheck.ts`）**：将 `settleMowerSource` 内 18 个嵌套闭包/生成器全部提升至模块级（零 `FunctionContext` 分配），`phaseExecution`/`execution` 原地续跑快路径；将无 `yield` 的 `arrangeRoom` 改为同步函数；以按需游标 `FreeCandidatePool` 替代 360 人全扫与 `splice`（12.7 → ~1.5 ms）；`syncReplacementChecks` 空目标 O(1) 快路径与去 `structuredClone`/`JSON.stringify`（-88.8%）；`tryResumeFailedTasks` 复用 `obsOps`（-73%）；`projectPublicState` 拆离 `SHIFT_ON`/`NOT_SPECIFIC` 并缓存 `highOpsNonDorm`（-70%）（4 场景 SHA-256 100% 逐位一致）。
  - **WP13-D（`calculationBridge.ts`, `smartRoster.ts`, `rosterDraft.ts`, `combinationAllocation.ts`）**：修复 `calculationBridge` 库存 `WeakMap` 0% 命中缺陷为内容键 LRU、将 3 遍 `production.events` 扫描合并为单遍并增加相同 `mainPlan` 的 `calculate()` 报告 LRU（32 条）；`smartRoster` 与 `rosterDraft` 以专用 `cloneWorkspace` 替代高频 `structuredClone`；`combinationAllocation` 池化 `AllocationState` 与单态化 Pass 0/1 内联过滤（101 文件 / 1,486 用例通过）。
- 实测性能与等价性（Node v24.15.0，24h 预热 + 72h 采样，seed42，441 人合成库，无无人机，详见 `artifacts/perf-optimization-20261225/wave4-summary.json`）：
  - **243 三轮交错中位数（`r3` 三轮稳定 `11,437 / 11,768 / 12,447 ms`，归一化对照原始 `8fb2e6d` `57,782 ms` 基线）**：
    - **默认 100% 精确模式**：**53.1× 串行 / 62.8×（最优 71.5×）四线程并行**（较第三波再提速 **1.22×**、较 PR #49 `22.4×` 再提速 **2.37×**；`wsExactMatch: true`、`wsParExactMatch: true`、`opDiffs = 0`、事件 `256`、样本产出 `{ exp: 109000, gold: 285, orderLmd: 170400 }`、`scoreDiff = 1.455e-11`）；
    - **显式可选 `fastScreening: true`**：**110.5× 串行 / 127.0×（最优 142.5×）四线程并行**（较第三波再提速 **1.28×**、较 PR #49 `48.2×` 再提速 **2.29×**；节流最优 `872 ms` / 满频约 ~405–455 ms，`wsFastMatch: true`、`wsParFastMatch: true`、`scoreDiff = 8.9e-6`）；
    - **阶段 1 构表**：相对第 3 轮提速 **11.67×**（`1,642 → 140.7 ms`）。
  - **全 4 布局同进程对比第三波 `a6d545f`（全部 `exactMatchesW3 = true`、`fastMatchesW3 = true`、`parMatchesSerial = true`）**：
    - `243`：精确 **1.21×**、快速 **1.24×**；`252-3赤金`：精确 **1.35×**、快速 **1.29×**；`252-4赤金`：精确 **1.36×**；`342`：精确 **1.13×**、快速 **1.15×**。
- 全量验证与结构核对：
  - `node node_modules/vue-tsc/bin/vue-tsc.js -b` 退出 0，`node scripts/update-project-structure.mjs --check` 通过（无新增/移动/删除源码文件），隔离生产构建 `vite build --outDir artifacts/perf-optimization-20261225/dist` 成功（3,124 模块，29.70s）。
  - 全量 `vitest run`：**424 / 424 测试文件通过，6,123 / 6,123 用例通过**（1 项可选外部 Excel 审计默认跳过；全仓总耗时由 476s 降至 **295.6s / -38%**，`engine-protection.spec.ts` 与 `architecture.spec.ts` 全部通过）。

# 2026-12-25 ~ 2026-12-26 仿真与自动排班性能优化第三波（提交 `a6d545f`，完成并全量验证）

- 目标：在第二波（`2e425c3`）基础上，针对第三波 V8 CPU 剖析暴露的四类未覆盖热点继续深挖——重点消除 `342`/`252` 失败任务保留与换班协调开销、压低 `updateRates`/`frameAt`/`arrangeRoom`/`planMowerAlphaMetadata`/`evaluateDormitoryRecovery` 占比并加速阶段 1 构表，保持 100% Mower 精确语义与全部既有测试通过。
- 并行实施汇总（4 个路径完全互斥子代理 WP12-A ~ WP12-D，主 agent 负责集成、类型修复、基准对拍与全仓回归）：
  - **WP12-A（`mowerTaskFailure.ts`, `mowerReplacementCoordination.ts`, `mowerDormOrder.ts`, `mowerDormCapacity.ts`）**：`FailureCheckCache` 零分配快照快检（跳过无变化 `JSON.stringify` 与全站扫描）；`mowerReplacementDependencyNames` 缓存静态依赖图 + 精确双最小堆遍历（100% 保序）；`orderMowerAlphaDormIndices` 32 位掩码缓存 + `Int32Array` 排序；`mowerDormCapacityAllows` O(1) `hasReferencedReplacement('Free')` 快退与复用 `scratchBed`。
  - **WP12-B（`mowerAlphaExhaustSupport.ts`, `mowerOrdinaryPlanning.ts`, `mowerGroupConfirmation.ts`, `mowerAlphaMetadata.ts`）**：移除循环中 `new MowerOperatorState(op)` 与重复 `projectMowerArrangements` 投影（`alphaGetRestingPlan` -82.6%、`validateMowerCoordinationSupport` -92.2%、`planMowerOrdinary` -53.5%）；`enforceMowerGroupTargets`/`prepareMowerGroupExecutionTargets` 零分配快检（`expectedPlan` -100%）；解锁 `pendingGroupTransitions` 与无害保留任务下的 `AlphaMetadataCache` 命中并去重群组恢复截止查询（4 组场景 SHA-256 100% 逐位一致）。
  - **WP12-C（`dormitoryRecovery.ts`, `scheduleSimulation.ts`, `mowerSourceRuntime.ts`）**：预编译 `DormOpMeta` 与模块级暂存缓冲（`evaluateDormitoryRecovery` -42.2%）；拆分 `updateRates`/`frameAt` 快慢路径、按 `occMapRevision` 缓存零心情与控制宿舍键、宿舍换房跳过无关 `currentMoraleRates` 与 `buildRiicGlobalContext`、快速 `forecastRates` 与 `roomFastEvalSlots`；`makeMowerSchedulingData` 模板缓存（-47.9%）、`coordinationRates` 复用缓存、`FailedResumeCache` 与 `planMutEpoch` 精准失效（`observeRoom` -40.9%、`arrangeRoom` -28.8%）。
  - **WP12-D（`staffingQuality.ts`, `combinationEvaluation.ts`, `combinationEnumeration.ts`, `molecularSynthesis.ts`, `operatorInventory.ts`）**：阶段 1 构表相对第二波再提速 **1.47×**（相对第 3 轮 **8.80×**），输出候选与构表结果 100% 逐字节一致。
- 实测性能与等价性（Node v24.15.0，24h 预热 + 72h 采样，seed42，441 人合成库，无无人机，详见 `artifacts/perf-optimization-20261225/wave3-summary.json`）：
  - **4 布局同进程对比第二波 `2e425c3`（全部 `w3ExactMatchesW2 = true`、`w3FastMatchesW2 = true`、`parMatchesSerial = true`）**：
    - `243`：精确 `2,579 → 1,616 ms`（**1.60×**），构表 `193.6 → 132.1 ms`（**1.47×**）；
    - `252-3赤金`：精确 `3,411 → 2,404 ms`（**1.42×**），`fastScreening` `2,397 → 1,940 ms`（**1.24×**）；
    - `252-4赤金`：精确 `2,926 → 1,313 ms`（**2.23×**），`fastScreening` `2,265 → 1,322 ms`（**1.71×**）；
    - `342`：精确 `3,788 → 2,009 ms`（**1.89×**），`fastScreening` `1,420 → 999 ms`（**1.42×**，串行破 1 秒）。
  - **243 三轮交错中位数（归一化对照原始 `8fb2e6d` `57,782 ms` 基线）**：
    - 默认 100% 精确模式：**42.3× 串行 / 58.6× 四线程并行**（`wsExactMatch: true`、`opDiffs = 0`、事件 `256`、样本产出 `{ exp: 109000, gold: 285, orderLmd: 170400 }`、`scoreDiff = 1.455e-11`）；
    - 显式可选 `fastScreening: true`：**85.1× 串行 / 97.3×（最优 119.4×）四线程并行**（节流最优 `955 ms` / 满频约 ~485 ms，`wsFastMatch: true`、`scoreDiff = 8.9e-6`）；
    - 阶段 1 构表：中位数 `126.8 ms`（相对第 3 轮 **8.80×**、相对基线 **~51×～65×+**）。
- 全量验证与结构核对：
  - `node node_modules/vue-tsc/bin/vue-tsc.js -b` 退出 0，`node scripts/update-project-structure.mjs --check` 通过（无新增/移动/删除源码文件），隔离生产构建 `vite build --outDir artifacts/perf-optimization-20261225/dist` 成功（3,124 模块，33.33s）。
  - 全量 `vitest run`：**424 / 424 测试文件通过，6,123 / 6,123 用例通过**（1 项可选外部 Excel 审计默认跳过；`engine-protection.spec.ts` 与 `architecture.spec.ts` 全部通过）。

# 2026-12-25 仿真与自动排班性能优化第二波（提交 `2e425c3`，两轮完成并全量验证）

- 目标：在 PR #49（`cb499e1`）已合并主线的基础上继续深挖剩余热点，同步加速 **100% 精确默认模式**（单次 96h 仿真与 `simulationReportToCalculationReport` 桥接报告）、**`fastScreening` 高速粗排模式**（将热态 96h 仿真进一步压低并接入 UI 显式可选开关）以及多候选深度搜索（`enableDeepSearch` / `enableMainOptimization` / `enableBackupGeneration`），保持 100% Mower 精确语义与全部既有测试通过。
- 基线与隔离：从最新 `main`（`cb499e1`）创建本地工作分支 `codex/perf-optimization-20261225`；`main`、`test` 及 `D:\Tools\R.I.I.C-Calculator` 保持不动（未推送远程、未合并、未同步安装目录）。修改前完整源码归档备份至 `artifacts/perf-optimization-20261225/backup/source-cb499e1.zip`，SHA-256 为 `7D89B39282B29C57F1B49D901E5C243251B60B522702C703A370DE2DC8C96719`。
- 两轮并行实施汇总（7 个路径完全互斥子代理，主 agent 统一集成、更新授权哈希与全量验证）：
  - **第一轮（WP10-A ~ WP10-D）**：
    - WP10-A（`src/engine/morale.ts`, `src/engine/shiftRoster.ts`，不动 `src/engine/calculate.ts`）：为 `ShiftRoster` 增加单调版本、`occupancyIntKey`、分房快照与零拷贝缓存；为 2,880h `simulateMorale()` 实现多层占位/阈值状态记忆化、全局上下文/烟火缓存与 `Float64Array` 动态心情，典型 243 替补场景提速 **28.8×～58×**，实际 243 桥接报告热态降至 **~11.8–12.9 ms** 且 `calculate()` 100% 逐位一致；同步更新 [engine-protection.spec.ts](src/workbench/__tests__/engine-protection.spec.ts) 中 `morale.ts` 授权 LF SHA-256 为 `4ece2100e5ed3de9a68eaaf77c96b7d35d63cf50cf55e37b7e3324a484ab69b1`。
    - WP10-B（`mowerGroupConfirmation.ts`, `mowerShiftCycle.ts`, `mowerDormRecovery.ts`, `mowerAlphaDorm.ts`, `mowerAlphaMetadata.ts`）：空 `groupShiftExpected` 快退；`ensureMowerDormRecovery` 先检单回干员再按需延迟收集 `reserved`；`prepareMowerShiftCycle` 新增 `projectPlanInPlace` 消除每轮 75 人深克隆；`alphaPrioritizeRecovery` 零克隆快路径与 `Int32Array(9)` 配额；`alphaMetaLastQueue` 跳过一次性预演队列的 22 数组缓存捕获。
    - WP10-C（`mowerSourceRuntime.ts`, `scheduleSimulation.ts`, `productionTimeline.ts`）：拆分 `MowerPhysicalMutationEpochs`（`occ`/`bed`/`morale`/`config`），`confirmPhysicalRoom` 永不触发 75 人 `syncMoraleFull`；增量 `ensureThresholdMasks` 与 `getOpFlags` 位掩码；增量 `projectBaseConfig` 复用未变更房间与数组；满命中 `dormRecoveryCache` 零分配复用 `cachedRecovery`；`productionTimeline` 热路径去闭包并在 `fastScreening` 跳过非订单事件推送。
    - WP10-D（`settings.ts`, `useSmartRosterGeneration.ts`, `SmartRosterConfigModal.vue` 及对应单测）：为一键智能排班新增默认关闭（`false`）的显式可选 `fastScreening` 界面开关并透传至 Worker，不改变默认精确模式、存储键与既有单测契约（新增 16 项单测）。
  - **第二轮（WP11-A ~ WP11-C）**：
    - WP11-A（`mowerGroupPredecessors.ts`, `mowerSelection.ts`, `mowerCorrection.ts`, `mowerDormMood.ts`, `mowerDormPolicy.ts`, `mowerAlphaDorm.ts`）：`mowerGroupShiftPredecessors` 空待办直接返回跳过 `footprint(structuredClone)`；`prepareMowerDormSelection` 非宿舍零分配快路径；`mowerDormCandidateMood` 标量内联去元组分配；`alphaCorrectGroupDorms` 按 `groupKeys()` 遍历去全员 `Map`；`mowerCorrectionPlan` 提升闭包、去默认 `Set`/数组分配并跳空扫描。
    - WP11-B（`mowerOperatorState.ts`, `mowerSchedulingData.ts`, `mowerObservations.ts`）：统一 `MowerOperatorState` V8 隐藏类并共享不可变替换/绑定数组；`MowerSchedulingData` 以空原型字典 + O(1) 增量 `posByRoom` 与 `DormPosIndex` 消除重复 75 人重建；`projectMowerArrangements` 复用模块级暂存数组与房间桶定位（168h 精确自耗时 -48.9%、GC -54.1%）。
    - WP11-C（`rosterMorale.ts`, `rosterRuntime.ts`, `productionTimeline.ts`, `scheduleSimulation.ts`）：`nextRosterMoraleEventHours` 精确下界跳过（调用 -66.8%～-99.99%，零 ULP 漂移）；融合 `advanceRosterSynced` 与延迟 `moraleStep`（调用 -92.3%）；分离工作/恢复缓存失效与 `occMapRevision`；`productionTimeline` 跳过冗余二次 `settleFacilities`、原地推进制造/订单并在 `fastScreening` 合并连续无人机账本（240h 九副表 `gladiia-exact` 100% `isDeepStrictEqual` 逐位一致）。
- 最终性能与等价性实测（Node v24.15.0，24h 预热 + 72h 采样，seed42，441 人合成库存，无无人机，详见 `artifacts/perf-optimization-20261225/summary.json`）：
  - **默认 100% 精确模式（243，同进程归一化对照原始基线 `8fb2e6d` 57,782 ms）**：
    - 串行 `runSmartRoster`：**37.5×～47.1×**（较第一波 22.4× 再提速 **1.67×～2.10×**；满频约 ~1.2–1.5s）
    - 4-Worker 并行 `runSmartRosterParallel`：**50.9×～78.9×**（满频约 ~0.73–1.1s）
    - 桥接报告 `simulationReportToCalculationReport`：热态 **11.8–12.9 ms**（较第一波 ~30–60 ms 再降 ~3×–5×）
    - **100% 精确一致**：串行与并行输出 `workspace` 与原始 `8fb2e6d` 基线逐字节一致，`opDiffs = 0`、事件数 `256`、样本产出 `{ exp: 109000, gold: 285, orderLmd: 170400 }`、`scoreDiff = 1.455e-11`；168h `backupPlans.long.spec.ts` 由 27.3s 降至 15.7s、`mowerScreenshotParity.spec.ts` 由 41.9s 降至 22.5s、`mowerGladiiaFatigue.long.spec.ts` 仅 6.9s。
  - **显式可选 `fastScreening: true` 模式（243 / 252-3赤金 / 252-4赤金 / 342）**：
    - 243 串行：**85.1×～112.1×**（较第一波 48.2× 再提速 **1.77×～2.33×**，单线程串行已突破 **100×** 级别）
    - 243 4-Worker 并行：**107.9×～157.6×**（节流下 740–937 ms、满频约 ~370–500 ms）
    - 243 输出排班与基线 100% 一致（`scoreDiff = 8.9e-6`）；252-3赤金、252-4赤金输出排班与精确模式 100% 一致（分差 0.12%），342 相对精确模式再提速 `2.49×`；四布局串并行输出 100% 一致。
  - CPU 热点已充分扁平化：精确与快速模式中单一函数自耗时均已降至 `<= 6.1%`。
- 全量验证与结构核对：
  - `node node_modules/vue-tsc/bin/vue-tsc.js -b` 退出 0，`node scripts/update-project-structure.mjs --check` 通过（无新增/移动/删除源码文件），隔离生产构建 `vite build --outDir artifacts/perf-optimization-20261225/dist` 成功（3,125 模块，28.12s）。
  - 全量 `vitest run`：**424 / 424 测试文件通过，6,123 / 6,123 用例通过**（1 项可选外部 Excel 审计默认跳过；含 `engine-protection.spec.ts`、`architecture.spec.ts`、`mowerGladiiaFatigue.long.spec.ts`、`backupPlans.long.spec.ts`、`mowerScreenshotParity.spec.ts`、`SmartRosterConfigModal.spec.ts`、`useSmartRosterGeneration.spec.ts`）。

# 2026-12-21 ~ 2026-12-24 仿真与自动排班性能优化（已通过 PR #49 合并至主线 `cb499e1`）

- 目标：在严格保持既有 Mower 调度规则、技能数值公式、排班候选顺序及收益评分语义不变的前提下，系统性消除仿真循环与自动排班构表阶段的高频 CPU 与内存分配瓶颈，并响应“继续优化至 100× 左右”的追加目标，在 100% 精确一致的默认模式之外额外提供显式可选的 `fastScreening` 高速粗排模式。
- 基线与隔离：从远端最新 `main`（`8fb2e6d`，v080）建立本地工作分支 `codex/perf-optimization-20261221`；`main`、`test` 与用户本地数据/安装目录保持未改动（暂未推送远程或同步 `D:\Tools`）。修改前源码归档备份至 `artifacts/perf-optimization-20261221/backup/source-8fb2e6d.zip`，SHA-256 为 `331A479C8A42D9A62EFE41CBE236EC9F19ADB0AA4AFFEB6DFFB861EBF0E410BC`。
- 根因证据（243 默认 24h 预热 + 72h 采样、441 人合成库、seed42、无无人机 V8 CPU 采样，基线串行总计 57,782 ms；阶段 1 构表 6,522 ms，阶段 2 两次完整仿真 51,260 ms，单次 96h 仿真 22,425 ms）：
  1. 仿真帧与生产步长（~27.5s）：`frameAt()` 每步克隆全量 `state.morale`、重建 `Map`/`Set`/`desiredProducts` 且在连续暖机时重复调用 `buildRiicGlobalContext`；`productionTimeline.nextStep` 对连续暖机房间执行 48 轮二分；`advanceOrder` / `collectManufacturing` 每步执行 `structuredClone`（96h 仅 `advanceOrder` 即调用 12,172 次）；`receptionClues.observe` 绕过缓存重建 4,642 次全局上下文；`state.morale`/`occupants`/`bedOccupants` 三层 `Proxy` 触发 V8 慢路径；`updateRates` 每步重复扫描 75 人 + 44 槽达 43,719 次；`s.mowerFacilityProducts` getter 每次读取新建对象（29,170 次/局）。
  2. Mower 调度状态与投影（~21.0s）：`projectMowerArrangements` 对全员调用 `new MowerOperatorState`（含 `Object.defineProperties` 与闭包去优化）；`MowerSchedulingData.group()`/`currentRoom()`/`currentOperator()` 线性扫描；96h 内 1,758 次 `planningSteps` 中 92.4%（1,624 次）为 `NOT_SPECIFIC`/`RUN_ORDER`/`FIAMMETTA` 无换班空唤醒，每次均触发 `alphaFill` 扫描 360 名未注册干员、重复调用 `planMowerAlphaMetadata` / `planMowerCorrection`、`projectPublicState` 与 `captureReplacementSyncCache` 全员扫描、`getMowerSourceRuntime` 30,557 次重算 `pendingMowerGroupTransitions` 以及生成器分配。
  3. 规则与全局上下文引擎：`matchesRiicIdentity`、`operatorFor`、`isActive` O(N²) 扫描、`sameRoomTargetBonus` 反复编译正则、`evaluateDormitoryRecovery` 重复构建 `buildRiicGlobalContext`、`currentMoraleRates` / `evaluateOperators` 在内部无详情调用中持续构造详情数组与字符串。
  4. 阶段 1 构表与选人（6.5s）：`rankStaffingCandidates` / `qualityKey` 反复 `JSON.stringify`、`structuredClone` 与全站心情/控制投影；`isWarmupOperatorInFacility`、`projectRosterConfig`、`remapFree`、`presencePlacementPlanner`、`generateContextualCrewCandidates`、`combinationAllocation` 及 `buildCombinationPool` 存在大量重复克隆与全库扫描。
- 九轮并行实施汇总（每轮均按独占文件路径派发并行子代理，主 agent 统一集成、V8 CPU 采样与精确对拍）：
  - 第一至三轮（提交 `766e8ee`，243 串行 `57,782 → 5,473 ms`，**10.56×**）：规则/身份预解析缓存；Mower 状态快克隆与符号缓存；移除三层 `Proxy`；`ProductionFrame` 携带 `staticEvaluationKey`/`globalContext` 与非暖机闭式步长；构表基线复用与单房增量控制投影。
  - 第四至七轮（提交 `883bcf3`，243 热态构表 `60.9×`、单次仿真 `23.1×`、串行 `25.9×`、4-Worker 并行 `48.4×`）：`evaluateOperators` `{ includeDetails: false }`（保留贸易站含 `孑` 完整贡献）；`morale.ts` 零包装 `computeRatesFast`；`productionTimeline.nextStep` 连续暖机二次求根；移除 `advanceOrder`/`collectManufacturing`/`mowerShiftCycle` 高频 `structuredClone`；`scheduleSimulation.ts` 稳态 `steadyStateSynced`、分拆工作/恢复速率、逐房增量 `frameAt`、`getMowerPhysicalMutationEpoch` 零扫描 `settle()` 与 `syncMoraleAfterAdvance()`；`mowerAlphaCandidates.alphaFill` 无空床传 `recoveringOnly = true`、`mowerCorrectionPlan` 单遍 `posRoomBuckets()`、`rosterMorale` 解除运行时环；`staffingQuality` 99.53% 命中解析心情增量 `computeAnalyticalMoraleDelta`、`combinationEvaluation` 紧凑全局上下文键。
  - 第八轮（WP8-A~WP8-C，纯精确 100% 一致）：
    - WP8-A：修复 `getMowerSourceRuntime` 无条件重算 `pendingMowerGroupTransitions`（30,557 → 4,213，-86.2%）；打通含 `mowerRunOrderIO` 时的空计划快路径（0 → 1,032 命中）与同步规划分阶段快路径（0 → 1,191 同步完成，生成器启动 1,758 → 567）；修复 `AlphaMetadataCache` 0% 命中缺陷（0% → 64.1% 可缓存命中，739 次）；`hasMowerFailedTasks` 守卫使 `resumeMowerFailedTasks` 从 19,805 → 312（-98.4%）。
    - WP8-B：`productionTimeline` 改为按实例缓存 `mowerFacilityProducts`（对象分配 29,170 → 1，-99.997%，同时解锁 `ReplacementSyncCache` 70.3% 命中率）；主循环提升 `stepDerivs = derivativeRates()` 单次计算（`updateRates` 32,777 → 13,686，-58.2%）；新增连续暖机解析增量快路径（含槐琥 `manu_prod_spd_variable2[000]` 闭式复制，`evaluateOperators` 7,472 → 2,043，-72.7%）；移除 300 名待命干员逐帧 `idleStats` 累加与 350 项 `getMoraleMap()` 重建。
    - WP8-C：`scheduleSimulationBridge` 用 `cloneJsonSafeValue` 替代 3 处 `JSON.parse(JSON.stringify(...))`；`candidateSimulation` 结构等价跳过双 `JSON.stringify(mainPlan)`；`combinationAllocation` 扁平 TypedArray + 增量脏房更新 + 事务原地试探；`molecularSynthesis`/`rosterDraft` 指纹去重与池缓存，四布局热态构表降至 **61–79 ms**（243 热态 71–99 ms，**~66×–91×**）。
  - 第九轮（架构级可选加速 + 桥接优化）：
    - `calculationBridge.ts` 缓存 `compileOperatorInventory` 干员记录（`WeakMap`），避免每个候选重复编译 441 人库存。
    - 在 `ScheduleSimulationOptions`（[scheduleSimulation.ts](src/simulator/scheduleSimulation.ts)）与 `SmartRosterOptions`（[smartRoster.ts](src/optimizer/smartRoster.ts)）新增显式可选参数 `fastScreening?: boolean`（**默认 `false`，不改变任何默认精确语义与既有 6,105 项测试**）：开启后保留全部 Mower 换班、心情、宿舍恢复、技能公式与生产规则，仅折叠 0.5s 返房/1s 通知/1µs 外层 UI 动画时钟、关闭纯唤醒跑单并按 `operatorThresholdMask` 过滤非阈值干员心情分段，同时发出显式 `FAST_SCREENING_SIMULATION_MODEL` 诊断并在 `CandidateSimulationCache` 中与精确模式严格隔离缓存键。
- 最终性能与等价性实测（Node v24.15.0，24h 预热 + 72h 采样，seed42，441 人合成库存，无无人机，结果保存于 `artifacts/perf-optimization-20261221/final-4layout/summary.json`）：
  - **默认 100% 精确模式（243，对照基线 `8fb2e6d` 57,782 ms）**：
    - 阶段 1 构表：`6,522 ms → 71–99 ms` 热态（同进程归一化相对基线 **56.5×～65.6×**，相对第 3 轮提速 **9.32×**）
    - 串行 `runSmartRoster`：满频热态 `1,915 ms`（**30.2×**；同进程归一化 **22.4×**，相对第 3 轮提速 **2.13×**）
    - 4-Worker 并行 `runSmartRosterParallel`：满频热态 `~1.19s`（**~48×**；同进程归一化 **31.7×**）
    - **100% 精确一致**：输出 `workspace` JSON 逐字节一致，样本产出（经验 `109000`、赤金 `285`、订单龙门币 `170400`）、事件数（`256`）、推迟记录及全部干员工休 `opDiffs = 0`，`score` 误差 `1.455e-11`。
  - **显式可选 `fastScreening: true` 模式（完整 96h Mower 规则，同进程归一化对照基线）**：
    - 243 串行相对精确模式再提速 **2.24×**（相对第 3 轮 **4.56×**、相对基线 **48.2×** 串行；单次 96h 仿真 **44.6×**，满频约 480 ms，满频 4-Worker 并行约 **~570–650 ms / ~90×–101×**）；243 输出排班与基线 **100% 一致**，评分 `93266.67`（误差仅 `8.9e-6`）。
    - 342 三贸布局相对精确模式再提速 **3.47×**（单次仿真 **3.60×**），综合提速达 **~75×–100×+**；四布局得分偏差均在 `0.000% ~ 0.268%` 之内。
- 全量验证与结构核对：
  - 全量 `vitest run`：**424 / 424 测试文件通过，6,107 / 6,107 用例通过**（1 项可选外部 Excel 审计默认跳过；含新增的 `fastScreening` 仿真、缓存隔离与自动排班回归用例，以及 `architecture.spec.ts` 无环校验、`engine-protection.spec.ts` 授权哈希校验和 `mowerOrdinaryMetadata.spec.ts` 单次调用断言）。
  - `vue-tsc -b` 退出 0，`node scripts/update-project-structure.mjs --check` 通过（无新增/移动/删除源码文件），隔离生产构建 `vite build --outDir artifacts/perf-optimization-20261221/dist` 成功（3,125 模块）。
- 边界与后续方向说明：默认模式严格保留 100% Mower 精确仿真等价性；`fastScreening` 提供完整 96h Mower 规则下的 ~50× 串行 / ~90×–100× 并行高速筛选能力（可在多候选粗排后对 Top-1 再做精确复核）；若未来需要 500×–1000× 单核纯精确仿真，则需将核心心情与调度状态机迁至 Rust/WASM（当前环境未安装 Rust 工具链）。

# 2026-12-06 国服 v080 干员与基建算法（主线、后勤 skill 与本机安装已交付）

- 从与计算器同在 Arknights 目录的 ArknightsUnpacker 重新提取本机游戏五表，核对完整槽位、阶段、后勤术语与当前公开来源。相对线上 v079 已识别莫菲丝、初旬、罗兰，同时核查旧干员、术语和设施参数的变化。
- 采用与远端 main、test 相同的完整源码基线 `bce3a3e5296a89588d96fa23f8d1feebd702c34d`。独立检出和源码归档保存在原工程 `artifacts/gamedata-20261206/`，备份 `source-before.zip` 的 SHA-256 为 `430730cc72d3527d69f1e1eb40a6aa11a9bc8b5ef47904ecfae2995ef19fe4a3`。
- 来源工作包负责固定公开输入、与本机解包逐项核对并运行现有目录生成器。贸易工作包负责莫菲丝的梦境条件、订单效率及对应模拟。辅助设施工作包负责初旬、罗兰及相关旧技能的联络速度、心情和线索效果。资源工作包负责头像、技能图标及检索入口。主 agent 负责计划、skill 查询约定、来源与算法集成、回归、审查及发布。
- 验收覆盖阶段替换、同站与跨站条件、心情和换班边界、完整计算及旧阵容对照。沿用现有数据生成、目录验证、构建和安装同步脚本，保留用户排班、干员库及配置。完成候选验证后按普通 PR 发布主线、同步 test、独立 skill 和本机程序。
- 同级 ArknightsUnpacker 0.1.26（`1f77eaff`，本机工具已有修改）提取五表成功，资源版 `26-11-27-15-08-30-14016618`，GameData 固定 `a4a8be6de10f69f96490c0d3e7282759b8b0941c`。全设施审计覆盖 441 人、785 个 buff 定义、774 个独立槽、951 条阶段及 83 条术语。工具箱五份资源和所有阶段核对通过，十二个 PRTS 干员页面三十条阶段一致。旧 438 人软件档案逐字段一致，「梦境」术语增加对新技能的引用。五个 PC schema 尚未命名的回收根字段由同版本公开表补足。出处与可比范围见 [PC 收据](.codex/skills/arknights-riic-mechanics/references/unpacker-source-manifest.json)。
- 精二莫菲丝进驻贸易站、爱丽丝进驻任意三级/五级宿舍时，莫菲丝的订单获取加成分别为 34%/40%。爱丽丝初始即能提供梦境。初旬两阶段联络加成 30%/45%，在岗时个人额外消耗 1 心情/小时。罗兰同宿舍恢复 0.15/0.20 取同类最高，精二会客缺型倾向显示原义。36h Mower 模拟实际产生初旬主班 25.60h、德·托莱多替班 10.40h，双方疲劳占岗均为零。
- 同一份旧 252 三赤金排班、旧 438 人库存和随机种子 42，对照 v079 与 v080 的 48h 运行，九座生产站、96 次事件及产出、心情、线索、换班等 14 个报告字段完全相同。相关引擎及正常入口回归 32 文件 624 项通过，默认结算数值另验通过。本轮记录还校正了主线在 v079 修改贸易算法后遗漏更新的源码校验值，原数值基线继续通过。
- 真实 Chrome 158 验证干员库、三人头像与七阶段图标、主班和候补录入；断网离线 skill 可检索全七阶段，能从爱丽丝与莫菲丝双向定位梦境，外部请求为零。未测真实游戏运行效果或线索掉率。资源固定 Mower `8cc62708`。既有 Mower 排班/回收源码的变化与旧 PRTS 页面复核结果见 [freshness](.codex/skills/arknights-riic-mechanics/references/freshness.md)。
- 已将同级解包查询写入正式后勤 skill、本机 live-data skill 及原始工程实际加载的 skill 入口。独立 skill [PR #6](https://github.com/Panda-Panta/arknights-riic-mechanics/pull/6) 已合并至 `9cd80365`，test 已同步。可安装 ZIP 26 文件通过逐项校验，SHA-256 `7f669dfd9da8730fe5488845e9082a2f414da592c1c36a81a54efe8daf9d81a6`。来源核验、浏览器、排班数值和程序备份保存在原工程 `artifacts/gamedata-20261206/`。
- 自动排班按实际练度让莫菲丝进入贸易主班和候补候选。精二时在普通贸易位与宿舍均允许调整的范围内比较梦境组合，保留原排班、已有锁定、绑组、候补及换班所需床位。两组小型排班均跑完 24h 预热及 72h 采样，爱丽丝由一级宿舍调整至五级后的日均加权产出为 2600→2800，已有五级宿舍爱丽丝时换入莫菲丝为 2733.33→2800。去掉莫菲丝，排班、候选、诊断及收益与 v079 对照完全一致。本轮独立审查提出的三项问题均已修复并复核。自动配员与架构专项 74 项通过，安全安装同步夹具 15 项通过。
- 计算器 [PR #47](https://github.com/Panda-Panta/R.I.I.C-Calculator/pull/47) 已合并。候选 `1d48631e` 与拉回的主线 `f29d3b4acf296cde6c2c0b679f2c73d57c4b6bb6` 的源码树均为 `04f604f5cfe665340853c101ab2172a2ce877185`，远端 test 已普通快进。类型检查、结构索引校验与生产构建通过。本机全量回归 6,099 项通过，外部 Excel 排班审计按项目默认设置跳过，另有 1 项自动排班长测超过 120 秒。使用最终提交和原限时单独复测，该用例在 67.35 秒内通过。
- 安装前预览确认 5 个旧管理文件可清理。脚本已备份并校验原安装的 1,051 个文件，更新后逐项验证 1,026 个管理文件及 28 个原有非管理文件。安装清单 SHA-256 为 `497dcfc6919ecdb2c7493fac7a6d022776a838849d3b1243818d52a81ea93f10`。安装使用同一源码树的干净构建，BUILD-INFO 记录主线 `f29d3b4a`、软件版本 1.1.3，保留原生外壳。预览、完整备份和同步结果在本次独立检出的 `artifacts/install-sync/v080-preview/` 及 `v080-install/`。
- 实际启动安装目录中的桌面程序，在独立 WebView2 配置中用拼音或英文检索三人，读到 2、2、3 个阶段并解码全部头像和技能图标。公网 [GitHub Pages](https://panda-panta.github.io/R.I.I.C-Calculator/) 已部署，在线主包包含三人，四份新增图片与来源哈希一致。桌面及线上收据分别见原工程 `artifacts/gamedata-20261206/installed-runtime.json` 和 `pages-v080.json`。
- 实际主线的 [Windows 发布流水线](https://github.com/Panda-Panta/R.I.I.C-Calculator/actions/runs/47559790182) 一次通过，最终 424 个测试文件共 6,105 项通过，1 项可选外部审计跳过。流水线校验便携包内资源后发布了 [Windows x64 预发布包](https://github.com/Panda-Panta/R.I.I.C-Calculator/releases/tag/commit-f29d3b4acf296cde6c2c0b679f2c73d57c4b6bb6)。ZIP 为 69,743,611 字节，发布资产摘要与随包 SHA256SUMS.txt 一致，SHA-256 为 `52202be0b2193b7f69be71c5602d9b21b4cada5c873efd865a0c7468bbc5a9ae`。[Pages 部署](https://github.com/Panda-Panta/R.I.I.C-Calculator/actions/runs/47559790240) 通过。本次交付记录仅更新本文，程序及安装追溯到上述主线提交。

# 2026-11-05 v079 六名新干员录入（源码、skill 与本机文件已交付）

- 用户要求录入已核实的六人，范围为塔露拉、冻河、国度、奥尔佳、行铃、镜匠的身份、全部后勤槽位及阶段、检索资源和适用的计算规则。正式 GameData 镜像固定到 `63c7cec73c3858d0ae913f85cc89af3cef4d744f`，版本 v079/79.0.0；本会话已重新提取的本机 v079 五表供独立核对。公开来源、工具箱及 PRTS 证据完成后再应用生成结果。
- 基线为已交付主线 `0ef00073143ade5ee8dafa188f85eae3329f583d`，原工程的实验工作树保留。本任务复用现有隔离工作树与依赖，在自有 `codex/new-operators-v079-20261105` 开发。源码备份为原工程 `artifacts/new-operators-v079-20261105/backup/source-0ef0007.zip`，2103 项通过 CRC，SHA-256 `00458691c36c2f5998f17fa3f5156217e4f5a5ce51ead28adf03cccf734b8e01`。
- 复用 `sync-riic-catalog.mjs`、`riic-catalog-evidence.mjs`、`import-gamedata.mjs` 和 live-data skill 的同版本来源比对能力，暂存输入及生成结果均放本任务 artifacts。主 agent 独占生成数据应用、共享类型、资源、skill、计划、结构索引、集成验证和 Git/安装。source_data 负责固定输入与暂存生成，production_rules 负责贸易、宿舍和会客联动，support_rules 负责回收、加工及训练支持；按实际代码入口确定独占路径后实施。
- 验收覆盖六人在检索、主班、候补、原生 JSON 往返及计算入口可用，逐槽仅选已解锁最高阶段，检查冻河同站工作者人数和未满心情计数、奥尔佳学生自治团条件、回收效率及减耗、加工副产品和训练目标条件。核对旧 432 人数据差异与无新增干员场景，记录数据、数值、模拟和实际运行各自的证据。
- 固定候选审查、必要回归、类型与构建通过后，经普通 PR 更新 main/test 和独立后勤 skill，核对实际合并树，再沿用安全同步脚本预览、备份并更新 Tools。沿用现有干员库、排班、配置及浏览器数据保护。
- 规范生成及数据审计完成：438 人、778 个 buff 定义、944 条解锁阶段、770 条最高阶段槽位、82 条术语；工具箱 2.5.0 `ce5c405e` 的全部阶段及 PRTS 九页 23 条阶段一致。本机 PC v079 与公开镜像的干员、技能、术语、物品、加工配方及设施等级一致；五个尚未由 PC schema 解码的回收根字段采用公开镜像。旧 432 人中 431 人逐字段不变，旅骨仅“副产物→副产品”的原文变化。
- 冻河的贸易/宿舍、奥尔佳的明确六名学生会客联动、行铃/国度回收及国度个人减耗已接入既有领域模块，国度发电复用通用技能；塔露拉及镜匠完整收录和可查，沿用既有不模拟训练进度与通用加工随机副产品的范围。新六人头像和八枚缺失技能图标均采用固定 Mower alpha `a891b811` 的原 WebP，并保留下载哈希。修复 PRTS 隐藏术语提示混入正文的问题，新增技能可从明确术语派生成员联动；原有技能元数据保留。
- 验证已通过：贸易/宿舍/会客新旧专项 159 项，回收及相邻心情/条件专项 52 项，数据/库存/历史导入/检索/来源解析 59 项，正式 JSON/14 QR 往返及默认 mower-alpha 计算入口 3 项。国度初始 9 心情的 48h 回收模拟确认工作 10h、平均效率 124.375%；类型检查、全设施数据审计、隔离 Vite 构建、结构索引检查通过。独立源码审查未发现新增可证实缺陷；这些证据不代表真实游戏或全排班空间验证。
- 发布前来源脚本保留整体 unknown：工具箱与九名干员页面匹配，Node 的 GameData/Mower 连接失败。补充正常 HTTPS 核对确认 GameData/Mower 当前 HEAD 仍为 `63c7cec`/`a891b811`；修订推进的承曦格雷伊、歌蕾蒂娅五条阶段及相关术语重新核对通过，回收页效率、工位与容量说明仍与规则一致。固定输入及限定来源观察在原工程 `artifacts/new-operators-v079-20261105/source-checks/`，不将限定核对称为整体最新上游等价。
- 独立后勤 skill 已经普通 [PR #5](https://github.com/Panda-Panta/arknights-riic-mechanics/pull/5) 合并为 `126eddb377e4af62a0cee59b712f28fd65e41bd4`，实际合并树与已审候选一致；23 个有效载荷、68 个相对引用及独立目录六人离线查询通过，package SHA-256 `45bd5827567f56cedeeabcfa4b22a414b352eacef5fa15202c1bd25a3ca0e831`。由实际主线生成的安装 ZIP 位于原工程 `artifacts/new-operators-v079-20261105/arknights-riic-mechanics-v079.zip`，CRC 和包内载荷哈希通过，SHA-256 `a093523f5a2dbea325654182c98cc6ec600fdfb8f03278f4f3a52d70f0fa0658`；子树归档的换行转换修正记入项目流程，尚未声称各 agent 平台均已安装。
- 交付前补查上一轮 [Release CI](https://github.com/Panda-Panta/R.I.I.C-Calculator/actions/runs/41971659914)：6016 项通过、3 项旧回归失败、1 项跳过。三项均已复现并据独立证据修正测试：工作狂的持续原生许可是既有独立准入证据；可露希尔在 8h 内实际完成 7 单，逐单积分均为 144 基础分钟；旧九副表快照早于菲亚首次登记 16 心情等已合入修正，新增 20261105 版本并保留旧件。疲劳 0.0601057547h 经实际占位/零心情段积分确认，均处于已解除的深海组延后，新六人未参与该场景。没有改业务引擎、容差、事件预算或超时；准入/特殊订单/永久在岗 57 项及原 72h 预热＋168h 采样长测单项通过。最终类型及结构检查通过，随后按普通 PR 交付。
- 主仓库通过自有 [PR #45](https://github.com/Panda-Panta/R.I.I.C-Calculator/pull/45) 普通合并，候选 `d9bfb570d1f51de40fc223fea6ff8adeba29a3a5` 的源码树为 `913de4a4799d045bc07630977244e6bcd46f497a`。实际主线 `872b2b1c6b7474e9fa5bffe1db74bfda0d7b5685` 已拉取并核对同一源码树，远端 test 已普通快进至该提交。最终构建来自干净已提交候选，输入树与实际主线一致；构建及来源收据在隔离工作树 `artifacts/new-operators-v079-final/`。
- 安装预览及正式安全同步通过：`D:/Tools/R.I.I.C-Calculator` 的 1022 个管理文件均经 SHA-256 验证，28 个原有非管理文件保持原样，WebView2 用户目录未写入，原生外壳沿用。完整程序备份 `BackupVerified=true`，报告/备份位于隔离工作树 `artifacts/install-sync/new-operators-v079-20261105/`；管理清单 SHA-256 `c9cf05c22b5059224a7e179a257d61c0a02a646d658672f234637fbe000f1053`。实际安装 BUILD-INFO 为版本 `1.1.3`、源码 `872b2b1c6b7474e9fa5bffe1db74bfda0d7b5685`、`SourceHadTrackedChanges=false`，安装文件一致性不等于桌面界面已重新启动或真实游戏实测。
- 平台结果：候选 Vercel 预览 success；实际主线 [GitHub Pages](https://github.com/Panda-Panta/R.I.I.C-Calculator/actions/runs/41977869669) success。[Release CI](https://github.com/Panda-Panta/R.I.I.C-Calculator/actions/runs/41977869688) 在本次交付核对时仍 in_progress，自动全回归及便携包发布尚未声明完成；本机已使用上述独立验证构建同步。最后交付记录只更新文档，不再次构建程序。

# 2026-11-05 Mower 新版排班格式适配（源码与本机文件已交付）

- 基线为当前计算器主线 `fc3b54f28e36f917260f1bad6524238abcf09ccf`，共享 `origin/test` 是其祖先。原工作树处于其他排班实验分支并有既有未跟踪文件，本次在隔离的 `codex/mower-plan-format-20261105` 候选中开发和验证。源码备份位于 `artifacts/mower-plan-format-20261105/backup/source-fc3b54f.zip`，2099 个归档项通过 CRC 检查，SHA-256 `318d928ba95cf6040c55b43bd45f3f0d2b0505ccb3d7081533f2c21c16c396f9`。
- 依据 Mower v4.1.6-alpha.14 `fc5579ad6e2f0a460ad6038246a537bd9ea8a277` 和 alpha `a891b8110ec57d26b67287c492aad85ab7e964fc` 的正式计划模型与导出路径，适配副表绑组任务、绑组心情阈值及相关格式约束。旧 JSON 和 14/16 QR 图片继续可用。产出公式、干员库和本机配置不在本轮修改范围。
- 独立工作包由 `upstream_contract` 固定来源并验证原生格式，`group_task_editor` 负责绑组任务定义、排班检查和副表编辑，`group_threshold` 负责高级设置、绑组阈值映射和相应调度判定。主 agent 负责文件协议、绑组任务调度集成、条件兼容、计划、结构与 Git 交付。
- 复用 Mower JSON/图片协议测试、主副表测试、现有调度与构建命令。新增有实质差异的回归，覆盖旧表往返、新表字段及错误、绑组任务生效/退出和多绑组、阈值继承、正式导入导出入口。原生 PlanModel 或固定上游夹具提供外部格式交叉证据。使用独立构建输出和安全同步脚本，按普通 PR 流程核验候选、实际合并树和安装。
- 已实现副表绑组任务的三种下班模式、一次上班、候补及床位依赖、退出取消和高级设置继承。独立审查发现并修正强制下班妨碍本组正常替班、跑单延期合并转移任务责任两处边界，并以相应回归及独立探针确认。校验和编辑使用同一纯领域解析器。
- 原生交叉验证使用固定官方 PlanModel/Conf/QR 代码，Mower JSON/JPEG 经过计算器读取和再次导出后，均被原生重新读取，三种任务、跨表绑组和阈值保留。定向最后一轮 81 项通过，先前编辑/校验 95 项、阈值/调用流 104 项和类型检查通过。首次广泛回归覆盖 245 个文件、3592 项，3589 项通过；3 项失败来自旧耗速断言和新夹具高优角色标注，修正后已在 81 项最终专项和 50 项提交后复验中通过。168h 旧表、确定性重放与三组各 72h 预热加 168h 采样的产出场景通过。
- 广泛回归发现 `mowerAlphaSelection` 的耗速断言在原 fc3b54f 基线也失败。核对 alpha.14 `base_schedule.py` 13031–13072 与固定最新代码后，确认原生保留实读耗速。旧 ab0 JSON 夹具原件保留，当前边界断言改为输入耗速，单独复验 9 项通过。业务源码沿用当前取消行为。
- 演算覆盖 alpha.14 的绑组任务与当前计算器绑定模型。最新 alpha #1788 的多绑列唯一休息组归属属于额外运行机制，文件字段已保留，现有锚点约束继续生效。训练保护条件按既有无训练假设求 false。旧全局阈值保留在本地，原生导出最低 35%；文件无人机阈值按原生最低 20 架迁移。
- 领域 skill 的 22 个有效载荷、64 个相对引用及隔离目录离线查询通过，package SHA-256 为 `0778ce35bd94bb46a1f2a82cedca7ada1f0baa2c4b5c26e0d392f189254efed0`。本轮来源检查中工具箱和 PRTS 已推进，Node 的 GameData/Mower 查询为 unknown；Mower 格式另外通过固定源码与原生探针核实，GameData 数据继续固定 v078。备份、原生样本、来源及候选输出位于原工程 `artifacts/mower-plan-format-20261105/`。
- 源码交付经自有 [PR #43](https://github.com/Panda-Panta/R.I.I.C-Calculator/pull/43) 合并。GitHub 候选 `2719a29e3c1d0ff0e505c977624ea9f8d850f93a` 与本地已验候选 `c2c1c0deece8c81956471b6423decebfee244173` 的源码树均为 `8220083b780ce13d639869836772b48eaa3a4b8f`。实际合并主线 `1ca854400529ab0734e7bbb50a1d3511fbfeaeb7` 已拉取并逐树核对；远端 test 已普通快进到该提交。
- 在实际合并树完成类型检查和生产构建，最终前端位于隔离工作树 `artifacts/mower-plan-format-final/dist`。1008 个管理文件通过同步预览后，既有安全脚本完整备份安装并验证已安装 SHA-256，保留 28 个原有非管理文件。安装保持版本标识 1.1.3，BUILD-INFO 标记真实制品来源 `1ca8544`、tracked clean。备份、计划、结果与管理文件哈希位于隔离工作树 `artifacts/install-sync/mower-plan-format-20261105/`，验证范围为文件、原生格式与本地演算。
- 独立 skill 经 [PR #4](https://github.com/Panda-Panta/arknights-riic-mechanics/pull/4) 合并为 `7765b6c71d0242fce1fcf15ba8f298b3242767d9`，实际合并归档的 23 个文件逐字节匹配项目副本，归档 SHA-256 为 `ecd3187e3b3cbbc46c62f7b4a44bee9e1c9ecefb194450a49d79120a0d6e5fed`。离线格式检查与实际 agent 导入分别记录。
- 交付观察时 [Pages](https://github.com/Panda-Panta/R.I.I.C-Calculator/actions/runs/41971659978) 已成功，[Release](https://github.com/Panda-Panta/R.I.I.C-Calculator/actions/runs/41971659914) 仍执行云端回归。本段补记交付事实，程序制品来源保持 `1ca8544`。

# 2026-11-01 结构复查后续优化（实现与核验完成）

- 目标与现状：基于最新 main 936da2c 复查；PR40 已建立清晰分层、窄搜索接口和运行时无环，不重复拆分业务模块。本次修复根启动器仍锁定旧分支/端口的问题，统一自动排班 Worker 的双向类型契约，补清长期脚本入口与输出边界。
- 影响与非目标：一键启动保持 Node/pnpm 检查、首次安装和 --check，支持普通 main/test/codex、detached 及源码归档；端口与 Vite/README 的 4173 一致。Worker 仅共享纯类型，请求/响应字段、进度、取消、已验快照、错误回退及业务算法保持原契约；不改技能、数值、预算、存储或用户数据，不迁移历史诊断/实验文件。
- 基线与隔离：原 D:/Project/Arknights/R.I.I.C-Calculator - Codex 的 codex/roster-methods-20261028、tracked clean 与所有未跟踪文件保留。本任务复用原生工作区工具从 936da2c 建立 riic-structure-followup-20261101，专项分支 codex/structure-followup-20261101；共享 test 及其他任务工作树保持原状，不夹带实验算法。
- 备份：原工程 artifacts/structure-followup-20261101/backup/source-936da2c.zip，2097 个归档项、CRC 通过，SHA256 a0e2fd37394a55aa5119640d4528c83146c238b6844f73f1afcb870bf086071d；原目录完整 Git 状态另存 backup/original-status.txt。
- 并行分工：structure_audit 独占 src/optimizer/smartRosterProtocol.ts、smartRosterWorker.ts 及其直接测试、src/workbench/composables/useSmartRosterGeneration.ts 及其直接测试；tooling_audit 独占一键启动.bat、启动器回归测试与 DEVELOPMENT_WORKFLOW.md 的脚本入口说明。root 独占本计划、src/README.md、README.md、结构索引生成与整合/Git/验证；不得递归派工、覆盖其他路径或自行同步。
- 资源与复用：agent-dev-workflow、codebase-design、using-git-worktrees；现有 Worker/composable 测试、架构契约、Vite 4173 配置、结构生成器与安全同步脚本。结构生成器的重复清单扫描暂无性能证据，保持实现；历史 CPU/邻域诊断目录不视为本轮可清理产物。
- 验收：先复现旧启动器在正常 main/test 分支的拒绝，隔离 stub 检查启动参数/依赖与失败传播、--check 无服务/浏览器启动；Worker 双端类型检查及既有取消/快照/错误/完整结果回归；统一结构/架构、类型及独立前端构建。相关旧业务采用定向检查，不重复昂贵 H/F 长模拟，不将源码检查当真实游戏或原生运行证明。
- 交付：固定最终候选、独立审查与必要检查后按项目普通 PR 流程交付自有 main；实际合并树核对后才评估安全同步 Tools。纯类型及工程入口修改若不改变程序载荷，则核对后记录无需重复安装；未完成状态如实保留。
- 实际结果：根启动器移除过时分支/Git前置、统一4173并回传开发服务退出码；新增13项隔离启动回归。Worker请求及四种响应集中到纯类型协议，双方以MessageEvent/satisfies约束，保留旧请求类型导出；两个生产文件的TypeScript编译输出与936da2c逐字一致。新增工具导航说明当前通用入口及历史诊断固定输出，不移动或删除历史文件。
- 验证：同一最终启动测试对旧脚本12红/1绿，对新脚本13/13通过；真实工作树的一键启动 --check退出0。既有Worker/组合任务测试74项、架构5项通过；app/node类型、生产构建（17.84秒）、结构及diff检查和22文件离线skill完整性检查通过。构建目录1007个文件逐哈希与安装版一致；安装目录另有18原有额外文件，仅列出并保留，不据此删除。
- 证据与边界：隔离树 artifacts/structure-followup-20261101/worker、integration 与 artifacts/launcher-tests/ 保存原始结果；原目录 artifacts/structure-followup-20261101/ 保存备份及最终报告。未启动真实浏览器/服务/原生程序，不重跑全仓长回归、96h H/F或游戏；skill检查只证明离线包完整性，不声称来源刷新。独立审查、普通PR及只读安装预览按最终报告记录，程序载荷相同则无需重复覆盖安装。

# 2026-11-01 结构复查问题处理（源码及本机文件已交付）

- 用户授权：在本轮只读复查后要求“自行处理”，沿用此前验证后交付main与安全同步Tools的授权，不增加例行审批。目标是修复诊断入口、源码导航及主班优化接口，整理已确认的配置重复和调度公共依赖；不更改技能、数值公式、候选生成顺序、评分/资格、预算语义、存储协议或Worker对外报告。
- 基线与隔离：本worktree原main bfb2119干净，已快进实际主线14ea98edf37a207a77d9de3eccbc1b584737ac72，并复用自有codex/structure-optimization-20261101。共享test为已交付工休批次，不改其他工作树或其未提交内容。
- 备份：本worktree artifacts/structure-maintenance-20261101/backup/source-14ea98e.zip，CRC通过，SHA256 c7742b64be251b5f98582f1d130236f54d92357aae661a2d57e196bed0711981；原计划单独备份。既有用户干员库、排班、配置、WebView2及原工程历史文件保留；正式安装前由既有脚本完整备份目标。
- 工作包A（optimization_interface 独占）：mainRosterOptimization.ts/.spec.ts、smartRoster.ts及直接集成测试；将搜索器与完整SmartRosterResult解耦，输入/返回/已验快照仅含本轮所需数据，smartRoster装配总报告；保留完整F门槛、锁定、缓存、预算、停止/失败采用最近已验结果以及全部既有phases/诊断，对外Worker/composable协议不变。
- 工作包B（workbench_config 独占）：settings.ts及测试、SmartRosterConfigModal.vue/.spec、useSmartRosterGeneration.ts/.spec；集中副表4/主班8次预算规则，复用库存解析；开始/确认仍分别重读库存，不改变收益计算的独立enabled/错误策略、旧存储键、默认关闭选项或归一化边界。
- 工作包C（scheduler_dependencies 独占）：调度内部共享常量/策略/事件依赖及对应测试；优先消除rosterRuntime/fiammettaPolicy的数值常量短环，并按真实依赖检查其余SCC能否以既有公共职责抽取解除。不得用任意getter/注册表/新全局状态掩盖依赖，不改任务执行、事件时间、心情容差或原Mower条件；需较大机制重写的部分先回报明确接口/影响，由root协调。
- root独占：package.json/pnpm-lock、诊断脚本、src/README、结构生成器/索引、architecture.spec、计划/集成/Git/构建/安装；诊断tsx补为明确开发依赖并提供无仿真的帮助入口。node_modules原为跨工作树junction，先保留链接元数据再在本worktree独立安装，避免改写其他会话依赖。
- 资源：复用agent-dev-workflow、codebase-design、项目基建skill及DEVELOPMENT_WORKFLOW；既有优化/Worker取消快照、配置/库存/组件、菲亚/普通/Mower时钟/恢复、架构测试和update-project-structure.mjs、sync-tools.ps1。npm注册表核tsx 4.23.15要求Node>=18，本机Node24.15符合；按packageManager固定pnpm11.19生成/验证锁，不无关升级现有包。
- 验收：先以现有定向行为固定旧契约，再验证窄接口不会携带历史phases、快照隔离与取消/失败回退，预算各入口一致/库存确认重读、调度数学/事件与联动不变；实际诊断帮助命令可解析。主agent统一受影响回归、类型、独立生产构建、结构索引和运行时依赖图，并由非作者独立审查。无业务模型变更时不重复整批96h H/F或声称新全域/游戏证明。
- 实际产出：A搜索器已用独立窄baseline/result/summary，不再导入SmartRosterResult；入口保留完整阶段、进度隔离和已验回退。B预算模式与确认请求统一，库存两入口仍分别重读。C新增rosterMorale、mowerDormMood、mowerDormPolicy，匹配进入既有SharedGroups；130声明及原扫描语句保持，旧两runtime SCC/七条环路径全部解除。新架构检查先在旧源码实际失败，再验证当前无环且保留type-only区分。
- 工程入口与导航：明确添加tsx4.23.15开发依赖，锁按pnpm11.19生成，无无关包升级；依赖改为本工作区独立安装，原junction元数据保留。诊断新增--help无仿真入口，直接tsx与宿主pnpm均成功；受限环境的npm/pnpm包装器30秒超时及一次日志捕获类型错误保留，未冒称业务失败或启动新H/F。src/README已按当前默认主班筛选、可选大域、持续优化和Duty入口重写，结构索引更新为896项。
- 验证与审查：最终25文件534项通过；只改新增测试两处summary可空访问后，对应60项复验通过，不重复累计。app/node类型检查退出0，独立Vite构建28.90秒/1007文件成功（既有大chunk提示），结构、diff及22文件/63引用离线skill校验通过。三工作包分别由非作者只读审查，无阻塞；A算法主体逐字保全、C130声明保全、B新增14契约先在旧实现通过，原任务/时间/预算/存储与公共Worker协议保持。日志与1842源输入及构建逐文件哈希在本次artifacts的integration/，独立审查与模块冻结记录分别在optimization/workbench/scheduler。
- 证据边界：本轮覆盖受影响headless调度/生成/Worker/组件及结构契约，未重跑整批96h H/F、全仓长回归或真实游戏/设备验证，未以结构调整声称数值精度或性能提升。游戏数据与skill内容未修改，沿用现有固定来源，不发布或重新生成技能包。
- 交付：固定候选和构建输入，普通PR晋升main并核对实际树，再按既有脚本ValidateOnly/备份/安全同步D:/Tools/R.I.I.C-Calculator，核管理及保留文件/真实WebView2哈希。分别记录源码、文档、自动云端工作流和安装运行边界；不手工发布新版本。

- 主线交付结果：候选6b40a320bd5256d6c10207a55c363952c4cbc70c经自有普通PR #40合并为f3a91cdb9e6fa8b37c6b689a8d6f16eec93d950f；Vercel预览成功，未绕过保护。非强制快进拉取实际main后，源码树6c340462与候选完全一致，1842个冻结源输入匹配，复用同一1007文件构建。候选备份CRC通过，SHA256 8bcad2053322fb1700dedc71b812450f19a9250b6770842f89b76df7ae8dc02b；共享test及其他工作树未改。
- 安装交付结果：既有脚本先ValidateOnly后安全同步D:/Tools/R.I.I.C-Calculator；1008载荷、1010管理清单核验，1037旧文件完整备份并回读校验，28原有文件保留，仅清理5旧管理资源。清单SHA256 c8de30718bda9c819e7fda16de05b90b916c0b167b8ff482a605228dfbc4f763；SourceCommit=f3a91cd、SourceHadTrackedChanges=false、NativeWrapperUpdated=false。备份/结果在本worktree artifacts/structure-maintenance-20261101/install/。
- 数据及云端：真实WebView2的403文件、88468294字节逐哈希保持，原EXE SHA256仍为27b79caee519fa7d455fb14f722ac1cf9b76d9e21d60a6385e00102b3cf29e94；未结束或启动原生程序。Pages运行41296985691成功，自动Release运行41296985643仍in_progress，未视为发行成功。后续只补交付记录，不重建或重复覆盖同一程序；汇总及全部失败/修正证据见本次REPORT.md与verification-summary.json。


# 2026-11-01 已验证工休模型晋升主线（整合检查完成，普通PR交付）

- 用户明确要求验证完成后推送main。已验候选为ee377adb69d259c0c8aa1d75a601548cabab5db1，test与专项codex分支一致；五布局十组96h的10H/10F、工休八指标、定向回归、类型、构建及独立审查证据复用上一节，不重复昂贵长测。
- 晋升核对期间main从42e11c8推进至5d248f757dca174a8c3ef682053d6b75f364b337，已合入PR37的共享标识与甘特图结构重构。先在本专项codex分支整合新main，保留双方源码/文档和原作者历史；通过受影响检查后快进test，并经普通PR合入main。平台保护不绕过，不强推，不修改其他分支或工作树。
- root独占计划、整合、最终检查和Git；main_promotion_impact只读核对结构改动的模型语义/证据复用范围；main_promotion_review独立审查最终整合与交付说明。两者不执行H/F，不改共享源码；不把当前共享标识重构后的检查冒充新十组仿真。
- 备份、原候选六文件绑定和当前main记录见artifacts/duty-model-main-promotion-20261101/PREPARATION.json。整合前源码备份source-ee377ad.zip已核SHA256；用户图、排班、干员库、配置、浏览器数据不在提交范围。
- 验收：检查实际冲突/导入及共享标识语义，执行必要定向回归、类型、独立生产构建、结构与diff检查，独立审查最终树；仅文档或同语义导入变化复用既有长测并明确边界。最终候选/PR/main回读与本地对齐证据另存本轮artifacts；不手动更新Tools或创建Release，main既有自动工作流按实际结果单列。
- 整合结果：源码无手工冲突，UPDATE_PLAN保留双方完整任务段，PROJECT_STRUCTURE用主线生成器重建。独立按Git blob核对，除两份文档外，主线新增的18路径与5d248f7一致，原候选的69路径与ee377ad一致；模型公式、Mower调度与原有自动排班择优没有因整合改变。
- 本次检查：18个相关文件437项全通过，覆盖共享标识/身份/房间、helper/编译/校验、全局替换、甘特图及展示、架构和工休接口；全局vue-tsc退出0，新Vite生产构建45.00秒、3116模块成功（既有大chunk提示），结构、CLI语法与diff检查通过。没有新增H/F、重跑全仓或游戏/安装验收。
- 证据范围：旧10H/10F仍绑定原冻结候选，整合后标识/adapter/validate依赖字节已改变，不能将旧闭包哈希称为新树全部一致。纯抽取与导入语义保全由本次独立审查和定点检查补充；旧官方CLI正负回放同样保持原候选范围。模型仍有153期末延期与离散资源误差，不以工休达线宣称所有排班合格或全域最优。提交/PR/主线实际结果以本轮artifacts交付记录为准。
- 最终文档整合：晋升前main又推进至bfb211969c55f24d26d3c71cfa65a7ce5542b6de，仅追加/修正UPDATE_PLAN交付记录（含PR38）。在已验5631916上普通合并并保留最新主线记录，除本计划外2031份冻结文件原始SHA256不变，复用437项、类型和构建，不重复业务验证；最终文档差异由独立审查补核。


# 2026-10-31 工休模型跨布局稳健性（验证完成，交付test候选）

- 用户再次要求完善工休模型，跨布局测试直到误差可接受。基线为已推送test的5b32fed09059d391416782597213562f3848b5fb，当前codex/duty-model-accuracy-20261030及工作树均已核对；沿用本次专项分支，保留原13份用户表、全部原始H/F证据与个人数据。本轮仍交付test，不更新main、Tools或Release。
- 目标：对153、243、252三金、252四金、342五类场景检验最终版本的独立种子泛化；补查工休验收是否漏掉疲劳占岗、完整时长或角色差异；优化有真实依据的模型实现，服务自动排班的正确筛选。默认完整F择优不变，不凭已有五例浮点级匹配宣称全域/实机精确，也不为近似模型拟合倍率。
- 固定门槛继续为24h预热＋72h采样，活跃工作者有效工时MAE≤0.1h、逐人工作/休息/待命最大误差各≤0.5h；疲劳占岗、联合床位/岗位、Native资格及资源分项分别报告。验收代码补查如发现可构造漏验则修复并保持原门槛，不放宽标准迎合结果。新增种子和场景在执行前冻结清单，诊断与最终留出区分。
- 复用资源：src/optimizer/mainRosterDuty*、scripts/benchmark-duty-model.mjs、上轮matrix/native-repair-3最终5组输入和已保存Native，以及user-mower/jobs/m01-job.json。实际日历唯一路径由runner持有；本轮artifacts/duty-model-robustness-20261031下按agent分目录保存，不重写上轮数据或原表。暂不重复13份含副表长耗时生产检查；它们不在当前H支持范围。
- 第一批并行：prediction-profile只读分析模型耗时及缺失机制，独占profile/，不启动日历；acceptance-hardening检查/实现mainRosterDutyAcceptance.ts及对应.spec.ts，独占acceptance/，不得改阈值；layout-validation独占matrix/及唯一本轮新H/F执行权，先准备五布局×两新种子的输入与现有工具适用性清单，root冻结后执行；root负责Trace/共享API、计划、源码备份、集成、文档/结构及Git。重要变更完成后再派独立审查。
- 调用与来源：本批计划至多10H＋10完整F；先在当前Native依赖冻结后取得F，H候选冻结后配对。默认24＋72/.25、原库存/权重/无人机none/主表配置保持，只作显式种子派生；任何进一步实际调用必须先登记必要性，不以短窗或重放冒充完整新验证。不为比较H速度并行争用CPU，保存H日历、转换、积分成本。
- 备份：artifacts/duty-model-robustness-20261031/backup/source-5b32fed.zip及manifest.json；先核验SHA256后派工。验收包含有意义反例的定点回归、跨布局原始时长误差与联合时序、类型/独立构建/结构/diff、源码及最终证据独立审查；候选变化仅重验实际受影响范围。新增开发如影响Native则失效的F不得复用。
- 备份SHA256已核：4307490f8aa962c13e21b62831eb33d4b26dfc7ca8f75ca582e52848ee48fe70。实际分工复用duty_event_diagnosis（profile）、duty_acceptance_checks（Acceptance）及duty_layout_runner（唯一本轮H/F），均已同时启动；root统一集成，沿用个人模式。
- 新结果前固定的补强契约：原有效工作MAE0.1h和逐人W0.5h保持；新增疲劳占岗E、物理占岗W+E、主位有效工时和替班有效工时各max0.5h，旧四字段调用自动补默认值；休息/待命max仍0.5h但覆盖全部operator，避免遗漏纯宿管。此为显式预测验收，不在默认自动排名，不改变Native资格。先用真实Comparator的守恒夹具核验反例，非法伪造行不据此声称正式业务误接纳。
- 已核新输入：matrix/INPUT_MANIFEST.json SHA256 f7667ff32c8bc3386223f3029b8d171275131aab2054efc6b77640996e8ed349，五类×seed7/314159均仅改options.production.seed，root逐份独立核旧/新哈希、恢复seed后JSON全等、窗口/库存/none/noBP保持。两新seed未用于前轮实际矩阵；7作为诊断，314159作为冻结候选留出。153继续明确沿用原主表派生provenance，不把它写成原有无人机及副表原配置。
- 耗时研究已结束：profile/prediction-profile.md/json仅消费旧保存数据，0新H/F/日历；22,344阶段精确心情/效率完整变化输入重复0，故不加占员cache或改率层/Native。旧H日历占总成本91.6%–94.4%，即便全省转换等开销理论上也仅省5.6%–8.4%；这些旧观察和一次纯重放采样不作新提速证据。本轮优先保证精度，不增加没有收益依据的缓存复杂度。
- 纯夹具与集成：4个真实Comparator可达的守恒反例证实旧验收覆盖不足，修复后验收60＋Calibration14一次组合74通过。全局类型初检发现4处Object.hasOwn与当前lib不兼容，改为hasOwnProperty.call后只重跑受影响60项通过，原14项结果按纯兼容改动保留；最终类型复查exit0，独立源码审查无未关闭P1/P2。一次Vite构建26.61s成功（3113模块、既有大chunk提示），结构索引检查通过，未改变Native/H日历。
- CLI复用接线由root独占scripts/benchmark-duty-model.mjs：沿现有保存报告重放入口输出accuracy.json、summary准确度状态和REPORT列，明确“重放完成≠精度或Native资格通过”，仍0新H/F、旧证据保护及来源校验不变。新增实际接线验收仅重放历史正/负两例，由acceptance agent只读准备输入，root执行；不新增完整日历。此脚本不在Native/H束依赖闭包，未改变前述构建的应用输入。
- 最终新矩阵：10H/10F全96h完成，0失败/0重试；真实H入口均buildMainRosterDutyTrajectory，不接收F报告，原API轨迹为主结果，额外同H纯转换只单列0日历成本及一致性。冻结8指标10/10达线，工作MAE最大7.388e-14h，逐人W/E/physical/main/sub/全体R/I最大均≤2.558e-13h；旧5对纯重评5/5另列。整个日历/H与Native依赖未改变，未为了数字贴合修改调度或拟合倍率。
- 资格/资源边界：Native8/10，153两新seed均普通疲劳0但骑士组期末pending1；其他四布局两seed结果相同，不虚称10个独立随机路径。153/314159虚拟赤金H9.794148/F13/72h，误差−24.6604%；订单LMD最大相对差+2.66881%（153/7，+2989.064/72h），加权分最大绝对差567.966/日、最大相对差−0.545771%。不将工休精确提升为离散产出精确或Native候选全合格。
- 官方CLI实测：cli/VERIFICATION.json记录同一有效243参考对历史sampled正例accepted、expected-orders负例rejected，operation completed=true但allDutyAccuracyAccepted=false，两例Native质量相同且eligible。新增日历/H/F/guard尝试全0，源与输入保护通过；直接F完整闭包182与CLI按Native目录过滤152是不同scope，均如实记录。脚本Node语法检查、独立增量审查通过，未重复前述已完成的应用构建。
- 收尾：README/模型说明更新本轮实际结果与范围，现有结构无新增路径；独立最终证据审查、最终diff/结构及六文件候选绑定后普通快进推送test。提交、源码树、远端回读及本地Git对齐另记本轮delivery/DELIVERY.json，原始用户图/库/排班、产物均不提交；main、Tools及Release不变。

# 2026-10-31 工休模型跨布局精度（验证完成，交付test候选）

- 用户要求继续完善工休模型，并在各布局测试至误差可接受。起点为自有 codex/duty-model-accuracy-20261030、HEAD=318e790，工作树干净；保留用户库、排班、旧原始证据，默认完整 Native/F 择优不变。本轮只交付 test 开发候选，不更新 main、Tools 或 Release。
- 验收线在查看新结果前固定：完整24h预热+72h采样，活跃工作者有效工作时长MAE <=0.1h，逐人工作/休息/待命最大绝对误差 <=0.5h；同时报告疲劳、工作占比、联合在岗时序和资源分项，不因总分抵消判工休合格。对243、252三金、252四金、342四个已有布局分别测试，seed42用于诊断，独立seed17/2026用于最终留出。未过门槛继续查机制；不能放宽门槛、拟合倍率或改Native规则迎合结果。
- 方法与边界：先按事件找342首次分歧，区分均值订单自身随机误差与缺失观察/队列/心情时钟。比较保持当前均值时钟、补足缺失调度观察、或独立采样订单时钟等最小方案；任何新模式须显式选择并准确记录成本/随机假设，不把完整F或观测回放伪装为廉价理论预测。
- 分工：root负责计划、共享API、集成、文档/结构、最终验收及Git；原生subagent分别负责（1）只读时序根因，（2）跨布局输入/可复用runner与唯一本轮实际H/F执行，（3）误差门槛与回归用例，实施边界根因确认后固定；独立agent审查最终差异。当前原生并行工具未暴露team-mode的agent_type参数，遵从用户要求的实际subagent并行，使用工具支持的原生派工、继承当前模型并明确角色，不更改个人配置。
- 资源：src/optimizer/mainRosterDuty*、src/simulator/scheduleSimulation/productionTimeline、现有四布局baseline-job、duty-model-accuracy-20261030原始H/F及冻结来源；先核对复用条件再运行，保护旧证据。测试脚本可复用benchmark-duty-model；多布局实际日历由单一runner登记调用并绑定源码/输入哈希，调优与留出分开，不并行争用同一CPU结果作速度结论。
- 验证与交付：有根因回归的定点测试、相关类型/独立构建、默认F兼容、结构/diff和独立审查。先四布局seed42诊断，再最终候选四布局独立seed验证；原生生产源码若变则重新取得对应F，不沿用失效标签。逐轮保存失败及结果，最终如实说明仅模拟证据与未覆盖范围。
- 备份：artifacts/duty-model-layout-validation-20261031/backup/source-318e790.zip，SHA256 9c7e27ab595410ebe7b64bbeef051a53ca4cfe63489f18d1419afbbdb83173ea；该备份是已提交源码，不含用户数据。
- 已证实342差异：Native的230张完成订单全部为概率1、144基础分钟，所有房间存储阻塞0；因此不能将本例归咎于订单随机长度或实际堵仓。样本内前4个事件一致，首个显著差异为赤刃明霄陈下班时刻相差约305秒；Native在临近时刻执行制造通知收取，旧H缺少该观察。选择新增显式sampled-observations轻量设施观察host，复用共享订单/制造计时、实际容量和Mower通知/线索IO，保留原seed，不建立收益/资源账本；对其他布局保留随机订单，不能把单种子轨迹等同总体期望。
- 用户追加真实排班集：只读导入C:/Users/Panda-Panta/Downloads/新Mower中的13份JPG，保留原图及哈希，复用二维码/压缩JSON解码，按原主副表、切产物和无人机配置检查完整生产模型。user_mower_import_audit独占user-mower产物和导入分析，不运行日历；runner持有新增实际日历执行权。未给实际库时明确432最高阶段合成库假设；文件名收益不作精确真值，不为了进入H而清空副表/切产物。工休门槛的逐人最大值沿现有calibration定义，统计实际有工作/疲劳占岗者；宿管等其余角色另保留原始时间。
- 真实输入准备完成：13/13二维码与语义往返通过、未知干员0、编译error0；1份153、10份252、2份342，81副表、7份切产物设置保留。缺失实际建筑等级/无人机目标/阶段的地方在jobs-manifest明确推断与测试假设；不按文件名收益自证精度。实际完整F还需逐份检查完成、生产分项、事件/账本守恒、策略切换与工休资格，导入成功不等于数值适配已通过。
- 新模式单元与首轮证据：共享设施观察host16项禁止完整ProductionTimeline/H/F的隔离测试通过，9个相关文件254项、加入host后10文件270项通过；Vue类型通过、独立Vite构建26.90秒（并发运行中，仅作本次成本）。旧模型四布局同输入4H+4F中仅252三金过工休线；243、四金和342均失败。新342一次H完窗，逐人工休对保存旧F最大差约1e-13h，但累计约40微秒原生单调时钟缺口令旧积分校验拒绝；原始失败保留，不重跑H。
- 校准和积分修复：审查发现新采样模式的公共Comparator可漏验H seed，4项反例先红后绿，H及投影的采样标记/唯一seed须与原job一致；未夸大为实际矩阵已混种子。积分按已有MOWER_IO_CLOCK_MODEL仅容忍每个1微秒时钟缺口并记录实际未覆盖时长，不填补工作/收益，工时守恒对实际覆盖区间检查；真实缺段仍拒绝。2项新反例与原校准/积分共108项通过。两处均纯后处理修复，runner保留新H并单独完成新F、核实际日历依赖字节不变后0调用重放，不因后处理错误补跑日历。
- 后处理最终边界：实际保存缺口最大1.1497微秒；审查进一步定位共享模拟器在MORALE_EPSILON=36微秒内对齐心情端点，故最终界限取该既有常量加2个时钟量化单位（38微秒），而非把初步1/2微秒猜测当成全域证明。仅带已有时钟诊断时适用，记录真实未覆盖时长、无填补/重标；20微秒合法省略与60微秒缺段、空覆盖、预算截断分别回归。最后校准/积分111项、集成10文件280项、最终全局Vue类型及Vite16.63秒构建通过。审查P2及两项边界P3已关闭。
- 新模型seed42四布局4H+4F全部过固定线，工作/休息/待命最大误差约1e-13h量级，联合占位在实际观察区间完全一致；四份新默认F raw与修改前逐字节相同。旧首H后处理失败与两次纯重放失败均保留，日历没有重跑；最终后处理来源通过209依赖逐字节核对，差异只在Calibration/Integration两个纯模块。
- 泛化验收补强：四基准的理想起单多数时长固定，seed17/2026即使通过也不能冒称已覆盖一般随机路径。保持源码和门槛冻结后，另从用户m13（原本0副表、切产物关闭、2座二级贸易站）派生独立留出：只将无人机目标改none、种子设17或2026，其余原主表、回收站、等级与配置保留；原m13赤金无人机完整测试不变。再执行2H+2F，核实际订单随机分布和路径差异，不依据结果调参。用户13F与留出批次由同一runner协调、独立账本、最多2个实际日历并发，耗时不作性能对照。
- 真实排班触发质检分类修复：m02/m03被算普通疲劳的46.13/44.63h全来自原表明确workaholic的Lancet-2；m08的186.96h全来自明确workaholic的煌/岳羽由加莉/电弧/Lancet-2。原始岗位计时证明全部实际工作在其允许的主位，整组离岗后的14–15h待命却令旧“全窗在岗”豁免失败。domain agent独占新增permanentDutyEvidence纯helper及incomeComparison接线/测试；root拥有mainRosterDutyEvaluation接线/测试；仅修正有完整实测物理工作覆盖证据的分类，不抹掉未标记阿罗玛0.77179h、缺少岗位证据、借用替班、未知技能、维护/专精假设或期末延期。不改Native日历/产出账本；旧raw保留、后处理0H/F重算并单列新来源。
- 分类修复已集成：共享helper11项、两个调用点的缺失/部分覆盖/额外替班/重复主位/普通疲劳与原其他门槛回归通过；18个相关文件合计448项、全局类型通过，Vite23.03秒。独立审查无未关闭P1/P2，旧m02/m03/m08纯重算普通疲劳归零但strict/eligible仍false，其他原因保留。backupPlans重新编译并替换live config，计时读取当时岗位permanent标记；上述三例任何副表均未移除这些原工作狂许可。
- 工休验证最终冻结结果：新模型14对完整96hH/F全部达到固定线（四布局×42/17/2026共12对，另m13真实主表无无人机派生2对），平均误差最坏7.39e-14h、maxW/R/I约2.13e-13/1.15e-13/2.56e-13h，所有实际观察区间联合岗位/床位一致。m13两例确实出现144/210分钟随机订单、不同完成序列与活跃人数，不能将原始13份含无人机/副表配置称为同一个理论支持域。分类修复仅后处理，不重跑该14对。
- 用户原表运行缺陷待修：m12“主表_日均收益106650_28天.jpg”在原始完整请求预热18.9940813879h遇SIMULATION_SAME_TIME_ACTION，observed0，未伪报完成或计算分数；失败raw/输入/账本/审计保留于user-native13-lane2/runs/m12。按diagnosing-bugs流程定位真实同刻队列、观察时钟与副表失效原因，先只读现场；root负责模拟器修复，domain agent独占m12诊断目录；唯一runner准备至多1次观察插桩F（保持原请求、可能仍在同点失败），获准后执行，不盲重试、不改排班、不缩窗。
- 原13F并行转交：m09较慢但持续推进，空闲槽用于m10-m13独立输出lane；旧m10目录以TRANSFER_GUARD保留，旧runner在F_START/实际入口前拒绝已有目录，保证不会重复派发。两份账本及TRANSFER_M10_M13.json记录13个唯一case归属；原输入与原源码未变，不将转交保护造成的预调用停止当作额外物理F。
- m12根因与最小修复：获准1次旧源码只读插桩F，原请求仍在18.9940813879h同点失败，raw与原失败逐字节相同；24帧快照证明某下班任务保留原5分钟前时刻，在阶段结束释放真实预约后，被next-action查询过晚重新加入队列，并删除已选外层时钟，暴露过期任务为0动作。没有条件/IO运行态，也非未知床位随意补员。4项真实小运行时fixture先红（1失败/3控制通过）；修复仅在完成阶段、选择既有外层时钟前调用已有resumeMowerPreviewRecovery，与失败任务恢复一起准入，保留对象、原时刻、计划、现有1微秒单调时钟，不加固定等待、不清队列/条件、不改原排班。
- 修复前Native单文件备份：backup/mowerSourceRuntime-before-m12-fix.ts，SHA2561537bc6faaa6105b357fccf34a38aeb7203eb0484f02d4f7f84938ac316daf3f。root拥有1行Native修复，domain agent独占新mowerPreviewWakeAdmission.spec.ts；相关恢复回归、原m12完整请求和其他布局兼容按新源码继续验收，旧14对与原13原始证据不覆盖。
- m12后续失败继续诊断：1行修复后的原请求已跨过19h，但在47.2463374153h、已观察23.2463h再次SIMULATION_SAME_TIME_ACTION，另有具类型的MowerBackupRecoveryBlocked被泛化异常处理。保留fixed-native/m12-verification原始部分报告，未视为完整收益；最终5个新Native配对（4旧基准及1个明确移除副表/无人机的153派生主表）尚未启动。只读第二观察器原先遍历状态过重，超过9分钟后仅对核实命令行的自有PID38848停止，独立记录1个已开始未返回的诊断F；不抹计数。重设只在47.24..47.2464h窗口取快照、5项0F过滤/无getter/环形边界测试通过后，另行获准1次替代诊断F，明确不同于原已中止调用，不改模型或原输入。
- m09保存环节失败：原请求实际进度到96h、耗时约2513.61秒后，artifact runner一次JSON.stringify巨大响应触发V8字符串容量限制，完整数值未落盘，因此只保留到达全时钟证据，不能称收益/账本通过。root新增artifact-only流式JSON记录器，固定缓冲、字符串分块且保留Unicode代理对、每次等待一个文件写、增量SHA、同目录原子且不覆盖发布；Windows沙箱拒绝硬链接后改用已测试的隐藏PowerShell .NET两参数File.Move，6项0F测试通过。待Native最终稳定后才补一份明确关闭额外recordSegments的m09恢复请求，原排班/种子/完整窗口/无人机/副表不变，记录采集选项差异，避免重跑旧源码及再丢大报告。
- 第二现场观察的有界化：缩窄时间窗口仍未消除深层通用复制成本，替代诊断F按120秒截止仅停止核实命令行的自有PID28568，账本保留第二次已开始未返回的调用。当前累计两次中止诊断F，不视为未调用或通过；新观察器只读明确的任务标志、原时刻、预约姓名/床位、有限床位与相关干员primitive字段，逐记录设硬预算、轻量零动作ring和受保护首错帧。先完成循环图/不相关Proxy/1000次零动作等0F测试，由root审查后才授权一次新的诊断。runner已采纳流式保存器并通过0F真实旧报告往返与SHA核对，当前未启动新日历。
- 有界观察器6项0F测试通过，总360ms；每帧最多5000读取、4900投影节点、7168字节，总帧不超过32，1000次零动作后仍保留首次异常、预约姓名、原任务标志/时刻。root读主体和测试后授权恰好1次新增只读诊断F，保持1行Native修复和原m12完整输入，硬120秒截止、无自动重试；与前两次中止调用分别计数，等待保存现场才实施第二处修复。
- 诊断纠错（覆盖上文耗时归因）：root核读实际bundle发现，第二轮三次观察尝试都在backupPlans注入处缺语句分隔符，生成`mowerDormTaskReservations(next,pending)(globalThis)...`，引入TypeError并改变异常路径。因此前述“只读”和“复制过重”归因撤回，三次均为无有效现场的损坏插桩尝试，不作原m12因果证据；最后一次实际151秒才停止，未达120秒截止。原件/错误/中止/调用账保留，总18H/36F启动、18H/32F保存元数据、3次损坏插桩中止和1次m09保存失败，当前0活动日历。后续不再重复观察F，直接用无源码改写/全局hook的完整桥接入口验证。
- 预约契约修复：固定上游alpha ae9fc322及真实prepareMowerShiftBackup红用例共同确认，实际missing成员的姓名预约不能丢失，也不要求虚构未来床位计时。root在原错误载荷保留同一失败投影的有效预约姓名/槽位，复用原missing判据；仅新增missing与姓名预约真正相交的等待分支，签名读取排除自身后的有效预约，兼容空plan的expected/urgent保护。其余旧床位准入和等待不变，原任务/期限保留，重新执行前完整预演。独占新spec修复前2红/2负控制通过，修复后4通过；一次fixture误将expected与urgent扩组保护当成相同集合，已据共享helper更正为真正不改变保护的Current操作，保留错误记录。相邻恢复/副表回归、类型及独立审查随最终投影载荷继续核验。
- 最终来源验收安排：m12先跑原输入完整无插桩F并过算术核对，再跑四基准和153明确派生共5个最终H/F配对；用户原13表按最终Native补必要重核，m09仅关闭额外segments采集、不改物理配置和完整窗口。旧14对与11份完整用户报表保留阶段来源，不冒称覆盖后来修改的Native。
- 用户强调最终用途：工休和产出模型服务于更高产出、更快且可持续的自动排班。模型误差线是校验条件，实际自动入口的同条件完整F收益、质量、调用数与生成耗时是应用验收；当前高精度H未证明比F便宜，不给每候选默认增加一次昂贵H。新增只读并行审计现有候选排序、资格判断与同输入缓存的接缝，确认低成本且有证据的改进后才实施；13份真实排班保留为校验集，不把副表机制修复扩大成独立副表优化工程。
- 第二修复原F结果：无源码注入的直接bridge仅1次完整原m12请求仍在47.2463374153h/observed23.2463374132h停止，报表树与第一修复47h失败完全相同，保存成功（Native20.834秒，流式落盘2.361秒）。预约姓名缺口有独立真实红用例，不能因此称它是本例根因。正在准备一次移除有错backupPlans注入、仅8个独立语句hook的最小观察，先在完整变换源码边界做0F语义校验、root核读，再单独授权日历；前3次损坏插桩及所有旧证据不变。
- 自动生成接线缺口与实施边界：只读审计确认默认主班仅按completed/finite触发回退与择优，可让已完成但普通疲劳/延期未过线的高分挡住第二个安全候选。root独占smartRoster.ts，将同次F现有isQualifiedCandidateSimulation用于主班初筛的合格优先排序、必要第二候选、进度最佳值；不改变simulateCandidate.completed的通用含义，不增加H或突破最多2F。若预算内均未合格，保留完整结果供审阅并明确原始质量原因，不能把假设未确认一概叫疲劳。agent独占smartRosterPrimarySelection.spec.ts回归（先红后绿），保留实际输出/显示同源、并行身份与原数据。当前smartRoster源码备份位于backup/before-auto-quality-selection，SHA2565f6658782973dfc90f1d76f17d05ca86e14b64f347ed9f1bc760312680370c7d；必要验证为接线回归、受影响生成/预算测试、类型与同输入实际自动入口有限对照，收益/速度需单列实测。
- 有效m12现场已取得：最小8hook诊断21.279秒返回，保存JSON全树及compact字节哈希与无插桩repair2精确相同。10帧没有任何park拒绝标签，实际已park，撤回此前“未park”的假设；真实问题是签名变化后直接重新排入过期任务，47h同刻再次blocked后排班查询暴露旧时刻为0。上游在签名变化后先重验，仍阻塞则更新等待而不入执行队列。domain agent独占新mowerPreviewRecoveryAdmission模块及spec、现wait helper和runtime接线，使用当前隔离投影/任务克隆做真实backup预演，保留原任务/期限/物理状态，typed阻塞继续等待、其他异常不得吞为ready；先小真实红用例再绿，无新增完整日历。root独占上述自动选择接线，最终统一类型/联动/原表F；修改前runtime/wait快照已保存backup/before-preview-readmission。
- 第三修复已闭环原m12：直接无插桩原输入一次F完整96h、observed71.9999999917h，Native42.750秒、保存5.688秒，算术0问题；普通疲劳0、期末延期0，8次延期均已恢复，同刻阻塞与原task-exception消失。日均加权分107233.3333457只代表测试假设/窗口，文件名收益不作oracle。eligible仍false的原因只剩maintenance/mastery/product-switch三项模拟假设。原表/种子/配置未改，本报告作为最终13份中的一项保留，不重复它。
- 当前代码检查：自动选择5项新用例先红后绿，primary26/26；25文件583项相关覆盖经5个旧成功mock补齐可信同分质量摘要后全部通过（只重跑受影响parallel25项），另新Native6项及相邻51项通过。TypeScript一度把不合格predicate分支窄化为never，局部将质量原因读取移到判断前后全局类型复查通过；未放松资格或改变通用completed语义。自动选择与Native恢复均独立审查无未关闭P1/P2。旧深度路径及query未知异常边界继续明确保留。
- 最终运行批次：sole runner按repair3同一Native闭包继续11个其余原表（m01–08/10/11/13）各一次完整F，最多2并发、原settings/segments保留，不自动重试；这些快表结束后再开始m09唯一capture派生，避免重复昂贵运行。5个最终H/F对仅准备中。另并行只准备一个243实际自动入口完整周期CLI（公开生成/真实候选评估、最多2F、0H），使用已保存原始user-base及同库存/权重；实际执行需root派发且与候选接线单元测试分开报告，未预报增产或提速。
- 当前完整证据进度：12个原表同repair3源均完整96h且算术通过，剩m09唯一恢复已开始（仅额外segments=false采集差异）；5个最终模型H/F对也全部过原门槛，观测联合岗位/床位差0。四基准seed42的最终默认F与初始318e790的原始F全树/全字节相同，动态m12修复单列。5对H/F实耗约194.06/194.98秒且有m09并发，不能据此宣称提速。自动入口243 CLI仍只准备未执行。
- 工作狂质量语义再校正：逐人复核发现m10/11的Lancet-2全局工作狂许可始终保留，原物理槽也未变；副表短暂把名义主位改为埃癸斯，导致primary覆盖counter分别缺22秒/11秒（实际疲劳交集16秒/11秒），旧全覆盖证明门却将整35/36小时疲劳算普通。固定Mower源码证明工作狂是全局人名政策，副表配置按并集加显式removed_operators移除，名义主位变更不撤销许可。新增独立的全配置恒定许可证明，保留原实测primary覆盖证明作为另一条路径，不添加秒级容差、不改原时间/产出/Native调度。domain agent独占permanentDutyEvidence及incomeComparison源码/测试，root负责mainRosterDutyEvaluation接线/测试；先真实语义红用例后纯后处理重算，临时授权可能移除或来源不明仍不推断全窗许可。修改前6文件已备份于backup/before-global-workaholic-policy，m09和所有已保存日历均保留，不为该纯分类修复重跑F。
- 最后纯QA检查：全配置恒定人名许可独立证据与两个调用点先红后绿，8相关文件195项及全局类型通过；6文件独立审查无P1/P2，生产构建global-policy-dist为24.19秒（原大chunk提示保留）。Source transition实证：direct Native的182依赖全字节不变，model的211依赖仅3个纯QA模块变更；5对模型与12原表0F重放只改变质量归因，所有原始工时/疲劳、资源、分数和延期记录精确不变。m10/11 ordinary归零，阿罗玛0.771792593h与伊内丝1.233359193h仍保留；原假设/延期等门槛不移除。5对均过固定工休误差线，但153主表派生仍有骑士组期末延期1，Native资格仅4/5，不能把拟合准确当候选合格。
- 真实自动入口闭环：243原始空表、432合成库、seed42/none、24+72h、关闭深搜/副表/续搜，经公开API执行恰2个外层真实候选请求，0H。最终f1为93266.66667568分/日、qualified=true、ordinary0/延期0；f2为92266.66667752分/日、普通疲劳0.116272148h，未采用。最终workspace/options完整输入key、分数和显示report精确对应f1，CLI验收通过；计时84.486秒含artifact IO且有m09并发，无旧策略同源对照，不宣称增产或提速。外层请求计数与内部无插桩边界单列于auto-roster-use/automatic-243-v3/run/verification.json。此时仅m09最后原表仍在运行。
- 13原表最终闭环：m09唯一恢复完整96h、observed71.9999999945h、Native2632.304秒＋stream8.619秒，完整34.87MB报告保存，算术通过；原始JPG与原job不覆盖，只有segments采集开关变更。最终13/13完整运行且账本算术通过、全部81原副表保留；3份有真实未获许可疲劳（m05阿罗玛0.77179h、m13伊内丝1.23336h、m09焰尾/薇薇安娜/野鬃/灰毫合计72.91990h），7份有期末延期，5份仅剩假设限制，Native严格资格0/13，不能按完整或高分自动放行。m09四人的主副表均无工作狂许可，counter均0，独立复核确认不是BP-only许可未知。
- 模型与交付边界：5组工休均过线，但153虚拟赤金72h预测9.7878对12，差−2.2122个（−18.435%），LMD+1.776%、加权分−0.104%；旧14对的资源误差极值不能套给新增153。保留近似/零分母与153延期资格拒绝，H未证明加速，默认仍完整F。最终matrix为23H/56F启动、23H/52F持久返回，3次损坏观察中止与1次旧m09保存丢失分别保留；另2个公开自动入口外层请求单列，单元场景与纯重放不混入。所有实际日历已结束，未增加设备/浏览器/游戏验证。
- 交付记录入口：本轮验证、资源误差及13原表索引为本机artifacts/duty-model-layout-validation-20261031/matrix/FINAL_VALIDATION_AUDIT.json与FINAL_VALIDATION_REPORT.md；回归/构建/审查及备份分别在同目录各子目录。Git交付目标为自有codex/duty-model-accuracy-20261030与test，最终源码树、提交、远端回读及本工作树核对记录写入delivery/DELIVERY.json；main、Tools与Release维持原交付范围。原始源码归档、各阶段失败及用户数据保留，不将本轮测试源码宣称为v1.1.3已安装行为。

# 2026-10-30 工休理论模型精度（已验证并同步test）

- 用户要求继续完善理论模型精度。沿用当前自有 codex/roster-main-combination-search-20261030（HEAD/test=7c95586），工作树开始时干净；不改 main、Tools 或 Release，保留用户库存、排班、安装配置及旧实验工作区的未提交 H 源码。
- 目标：分开量化工休时长、有效工作占比、整组联合在岗和生产积分误差，修复有同输入证据支持的偏差，让预测更接近完整 Native；不把贸易产出历史 28%–31% 误差当作工休比误差，不用拟合常数或全局倍率掩盖机制差异。
- 资源：当前 mainRosterDutyEvaluation、scheduleSimulation/productionTimeline、原生工休报告；旧 auto-backup-generation-20261028/workspace 的 Duty Types/Rates/Trace/Integration 和 main-roster-hybrid-validation-20261029 的配对报告。先查适用性后有选择复用，不整包导入旧混合搜索，不改原生选择和资格门槛。
- 方案取舍：固定单人工休闭式公式不能覆盖待命/共享资源；经验回归容易在库存、阶段和组合变化时失效；优先沿用联合事件轨迹与共享生产规则，分别诊断调度时钟及跨阶段订单记忆，保留未知和未建立的拟真一致性。最终实施边界在根因检查后补记。
- 分工：duty_quality_evaluation 只读定位旧 H 偏差；backup_native_preparation 只读核对输入/raw 绑定与校准/留出矩阵，后续拥有本轮唯一实际 H/F runner；root 负责接口、集成、计划/索引/说明和 Git；实现按独占模块再次派工，独立 agent 审查最后差异。各 agent 不自行推送、安装或递归派工。
- 验证：优先复用原始 Native 报告进行 0F 对照和手算边界；必要 H 按固定完整窗口单列成本，新 F 总上限 4，仅在现有报告不够且源码适用性已确认后由唯一 runner 执行。不重启十五方法大矩阵、全仓长测或发布验证。工时误差与连续/离散产出误差分开；校准与留出结果分别报告，不宣称全域精确、收敛或真实游戏已验证。
- 兼容与验收：阶段/库存、全局在岗/零心情、跨房组合、有序替补、床位/宿管、菲亚充能顺序、暖机与采样边界分别覆盖；旧默认自动排班及完整 F 择优保持。定点测试、相关类型/独立构建、结构和审查对应最终候选；通过后只按已有授权普通推送 test/自有工作分支。
- 备份：artifacts/duty-model-accuracy-20261030/backup/source-7c95586.zip；SHA256 6003f089e901a244f5965aff218c3b365bc8d0adda0642a4e20525e49b05268a，已提交源码快照，不含用户数据。
- 已证实根因及实现：旧率层不读取原生理想跑单策略，漏掉可露希尔起单模式、但书等收单转换；保存逐单奖励可核对该缺失，不用比值补偿。选择性迁入 Types/Rates/Trace/Integration，Trace 完整传原策略；Rates 复用实际阶段与共享订单分布/captureOrder，保留物理驻员与理想引用分离、零心情、站级和多转换优先级。新增纯配对 Calibration 与拒绝任何新日历调用的可复用 CLI，修正曾直接读取稀疏 sample.completed 导致漏虚拟金的校准口径，改用共享 simulationOutputAmounts/scoreSimulationProduction；原错误 replay-1 保留，修正结果在 replay-2。
- 0F/0新H重放：两份完整保存 H 的联合阶段/工休完全未改；342贸易误差 -27.7621%→-0.587741%，综合分 -12.194558%→-0.181450%；四金贸易 -30.8560%→+0.796314%，综合分 -8.027990%→-0.202381%。Native 165 份依赖与旧冻结来源一致，原输入/账本未改。两例均历史开发回归，盲留出数 0；不能把抵消后的低总分误差当成工休精确。工作/休息最大时差仍分别约 3.97646/8.38628h 与 1.99667/4.13759h。
- 工休时序实验：唯一 runner 在本轮 artifact-only bundle 做两处精确受控变换：production-off 接同源 ClueIO、启用原生独立心情时钟；原策略/输入及完整24+72h不变，真实新 H 总上限2、F仍0，不改生产源码或原账本。先用两份已有 Native 分别比较 W/E/R/I 误差，再决定是否实现可选日历模式；失败保留，不补重试或假称Native等价。
- 前述2H已完整返回，但两份原始报告与旧H逐字段相同，工作/休息/待命误差均未改善；不接入这组无效变换。正式路径另明确 H 缺 mowerRunOrderIO 时会跳过起始订单读取和后续订单任务唤醒。追加一个独立期望订单时钟模块（无限材料、及时收取、无无人机），只预测读取用倒计时并跨换班保留基础进度，复用共享起单分布与实际技能，不产出完整F标签；先 artifact-only 接线试验，最多新增2H（本轮累计上限4H、0F），先342一份，失败即停止，改善才比较四金。Native生产源码仍不改。
- 追加分工：main_crew_search独占 mainRosterDutyOrderClock.ts；duty_quality_evaluation独占对应.spec.ts，接口由root固定；runner继续独占artifact接线与新H，root审查是否具备正式集成价值。单补ClueIO/独立clock无效与期望订单clock试验分别留账，不能混称一种成功机制。
- 四H冻结结果：订单时钟H3使342工作时长MAE从1.234465降至0.771441h，maxW/R/I分别3.371945/5.720559/6.794865h；H4使四金MAE从0.861075降至0.000016h，maxW约0.000057h，原Native同一pending1仍保留。新增订单读取326/217次均有观察时刻与绝对due，H3/H4引擎字节相同。四金贸易误差略退至+0.849592%，综合分近似含误差抵消，不据此宣称全分项/全域/游戏精准。FOUR_H_FINAL_AUDIT已冻结，旧证据与当时165 Native依赖一致。
- 正式可选接线：已冻结4H后，Trace/Types写入权交root。模拟器增加仅production-off且alpha允许的第4个order-clock factory参数，模型以calendarModel='expected-orders'显式选择，原F及legacy H不传factory；不把函数写入JSON/options/cache，原生收益/资格和默认自动排班不变。预期时钟只负责调度观察，不宣称贸易连续积分已保留全部订单快照。因共享模拟器增加接口，最终必要验收新增最多1H（累计5）核正式预测入口，以及2次完整F核默认原路径与原两份报告一致；总账分阶段保留，无长窗/重试/十五方案矩阵或Tools发布。
- 最终候选：程序提交a1378c80524bd7d391b5214ce0eb9c1f46f59472，18文件；9文件220项定点及架构检查通过、全局vue-tsc退出0、独立Vite构建13.14秒（原有大chunk提示）、结构876项与diff校验通过。独立领域与工程两轮审查无未关闭P1/P2；CLI旧基线来源P2已修复，3项实际负例均0F拒绝、正例重放通过。必要同输入验证之外，未重启全仓/实际Worker或游戏测试。
- 正式入口与默认兼容：H5经buildMainRosterDutyTrajectory的显式模式真实执行，剔除新增模式诊断后与H3全部原始字段相同；两份最终默认F分别35.04/30.06秒、均不传factory，原始report与各自历史Native逐字段/有序数组完全相同，包括四金原有pending1与不合格状态。累计本轮恰好5H/2F、无短F/重试，原4H及更旧账本保留。Native来源在正式seam修改后有1文件差异，不能再写“历史165文件仍逐字相同”；最终验证按新来源和同输出复核单独记录。
- 远端传输例外：Git共享元数据需要沙箱外写入，已仅对本次明确路径授权暂存/提交；本地代理127.0.0.1:10081不可达，单命令绕过代理后沙箱DNS及沙箱外直连GitHub:443也失败。GitHub连接器可读写自有仓库，已核test/旧工作分支仍7c95586、main仍42e11c8。改用Git Data接口上传最终已验同树内容，核tree SHA后以expected_sha且force=false快进test；为保留原本地提交而无需改写，使用codex/duty-model-accuracy-20261030作为传输后的对齐分支。原分支保留本地候选，最终远端SHA与源码提交映射在本轮SUMMARY记录；不修改全局代理、不强推、不更新main/Tools/Release。

- 远端交付已完成：Git Data上传18个精确Git blob并核源码树514e297e17a695af15c4e749922495183dcf8d63，与本地04870fe树完全一致；普通快进test和codex/duty-model-accuracy-20261030到a7302e6c6b25b1adf2c7be632274d512450c7a09，GitHub回读确认，main仍42e11c8。API提交元数据与本地不同，已导入核验同SHA提交并在新分支对齐，原codex/roster-main-combination-search-20261030的04870fe与程序a1378c8完整保留。本条是随后追加的纯交付记录，最终文档SHA与同树对齐结果在本轮SUMMARY；无需重建相同程序，Tools/Release未变。最终审计7af4086a确认5H/2F全部结束，实际新Native依赖闭包160份全匹配，旧165保守范围的seam差异明确保留。

# 2026-10-30 恢复机会成本与菲亚优先级（已验证并推送test）

- 用户要求持续寻优。上一批主班模型已提交并推送 test=d426df86645789e3f07444b07ec2163df3cbd874，342完整F增益400分/日；main仍42e11c8，Tools/Release未变。本轮沿用同一codex/roster-main-combination-search-20261030，不为迭代另建分支，从342的94800新胜者及四金101133原最佳继续。
- 真实依据：四金桃金娘换冰酿虽恢复快照较高，实际少6000订单；存在同18.69恢复但不损主班G的“黑→波登可”被名额截断。342完整深海名单18次交换集中于歌蕾蒂娅17/深巡1，原感知组不再优先获援，需比较两个完整组的名单优先顺序；原生成器使用无序集合key去重、只一种两组拼接，不完整表示原生有序候选语义。
- 目标：让有限恢复提案同时保留“不损主班G的最高恢复”和“最高恢复探索”，不按静态G永久剪掉高恢复候选；新增两完整组的有序拼接方向并按实际当前名单选择互补的优先序，仍由完整F决定。主替、阈值、conf、床位、实际库存/阶段、用户原表与锁、完整组闭包和原生执行机制保持。
- 并行归属：priority-helper agent独占新增mainRosterRecoveryPriorities.ts/spec.ts（纯排名，不依赖Native/UI）；recovery agent独占mainRosterRecoveryCandidates.ts/spec.ts（接共享排序、原生有序目标去重/两组方向与有限输出）；root独占公共契约、必要调度接线/测试、计划/索引/说明/Git；Native agent只写本轮native目录并拥有唯一新F执行权，独立agent审查最后差异。旧8F/6F/副表4F及冻结账本一律保留。
- helper契约：rankRecoverySupportProposals<T>(rows:readonly {candidate:T; supportScore:number|null; primaryScore:number|null}[], baselinePrimaryScore:number|null)返回完整稳定排列；优先无主班G损失的最高已知恢复，再保留最大恢复不同提案，余项继续保留，未知不填0、不作为完整F上界。caller只取原最多2宿管名额。
- 有序候选与预算：保留max1原首个合法完整组快速路径；目标去重按规范ID的顺序而非集合，组身份去重仍可用无序key。两组同时比较主要组先/次要组先，当前已采用主要完整组时优先尝试次要组在前；不硬编码深海或感知人名。单次最多5份单组/瓶颈候选、2份两组顺序、2份宿管和1份联合，按固定输出上限8分配，默认max4中留一次有序混合探索机会；源集合与截断要明确，不作最优证明。
- 验收：先红后绿验证同恢复的全局机会成本、未知/稳定/不突变、相同集合不同顺序保留、用户保护、max1/4/8预算和实际胜者再提案；相关接线、类型/独立构建/结构与独立审查。实际新F另开独立总账上限4（不改上一批已结束8F），优先342混合顺序、无损G宿管和真实复合，再四金无损G宿管；参数仍432合成库/seed42/24+72h/none/固定权重，Native字节相同可明示复用历史及刚验证的94800/101133基线，不补跑基线或旧坏方案。
- 备份：artifacts/recovery-priority-search-20261030/backup/source-d426df8.zip，SHA256 298b93aa1e581ae430a265a14c1a3d53f58363b8bea0bdb8e17043763d7b6f60。本轮候选/报告/构建按各agent独占子目录保存，当前仍未证明完整F全域最优，继续以合格最高样本为起点。
- 实现：纯helper 19项先红后绿；恢复集成agent因服务容量中断，替代agent完成46项恢复测试与helper共65项通过后再次容量中断，root接手已绿实现并补“混合优先序＋无损G宿管”的真实联合候选（无mixed时保留单组fallback）。复合反例先红，最后5相关文件143项通过、全局类型exit0、结构/diff检查通过；Vite13.98秒成功（原有大chunk提示），独立只读审查无未关闭P1/P2。
- 真实生成：从342的94800和四金101133原best、原始空锁userBase调用生产生成器，max4均输出fia/dorm/joint/mixed，max8各7份，静态门禁全过；所选四份G均不损且与旧6+4+8完整jobs不重复。342混合次组实际为承曦格雷伊/清流/温蒂/森蚺，随后原深海6人，由当前组件评分生成，并非将旧感知组三人硬编码拼接。
- 最终4F：342混合单项95200.00001299（较94800再+400、较最初94400累计+800，约0.84746%），strict/eligible=true、普通疲劳0、pending0；23次实际菲亚为承曦格雷伊6/清流6/温蒂5/森蚺5/歌蕾蒂娅1。342单宿管94933.33334730有期末延期1，不采用；真实mixed＋宿管94933.33334551合格但低于mixed单项，保留95200；四金单宿管100800.00001035有期末延期1且低于原best，保留101133。不同修改的收益、工休和延期不能相加推断。
- 来源与收尾：本轮独立GLOBAL恰好4启动/4返回/4桥/4引擎、0H/短窗/重试，冻结bundle d2a3db41b3af8133c639caa55fdb244b4d4bfe8fd8ea641a021b2b917bc2f63f；未改Native生产/调度或期末时长算法，基线按Native依赖字节一致条件明示复用。最高计划Mower格式导出、旧账本保护、完整审计与显式四配置组合域证书由唯一runner纯0F收尾；未将预算搜索或静态指标称为全排班最优。
- 收尾完成：FINAL_AUDIT全部通过，旧8+4+6账本不变。D342-CERTIFICATE.json逐字段核实仅名单/固定宿舍槽两处因子可变，其余workspace/options/assumptions相同；156份Native/资格依赖相同，四份完整窗口均可核验，coverageComplete=true、finiteDomainSampleOptimumProven=true、selected=95200.00001299，F2为已知不合格且原始分保留。globalOptimumProven=false、全局上界null，证书SHA256 b3250c6bc3db4d67c288f7103c79a1f32b3b9a64811da4debaaeb7a19596cdd6。
- 交付产物：最高342计划已由现有导出器生成真正Mower JSON并完成导入/回编译/库存与实体核对，路径 artifacts/recovery-priority-search-20261030/native/best-final-plans/342-pure-money/mower.json，SHA256 94624f92f845b1455c44687c4ea601551737cf9ef3a399413dd99d0f49203be7；四金保留101133.33原最高（JSON SHA 0f3efd500732fa97f04d924c881ed20d553ae052dde3c122bc9343b327cb090d）。它们是固定合成库存下的可复查格式产物，不是实际游戏执行证明。README与算法说明已同步最新95200及范围。
- Git交付：程序提交3dc6f4f068d61c2fd16651a0e44b04024c0c3816已普通原子推送自有codex/roster-main-combination-search-20261030与test，远端查询一致，原有分支历史完整保留；main仍42e11c8cd668c7c63e8afe5f9562fa4248ea309c，Tools/Release本轮未更新。本次记录仅补已发生的交付事实，不改变已验程序或重复构建；最终文档提交与程序来源分别记在本机SUMMARY.json。

# 2026-10-30 主班组合与恢复迭代搜索（实现与8次专项F完成）

- 用户要求副表完成后继续寻找提高主班分数的方法、最优队伍搭配并持续优化。副表本批已完成并普通推送 test=d111341d92b3899b08f7881846a638810fa91ddb，自有 codex/roster-backup-policy-20261030 同步一致，main仍42e11c8，Tools与Release未改。新任务从该test提交建立 codex/roster-main-combination-search-20261030，保留全部旧15方法和Native证据。
- 目标：在固定输入下提高合格完整F的日均产出，持续从真实胜者继续组合队伍与恢复配置；默认快速入口保持，新增搜索仍显式开启，副表在本轮主班比较中关闭。最高已知样本分、有限生成域覆盖与严格全域最优分别记录，不把静态上界或预算内停滞称为全域最优。
- 待核假设：现主班优化只从最初seed提案一轮，无法用真实胜者再次生成组合；free主要换主位但保留原替班，容易错配工休；恢复模块前几个菲亚名单可能占满4份输出，使宿管/联合恢复没机会。先由各模块复现与定向分析，再做最小正确修改。
- 资源与边界：复用 mainRosterOptimization、mainRosterFreeCandidates、mainRosterRecoveryCandidates、jointBackupCrewSeeds、whole-room alternatives、实际技能全基地G、原生实体/恢复/库存准入、精确cache和共享工休/有意义增益门槛。实际比较继续使用现有四布局/432人最高有效阶段合成基准、seed42/24+72h/none/固定权重，用户实际库与锁保留。旧H尚未校准，不作为收益替代。
- 并行归属：crew agent独占新增mainRosterCrewCandidates.ts/spec.ts，主替整队一起提案并保护原表事实；recovery agent独占mainRosterRecoveryCandidates.ts/spec.ts，修复恢复家族公平分配与已有组合契约；coverage agent只读分析可证明最优域、现有精确工具与停止条件；Native agent只在本轮artifacts准备/执行明确输入。root独占mainRosterOptimization迭代调度/测试、smartRoster共享接线、计划/结构/说明/Git；所有agent不自行Git、安装或递归派工。
- 接口：新整队模块generateMainRosterCrewCandidates(workspace,inventory,{lockedPositions,lockedOperators,maxCandidates,userBase,allowFreeCombinations})返回既有{candidates:[{id,workspace}],diagnostics}族形状；不运行F。初步预算为最多2个未锁简单三工位制造房、各最多8名实际可用干员、合计至多512次共享静态评分、最多4份输出，复杂绑定或未知量化明确跳过；具体有限域证据由agent核实，不以这些预算声称全局覆盖。只有显式自由组合开启才扩此域。
- root迭代：共享总F/软时间预算和输入seen集合，接纳合格且超过数值容差的胜者（或修复无资格基线）后，从新完整结果重新提案；新排班必须独立完整F，不复用父分数。记录轮次/生成数/实际比较/缓存及停止原因，不无限循环，不改变游戏恢复策略来迎合评分。
- 验证与交付：先复现一轮错失组合、主替错配及恢复家族截断；模块定点、真实入口接线、类型、独立构建/结构、独立审查。实际新完整F上限8，由唯一runner累计账本，优先三金/四金有潜力候选，必要基线含在预算；旧基线只有Native路径与输入一致才复用且明示历史。无H/短窗替代，不恢复全仓/15方法大矩阵。通过的改动普通推送test，main/Tools/Release本轮不变；所有失败与当前最高保留。
- 备份：artifacts/main-combination-search-20261030/backup/source-d111341.zip，SHA256 0484db472ebfd1e689207ac9a6be7d9cf6cd7e0ad75dfa69eb6c96a52398ed06。所有本轮工具、报告与试验输出归各agent专用子目录，不覆盖旧副表4F、主班6F或用户数据。
- 实现与检查：整队模块27项、恢复公平36项、真实入口21项局部通过；统一13文件321项通过、全局类型通过。接线发现暖机自动策略持久化后下一轮误比最初conf，已绑定每份提案的来源parent上下文；审查发现续轮可抢掉原首波机会，已保留旧pending首波再交错新旧余项。两项均先红后绿，最后受影响3文件98项与类型通过；最终Vite13.55秒构建成功（原有大chunk提示），结构和diff检查通过，独立审查无未关闭P1/P2。512次G为每次整队构造调用（两房共享）上限，跨轮共享全局seen/F/time，不冒充总静态域穷尽。
- 完整F结果：三金整队100400.00、wholeFia100800.00、复合100133.33均合格但低于原101066.67；四金替班101133.333345与原101133.333344实物完全相同，按共享容差持平；四金桃金娘换冰酿100466.67（订单少6000），低于原；243仅替班93266.67与原同分同产。342跨房交换93600.00且普通疲劳1.09147h，不采用。
- 实际工休驱动改派：只读Native报告显示342深海组约33.8h有效工作、部分18–23h等待，故在原第8份三金宿管尚未启动时，将最后1F改为原342的完整6人深海Fia目标。新结果94800.00001402，对同输入历史合格94400.00001435增加约400分/日（0.42373%），strict/eligible=true、普通疲劳0、pending0；主力有效工作约57.13h、等待降至约0.005–0.008h，18次实际菲亚事件为歌蕾蒂娅17/深巡1，其余4名目标本窗口未被实际选中。两人实际获援不等于已证明其余目标永远无用。
- 账本与范围：GLOBAL恰好8启动/8返回/8桥/8引擎、0H/短窗/重试；3批同一冻结bundle 3d93eb8a9d3ddb211ae05a1925d6704b50156c408915be02d526b07f25e7913c，源漂移0。原batch2未启动三金宿管提案保留，改派单独记录；最终审计FINAL_AUDIT全部通过、旧6+4账本哈希不变。四布局固定基线Native依赖逐字节一致后复用，并明确历史；真实F原userBase均无非空锁，锁/组合/预算由定点接线验证。未做全仓、实际Worker/游戏、长窗收敛或全域最优证明。
- 下一步已证实缺口：恢复快照排序把“黑→波登可”（同18.69恢复、主班G不损）排在名额外，却输出同恢复但损17.109/h的“桃金娘→波登可”；最高18.94恢复的“桃金娘→冰酿”仍是另一个静态前沿点，不能按G永久剪掉。另菲亚目标列表具备有序语义，当前集合去重和两组固定拼接没有完整探索组优先级。将从新94800主班及四金101133基线继续改进这些提案；本轮8F已结束，后续开发与新F单独记录，不改旧冻结证据或伪称全局最优。

# 2026-10-30 条件副表策略优化（实现与专项验证完成）

- 用户要求先推送 test，再继续开发副表更优算法。前批主班成果已由 test 的 10b5c98 快进到 84fe8e2aa7c49e16fae1f61249115ffe4be8836a，远端查询一致，原有历史完整保留；main、Release、Tools 未改。本轮从该提交建立 codex/roster-backup-policy-20261030，避免给现有 PR #36 混入新任务。
- 目标：用实际工休状态更准确地提出条件副表，有限完整 F 逐份筛选，保留合格主班基线并及时发布最佳完整结果。副表仍显式选择、默认关闭；不改用户副表、原生调度规则或游戏数据，不用旧 H 替代 F，不承诺所有布局必然增产。
- 已核资源：现有 jointBackupObservers/Generator/Search、generatedBackupAdmission、candidateSimulationCache、mainRosterDutyEvaluation、mainRosterOptimization 和 scripts/benchmark-auto-roster.mjs；沿用有限观察者触发族、全基地 G、实际阶段和完整 Native F。候选归档/报告独占 artifacts/backup-policy-20261030，旧实验和用户数据保持。
- 已证实缺口：Search 仅凭 completed 和有限分数选优，尚未使用同次工休质量及展示分一致性；四份一次派发不能逐份检查预算和保留胜者。Generator 在有限预算下固定 A/B 方向，可能首先模拟静态状态都更差的映射；离岗 G 投影将单人清空，未反映可明确解析的原组与普通替班。
- 方案取舍：沿用一张普通制造/贸易覆盖副表，修正状态投影、方向与候选预算分配，并共享完整 F 质量门槛；暂不扩大任意表达式、多副表状态机或引入未校准代理模型，避免同时改变执行语义和搜索域。
- 并行归属：backup_candidate_upgrade 独占 jointBackupGenerator/Observers 及其测试、新增 jointBackupProjection.ts/spec.ts；backup_quality_budget 独占 jointBackupSearch.ts/spec.ts；backup_native_preparation 仅准备受控输入和本机工具/报告。主 agent 独占共享 quality helper、smartRoster 接线/测试、UI 预算与结果说明、计划/结构/文档/Git，后续由独立 agent 审查实际差异；所有源码编辑前已备份。
- 兼容与接口：Search 增可选 baseline.summary、maxSimulations、timeBudgetMs、now、onIncumbent，旧调用形状可读取但未知质量不得接纳。保留 evaluatedCandidates 为比较数，新增 simulations/cacheHits/acceptedCandidates/qualityRepaired/termination；默认至多 4 次额外完整 F、30 秒软派发预算，硬上限 4 次/300 秒，不截短在途完整 F。候选输出均保留实际库存、工位/人员锁、主替与观察者迁移闭包和完整原生入场校验。
- 验收：先复现方向反例、无效高分/同次报告不一致反例；定点新旧路径测试、串并行/缓存/预算/快照接线、类型与独立构建、结构检查及只读审查。实际收益限定最多 4 次新增完整 F（含需重跑的基线），固定 seed、实际阶段合成库、窗口/权重/无人机；逐项记录工休、转场、完整性与分数，差方案保留证据并拒绝，不恢复全仓或十五方法大矩阵。真实游戏与浏览器 Worker 另属未验证范围。
- 备份：artifacts/backup-policy-20261030/backup/source-84fe8e2.zip，SHA256 4412dd302fee1d8b8cae43465c072ccb2e4701a80932a7d84c743f4f83f1ffe3；只归档已提交源码，不包含用户干员库、排班和浏览器数据。
- 实现进展：候选、搜索、UI 已并行完成，新增简单组工休投影，100次评分硬预算内排序切换方向及跨pair分配；Search复用主班质量helper，逐份完整F、精确缓存、预算与合格快照已接真实自动入口。统一14文件288项通过；三处测试夹具可空summary访问收窄后，受影响三文件重验通过、全局类型通过。独立Vite构建14.34秒成功（原有大chunk提示）；结构已生成并校验，收尾diff检查有两文件末尾空行待Native源冻结运行结束后整理。
- 实际验证进行中：最终候选、原始主班、原排序首选和同次Native入口冻结于 artifacts/backup-policy-20261030/native-prep/final-native；总预算4F，432人合成库、seed42、24+72h、none无人机和相同权重/assumptions。第一份纯主班101066.66667277分/日、普通疲劳0、严格合格、pending0；本段不提前声称副表增产。
- 用户追加队列：副表任务完成后继续开发主班高分搜索，寻找更好的队伍搭配与工休组合，先沿用现有四布局固定基准；最优性须注明搜索域与可核验上界，当前最高样本分、有限域最优和全域证明分别记录。该后续任务尚未开始改主班源码，先完成本批副表。
- 最终4F：原表101066.66667277合格；新1为101133.33333942但期末延期1，拒绝；新2为101066.66667441合格且实物产量与原表完全相同；旧首选100600.00000681合格但更低。三份副表均实际切换，保留原纯主班。冻结bundle为6b017a2272da0b84f84f9a5a9ee14e3f7b151f88bf06455c334417a116e1b981，4启动/4返回/4桥/4引擎，0H/短窗/重试；审计、原件、同次报告及输入哈希完整保存。
- 反例收尾：新2浮点分母产生约1.64e-6伪增益，已先红再绿修复共享选择容差为max(1e-6,1e-9*scale)，Search与主班持续优化共用；不改Native生产/调度/计时，仅选择器与相应测试变化。受影响4文件99项通过，保留原冻结F与最终源码的差异映射，不追加F。两处EOF空行已整理，diff检查通过。
- 收尾通过：最终类型检查exit0，Vite14.85秒构建成功（原有大chunk提示）；独立全包及浮点修复增量审查无未关闭P1/P2。生产Search用真实4份报告进行0F重放，实际选回baseline、improved=false；原始job、cache及账本不变。214份冻结输入有212份字节不变，仅共享选择helper和Search导入/两处调用/EOF变动，精确差异归一核验通过，simulateCandidate/WithProgress函数体与Native桥/模拟器/生产计分字节未变。详细记录位于 artifacts/backup-policy-20261030/{SUMMARY.json,review,replay,native-prep/final-native}；不将逻辑摘要重放计为新的物理F。本批准备普通推送test，main/Tools/Release保持。

# 2026-10-30 主班联合优化与自由组合（实现、有限验证完成，开发分支交付）

- 用户批准并行开发此前四方向，并追加要求继续检查脱离预设组合的排班。目标是提高实际长期主班产出并控制生成等待；副表继续搁置。现有已发布 v1.1.3 保留为可用基线。
- 隔离：当前干净 42e11c8 新建自有 codex/roster-free-combinations-20261030 专项分支；test 属于其他批次，旧15方法、H实验、原工程未提交计划和安装数据全部保留。修改前源码归档于本机 artifacts/main-roster-next-20261030/backup。
- 设计：默认快速流程保持；增加显式主班持续优化选项。完成原快速入口的有效表后，按限定额外F次数/墙钟预算比较恢复策略与自由跨房候选，及时发布已完成候选快照；停止时可保留当前最好结果。G只提案，最终完整F和质量门槛决定胜者。
- 预设组合是搜索提示：自由组合选项允许拆解内部自动构造的模板，仍保留输入中已配置工位/人员锁、实际库存和技能阶段、物理唯一、完整主替、暖机和恢复约束。候选中真实技能按实际驻员重算，不继承被拆模板的理论加成。
- 分工：主agent独占共享选项/进度接口、smartRoster接线、持续优化调度模块、计划/结构/文档/Git；recovery agent独占mainRosterRecoveryCandidates.ts/spec；free agent独占mainRosterFreeCandidates.ts/spec；duty agent独占mainRosterDutyEvaluation.ts/spec及必要candidateSimulation.ts/spec质量字段；UI agent独占settings、SmartRosterConfigModal、worker、useSmartRosterGeneration及对应测试和最小Shell取消按钮接线。其他文件越界须先报依赖。
- 接口：SmartRosterOptions新增 enableMainOptimization/allowFreeCombinations/optimizationMaxSimulations/optimizationTimeBudgetMs（均可缺省，旧配置兼容）。两生成模块统一 generateMainRosterRecoveryCandidates / generateMainRosterFreeCandidates(workspace,inventory,{lockedPositions,lockedOperators,maxCandidates, userBase?,allowFreeCombinations?})，返回 {candidates:[{id,workspace}],diagnostics:[{code,message}]}。候选只提案，不新跑F。candidateSimulation可增加可选quality摘要，不改旧调用成功语义；新优化层才要求合格质量。
- 检查与验收：新增模块定点测试、实际调用接线、类型、构建/结构及独立审查；不重跑此前全仓回归/大规模矩阵。用户另行要求的自由组合需要专项核原完整候选在锁、实际练度、技能联动、工休和真实F上的差异；有限检查不足以证明增益时如实记录，不发布为已增产。旧H贸易误差28–31%的模型不得冒充可靠预测排序，不修改原生执行规则去迎合分数。
- 第一轮实现：4个并行实现包已交付，独立预算/入口测试与集成审查另行完成；首次统一13文件247项通过，后补7项真实smartRoster入口受控测试，两文件61项通过且0真实F。统一类型检查先修复测试options可空及可变变量窄化后通过。可选阶段异常回退保留最近完整结果，不称自然Native异常已复现。
- 用户本轮明确要求继续检查自由组合，因此仅恢复本任务的有限专项F，不恢复旧全仓/15方法大矩阵。单场252三金3次新完整F：baseline101066.67/普通疲劳0/strict=true；free1为93866.67/疲劳83.33h；free4为96400/疲劳41.06h，两者strict=false，质量门槛拒绝且保留baseline。243复杂跨房绑定无候选，未对其新增F；此处原userBase为空，非空锁是定点证据，不能称真实F已覆盖非空锁。
- 反例驱动迭代：纯读取真实报告发现疲劳集中在跨房换人后的耗尽组，原普通替班有上岗且无疲劳，没有对应延期记录；优先检查人物耗尽策略与内部同步组不适配，不推断已证明唯一因果。正在新增受限的内部组独立恢复候选，保持暖机耗尽conf/替班/用户原组与锁，总静态预算不扩张，随后最多2次新F检查这两份修复。另授权1次252四金恢复目标集合的真实F，账本分开记录。
- 最终有限结果：6次新完整F、0H/短窗/重试。恢复目标候选为101133.33334465分/日、普通疲劳0、strict=true、pending0，相比历史同条件252四金100400.00增加733.33（0.7304%），历史基线本轮未重跑。自由三金原表101066.67合格；原自由1/4疲劳83.33/41.06h；仅改变6个内部组字段的修复版均疲劳0且合格，但分别96133.33和95800.00，仍低于原表，保留原方案。不得将工休修复等同增产或宣称任意自由组合更优。
- 验收与边界：统一14文件275项通过；仅测试数组末项访问改为现有TS目标兼容语法后，受影响14项和全局类型复查。Vite生产构建22.80秒成功（原大chunk提示保留），结构索引同步并校验；独立只读审查及v2增量无未关闭P1/P2，追加非空原表槽/人员锁/外部高级排除为真实输入0F探针，不冒充非空锁位Native F。没有全仓回归、真实Worker/游戏、长窗收敛或全域最优证明。
- Git与软件交付：已推送自有开发分支 codex/roster-free-combinations-20261030，程序提交 d574c4476bf3da4673ceeb41fec77771b688234c，已创建并附加 [草稿 PR #36](https://github.com/Panda-Panta/R.I.I.C-Calculator/pull/36)，基于当前远端main 42e11c8；新选项默认关闭并明确尚未进入v1.1.3发行包。提交代码与说明、供PR审阅，不覆盖稳定Tools或再建Release。旧H预测误差未解决，实际择优使用同次完整F质量。源码备份SHA256 db7e8ea4d082df66aeed281c469bd3bbca0e5cc22e99608ce055ebeafa251912；原件/失败/账本/审查/构建记录位于本机 artifacts/main-roster-next-20261030。
# 2026-11-01 项目结构检查与职责优化（源码与本机安装已交付）

- 用户目标：检查当前结构并实施有实际收益的优化；沿用现有 Vue/TypeScript 分层、公式、数据、排班协议、存储键和界面行为。最新补充允许检查合格后直接提交，复用与内容、范围相符的既有证据，不重复无关验证。
- 现状与隔离：原工程在 codex/roster-methods-20261028，原 UPDATE_PLAN 的18增1删已核对交付报告/提交树/视频哈希并单独提交为910be79；约2.8万未跟踪历史文件保留。优化使用 managed worktree 的 codex/structure-optimization-20261101，基于实际远端 main 42e11c8；共享 test 的工休研究和草稿PR36不纳入。
- 备份：原工程 artifacts/structure-optimization-20261101/backup/original-checkout.zip，2019项逐字节校验，SHA256 532f59405522ab62cfd75c20970d9e165dcc1658f2fc459dbe937820c1f906a6；另有 main-42e11c8.zip（CRC通过，SHA256 db7e8ea4d082df66aeed281c469bd3bbca0e5cc22e99608ce055ebeafa251912）及原计划/补丁。用户干员库、排班、安装配置与WebView2不在改写范围；程序安装仅在主线晋升后通过既有脚本更新。
- 结构判断：现有 domain → rules/engine/scheduler → simulator/optimizer → workbench → components 分工总体合理；WorkbenchShell 已抽取生命周期，不因行数再拆；BackupPlanEditor 已复用条件/分组 helpers；生成Unicode表不按行数拆分。选择以下两处真实职责混合做渐进抽取，不批量搬迁目录或删除未知文件。
- 工作包A（timeline_implementation 独占）：src/components/workbench/ScheduleTimelineGantt.vue、src/workbench/timeline/timelinePresentation.ts及其测试；统一普通/导出时间轴的纯坐标与刻度模型，抽出分卷、范围、像素及文件名布局。Vue refs/watch、拖动、事件跳转、DOM/图片/剪贴板副作用留在组件，保持同步分卷下标修正规则。
- 工作包B（identity_implementation 独占）：domain/operatorIdentifiers.ts、纯身份/房间名称模块、workbench/operatorHelpers.ts、adapter.ts、validate.ts、optimizer/globalPerCapitaReplacement.ts及对应定向测试；计算消费者改为直接引用领域入口，消除对拼音/头像展示模块的依赖。旧 helper 导出保留，大小写占位符、未知名称、中文诊断文本不变；不改 operatorImport 的独立导入语义。
- 主agent：统一共享入口、计划、src/README、结构生成器/索引及架构检查；补齐 rules 层现有保护遗漏。独立审计agent先完成只读定位，A/B随后真实并行实施；Git/提交由主agent串行执行。
- 资源复用：src/README.md、src/test/architecture.spec.ts、现有timeline/组件/adapter/validate/globalPerCapitaReplacement测试；scripts/update-project-structure.mjs；现有相同package与pnpm-lock依赖通过junction复用，不升级依赖。原历史文档直接复用相符交付证据；新增源码仅补直接受影响检查、类型和独立构建。
- 验收：A轴坐标/刻度、48h/336h分卷/尾卷/自定义范围/像素策略与组件交互；B名称/占位符/身份/房间诊断与计算消费者；架构依赖、结构索引、类型检查、独立生产构建。验证以展示与调用契约为限，不重跑无关全仓长仿真或宣称游戏/真实长图导出已验。
- 实际结果：A新增两个纯展示入口，甘特图2968→2814行，模板与样式逐字保持；B共用姓名/代号索引并去掉重复ID索引，身份与房间规则下沉，原helper兼容导出保留，三个计算消费者仅调整导入且依赖闭包不再到达拼音/资产模块。两个独立审计agent对非本人编写的冻结差异完成复核，无阻塞发现。
- 必要验证：最终整合13文件152项通过；应用与工程配置类型检查、独立Vite生产构建（1007文件，既有大分块提示）、结构索引检查通过。首轮类型检查发现新增测试的Array.at与当前目标不兼容，只改两处测试索引后10项复验及两套类型检查通过；生产源码哈希未变，复用相同构建，不重复整套。详细日志/哈希/审查结论在本机artifacts/structure-optimization-20261101。原工程2019份登记文件字节保持，28494份未跟踪文件及667条同粒度状态均保持。
- 证据范围：覆盖抽取的展示、标识、适配/校验、优化调用与架构契约；未重跑全仓长仿真，未做真实浏览器PNG/剪贴板或游戏验收。AGENTS.md和DEVELOPMENT_WORKFLOW.md的既有流程足够，本轮无新增机制/来源或工作流，不改领域skill与用户数据。
- 最新授权与交付：用户随后明确“验证完毕即可提交到主分支”，本条取代上轮仅本地提交边界。沿用已审查的9865213候选和实际内容相符的152项关联检查、类型、构建与独立审查，不重复业务验证。主agent串行普通推送自有codex分支、创建PR并遵守平台保护合入main；拉取实际主线核对源码树/构建输入后，执行既有sync-tools.ps1预览、备份、安全同步D:/Tools/R.I.I.C-Calculator并核对管理/保留文件。原实验分支、共享test和草稿PR36不纳入；不手工创建Release或更改版本，既有自动流水线状态另行记录。源码与安装的提交、PR、哈希及未完成项分别记录在本段和本机delivery/。


- 主线结果：自有PR #37普通合并为5d248f757dca174a8c3ef682053d6b75f364b337；Vercel预览成功，平台main无额外保护要求或ruleset，未使用管理员绕过。已非强制快进拉取实际main，源码树47b80dd8与已审查head afa28db完全一致；1772个源输入及1007构建文件逐哈希匹配，继续复用原测试/类型/构建证据。原910be79历史文档补丁独立移植，不纳入原实验源码。
- 安装结果：sync-tools.ps1先ValidateOnly后正式同步D:/Tools/R.I.I.C-Calculator，1008项payload校验通过，管理清单1010项含原生保留项；1037个原文件完整备份并复核，28个原有保留文件保持，按旧清单清理5个过期资源。清单SHA256 cb507e14b4b13f927ebd9ee6b0fe5e121b65d76cc345d003e35ed34c898568bf；安装SourceCommit为5d248f7，SourceHadTrackedChanges=false、NativeWrapperUpdated=false。备份与结果在本worktree artifacts/structure-promotion-20261101/install/；汇总在原工程artifacts/structure-optimization-20261101/delivery/。
- 数据与运行边界：真实WebView2Data的403文件、88468294字节逐SHA256保持；既有EXE SHA256仍为27b79caee519fa7d455fb14f722ac1cf9b76d9e21d60a6385e00102b3cf29e94。没有结束进程、改用户配置/练度/排班或启动原生应用；文件一致不当作原生窗口、PNG/剪贴板或游戏验收。GitHub Pages运行41292699524已成功；自动Release运行41292699449仍in_progress，未宣称发行完成。后续仅交付文档补记，不修改程序或重复构建。

# 2026-10-29 v1.1.3 高产主班稳定发布（已合入主线、发布并安装）

- 用户已授权：推送当前已完善、效果最好的稳定主班模型至自有 main 与本地软件目录，创建 Release，并同步 GitHub README 和自动排班说明。沿用 agent-dev-workflow、领域 skill 与 DEVELOPMENT_WORKFLOW.md，采用既有专项分支 codex/auto-main-backup-20261028 和普通 PR #34；共享 test 属于其他批次，本轮不夹带或改写。
- 固定基线：071724dd5789d3984aadaa85ceeece9079d1a7b8（程序 8b0b70a），四布局实际自动入口已验证；研究方法 8e0cea4 与尚未达标的 H 工休模型留在独立开发分支，不加入稳定发布。H 贸易误差约 28–31%，不能取代完整 F。副表保持默认关闭，不扩展其功能。
- 隔离与备份：使用独立 managed release worktree，保留原工程、实验工作区和未提交 H 文件；发布前原始源码归档及哈希保存于本机 artifacts/release-v1.1.3-20261029/backup。安装前另由既有脚本完整备份并核对用户文件。
- 写入归属：主 agent 独占 package.json、desktop 项目版本、当前计划、Git/构建/安装/Release；文档 agent 独占 README.md 与 docs/automatic-roster-search.md；独立审查 agent 只读默认接线、四场证据与交付脚本，报告写本机 artifacts。版本更新为 1.1.3，不修改依赖版本或已验生产算法。
- 验证：完整现有 Vitest、类型、结构索引、离线 skill、既有安全同步测试；Windows 独立打包并逐项核 ZIP/校验和。候选变化后核受影响范围；使用同一候选程序的历史四场 F 证据，不把本轮文档/版本更新视为新的 F 或真实游戏验收。
- 交付顺序：完成说明、验证及独立审查 → 普通推送 PR #34 最终 head → 满足平台保护后合入 main → 获取实际主线、核源码树 → 既有脚本 ValidateOnly/备份/安全同步 D:\Tools\R.I.I.C-Calculator → 核管理文件及用户数据哈希 → 创建并核实 v1.1.3 稳定 Release 和资产。安装文件、真实启动、浏览器 Worker 和游戏验证分别记录。
- 候选就绪：README 与自动排班说明已同步 v1.1.3、实际使用入口及四布局 F/耗时和限制。结构、离线 skill、类型及 15 项安全同步测试通过；预检便携包 1009 文件逐 ZIP 项校验通过，1007 个前端文件与四布局 8b 已验构建完全一致。Windows 外壳版本 1.1.3，最终发行包将在实际合并主线后重建。
- 用户最新要求「不用再验证」：已停止本轮完整 Vitest 与追加审查，不把中止的全套记为通过；不再追加模型仿真、回归或等待重复 CI。已有58文件883项关联验证与四布局证据继续按原边界引用。后续仅执行交付所需的来源确认、构建、脚本自带备份与完整性校验。
- 最终交付：自有 [PR #34](https://github.com/Panda-Panta/R.I.I.C-Calculator/pull/34) 已普通合并，候选 540103131ecbf4a5c575ac691bd786bdb2d0dd53 对应实际 main fa1bb7059241da68061fe415623e5409cbdf4aa3，整树一致。已从这份干净主线重建并发布 [v1.1.3 稳定 Release](https://github.com/Panda-Panta/R.I.I.C-Calculator/releases/tag/v1.1.3)，包含 Windows x64 Portable ZIP 与 SHA256SUMS.txt；README、自动排班说明与两处版本同步完成。
- 发行资产：ZIP 共 1009 个程序文件、69601671 字节，SHA256 23787e0a48d979996bcda866bcf1d66dbb9c36379617db4bcc9ac802fbd82967，与 GitHub 上传资产 digest 一致；发布为非 draft、非 prerelease。最终制品来源固定为 fa1bb705，不将稍后的纯交付文档提交当作制品来源。
- 安装与保护：sync-tools.ps1 先以绝对路径 ValidateOnly 预览，再完整备份并安全同步 D:\Tools\R.I.I.C-Calculator；1010 项管理文件与 payload 一致，安全清理 5 个旧管理前端资源，26 项原有非管理文件逐哈希保持。旧安装 1037 文件完整备份且副本核验通过，用户干员库、排班与配置保留；WebView2 数据 403 文件在安装前后逐哈希一致。BUILD-INFO 标记版本 1.1.3、SourceCommit=fa1bb705、SourceHadTrackedChanges=false。
- 验证边界与记录：用户明确停止追加验证后，未新增 F、回归或安装运行测试；本轮中止的全套 Vitest 不计为通过，仅停止本次 main/tag 自动触发的重复 Release 回归。已有四布局结果、252 四金严格收益边界及 H 未纳入状态保留。本机发行、安装、用户文件保护与备份记录集中于 artifacts/release-v1.1.3-20261029/DELIVERY.json，安装备份位于同目录 install-final/backup；预检与最终打包记录分开保存。本段仅补已发生的交付事实，不改变程序或重复构建。
# 2026-10-29 自动排班：高产主班与快速生成（本轮四布局实测通过，保留实验分支）

- 最新用户目标：开发主班效率足够高、长期产出更高且生成更快的自动排班功能；副表暂搁置，活动室不计验收，补测其他布局。下方3e70c29仅是已验实验检查点，不能把变慢的可选多仿真模式当最终目标已完成。
- 实测基线：相同432最高有效阶段测试库/243/seed42/24h预热＋72h采样/none无人机，旧默认92666.67、194.10秒（45秒周期估值＋2F）；实验模式93266.67、286.43秒（4纯表F、无副表），增产600来自主班branch_12。原程序、所有15方法及已验候选均保留，不覆盖用户根工程或Tools。
- 当前依据：四个真实主班以共享整基地主班G自然将branch_12排首（83405.31对82845.31），其优势是实际中枢薇薇安娜对主班骑士砾的联动；主替均分会抬高较差候选，单站人均或混合主替向量也不能替代主班G。只量化现有周期列很快，但跨候选冻结域不同不能直接比较不完整总系数。
- 实施方向：先构造有限合法多主班、按实际库存与全局在岗的完整主班G选强主班并保留安全初始表，默认至多2份完整F；避免默认无条件350k列/45秒扩域。旧数学扩域与额外搜索保留在显式深度路径，副表实验路径不扩展。任何新路径仍保留库存、位置/人员锁、已有完整组合、暖机耗尽、恢复、实体与完整F/同输入报告；未知评分不补零。
- 并行职责：主agent独占smartRoster共享入口、UI说明/计划/结构/Git与最终集成；主班quality包审计全局主班质量并独占新候选选择模块/测试；hotspots包核可省成本、周期复用与验证入口；layout-inputs包准备并静态核四个实际预设。后续各布局运行包仅独占自己的证据目录，baseline冻结3e70c29与新候选同输入对照，无新生产依赖。
- 验证与停止标准：先红后绿验证主班优先/安全anchor/全局联动/未知拒绝、默认跳过慢数学域与F上界；必要新旧路径回归、类型/构建与独立审查；243、252三金、252四金、342纯钱实际自动入口比较主班G、长期F、26或24个必需主位/替班覆盖、耗时和真正F次数。新候选必须同时证明正常规模质量与速度改善，失败不宣称成功，发现退化再定向修复，不因大组合数或更复杂名称声称最优。
- 初版主班快路径候选：mainRosterSelection实际全局主班G优先与安全回退已实现，24项真实/边界测试通过；默认不再调用大域计算，显式扩展保持。相关25文件首轮350/351通过，仅旧joint测试“默认不调用纯crew”与当前复用职责冲突；保留真实约束后更新该断言，定向6/6通过，相关唯一覆盖351项，类型检查通过。两份独立增量质量/性能审查无P1/P2阻断；尚待冷进程跨布局产出/速度验收，不能提前称达标。
- 33265a9实际方向核验：243 F92666.67→93266.67、194.10→83.13秒；252四金F保98466.67但103.19→116.07秒，不满足速度验收。该布局最高主班G候选的实际F94933.33低于anchor，主替均值和制造初始周期列也不能识别；保留失败记录与红色验收命令，不直接删安全F或缩窗口。其余新布局暂停，旧四基线保持。
- 诊断与修复分工：唯一1次252四金最终job CPU采样保持原F/report，发现跨房鸿雪-杜林组换班受阻与普通贸易疲劳，原始完窗不等于严格收益质量；按实际技能/零耗辅助语义核对生成模板是否过度同步，不能把单次历史阻塞夸大为全窗死锁。counterexample包负责仅内部生成的支援分组解耦及相关组合/工休测试；native-profile包独占mowerReplacementCoordination依赖闭包的函数内组索引；另一个独立包独占mowerReplacementCheck同步阶段的函数内首位占位索引。索引不跨调用缓存、不改状态机/首位语义/readRoom实时观测/角色或技能规则；主agent集成、领域说明、定向重验和新冷矩阵。
- 下一候选修复：仅鸿雪原子的factory/train明确存在支援不再自动并入贸易恢复组，主替分配均保持实际主位；用户原组/锁保留，不新增workaholic。共享被动辅助判定同时用于原运行配置与静态替班快照，避免投影虚构离站。两个Native热点仅加调用内索引。两份独立领域/性能增量审查无P1/P2，52文件760项单次统一回归、vue-tsc均通过，759源码/配置哈希未漂移；结构和skill离线字节检查通过。新的冷进程质量/速度复测尚待完成，此前失败候选保留，尚不宣称目标达成。
- 31e3be7四布局冷实测（未验收）：243 93266.67/80.02秒、252三金100066.67/69.66秒、252四金99666.67/83.61秒，三者分别增600/持平/增1200；342纯钱却降到79733.33/129.32秒，红色验收如实失败。实际深海恢复组含6核心/联动成员＋3辅助共9人，静态9≤10床位放行，但歌蕾蒂娅72h全疲劳；辅助由完整莱茵备用组合重新并组，不能只删组却保留备用加成。新anchor不是旧配置，G相同不保证工休相同。保留全部8F原始证据及同job索引等价1F，未推广为跨布局改善。
- 用户追加纠正与接续：后续全部用命令行，界面仅准备参数、未执行新Worker验收。杜林宿舍群回+0.25/h、桃金娘精一群回+0.15/h均已按固定v078查询；宿舍进驻也满足鸿雪存在计数，不应仅为计数先占辅助席而忽略恢复机会成本。继续拆分存在支援、宿管收益、同步生产工休和实际恢复准入，保护用户原组/宿管/锁；同时消除静态平手无改善候选的无效默认F，保留实际失败回退，不能按布局ID硬编码。主agent统一入口/接口/文档/最终矩阵，独立模块分别负责恢复准入、存在放置和主班预算，先红后绿及独立审查后重新冻结。31e3be7源码备份ZIP SHA256 111330acf2ab9379287c3944f59db8e6b9fd56b356b1396ea4ff14fad65e0fd9，旧失败不覆盖。
- 第三候选实现与检查：自动生成显式保护无组被动辅助主位，冲突备用宏整案跳过、小完整莱茵按实际成员计分；新增每核心/子集最多3条真实存在布置、优先完成恢复型宿舍存在起点并保留自由构造起点，仍3完成/5尝试；保护原固定宿管和整slot锁。主班最高已是初始表时先1F，完成有限即返、失败才另一后备，更强新提案仍与初始表比较至多2F。统一58文件883项单次全绿后，仅Branches测试类型边界修正，受影响2文件28项重验及vue-tsc通过；生产代码不变，原红例均保留。独立领域/按需预算/角色guard复核无P1/P2，结构和skill离线检查通过。新真实F矩阵尚待进行，不能据静态6人恢复组或宿管构造通过宣称已增产。
- 本轮最终程序8b0b70a706d008da35db9bc27eaed40e1dfe53ae：同一432最高有效阶段合成测试库存、seed42/24＋72h/none/原权重/关闭deep和副表，243旧92666.67→93266.67、194.10→68.08秒；252三金100066.67→101066.67、118.46→73.41秒；252四金98466.67→100400.00、103.19→45.31秒；342纯钱92666.67→94400.00、65.02→48.32秒。四布局主班G均提高，6次正式F、0额外审计F，全部必需主位/普通替班或明确永驻覆盖、真实job/report/source及原生导入再导出核对通过，原性能断言真实退出0。旧v1/newv2观察开销口径不同，新场景离线估计约7–16ms，不能把所有时钟差额归于算法。
- 工休结论与边界：四例普通疲劳均0；243/252三金/342严格收益资格通过，252四金仅自动化组94.966924h延期、截至96h末尾约1.033076h未确认恢复，成员末心情13.52–16.21且无疲劳，strict=false保留。342实际深海组9→6，杜林/桃金娘分住宿舍1/2、褐果加工，均无生产组；歌蕾蒂娅正常工休、无疲劳。252三金胜者仍用辅助位，说明宿管布置为真实参与的候选、不是强制按人名放置。尚无其他库存/种子/长窗收敛、全域最佳或真实Mower/游戏证明，不放宽窗口/评分以清除边界。
- 交付与保留：程序8b构建16.71秒通过，1765输入字节不变、1007输出，manifest SHA256 1c4b6614e79f19f2cf60f5bf96cfa524d58b2f4e30f8a3c2854afe2550943ddd。最终源码ZIP SHA256 d5185f5957736d0b33b49af58e0e9e7f9d8e8b26d5c5263dc6139aa687c64ef1。三个被替代dist经旧manifest逐文件核验后移除，源ZIP/冻结bundle/全部失败原始记录仍留。当前报告入口为原工程artifacts/auto-backup-generation-20261028/fast-output-iteration/REPORT.md，详细CLI报告与四份native排班在candidate-8b0b70a-v2；文档后续提交不改变程序或重建相同字节。本轮仍仅本地codex实验分支，未推送/合主线/同步Tools，原工程用户计划哈希保持a475ab...672f659；没有新增浏览器Worker或真实设备验收。
- 备份与证据：程序检查点3e70c29565fbe81705e0087b01ca9221c24c6057，源码ZIP与当前未提交计划备份在同任务fast-output-iteration/before/；此前用户原计划/排班/库存备份保持。所有追加证据在fast-output-iteration/，按实际候选字节绑定；既有243旧默认可复用，其他布局需实跑。暂不推送、合入main/test或安装Tools。

# 2026-10-28 主副表联合自动生成开发与验证（3e70c29检查点已验，副表后续暂停）

- 授权与目标：用户在完成15方法验证与生成逻辑研究后要求继续开发并验证。首版实现实际干员库→多个纯主表候选→主表＋至多一张条件副表联合比较；保留纯主表和旧模式。运行时调度器、技能数据及用户评分保持，结果须由同一完整F验证。
- 分支与隔离：从当前main a7bc9bc77db80d00f0615bfb419a6baf0d46da4e建立 codex/auto-main-backup-20261028。托管C盘工作树Git定位仍失败，使用D盘原工程artifacts/auto-backup-generation-20261028/workspace隔离工作树；原工程8b3a8af及其用户未提交计划、15方法分支均保留。原工程备份及SHA见同任务backup/manifest.json。
- 交付边界：沿用前序实验开发与验证范围，本轮形成可使用的独立开关、源码候选与验证证据；不自动覆盖原工程工作区或安装Tools。是否具备真实增益按实际数据报告，未实测不报百分比。候选仅在普通审查/验证后提交到自有codex分支。
- 实现：主agent独占共享types、smartRoster集成、观察条件选择、文档/计划/结构/Git；ALNS agent独占jointBackupGenerator模块及测试；discovery agent独占generatedBackupAdmission、candidateSimulation/cache及对应测试；独立fixture agent准备原生交叉收益夹具/多seed消融；UI包独占设置/弹窗/生命周期接线与对应测试。共享接口见本任务artifacts/CONTRACT.md，不递归派工、不共享改写路径。
- v1边界：0或1副表，仅完整制造/贸易房间覆盖，触发来自不被覆盖的1–2名实际持有观察者的current_room及可选positive mood；不自动生成任意表达式/task/conf/高级设置，不放宽未知技能/工位/用户锁/完整组合/强制暖机耗尽。副表存在不再自动全放行，须明确版本化descriptor和两模式准入。
- 复用：当前Mower JSON/QR导出、backupPlan控制器、完整simulation bridge、共享productionScore、实际库存选择、恢复容量和物理校验；Node依赖按pnpm-lock离线冻结安装，无新runtime依赖或数据来源更新。
- 兼容与预算：默认保持纯主表，新增显式enableBackupGeneration开关；启用时最多3个分子初始候选＋初始计算解，再最多4个主副组合，总完整F默认至多8（不包括另行启用的旧deep流程）。先完成纯主表/可选deep，再比较主副组合；并行与串行归属、缓存键及最终同输入报告必须一致，副表不赢则保留纯主表。
- 验证：先红后绿验证新准入、拒绝伪造/未持有/非法overlay、双向主副生成/锁/不自反触发、条件与缓存隔离；原生A/B静态、条件副表、禁用/常开消融及新seed/长窗口；UI设置持久化、worker串并行/最终报告一致性、类型检查、独立构建、结构/skill字节校验及独立质量/性能/复用审查。只做所需回归，新增失败才扩大。
- 2026-10-29续作：真实自动入口暴露候选域缺口（旧自动化模板要求承曦格雷伊，散件排除温蒂/异客，暖机克洛丝不能对调为替班）；保留这些规则，新增仅实验开关启用的单制造房有限整队提案：最多8名实际可用非暖机干员、56个三人队、静态上下文投影、合法独立主替与既有完整校验，仍最多4纯表＋4联合F。旧默认路径不改变，同时透传候选拒绝原因。独立模块/回归由新增工作包负责，主agent接线并复核。
- 2026-10-29源码验收：有限整队模块自然形成互补两队；生成器按条件跨配对公平提案并在≤4唯一主表/≤8条件域用≤100次共享静态调用排序交叉收益配对，未量化稳定回退，完整F仍至多4＋4。23文件324项、类型检查通过；两份独立增量质量/性能审查无P1/P2阻断，冻结后源字节一致。
- 真实整入口：同27人库存、制造房清空且保留外部岗位，24h预热＋72h采样，seed42和留出seed73均从旧默认21266.6667到新纯表22333.3333，再到带1副表22866.6667（共+7.5235%）；各自完整生成1F/7F，各最终同输入独立重放严格eligible、report完整JSON一致。浏览器实际Worker同样生成主表＋1副表、显示22866.7及同次报告，无console warning/error。该有限库存/窗口证据不推广任意输入或真实游戏。
- 本地候选：程序提交3e70c29565fbe81705e0087b01ca9221c24c6057，干净提交上Vite构建通过（1007文件，1754输入逐哈希未变），产物dist-final-3e70c29与逐文件清单保留；旧首轮dist已按明确清单清理，失败/红绿日志与必要备份保留。浏览器实际导出4704字节原生主副JSON，副表数与条件核对通过。
- 用户追加规模核验：针对“为何只有2万分”的疑问，单独使用全空243完整布局与项目432人最高有效阶段测试库存、相同24＋72h/seed42/无人机none对照默认与实验入口；明确该库存不是用户实际持有推定，源码保持冻结，不再为追正结果调参。
- 证据：原工程artifacts/auto-backup-generation-20261028/；构建与测试命令使用本隔离工作树的依赖，所有新输出独立命名不覆盖历史。计算器模拟、源码/构建、导出重导入及真实Mower/设备执行分别报告。

# 2026-10-28 PR #22 最小范围集成修复（主线与本机安装已交付）

- 用户范围：优先按 PR #22 的宿舍恢复、换班、替班检查、副表条件及菲亚首次心情16修复，仅执行受影响检查，不开展全库审计、额外机制更新或整表长测。
- 固定输入：自有 main f84b4081bf05a3a0cbf8ec2ebeba7a62c6ba3523；外部 PR head 6ddbeece6264e1881b7bf34f9b346bbf03704fff（原作者两提交保留）。在自有 codex/integrate-pr22-20261028 隔离工作区处理冲突，不向外部仓库推送；test有既有批次，使用项目指定的外部PR集成分支。
- 备份：原工程 artifacts/pr22-20261028/backup/main-f84b408.zip，SHA256 76652460178506126904333d6405ebe0f10242b402fb920fafee7f47165220fe；原未提交计划另备份且不覆盖；用户配置、干员库、排班及浏览器数据保留。
- 实施：主agent负责最终集成、共享入口/来源文档、定向验证及交付；两个独立subagent按冲突实际路径分别处理宿舍恢复和副表/调度规则，独占写入路径并保留主线后续修复。菲亚首次登记16按本轮PR要求处理，运行态重建保留已演算值。
- 验收：受影响调度与菲亚调用方回归、类型检查、独立生产构建、结构索引和skill字节检查；仅新增失败或候选变化时补测。固定候选完成独立审查后普通自有PR合并，核对实际main与候选树，使用既有脚本预览、备份并安全同步Tools；不扩大为全套长测或真实游戏等价声明。
- 实际改动：保留主线已实现的宿舍准入、完整条件解释器、失败任务依赖及单调替班时钟；补初始化最终安排、有效低心情纠错、切表动态用尽预约失效和菲亚首次16。复用已有替班检查/心情模块，未引入PR中的重复实现。主线无效显式单回不改投约定保留。
- 必要验证：24个相关测试文件共536项最终通过，无重复累加；首轮7个旧菲亚场景假定及1个有效心情失败原件保留，修复后只复测对应文件与直接影响回归。类型检查、独立Vite构建（既有大分块提示）、结构索引及22文件/62引用skill校验通过。两个独立包分别复核非本人编写的运行时与纠错差异，无阻塞发现；不宣称全套/长窗口或游戏实测。
- 本机证据：artifacts/pr22-20261028/targeted-summary.json、core/、dorm/、build/及dist/；备份在原工程同名artifacts目录。程序候选冻结后普通PR交付，来源与实际安装另行核账。

- 最终交付：自有集成 PR #33 普通合并为 a7bc9bc77db80d00f0615bfb419a6baf0d46da4e，GitHub 已将原 PR #22 标记为已合入。实际主线树9b256235与已测候选308ee9e完全一致；原工程main已安全快进，原有两处未提交插入全文恢复并保留恢复stash。
- 安装与保留：既有脚本先预览后同步D:/Tools/R.I.I.C-Calculator，1008管理文件逐哈希验证；1037旧文件备份保留，28个非管理文件未变，5个旧管理资源按清单清理。真实WebView2的403文件逐哈希未变，安装SourceCommit为上述主线、SourceHadTrackedChanges=false。验证日志及备份位于本机artifacts/pr22-20261028；本轮未启动安装应用或扩跑长表/全套/真实游戏测试。

# 2026-10-26 新版软件交互介绍视频（2026-10-27已交付）

- 目标与范围：基于当前已安装前端及 main 的新版两阶段排班流程，另做约90秒中文交互介绍视频，1920×1080、60 FPS，沿用用户授权的本地可露希尔TTS和一图流练度表。旧视频、用户数据、安装配置及业务源码保持；本任务是独立媒体工程，不创建业务分支、提交、PR或重新同步安装。
- 开工核对：main 为 f84b408，业务合并来源0aff92f；安装 BUILD-INFO及对应交付记录分别保留。原 UPDATE_PLAN 已有未提交修改，修改前全文备份在新工程 backup/UPDATE_PLAN.before.md。业务源码结构未变，最终运行 structure:check。
- 独立工作目录：`C:/Users/Panda-Panta/.codex/visualizations/2026/10/02/01a0fbc7-8a69-7043-b9fc-18acff362544/riic-20261026`。复用已验证的Remotion渲染、逐句TTS与整数PCM拼接工具；重新核对新版UI、配置与实际示例，不复用旧版结果数字或三阶段默认流程。
- 个人模式，由主agent统筹：evidence_audit只读核对版本/操作/事实并写新工程docs；narration独占新工程旁白、音频和字幕；ui_components独占新工程UI组件；主agent独占根计划、实际浏览器操作、动画装配、渲染与交付。共享接口在派工时固定，旧工程只读。
- 验收：隔离origin加载已安装dist，导入用户练度并运行新版自动排班，核对结果与独立计算/时间轴路径；画面覆盖真实入口、点击和反馈。视频执行类型检查、关键帧审查、逐句配音核对、完整解码、1080p60规格/响度/静音检查及旧版SHA保留验证。来源/DOM/实际运行/模拟结果分别标注，不宣称实机或全局最优。
- 交付：保存至项目`视频发布素材/新版交互演示-20261026`，包含新MP4、字幕、制作工程及来源/检查说明。沿用既有视频工程与媒体流程，无需为媒体改动运行全部业务算法回归。
- 用户补充：2026-10-26要求仅用文本说明与Mower的联系，不重新配音。保留已核验的可露希尔音轨、旁白字幕与时序，只改开场/导入/导出/结尾说明、双比例封面、标题简介；明确生成与检查排班后导出JSON供Mower导入，不暗示计算器直接运行游戏。主agent改视频文本，covers负责双比例封面，evidence_audit负责发布文案及独立核对；修改前源码、音轨及关键帧保存在新工程backup/before-mower-text，封面和文案各自备份。
- 成片与素材：`视频发布素材/新版交互演示-20261026/RIIC-Calculator-新版交互演示-20261026-1080p60.mp4`，1920×1080、60FPS、5189帧、86.483333秒、H.264/AAC、9,434,780字节，SHA256 `c4e443fe17adf0a966b202b3575b7b10c807692e2ab4de3573c8e4e2187f90ab`。同目录提供1920×1080及1440×1080封面、标题简介、SRT、制作工程、真实UI及数据证据、20个渲染关键帧和2个成片抽帧；共636个复制文件80,525,856字节逐哈希核对。
- 验证与保留：类型检查、独立语义复核、Mower文本排版、成片首尾抽帧、全片解码及规格检查均通过；旁白WAV SHA256仍为`db469e06f757b9f2154a305bda3c2cecdefeba6c5a18b90db9cf26445efd3855`，旁白JSON/SRT未改，未因Mower补充调用TTS。最终响度-16.10LUFS；AAC的-40dB检测记录N18内一处0.703秒自然停顿，画面持续交互，无额外尾部填空。既有248个媒体文件逐SHA保持，备份及交付校验在上述工程/素材目录。无业务源码、安装、用户练度或排班改动；Git/PR及Tools同步不适用。

# 2026-10-25 自动排班计算式优化（主线与本地安装已交付）

- 最新交付范围：用户于2026-10-26明确授权：确认可合并后合入main，并更新 `D:\Tools\R.I.I.C-Calculator`；本条取代此前仅本地提交、暂不推送/合并/安装的限制。沿用 `codex/auto-roster-two-stage-20261025`，以已验收代码 `c1626ff` 和文档候选 `0ccca23` 为起点，远端main复核为 `89070dc`。保留原有UPDATE_PLAN两行本地改动及其他无关未跟踪资料。
- 本次交付计划：主agent独占Git、计划和安装；evidence审计负责只读核验冻结源码、4955项回归、构建及UI证据，merge-review负责独立复核最终业务差异和合并阻塞。复用 `scripts/sync-tools.ps1`，先ValidateOnly，再按实际合并源码/构建一致性备份同步并核对安装和用户数据哈希。备份及交付证据位于 `artifacts/auto-roster-release-20261026/`；备份候选ZIP SHA256与原始用户补丁已保存。普通PR合并，遵守平台保护，不扩大为新的仿真性能改造。
- 性能边界：本轮整体自动排班的两次完整仿真已验收；历史单表3+7天低于30秒的指标尚未在当前alpha/连续暖机路径恢复。最近只读定位的调度模型、暖机模式及metadata重复调用属于后续独立性能工作，当前分支相对main未修改这些仿真引擎文件，不把整体加速表述为单次引擎提速或全局最优证明。
- 2026-10-26交付结果：PR #31 普通合并，最终业务主线 `0aff92f0a1586887562ad5bdc3c3a3563e5b177e`；其Git树与候选 `7c724eb` 完全相同，本地main已快进。合并前Vercel检查成功，平台无额外必需检查且未绕过保护。独立evidence审计复核1728输入、1007构建文件、4955/1/0完整测试、UI/基准及备份，全部匹配；merge-review补跑8文件142项全过，无业务合并阻塞。交付文档修正后无业务源码变化。
- Tools安装结果：`scripts/sync-tools.ps1` 预览后备份1037个原文件，更新并逐项验证1008个管理文件，保留28个非管理文件，按原清单清理5个过期前端资源；安装清单SHA256 `026cb83bdb481b5721b2c8b493b7ef7801916ec6738bb6749c6e3fbb928268a0`。实际WebView2的403个文件另ZIP备份并回读校验，安装前后哈希全部相同；没有替换用户排班、干员库或启动器。安装来源为上述业务主线，后续交付记录提交不改变前端输入，无需重复构建或同步。
- 安装运行范围：内置浏览器通过独立localhost直接加载 `D:\Tools\R.I.I.C-Calculator\dist`，隔离导入432人测试库存，验证两阶段说明、72h默认采样与默认关闭深度比较，warning/error为空；此为安装前端加载与入口冒烟，未启动原生EXE、未重跑长窗口或真实游戏。截图及证明在 `artifacts/auto-roster-release-20261026/installed-ui/`，完整安装结果和可恢复备份在同目录的 `install/`、`backup/`。两行原用户计划及无关资料继续留在本地，不纳入提交。
- 目标与口径：以同条件完整仿真的日均加权产出F为最终标准，减少等待和CPU开销，默认不依赖第三阶段；保留实际持有与解锁技能、合法占位、用户锁定人员/位置及原有完整组合。允许重新设计算法，使用联合计算而非固定挑选若干预设整表。
- 用户最终暖机要求已落实：有明示数值过程的制造、发电、伊内丝线索效率等暖机正常计算，自动生成的暖机主班使用原生耗尽休息；裁缝、线索倾向等没有明示曲线的机制沿用最高档/固定模型，不加虚构暖机损失或自动耗尽要求。用户原有策略保留；同组按最早成员触发耗尽的限制明确提示，普通会被主班召回的暖机替班拒绝自动分配。
- 当前实现：单一合法初始表→完整队伍域→纯结构可行性剪枝→有限工休周期估值→核心覆盖DP与人员冲突分支→事务解码→至多初始/计算解两份完整F。枚举initial优先、各组/房/角色逐候选尝试轮转、完整模板优先；拒绝及重复也交还轮次。剪枝只删除已完整证明不能完成结构分配的类别，中断不剪。估值同样公平轮转并增量补齐兼容周期表；完整仿真以F选择，返回同输入已完成报告，无默认后置改写/隐藏重算。旧显式deep=true保留，默认false；旧候选数量字段只兼容保存。
- 领域边界：当前数学重分配支持赤金/作战记录、1–3工位完整主替制造组；多绑定、同房拆组、复杂跨房核心、固定外部引用等块冻结。用户原有组合的精确产品/成员和锁严格保持；内部生成的组合允许实际合法产品变体，须同固定外部核心、同支持组并有共同核心，释放变体不再需要的成员。未知技能不补成满练，未量化列不按零收益混入。G2固定外部环境、参考床与恢复条件，模型最优/上界不等于完整F最优/上界；预算结束仅对已量化子域报告，UI显示预算或范围限制。
- 模块与责任：主agent负责computedManufacturingRoster、smartRoster、策略接线、最终验证与Git；A负责manufacturingCrewValuation及数值迁移/中断检查；B负责crewAssignmentKernel/Search、manufacturingCrewFeasibility及oracle/基准/入口测试；D负责manufacturingCrewDomain、UI及文档；C独立只读审查。新模块均有独立测试，未扩张通用界面或共享收益引擎，未增加运行时求解器依赖。

## 已完成验证

- 最终整套回归通过：368测试文件通过、1原有跳过；4955项通过、1原有跳过、0失败，耗时2028.83秒。原有跳过为 `scripts/test-audit.spec.ts` 的审计报告生成用例，未新增跳过或缩短仿真窗口。完整JSON SHA `7b78fe1d317fd568e94517538c33d440659966d004e33a8c167dc6e3046aa84f`。1728个源/数据/构建输入在测试期间逐SHA保持一致，清单SHA `4345802f…`；1007个构建文件亦再次逐SHA核对。最终汇总见 `artifacts/constraint-model/main-clock-integration/validation/verification-summary.json`。

- 2026-10-26 用户提示主线产出计算已更新：本地main、origin/main及远端查询均为 `89070dcb29410de68364aca32556215de04c8b0d`。已在本地检查点 `a9b96e8` 后以 `c1626ff` 将该主线合入工作分支；main未变。相对起点仅变更Mower替班检查唤醒时钟、其测试和计划，逾期检查保留原截止时间并防止外层时钟倒退。两段计划均保留，用户原有两行仍未提交。C只读相容性审查无阻塞；G2不执行该唤醒路径，无需改公式。整合后3文件81项定向测试及类型检查通过。旧全套测试在重基线前中止，未形成完整通过报告。

- 15文件241项集成定向测试与 `pnpm run typecheck` 通过；其后枚举调度另30/30通过，旧40行对象oracle及963行完整字段集合哈希等价。C已审最终enum `10e1d6c6…`、valuation `f21523a1…`、结构screen `7f1ec4ea…`、wrapper `6ed9ccdd…`、smart入口 `a0847a89…`。
- 指派内核有24项定向、97个原型小域穷举和独立389个预算中断检查；结构剪枝29项及独立24个三组小域oracle；最终周期估值16项、11列与旧模型数值对照、独立154个预算切点。暖机与实际线索时间线、全局投影、实际技能阶段、完整双core同队、生成组合跨产品、锁/回滚、反序派发、F优先/未完成排除、缓存报告、UI取消和旧配置保留均有相应回归。证据范围不外推真实游戏。
- 新主线同口径正式Node基准完成，无第三阶段：89070归档原算法与当前算法使用同一请求字节（SHA5366548e…，包括旧branchCount=10；新入口忽略该数量），相同243布局、432人实际满练测试库存、seed42、gold无人机、默认权重、24h预热+72h采样，并发上限4。主线原流程F=99,266.666679、墙钟329.085s、CPU946.062s、11次引擎；当前F=99,866.666681、墙钟106.539s、CPU192.672s、2次引擎。单次观察分别为收益+0.6044%、等待-67.6258%、CPU-79.6343%。这是同机顺序执行的整体算法比较，不是统计保证或纯数学模块的贡献。
- 当前计算解和初始表的F只相差浮点误差，最终保留初始表；不能宣称数学分配已增加该案例的实际收益。最终表精确等于已独立审计的canonical `f87b03fc…`，实际持有/唯一性、布局、策略、物理及恢复约束已核。枚举350000列与估值预算未覆盖完整域，因此G的gap0不代表完整域或F全局最优。公共基准存compact报告，未伪造缺失的raw strict-income字段。
- 新主线基准在 `artifacts/constraint-model/main-clock-integration/`：main-89070-baseline与feature-current-run保留同请求、冻结引擎、源清单、事件与结果；当前源码指纹 `4bb547da…`、bundle `19bfb5c2…`。正式引擎分别11/11与2/2完成，计数complete，physical/recovery错误为空，search=null。旧88591口径的 `production-pipeline-v2-run/` 仅作历史记录（380.681→103.327s，CPU1127.235→179.454s），不混入新主线比较。原型失败/持平及6+2 CPU增加的历史结果均保留。
- B独立核账通过，报告为 `main-clock-integration/independent-audit/REPORT.md`（SHA f9577e01…）。归档commit/源清单/同请求、11→2实际引擎计数、最终初始表与完成事件/报告精确绑定均核实。旧十候选最高99800高于其最终99266，当前相对旧已观测最高只增加66.67分/日，不能夸大数学收益。当前G的gap0限于12799已量化行；队伍350000列上限、估值400万操作上限触发，非完整域/F证明。此基准锁集为空，锁保持由定向回归验证。
- 内置浏览器实测通过：主任务用IAB在独立 `127.0.0.1:9722` 导入432满练测试库存，默认72h采样、seed=-1、deep=false完成24+72h实际生成；显示99866.7分/日、排班校验通过和计算预算提示，控制台warning/error查询为空。独立构建1007文件清单SHA `53914e59…`；截图、AX及带证据边界的iab-proof.json位于ui-validation。未捕获原始Worker请求/实际随机种子，不将观察墙钟当基准；旧true兼容仍为单测证据。子任务先前Edge文件选择被工具停止的尝试未计作通过，随后由主任务直接IAB粘贴导入完成。原4182和用户其他origin未修改。
- 更正已留证：v1串行枚举350000前缀并未遗漏第三组，18个context均有非initial行，只截断最后备班context尾部；不得据此前缀顺序推断未改善的原因。新调度只改善预算分配，不以此宣称必然增加F。

## 保护与本地交付

- 修改前已归档源码与Git状态，`artifacts/auto-roster-two-stage-20261025/backup/source-head.zip` SHA256 `be5cded29f7aeafbcf9083f2407fd59b64226bb1ee75cd34e43fea671be50f85`；各暖机、domain、UI、入口和文档阶段另有逐项SHA备份。当前任务早期进展原文已保存至 `artifacts/constraint-model/production-validation/final-v2/UPDATE_PLAN.before-final-summary.md`。干员库、用户排班、安装配置、浏览器数据与Tools未覆盖。
- 本地交付：源码检查点a9b96e8、主线整合c1626ff及最终验收文档均保存在 `codex/auto-roster-two-stage-20261025`，最终提交由Git HEAD和verification-summary.json核对。类型、独立生产构建（原有大chunk警告）、结构索引、离线skill校验、完整回归和主任务IAB实际生成均通过；不以离线校验宣称新数据或真实游戏。整合前47文件备份为 `artifacts/constraint-model/main-clock-integration/backup/feature-before-main.zip`，SHA256 `88ae95b86f7f1938a839f344cee3b599bca7a5c607ab1246d72cba0a1f2f4ed0`。原有两行计划继续未提交，无关未跟踪资料保留；main/origin-main仍为89070，未远程推送、未向main合并、未同步Tools。

# 2026-10-26 替班检查唤醒时钟修复（源码与本机安装已交付）

- 目标：修复合法252排班在预热约16.01小时因替班心情检查将外层唤醒写回过去而触发SIMULATION_SAME_TIME_ACTION。保留任务对象、原截止时间、用户排班/干员库/安装及浏览器配置；不关闭中止保护、不扩大积分预算、不改变床位或心情策略。
- 基线/隔离：远端main核验为88591d0d8f33c97f90d975f0867a76fa3f7aea4c。原检出有其他会话自动排班改动，使用独立管理worktree和自有codex/mower-replacement-clock-20261026分支；沿用本项目专项分支及普通PR交付。test为其他批次状态，不修改或夹带。源码与私人输入备份及保留文件哈希见artifacts/mower-252-clock-fix-20261026/backup/manifest.json。
- 分工：主agent统筹计划、集成、真实输入/Worker验证、审查及交付；clock_regression独占src/scheduler/mowerSourceRuntime.spec.ts，先红回归；clock_implementation独占src/scheduler/mowerSourceRuntime.ts，待红测试确认后作最小修复；最终由未编写该实现的agent独立审查。两个工作包并行准备，实施依赖红回归，不争写共享文件。
- 复用资源：agent-dev-workflow与项目基建skill、DEVELOPMENT_WORKFLOW.md；既有mowerSourceRuntime/ReplacementCheck/RunLifecycle测试、calculationWorker与结果分块协议、scripts/sync-tools.ps1。诊断已在原检出artifacts/mower-252-diagnosis-20261026保存；原JSON不进入公开仓库。
- 验收：旧代码最小集成回归失败；已到期/过期检查不破坏已建立的外层单调时钟，未来检查仍可提前正常睡眠，原任务截止不改，推进后实际检查执行。覆盖替班失效/恢复、跨房安排、普通与alpha路径、原有暖机/回班和任务生命周期。真实原JSON以新随机种子完成72h预热+168h采样；类型检查、必要全套测试、独立构建、结构/skill校验及实际浏览器Worker验证。只报告模拟与安装证据，不当作真实游戏验证。
- 交付：固定最终候选、独立审查及验证后普通PR合入自有main，拉取实际主线核对源码树；使用既有脚本先ValidateOnly、备份再同步D:\Tools\R.I.I.C-Calculator，核验管理与保留文件哈希及安装运行。原工作区不切换/重置、不覆盖他人改动。
- 已完成修复：只在替班检查同步时将已到期任务对应的候选唤醒限制到当前时刻加既有最小clock step，再与原runReturn比较。保留原检查任务对象与时间；到达既有唤醒后不重复后移；未来任务仍按实际截止提前长睡眠。
- 已完成验证：新增7项行为回归；旧表达式内存对照有5项失败，最终定点4文件104项全通过。独立审查未发现阻塞问题。类型检查、独立Vite构建、结构与22文件/62引用skill校验通过。原JSON新随机源运行完成72h预热+168h采样；实际浏览器导入原文件亦成功完成240h，UI90.55秒、观察168h、报表可导出且控制台无错误。完整回归354个文件通过、1个原有跳过；4712项通过、1项原有跳过、0失败，耗时1641.75秒。修复代码与独立审查、类型检查及构建时字节一致。
- 证据：本机artifacts/mower-252-clock-fix-20261026保存原输入/源码备份、旧行为失败与最终绿色测试、独立审查、完整仿真报表及浏览器截图；私人原排班和浏览器报表不提交公开仓库。实际PR、合并提交及安装核账见下方最终交付记录。
## 最终交付记录（2026-10-26）

- 源码：自有[PR29](https://github.com/Panda-Panta/R.I.I.C-Calculator/pull/29)普通合并为2885e6fa748c1619e34f92bfa5da139dc7fca959，已拉取并安全快进本地main。主线整树65e6ff704c6b0a2b644d3fea552463bab0be71b8与最终候选1ccc4bd93b1df32bfba87212773c9543ad847336一致；最后仅补记验收文档。修复源码SHA256为7230f04092115f5a79a79a834410aad865754bf48d82cf6bb39260761646cdfc，测试为a4a712388f726231b6e4697655bee808d5598bc1b7e49a2aafbc835d1df72dba。原任务时刻和中止保护未改变。
- 完整验收：354个测试文件通过、1个原有跳过；4712项通过、1项原有跳过、0失败。类型检查、独立Vite构建、结构与skill校验、独立定点104项复核通过。JSON reporter将纯跳过文件标为passed，文件通过数按CLI区分，不记作355个实际执行文件。
- 安装：既有sync-tools.ps1先ValidateOnly后备份更新D:\Tools\R.I.I.C-Calculator。1008项payload逐SHA256一致，1010项manifest含2个保留原生文件；写入1009项含manifest自身，安全删除4个旧管理资源。旧安装1037文件完整备份并复核；28个未覆盖文件（26非管理文件+2个既有原生文件）保持。用户WebView档案403文件、88468294字节逐哈希未变。安装SourceCommit为2885e6f，SourceHadTrackedChanges=false；本段纯文档补记不改变已验证程序，不重复构建或覆盖安装。
- 真实输入与运行：原252二赤金JSON SHA256 08c179dd8e284c7e09aa48cc7728158496215bce39705d90eac49df55ce8cbbe保持不变。源码、候选浏览器、实际安装dist浏览器三次各用新随机源，均成功完成72h预热+168h采样。安装实测直接读取D:\Tools\R.I.I.C-Calculator\dist，seed=3659976305，elapsedHours=240，observedHours=167.99999999238412，UI123.82秒、控制台无错误；通过界面保存报表和截图。保留正常历史换班等待诊断，不将有限窗口成功解释成所有策略或真实游戏验证；本轮未重新验收原生EXE窗口。
- 隔离与证据：原自动排班工作分支未切换、未重置或覆盖；22份既有修改文件核对时20份哈希相同，UPDATE_PLAN.md和docs/automatic-roster-search.md在其他进行中的工作期间变化，本任务保留其当前内容。备份与证据保存于本机artifacts/mower-252-clock-fix-20261026：源码ZIP SHA256 be5cded29f7aeafbcf9083f2407fd59b64226bb1ee75cd34e43fea671be50f85，安装全备份见install-final/backup，独立核账见installed-file-verification.json，实际浏览器见installed-browser-proof.json和installed-browser-report.json。私人输入/报表不提交公开仓库。
- 远端状态：PR29最终Vercel预览检查通过；合并提交2885e6f的[Pages](https://github.com/Panda-Panta/R.I.I.C-Calculator/actions/runs/40285862907)已success，[Release](https://github.com/Panda-Panta/R.I.I.C-Calculator/actions/runs/40285862854)在2026-10-26 07:40 UTC仍为in_progress，未把本地安装成功代记为云端发布完成。
# 2026-10-25 Mower 全量审查与差异修复（源码及本地安装已交付）

- 当前检查点：已按用户批准的“以原生调度为准，共同错误一并修复”完成已核实差异修正、普通PR合并及Tools安全同步。修复前627/627受控代码阅读覆盖、4705项通过/1原有跳过、类型与构建、候选及安装两次新crypto实际Worker有限窗口、安装与数据保留独立核账均已闭环。保留个人心情、理想跑单等特殊要求及GameData v078；原生默认普通调度来源核至0c321，不声称所有模式、所有输入或真实游戏等价。远端Release的实际进行状态单列，未代写发布成功。
## 最终交付记录（2026-10-25）

- 源码：自有程序[PR26](https://github.com/Panda-Panta/R.I.I.C-Calculator/pull/26)已普通合并为`e9888d2efce109f37eb8a541c7266bfcfa6ddc07`；已fetch并安全快进，主线整树`4a2ba01c91cab277beee717c2d55febf79f1e196`与终审候选`5ade4d27012beb47adc39b17d6d379b7edd25a6d`完全一致。1741文件运行核心SHA256仍为`ab93699216b45e0d7879454bc1295aa210b445a81a90b272fb99d49b5b146e66`，与完整测试514f406、构建1eba273相同；最后仅来源与交付记录变化。结构索引核验通过，本段补记不改变程序或skill字节。
- 完整验收：355测试文件、4705项通过、1项原有跳过、0失败，类型检查及1007文件独立构建通过；完整原始JSON的内部837 suites与文件数分开计。之前并行组合两项超时和RPC错误、4ed实际失败窗口原件保留；相同fixture、参数、断言和预算在最终全套串行组合通过，不据此断言旧超时唯一根因。证据为本机`full-tests-final-approved-serial-summary.json`及`integration-review/release-validation-binding.json`。
- 安装：先`-ValidateOnly`后由现有`sync-tools.ps1`同步`D:\Tools\R.I.I.C-Calculator`，安装SourceCommit为e988。1008项payload逐SHA256一致；当前manifest为1010项，另含保留EXE/README；写入1009项含manifest自身。备份1036个原文件逐哈希匹配；28个未覆盖保留文件=26非管理文件+2原生文件，均保持。旧5个哈希资源按原管理清单和原哈希安全删除，目标共1037文件。脚本日志将28统称unmanaged，最终独立核账按26+2解释，不把排序或计数口径差异写成文件损坏。预览、备份、结果与独立核验分别见本机`install-preview-final/`、`install-final/backup/`、`install-final/sync-result.json`及`integration-review/release-installed-review.json`。
- 内部浏览器实测：按用户本次要求，独立loopback加载安装目录真实dist及Worker，新crypto请求`d13e7d62-9b9d-49fe-82cb-cc219b59894c`正常UI完成72h预热+168h采样（UI73.95s，完整捕获87.081s）；原始三赤金JSON哈希7703b7f0、隔离满练度、82权重及原advanced保留，无历史request/seed回放。独立重建23495段/71名干员工休/34218条账本，普通疲劳工时0；3个配置工作狂全样本零心情在岗。12次延后均有解除记录：暖机7次无导出物理见证，采样5次有完整下班事件见证；无期末失败或历史任务异常。泡泡/火神两替班末尾仍有22.647心情、无槽约18.209h的观测，不能把它当成旧普通主班回满gate失败，也不宣称所有闲置或等待为0；薇薇安娜末尾在宿舍恢复，絮雨/斑点在岗。最终队列/latch未导出，未执行真实游戏或设备验收。证据见`runtime/independent-installed-review.json`、`runtime/installed-ui-proof.json`；原wire完整保留。D工程本次runtime截图展示收益、第二周期T+24~48h及设施分道。
- 桌面与用户数据边界：EXE及隔离WebView子进程启动已观测，实际临时user-data-dir已核实；Computer Use未获准访问该原生窗口，未记作native UI通过，用户明确转内部浏览器后按上述真实安装资源验收。仅本次自建EXE进程、临时tab和11567服务已关闭。真实用户WebView档案403文件逐SHA256与安装前完全相同（aggregate `01f4914d5fa7c93f6df85ce3b6a5d8d560e3be3141b3650836e37231cc703c4f`），没有导入用户干员库或改写原始排班。D原工程安全快进至e988，原有两条未提交计划说明已恢复且stash与原文备份保留；27857未跟踪条目名称/类型/大小/mtime一致，Git更新路径与其无碰撞；未声称其4GB文件或内嵌repo已全量哈希。见`userdata-final-preservation.json`、`native-smoke-result.json`及`original-checkout-main-program-merge.json`。
- 独立skill：[PR2](https://github.com/Panda-Panta/arknights-riic-mechanics/pull/2)已普通合并至`cd9e9dc1c29c34f2a371a7cd88e26da4af3bb72c`，实际main的23文件逐字节等于计算器；22有效载荷/62相对引用及E0/E2离线查询通过，package SHA256 `315a735ebcf210daa45a033dfb6a36dfafe85edf8b88c2a84fb7c87e0af409f2`。D工程`artifacts/mower-parity-fixes-20261025/release/arknights-riic-mechanics-cd9e9dc1c29c.zip`的23个成员、CRC及哈希已核验，ZIP SHA256 `492cda9c44c2aee7ba90cd0a08465c8e24594c37afb4cecb393fc54c5ede66b9`；不宣称所有agent平台已实际导入。最终联网结果2026-10-25 11:18:58 UTC全部五类stale，普通原生调度0c321增量的独立核查另列范围，GameData继续v078。
- 备份与远端状态：原源码1893文件备份ZIP `c9439df19c9e80db4d68624b29b20fa596b754fb133b41af00dc42181ca061d5`、物理恢复补修前1922文件备份ZIP `ca95ce5db90ddf7bf12a534ed5cb3d6f2383b53dd1d482e2239cbe717c8f1d31`、独立skill前态ZIP `16335f03eba07c5349e80ac9ff64ee351c1e00f6510f29fbe9996da0ee5ce52a`及上述安装全备份均保留。合并提交e988的[Pages](https://github.com/Panda-Panta/R.I.I.C-Calculator/actions/runs/40188909043)已success，[Release](https://github.com/Panda-Panta/R.I.I.C-Calculator/actions/runs/40188908978)交付观察时仍在执行，不把本地构建、已同步或Pages成功代作云端发布成功。本段通过普通文档PR补记；安装继续标记实际制品来源e988，后续仅交付文档的主线须核对运行核心不变，不为相同程序重复构建或覆盖安装。

## 候选验证与历史过程

- 最终完整验收：full-tests-final-approved-serial-summary.json绑定514f406与1741核心ab936992，全套采用单worker串行，原fixture/参数/种子/断言及超时预算均保持。此前4703通过/2超时/1跳过及onTaskUpdate通信错误原件保留；失败两文件原预算复核11/11通过，本轮完整组合中也通过，未把先前失败改记全绿。实际Worker3ba975c4新随机请求完成240h，23214段/71人工休/33641账本独立核对通过，普通疲劳工时0，3工作狂按配置全程零心情在岗；9延后全resolved（采样5有事件见证，暖机4仅有解除记录）。最终queue/latch未导出，不声称为空或所有输入无等待；未执行真实游戏/设备验收。
- 最终来源：f19→0c321的7提交/58文件已由ordinary和mode两包独立增量核验，原文及Git blob固定，15条件AST及普通路径检查通过；内置vendor净变化0，新增默认关闭的预测期限/严格确认不引入本地隐藏开关。独立skill仅更新规则/来源说明，GameData保留v078；最终联网检查2026-10-25 11:18:58 UTC整体stale，GameData、工具箱、PRTS及两类Mower固定范围均取得结果且与旧固定字节有变化。最终package315a735e对应freshness-release.json；此前unknown原件保留，不能把时效检查写成全部数据最新或普通路径未完成审查。

本节后续过程记录保留各自候选和时间，当前完成状态以上述检查点及最终交付记录为准。

- 本轮续接分工：父独占批准口径投影、Git、完整检查、构建、真实UI及合并/安装；surfaces只读独立审核9份docs/manifest与批准口径一致性并绑定最终哈希，不重复128项；engine-output reviewer接续覆盖账本与新Worker可逆报告/任务等待独立审计，不生成或回放历史请求/seed。生产三文件9d754/3ccad/0d931保持技术冻结，既有个人心情、理想跑单等特殊要求和GameData v078继续保留。
- 共同排班修正口径（已确认）：补核官方f19内置vendor及Git blob，物理恢复、协调重试、普通回班门槛和alpha额外纠错等共同差异按原生普通排班修复；启动/尾部/优先读单属于最新原生调度移植。用户已在统一答复中批准全部已证实共同错误修正并登记本地差异，不再限于先前5类公式。正式回执保存于shared-builtin-scheduler/scope-decision.json，官方原文/URL/SHA/Git blob和alpha观察在同目录，其他固定原文在integration-review/final-coverage-upstream/。不宣称与内置演算完全一致，既有特殊要求继续保留。
- 4ed整套与真实场景边界：4ed82c8完整354文件已353通过/1跳过、4699项通过/1跳过，类型及1007文件独立构建通过。真实UI新crypto请求4b2e841e/seed1359695798却未验收：3条期末回班失败、17延后中2未恢复，完整原请求/wire/audit保留；不回放历史请求，也不把结构/账本正常当成整场成功。独立轨迹显示VV整个72–240h闲置15，絮雨离床后105.46h闲置22.74，斑点58.20h闲置22.15，报告未导出最终队列，不据此宣称永久死锁。此表无备表及自定义心情上限，跨表carry及仍在床恢复0不是现有证据的直接解释。
- 统一权威核账：integration-review/final-coverage-authority.json逐项固定原25+新增7项及12份官方f19内置原文；原25分类为5共同公式、9非公式原生/内置差异（8共享遗漏、1强制读房I/O适配差异，后者不称游戏错误）、2内置已处理的本地缺口、9本地产品问题。新增7项均按原生规则移植，与内置实现有差异。用户统一选择以原生为准，共同错误一并修复；后勤参考和来源清单使用这一已确认口径。最初627完整代码阅读记录依旧有效，来源权威分类与代码阅读覆盖分开报告。
- 回班补丁技术闭环：Source9d754034、ReturnDispatch3ccad880、CompletedDeparture0d9316b1三份正式文件已冻结。迁移保持47cases与原参数，原5保护块和fixture全文相同；新spec6/6、旧gate新测试10红37绿（另2metadata例两版均绿），类型通过。surfaces独立128唯一测试全绿、0新增实现finding，终审final-fix-review.json SHA256 f6dc712efbfc07d5ebd1935fe2e4ff51886cbe9bb55a29bb5a7f56e8a23a4020；已披露admitted/retained任务可低于成员上限续行、正常generated full规划仍约束的边界。补丁纳入本轮批准候选；新候选完整测试/构建及新随机Worker窗口不沿用4ed通过证据，本轮冻结后重做。结构索引及候选skill离线清单检查通过，独立skill PR2尚未同步这批未提交说明。
- 最后覆盖续接：final-coverage.json SHA256 d3dec4ed7160a2030f61a53870e7ba29d47eaa4c1dff4d154a3cf1cc60a69422，authority最终SHA256 c6be0e68f3742969cd46bcec68a45976e13f503f48d508ebbecfd7e3fae8be6d。627基线401 raw不变、166仅换行差异且与668 Git blob逐项证实、60实际内容变化均由独立当前全文或完整delta接续；PR发布101路径与远端逐项一致，当前含补修103路径，src/scripts92项无审查或哈希覆盖缺口。核心1741文件SHA256 ab93699216b45e0d7879454bc1295aa210b445a81a90b272fb99d49b5b146e66，相对4ed仅三份已审正式文件变化；9份docs/manifest已投影用户批准的统一口径，本轮冻结后重新绑定当前字节。临时7140旧候选服务已核PID32064及命令/端口归属后停止，三个本轮临时浏览器页已关闭；失败wire/轨迹及D目录runtime/failed-integration-result.png保留，未触碰用户运行实例。上述为确认前保留状态；统一口径现已获准，继续本轮冻结验证与交付。
- FINAL-RETURN-DISPATCH-001：两位独立机制审查确认本地SourceRuntime在普通alpha dispatcher额外调用confirmMowerGroupReturn，对SHIFT_ON/SELF_CORRECTION/RE_ORDER及retained任务一律施加回满确认并长期保留失败。f19普通dispatch/prepare_group_shift/prepare_shift_cycle无此gate；相近校验仅在可选test_mood_calculation模式tap-confirm，且排除retained。固定conf.py:614默认false、operators.py:870–876模式选择已按Git blob核验；本地没有该可选模式，连续物理心情积分不等于它。授权runtime作者独占SourceRuntime.ts与新增mowerReturnDispatch.spec.ts，删除该额外caller、无调用私有helper及仅为它存在的imports；不修改同源GroupRecovery Workers/Deadline/latch、preview具体task+slot证明例外、显式restInFull/个人上限、任务身份时刻、时钟和预算，不新增默认true模式。先用公开短state反例验证正常/保留任务遵循原生caller，并跑现有生成deadline/显式full/proof保护；确需迁移其他旧oracle时先逐项说明，不盲改。surfaces独立终审；父在新源码冻结后用新crypto请求验收并重新完成必要整合检查。原文件d293已包含在逐项校验的bdb源码备份，4ed提交和完整源快照另保留准确前态。
- 回班caller测试分工补充：search agent独占mowerCompletedDeparture.spec.ts，按f19普通/可选预测/retained范围迁移明确依赖额外dispatcher gate的注入式旧oracle；先核真实旧失败，再改为同一情境的原生caller或实际metadata/deadline行为断言，不删除测试、降低预算或改公共输入。162/264/338/406/471等真实离宿、个人上限、具体位置请求及preview proof保护保留原断言；显式full规划与召回约束仍按同源helper验证，若受影响先报告，不一概迁移。runtime作者不改此文件，仅SourceRuntime和新增ReturnDispatch；surfaces统一独立审查两份测试与生产delta。父继续独占文档/结构、整合及交付。

- 最终长测补审 PHY-01：bdb80f4 的完整测试在旧截图表暴露切表后的物理位置分类接缝；鸿雪实际驻留 dormitory_4_2 且心情22.8310911726在184.805至188.836小时不变。该槽在新表由恢复床变成固定主位，实际干员仍保存在 bedOccupants；物理导数只从 positions+occupants / beds+bedOccupants 配对读取，遗漏跨表保留驻员。原生 f19 按实际 current_room 判断休息并在切表时保留位置，故应修复物理读点，不能删未来任务或修改时钟来掩盖。已中断并保留这次全套（344文件通过但未完成，不计全绿）；1922受控文件备份逐项回读通过，candidate-before-physical-routing.zip SHA256 ca95ce5db90ddf7bf12a534ed5cb3d6f2383b53dd1d482e2239cbe717c8f1d31。主agent独占 rosterRuntime 的物理导数接入、回归及文档；runtime reviewer提供真实函数探针与读点清单，search reviewer独立核原生契约及修复，不修改彼此源码。先红绿验证切表固定/Free两方向、单次与批量导数、事件及实际心情推进，核对报告/恢复完成记录影响，再重跑旧截图表、完整测试、类型和构建；输入、旧夹具与预算不变，全部闭环后才合并和安装。
- PHY-01修复与复核：单项及批量物理导数共用实际宿舍驻员读法，兼容切表前后两个占位表；不改任务或时钟，不扩大固定床准入。新正式5例在旧候选4红1绿，修复后与原运行时/床位接管共32项通过；search独立原捕获态3红转3绿，加相邻4例及正式5例共12项通过；runtime独立两捕获态恢复下界从0变2/h，一分钟物理心情22.831091→22.864425，宿舍投影及物理maps不变。源码冻结d833e59cac6ca191be32a8ca1fa264000020e15c17a9fe71b27a51e09fcdb9c0；类型检查通过。原截图表第一组none/72+168小时已完成，余下长场景及最终全套继续，不能以此前被中断日志代替结果。此项为FINAL-SLOW-ROUTING-001；legacy完成记账/动作入口不属于该Mower源路径，报告restHours原已识别实际休息，未引入额外未证修复。
- 引擎保护基准迁移：8ccd完整测试已发现旧 `engine-protection.spec.ts` 仍固定2026-10-14的morale/operatorRules源码指纹；两文件分别包含本轮用户明确授权的中枢心情范围及技能阶段/同站条件公式修正，已有独立机制审查与数值回归。本次只更新这两项LF归一化指纹及授权说明；calculate.ts指纹和完整默认报告等价断言保持原样，不放宽保护范围。保留此次失败日志，独立复核指纹确实对应已审公式差异，再重跑完整测试；运行时代码、实际Worker构建和已完成原表输入不变。
- 完整整合结果与后续分工：8ccd候选全套已完整返回354文件（346通过、7失败、1跳过），4697项（4681通过、15失败、1跳过），日志/JSON保留full-tests-final-physical；不是全套通过。指纹失败已在3e00c9f由独立审查后迁移；其余14项分为表达式运行时错误口径5项、原生导出Trigger格式6项、相关配置恢复重试2项、旧九备用表长期疲劳1项。input agent独占前三个相关测试文件的语义迁移诊断（mowerAlphaBackupExpression、mowerBackupFacilities、workbench/validate），须用原生证据确认，保留其余原文/未知字段/完整语义校验，不改业务；runtime agent只读诊断mowerSimulationBoundaries及mowerSupportRefresh的有效配置与失败重试边界；search agent只读核对已有长期报告的实际疲劳与来源规则。主agent统一新确认问题、最小源码修改、独立复核及最终完整重跑，未证明的断言不放宽。当前不合并或安装。
- FINAL-RETRY-SNAPSHOT-001：原生f19的_task_failure_snapshot 543–571为EXHAUST_OFF或coordination_request_names非空的任务都扩充替班依赖及相关房间；本地只对EXHAUST_OFF处理，可能漏掉未开始协调纠错任务的实际候补规则变更。已获准由runtime agent独占mowerTaskFailure.ts及mowerSupportRefresh/mowerSimulationBoundaries两个相关spec，按原生字段和依赖范围最小补齐，增加纯替班变化正例与空payload END不唤醒反例；不得恢复全局conditions位图重试、丢原任务/时刻或改SourceRuntime等共享模块。父统一整合，surfaces reviewer独立核原生及回归；输入作者不修改这些路径。旧备份已包含该未再改变的模块及测试，3e00c9f候选留作准确前态。
- 末次整合闭环：11项输入断言迁移保持83测试，83/83及Python3.12原生11/11通过，等待输入独立终审。协调快照修复6432799e已获独立终审：作者6文件120唯一绿，独立正式48+探针13共61绿、原生AST边界8绿；不把邻接作者72重复算独立测试。旧长期golden的当前差异经完整输出核对：同公开原9副表、同mower-default、72+168h、seed42和120秒预算，歌蕾蒂娅疲劳0、菲亚50次、分数109128.5714373，守恒/6与8激活/原score范围/原文不变均满足。最终TaskFailure补丁前后整份报告字节相同，11实际源哈希前后稳定；该快照不是原生/游戏真值，单项修复因果未单独证实。父新增20261025结果快照、保留20261024原文件完全不改，正式测试仅切换快照引用，禁止放宽任何数值断言；独立审查及最终全套仍需完成。

- 暂停检查点：用户明确要求暂停，已中断仍在运行的实施/审查agent并停止本任务后台验证；保留全部源码、回归和日志，不回滚、不提交、不推送、不合并、不安装。原始627文件全量审查完成，25项主体修复及多数独立审查完成；条件值/动态依赖接线与最终独立复核仍待收尾。Unicode15离线名字库已完成84项测试及182671个Python3.12原生案例对照。最终全套测试、最终类型检查、候选构建、正式浏览器Worker运行和Git/Tools交付均尚未完成；中断的测试不计为全量通过。继续时先核对工作树与最后各agent结果，再冻结候选验证。
- 继续检查点：用户再次明确继续；分支、HEAD及原有修改已核对，沿用既有开发与领域skill、备份和授权。恢复条件值作者、parser作者及三个独立审查；Unicode作者已完成并冻结。重查Mower alpha发现`f19abfa3a53489d018c6eabd115b6cb68afcdc66`的新心情缓存/读单增量（21文件），另派未编写该部分的agent按完整补丁和本地可达调用链核对；不把纯设备优化或已明确的理想跑单模型差异当缺陷，也不漏掉真实新调度契约。新增Unicode固定数据及许可按字节保留，避免Windows换行转换破坏再生成校验。

- 目标与边界：先完成当前受控源码全量审查，再修复25项已证实问题。审查627/627文件（284实现、343测试及辅助）均有完整阅读记录，无遗漏、无源码哈希变化；这是文件级审查覆盖，不等于所有输入/分支或Mower完整设备循环已验证。固定原生及内置演算来源 alpha `94a49b4c78bf03f30007f9384b4163630f8da98d`；修复中再次核对发现新head `0c3504a8a2394e17b1c93fe55571a2c4b1cfe136`，已逐项检查27文件增量，仅设备/设置范围，本次排班、恢复、计划schema及内置演算文件不变。审查证据保存在原检出目录 `artifacts/mower-parity-audit-20261025/full-scope/` 的覆盖台账、9份分域报告及原文/探针中。
- 授权口径：用户在本轮明确选择“同时修正共同公式错误，作为明确保留的本地修正”，故5类双方同源公式缺陷一并修复并登记本地例外，不伪称这些错误原本是落后于Mower。个人上限初始化（菲亚不强制16）、无未完成训练计划及原生字段保留、理想跑单/维护过滤、低级裁缝三级峰值、无效显式单回不改投、具体任务位置已证明回班例外继续保留。孑队列模型问题未获确认，历史启动脚本不属于本次调度修复，均留作独立待办。
- 基线与备份：原检出 `668a18628747bde46b1dbdcf786c8c10917530be` 位于 `codex/mower-absent-recycle-20261024`；原有UPDATE_PLAN两行修改、未跟踪资料及用户配置原样保留。1893受控文件已逐项ZIP回读校验，备份 `artifacts/mower-parity-fixes-20261025/backup/20261024T194830Z/source-before.zip`，SHA256 `c9439df19c9e80db4d68624b29b20fa596b754fb133b41af00dc42181ca061d5`。使用应用管理的隔离worktree与自有 `codex/mower-parity-fixes-20261025` 分支，继承此前两笔缺省回收站修正，后者不冒记已交付。依赖从锁文件离线复用缓存，未更新锁或依赖版本。
- 模式与归属：个人模式，主agent统一计划、共享类型、生产计数、原生来源、结构/skill、集成验证及交付。A复用床位审查agent，独占AlphaDorm/Candidates、DormAssignment/Recovery与新额度模块及对应spec，修复绑组额度、单回前位/固定互换床、附加列候补层级4项。B复用运行时审查agent，独占SourceRuntime、TaskFailure/Queue、TodoTask、ReplacementCheck与对应spec，修复个人下限、休满提前量、失败服务门控、无关条件重试及观测复用5项。C复用输入审查agent，独占backupExpression/Plans及条件查询辅助、Mower JSON导出、backupPlanHelpers/Editor与对应spec，修复schema/语法查询/异常域/任务槽位4项。
- 并行实施续：D复用引擎审查agent，独占engine/globalContext、operatorRules、orderCapacity、morale与相应spec，修复技能阶段、料理、拉普兰德容量和提供者设施范围4项。E复用界面状态审查agent，独占两个计算/生成composable、store替换计数、GlobalReplaceModal/RosterPosterModal与对应spec，修复旧结果覆盖新编辑、旧收益失效、碎片海报及影响预估4项；不得改C的导入/编译接口。F复用大型UI审查agent，独占ScheduleTimelineGantt及spec，修复事件导航、光标坐标、分卷越界3项。主agent独占simulator/productionScore及必要productionTimeline/类型与spec，修复切配方碎片计数1项。所有子agent不得Git/安装/递归派工；共享接口需要改动先协调。
- 验证：先将已完成探针转为会在旧候选正确失败的回归，再最小实现并跑对应文件；保留红/绿日志，不扩大超时或篡改冻结旧fixture。统一执行类型、全套Vitest、独立构建、结构及skill检查；审查由未编写对应模块者承担。暂停前覆盖采样和普通全套均被中断，日志保留，不能记为全量通过。本轮修复后统一重跑，定点次数不累加冒充一次全套。
- 独立复核闭环：床位额度接入显式选人及实际Free路径；SE-F04额外发现零心情德克萨斯仍同站时，容量、效率与心情三层条件不一致，已按同一物理存在条件修正，新增12项先红后绿，21文件503项复验通过，独立审查5文件156项通过。其余宿舍/运行时/界面审查无未决问题。输入审查追加的arity短路、动态查询参数和仅副表建立训练室容量已修正并对照原生；继续补齐已证实的安全字面量、索引、转义、字符串格式化及整数/浮点语义，不用新增“非完整Python”声明代替修复。
- 条件模块续分工：C独占backupExpression的词法、语法、原生AST/资源估算及输入接线；已完成宿舍包的A接独立backupExpressionValues及spec，提供安全值运算、BigInt、转义、Bytes/Complex及内置函数，双方锁定接口。主agent补搜索的条件错误诊断准入并复验，正式收益保留警告、未知诊断仍拒绝。第一次修复全套在追加问题发现后由主agent主动中止，exit1及`full-tests-review-increment-interrupted.log`保留，不计全绿，待最终候选冻结后重跑。
- 来源时效：领域包已核对来源；直连GitHub失败使自动检查为unknown，连接器补查GameData当前head为`fe7d8d05edc36cf5678a24bfe9e84e891f6cf7ad`，工具箱资源和列出的PRTS页面已推进。本次保留明确标注的v078快照，不将模拟修复伪称游戏目录更新或全包最新；来源原文、Mower增量和时效日志分开保存。
- 最终增量：f19a启动读单及观测复用实现后，独立审查确认整批读单首站异常未保留独立刷新且跳过后站；按原生AST和正式运行轨迹补逐站失败隔离。新startup完整模拟测试的交易房误配仅修正本轮新增fixture的两行设施类型/产品，保留原失败记录，未改历史原生fixture、预算或断言。因这项确认问题中止的全套日志独立保留，不计为全量通过；修复冻结后重新执行完整验证。
- 优先边界补查：逐房读单期间会跨入严格释放的一分钟保护窗，现有phase不等价于原生逐房前重查；独立反例由真实心情上限/保护规则生成任务，普通1秒I/O即可触发，未假造任务或证明实际截止超时。作者先在artifacts准备最小补丁及回归，等待当前冻结源码全套结束后再应用；补齐逐房保护、未读刷新责任及稳定次序，按职责复用领域模块，保留理想跑单和无训练约定，不扩大物理模型。
- 长测诊断：冻结acbabbb核心源码的全套已完成341文件及原配置跳过，但确定性两次168h用例持续CPU、超过既有20min预算，已中断并保存源码、CPU样本和真实队列/时钟，不计全量通过或死锁。秒级反馈证实微秒错开的任务有O(n²)预演克隆放大，尚不等于整段CPU归因。原生/本地13个局部分支对照确认alpha换班后副表生效时，多调用一次force纠错并锚到前1us；原生94a/f19均无此调用，后续正常规划也因立即任务门控。主agent独占TaskExecutor及spec，先红后修，仅去除alpha额外纠错，保留旧默认契约和用户精确回班例外；未宣称这就是353任务积累唯一原因，不扩预算或改正式输入。
- 最终冻结：新增Tail模块及共享准入/metadata前完成边界、TaskExecutor alpha分支均已独立复核；38项生产源码、37项测试和5项支持数据的最终审查哈希全部匹配。1738项核心文件总SHA256为`04cf0a51775b75886b73bd59c439df17208ec6c0f3bd903a60a52f8d01300bbd`。两项旧spec使用原生不允许的room/upper_limit属性，已迁移为合法组心情循环及明确权限拒绝，全部回滚/合法未观测依赖断言保留；独立41项和原生5项通过，业务parser未再改动。
- 早期候选验证（历史）：最终组合候选的原“两次168h精确回放”正式测试190457ms通过，参数、断言、种子及20min预算均未改变；单独TaskExecutor增量的旧接线隔离测试中止，不计最终通过。未实施无收益的克隆快路径。完整新全套仍在收尾；最终类型检查、生产构建、结构和skill离线检查通过。构建1007文件绑定上述核心，Worker SHA256为`d3604e8150ee76aedf9bb61031de410a194a02e185d57942c7d36091e7aa1414`，保留既有大分包提示。
- 原文浏览器验收：未改`252三赤金.json`（SHA256 `7703b7f06c59fdfc343e7edb04fb9339934388c3a7dd00b28b4c9219a04c8014`），正常页面产生新crypto请求，完成72h预热+168h采样；可逆报告值、请求和实际Worker绑定。21680切片无重占或越界、时间/账本复核通过；14条延后记录均resolved（11条有采样期物理事件佐证，3条在暖机期）。期末未报告非协调保留失败；仍有历史异常和非工作狂疲劳占位，完整终态队列未导出，不能声称队列空、无疲劳或真实设备验证。真实页面收益与甘特图周期导航已检查，独立报告无阻塞项。
- 联动与实际入口：覆盖同站/全局、技能阶段与心情、共享绑组/候补/回满/个人上下限、任务保留及服务、主副表schema及新旧输入、产品切换/库存/产出评分、编辑过程中计算状态。保留原OneDrive文件，以新独立请求和新随机种子通过正式Worker核对近期失败表，记录窗口与期末保留失败；不回放旧请求，不以改表/增预算掩盖问题。真实设备和全部外部状态保持未验证边界。
- 交付：最终候选审查及必要检查通过后，在自有仓库普通推送并PR合并；核对实际main与候选源码树，再按现有sync-tools脚本先ValidateOnly、备份/哈希安全同步Tools。保护真实干员库、主副排班、浏览器数据与安装配置。不向外部Mower/fork推送，不强推、不绕过平台保护；外部权限/运行实例或故障阻止的环节如实记录，已授权动作不增加例行审批。

# 2026-10-24 OneDrive 最新排班兼容与运行核验（进行中）

- 目标：检查 `E:\OneDrive\Mower` 当前 10 份 JSON 和 10 张配套图片；以文件修改时间最新的 252四赤金及同批更新表为重点，验证导入、主副表/高级设置保留、编译、实际安装前端 Worker 完整演算及报告健康。保持原表、候补、策略、用户练度和安装配置不变；无已证实问题不改业务代码。
- 基线与保护：源码 `10b5c989f4175bd13edc12cc8be90dcf25207dff`，main 无 tracked 修改，既有未跟踪资料原样保留。源码归档 `artifacts/mower-onedrive-check-20261024/backup/source-before.zip` SHA-256 `57fbe95d78f8597320545a457cbffe7ff2e454a05fd496f6f8601d88d23d5743`；20 份输入已只读复制并逐项核对 SHA-256，清单见本任务 `input-manifest.json`。
- 模式、边界与归属：个人模式；主 agent 负责计划、真实浏览器/Worker 演算、报告核验及必要集成；输入兼容 agent 独占本任务 `import/`，检查 10 份 JSON/QR 往返、编译和警告；安装审计 agent 独占 `installation/`，检查安装清单、源码/制品对应及相关运行约束。两项独立检查并行，不操作 Git、原始 OneDrive、安装配置或递归派工。
- 复用与验证：复用 `mowerJson.ts`、`mowerQrCodec.ts`、`scheduleSimulationBridge.ts`、正式 calculation Worker 和现有安装清单。每次真实模拟生成新的随机种子，不回放历史请求；先做 72h 预热+168h 采样，再按结果对最新表扩大窗口，记录窗口、参数、警告、失败任务、等待及报告守恒。全员最高练度作为隔离验收假设，不覆盖用户干员库。测试只证明当前输入和观察窗口，不能保证任意排班或真实游戏无错误。
- 交付：先完成检查并留存本地报告；如确认业务缺陷，另在本段登记复现、独占修复路径及必要回归，再遵循项目修复 PR/主线/安装流程。当前不因只读检查重新构建或同步安装；结构未变时仅校验现有索引。
- 已复现缺陷：4 份原文无 `recycle` 的旧表被缺失房间分支自动补成3级，造成设施等级总数多3、虚构120%回收效率；`import/absent-recycle-reproduction.json` 与4/4失败红测固定证据。已转现有 test（与 main 同基线）修复；输入兼容 agent 独占 `src/workbench/compat/mowerJson.ts` 和 `mowerRecycle.spec.ts`，只修缺省回收站并补下游回归。主 agent 负责构建、真实演算与交付，安装审计 agent 负责独立审查。修复提交按项目要求使用自有 `codex/mower-absent-recycle-20261024` 分支、普通 PR 合并后安全同步 Tools。
- 2026-10-25 接续：回收站业务候选 `7eae7c4`，测试期待迁移候选 `668a186`；类型、1006文件独立构建、结构/skill检查、安装同步预览通过。输入agent相邻3文件76项、独立审查5文件66项通过；保留旧设施期待的失败证据。正式界面最新四赤金240h完成；真实Worker run-1四赤金完整审计通过，仅期末深海等待0.76997h，保留右删失边界。
- 新现场：run-2三赤金240h实际失败，四项 `MOWER_PENDING_TASK_FAILURE` 及多组长时间未恢复，原始gzip、请求及新随机种子已保留，未改原表或回放请求。其余8表按新独立请求继续检查。scheduler_diagnosis独占本任务 `scheduler-diagnosis/` 只读分析保存报告与调用链；recovery_probe独占 `recovery-probe/`，允许一次新crypto种子的0预热+48h诊断并以仅内存插桩捕获早期现场，禁止改业务/Git/安装。明确该新短窗口不是旧seed回放，也不代替正式240h验收。根因确认后再登记最小修复路径；当前不合并或安装已知有演算失败的候选。

# 2026-10-24 最新 Mower 机制导入（源码与安装已交付）

- 来源：固定 alpha `84e3926c0f36045d7baeb1ac050f815b40952d6d`；从初始 `ae9fc322` 核对后纳入后续两项机制。2026-10-24 00:07 UTC 再查该机制范围为 current，GameData/工具箱/PRTS及历史回收范围仍有 stale；本轮保留 GameData v078，不宣称全包游戏数据最新。来源原文、提交、SHA-256 和本地约定保存在领域 skill 的 `latestMechanicsImport`。
- 内容与边界：嵌套条件函数及组查询、分组编辑和多归属/互斥、真实恢复观测/个人上限与动态床位、普通替班下限检查、绑组最终位置确认和前序保护、技能实际换槽暖机及制造无人机预留。保留未知配置、原始旧 fixture、无未完成训练计划、低级裁缝三级峰值分布、理想跑单/维护过滤和库存模型。显式单回模型及精确已证明回班属于保留的本地契约，默认原生路径不带额外例外。
- 分工：恢复 A、运行时 B、表达式、分组 UI、生产和真实原生 oracle 按独立路径实施；主 agent 负责共享接线、来源、Git/安装；未编写对应模块的 agent 独立审查。最终审查无未关闭问题，具体范围和红绿证据见本次 `artifacts/mower-latest-20261024/REPORT.md` 及分组报告。
- 备份：开始时 test/main `8787c11` 无 tracked 修改，1830 文件逐项备份校验，`source-before.zip` SHA-256 `abe1315a8b4309f324c5fa1e6d3174dc69d2768482b72a665f8755443787de11`。接收远端主线至 `1092f3f` 后另备份 1867 文件，`baseline/source-before.zip` SHA-256 `5bb578609e9f9f81d7f610b32fb1598475d66135b5f786f9627435acc40a25c1`。原有未跟踪资料未纳入提交或清理。
- 验证：15 个真实 Python 完整预演快照匹配，旧 oracle 保留；新增专项 native micro 分别核对实际文件哈希与固定 84e Git tree。恢复、替班、共享/跨组、心情、技能阶段、同站/全局、资源和长期产出均有受影响回归，未涉及机制的静态引擎文件与接收主线相同。类型、生产构建、结构索引和 skill 离线校验通过；安全同步脚本 15 项在允许 Junction 的权限环境通过，初次受限失败保留。
- 全量证据：冻结业务源码 `21ac05c` 的精确全量为 339 文件、4133 通过/3 失败/1 原配置跳过；最后 3 项均经真实原生契约核对，仅迁移两个测试文件的 pending/self 与新增 retained 预约前提，独立完整 37/37 通过。全部 1893 受控文件比对仅这 2 个 spec 不同，累计替换覆盖为 4139 通过/1 跳过/4140 项。原全量 exit 1 及后续复验分别保留，不称单次全量全绿。记录：`delivery-validation.json`、`review-scheduler/final-test-migration-REPORT.md`。
- 长测：原始九副表输入 LF 规范化哈希 `620e6e62bc7d6f752416e8cd9837dc572a65c29f8b179d67b03495a68b8771b2`，原始 bytes 导入且不改数据；24/168h 与兼容模式 240h 完成。240h 本地参考为 38 次充能、歌蕾蒂娅疲劳 0.9007887832394303h、分数 109185.71429595468，明确不是 native 或游戏数值 oracle。已隔离运行 `1092f3f` 原测试，确认旧精确疲劳基线本身已陈旧。
- 构建/浏览器：候选 `96f4cf2b88cd1de8b067c0014d56cae1d3dfa12b` 的交付构建 1006 文件与已用内置浏览器验收的业务构建逐字节一致。公开 252 样例在最终业务构建完成 72h 预热+168h 采样（37.29s），实际安装目录文件再演算完成（51.97s），保留 AX/截图；每次走正常新运行随机源，不回放旧请求或种子。
- 源码交付：[PR23](https://github.com/Panda-Panta/R.I.I.C-Calculator/pull/23) 普通合并，实际程序主线 `6ea555f01a08e62f5cee33b44453ff2aa12a7b31` 与候选源码树 `7336957e6d00a2e5b44c58ccc2efd729a1889047` 完全一致；已安全快进本地主线。本交付补记只改计划和说明，程序制品来源仍为上述提交。
- 安装：先 ValidateOnly，再按 `scripts/sync-tools.ps1` 同步 `D:\Tools\R.I.I.C-Calculator`。备份并校验 1036 原文件，同步 1007 管理文件，保留 28 未管理文件，按旧清单/原哈希删除 5 个过期产物，回滚无需执行。安装清单 SHA-256 `dd6475d6adf38d9a140e85e6561ccc54983435de0ac8f2e6c8f671c1b27c579c`；启动后清单内 1009 文件再次核验。实际 EXE 用独立 WebView2 配置启动并关闭，仅操作本轮进程；真实配置 403 文件哈希不变。原生界面控件未单独交互，关键前端功能从实际安装目录在内置浏览器验证。
- 独立 skill：[PR1](https://github.com/Panda-Panta/arknights-riic-mechanics/pull/1) 普通合并至 `f361faf4b728b22da9e87d778d876866316de2e3`。23 实物文件与项目包相同，22 清单项/56 相对引用和离线查询通过；包 SHA-256 `075bdf1a7ad665a958317d7dd194a6b0dfdfe06f3fc6b4fed0dde9ea014540f0`，逐项验证的 ZIP SHA-256 `b37cce1aecc107afe25e44f164b037127b0867df499c9c1b97e8f555b347dbd0`。未宣称各 agent 平台已实际安装。
- CI 收尾：[Windows Release 40062680234](https://github.com/Panda-Panta/R.I.I.C-Calculator/actions/runs/40062680234) 为 4138 通过/1 超时失败/1 原配置跳过；唯一失败为 `idealRunOrder.spec.ts` 整表副表重编译用例，执行 64539ms 超过默认 60000ms，同时记录 Vitest `onTaskUpdate` 超时。主 agent 在自己的 `codex/mower-ci-timeout-20261024` 分支仅为该同步长测增加任务消息刷新和独立 120000ms 期限，保留输入、模拟参数和全部断言。独立审查核对修改前后模拟调用与全部断言完全相同，并核实 Vitest 3.2.7 的任务节流/RPC 路径，无未关闭问题；150ms 只用于长测开始前发布任务，不当作运行期间持续心跳。修改前原文件已复制至 `artifacts/mower-latest-20261024/ci-timeout/idealRunOrder.spec.before.ts`，SHA-256 `b5b99d86345bd85145dbff9270add72d4590d7617b2e30511733a63c1cdf5fff`，原失败日志和 `ci-timeout/REVIEW.md` 保留。修复通过本人 [PR25](https://github.com/Panda-Panta/R.I.I.C-Calculator/pull/25) 普通交付，最终远端检查按该 PR 对应提交确认并记录于 PR 和本地报告；不扩大生产或全局测试预算，业务制品未变无需重复安装。
- CI 本地复验：`npx vitest run src/simulator/idealRunOrder.spec.ts --reporter=default --reporter=json --outputFile=artifacts/mower-latest-20261024/ci-timeout/focused-tests.json` 完整文件 5/5 通过，长测 47072ms，总计 51.37s；`npm run typecheck`、`npm run structure:check`、`git diff --check` 通过。该范围仅一个现有 spec 与交付说明，源码结构和已安装业务制品均不变。
- 发布与证据边界：程序提交的 GitHub Pages 已成功，Windows Release 原失败及单项长测修复按上述独立记录保留，最终发行状态见 PR25 对应主线运行。真实游戏/设备、完整本体设备循环与任意外部排班并未验证；未因源/文件/模拟通过扩大这些结论。

# 2026-10-18 副表分组与多组归属同步（实现与验证完成）

- 来源：Mower 副表分组提交 `203f75329d7b07093889fe1630254fd648fde583`。每张副表可属于多个分组，只在当前生效组内参与选择；默认组兜底，无跨组全局例外；保留有效当前组和互斥项，失效后按顺序选择。
- 范围：调度选择、预演状态、导入导出和校验；保留 RIIC 自有维护与任务处理逻辑，不整目录覆盖。主 Agent 负责同步与测试，独立 Agent 处理 Mower 上游冲突；本工作目录隔离原源码未提交修改。
- 验证：分组与旧表定向回归、类型检查、独立构建和结构索引；更新既有 fork PR，不合并、不安装，不操作用户数据或设备。
- 备份：`artifacts/backup-groups-sync/source-before.zip`；SHA-256 `26ba2de44c88dd8b5519d4d15a38493649d5260427ea4719cb6f43958c672521`。本机没有 Windows 通用开发 skill，沿用仓库开发流程与领域 skill。
- 结果：副表分组选择模块、预演和任务状态已同步；导入校验不再把未选中组的无条件副表误判为必然生效。分组名、条件、多归属、类型在编辑复制和双轮 JSON 往返中保留。维护暂停缓存包含当前分组，共享副表进入维护组才暂停跑单，退回普通组恢复；源码特有失败任务过滤保留。
- 验证：14 个定向文件 263 项通过；随后补充非字符串类型拒绝用例，2 个相关文件 51 项复验通过。类型检查、独立目录生产构建、源码结构与 skill 包校验通过。未执行 RIIC 整表长测、图片往返、游戏设备或 Windows 安装验证；本次未修改独立计算器的副表编辑控件。
- 交付：更新既有 ALEXsun0 fork 工作分支和 PR；原 checkout 的未提交调度修复保持原样。本轮分组同步不包含这些未提交修改；来源固定为上面 Mower 提交，未声明所有最新 Mower 行为已同步。

# 2026-10-18 用尽召回依赖与恢复防反转（实现与长测完成）

- 用户确认：真实用尽任务不能因原有共享替班关系漏掉召回；被召回组心情低时允许短暂零心情工作，不能通过连锁召回反复打断刚取得的恢复机会。保留原表用尽成员之前同组成员先耗尽的现象，不将其混入本次修复。
- 范围：补齐共享绑定冲突和固定宿管覆盖的依赖召回搜索，完整校验合并方案；本次受援恢复按实际入宿确认与正常回班条件保护，失败预演不提交状态，不新增冷却、轮询或救急模式。保留显式回满、专精、任务锁和用户排班。
- 分工：本体 Agent 维护 Python 调度与离线回归；源码 Agent 维护调度机制与运行器及回归；主 Agent 集成固定源码、核验真实快照与整表演算。备份位于 /tmp/urgent-recall-cycle-20261018/backups.json，源码归档 SHA-256 为 fad35f6f6a0fb4eb56e5f8411d01689356c2cf6d50292cb828910a16858d54ac。
- 定向验证：699.098 小时红松真实快照现可生成感知回班并通过完整下班预演，预演不修改原状态。源码与 Mower 内置最终候选分别五文件 89 项通过，覆盖联合依赖召回、固定宿管替班释放、部分交接、预约归属、恢复后释放及禁止反向或连锁召回。源码类型检查、两侧生产构建、结构及 skill 包检查通过。
- 最终长测：保持两张原图排班与已保存的 75 分钟阈值，使用全员满练、种子 42、零初始库存、82 算法、无人机加速 1-2 作战记录站，通过 Mower 实际收益入口完成 72 小时预热和 672 小时采样；新版四赤表日均 109360.71，全下班副表版 109392.86。两表均成功结算，红松五人采样零心情驻岗均为 0，期末无保留失败任务或本轮召回恢复依赖，工休时长守恒。
- 边界：原表普通提前回班仍可能出现频繁切换，完成长测不表示所有轮换均理想。上述长测来自 Mower 内置入口，未进行 RIIC 独立入口整表长测或真实设备验证。冻结完整预演夹具的既有失败保持不变，不声称全套测试通过。通过已有 fork PR 交付，不合并、不安装，不操作实际设备。

# 2026-10-18 延后回班默认阈值恢复为 60 分钟

- 按用户明确要求，仅把缺省组内恢复时间差阈值从 75 改为 60 分钟；已保存的显式值（包括 75）保持不变，普通回班提前量和其他恢复规则不变。同步默认编译参数、调度状态回退、界面默认和规则说明。
- 备份：本轮修改前相关源码与说明归档于本地 group-default60-20261018/source-before.tar.gz，SHA-256 为 `dbc28269f5c88c64fed2417d3420119f8e702aef8805881529bec12cb198c5e0`。主 Agent 负责源码与内置同步，本体 Agent 负责 Python 配置和回归，独立写作 Agent 更新现有 PR。
- 验证：源码 3 文件 61 项通过，覆盖缺省值、显式旧值导入保留、界面及组恢复行为；类型检查、skill 包和结构检查通过。此前两表 744 小时长测及导出使用表中显式 75，作为原表结果保留，不当作新默认 60 的长测。通过既有 fork PR 交付，不合并、不安装。

# 2026-10-18 用尽下班的强制召回（实现与长测完成）

- 目标与范围：修复共享宿管错误阻止用尽主班强制召回的路径，本体、源码和内置演算同步。按已有组回班规则归一化共享成员，检查真正回岗者；床位重排后再次归一化和核验。未移动的共享宿管不再单独否决召回，仍保留其他休息组的替班、独立休息、工作主班明确回满及原位合法固定宿舍替班；不改用户表、阈值或库存，不新增配置、轮询或冷却。
- 定位：最新表 89.606 小时的真实用尽任务已派发，但旧源码把请求组与被召回组共享的宿管计入完整回岗名单，导致整组召回被拒绝。修后同一状态可通过支援、完整副表预演及后续深海下班，原状态未被预演修改。本体另确认原位受保护宿管及独立休息成员误挡召回，并补齐重排后新增回岗者核验。
- 分工与备份：源码调度 Agent、本体 Agent 分别维护对应实现，独立 Agent 复核，主 Agent 同步内置版本、执行长测及导出。修改前完整源码归档位于本地 urgent-exhaust-recall-20261018；RIIC SHA-256 为 `d07f64b33150dfbd397046f4599e260e4fc7a95bd9c5f382957484f207579d85`，保留原始输入和历史报告。
- 定向验证：本体 8 文件 361 项、源码 7 文件 98 项、内置 7 文件 75 项通过。源码类型检查、两侧生产构建、本体格式检查、内置来源摘要及治理检查通过。真实 89.606 小时快照及不变状态重复检查通过；旧实现本体 15 项召回测试中 5 项失败，修后全过。此前更大矩阵的结果保留在对应记录，未把它们算成本次重跑。冻结源码完整预演夹具仍有基线失败，未改写。
- 最终长测：保留用户“31四赤新版测试 (1)”及“全下班副表版”原图排班，通过 Mower 实际收益入口执行全员满练、seed 42、零初始库存、82 算法、无人机加速 1-2 作战记录制造站、3 天预热加 28 天采样。两表均完整推进 744 小时并结算，日均分别 109060.71 和 109392.86；生产哈希与输入快照核对一致。检查的令、夕、歌蕾蒂娅、苍苔、引星棘刺和阿罗玛采样零心情驻岗均为 0。
- 长测边界：新版四赤表期末保留一个类型为用尽下班的普通协调请求，等待自动化组释放替班；从期末快照有限续跑至 746.5 小时，原请求在 745.811 小时自动化回班及副表变化后正常重判撤销，最终无保留失败。这证明调度可释放，不表示歌蕾蒂娅立即下班，有限续跑不追加到收益统计。全下班版无期末保留失败。两表无期末恢复观察等待。新版表仍有普通回班反复切换：真实片段的组内恢复时间差约 69.11 分钟，小于 75 分钟阈值，普通回班提前 8 分钟后距入宿仅约 15 秒；未调整原表参数，也不能将成功结算解释为所有轮换均理想。不同无人机参数的收益不能作为同输入代码修前修后的增益对照。
- 交付边界：通过既有 ALEXsun0 fork 工作分支更新原 PR，不合并、不安装。当前证据包含 Mower 集成入口长测，未进行真实设备或 RIIC 独立入口整表长测；两张图片经实际导出接口生成并目视核验，1-2 无人机标记正确，二维码回导与各自原始排班一致；远端接收及最新 CI 单独核验。

# 2026-10-18 副表上下班意图与恢复连续性（实现与最终长测完成）

- 追加修复：长测健康检查确认本体在关闭不养闲人时仍允许高优替班接管低层级床位，源码空床填充却提前返回。调度 Agent 修复源码准入及定向回归，主 Agent 已同步内置版本并重跑原表；保留同层与高层保护、预约和实测资格，不修改表中 free_room 设置。规划补偿使用隔离状态及任务副本，不提前改变真实床位和旧任务。
- 目标：与 Mower 本体同步既有副表显式上下班的执行意图，不增加排班字段或编辑器入口。明确离岗的工作主班同时获得所需恢复床位；保留部分换班、跨站迁移、已开始执行及专精保护的边界。现有合法替班可继续原岗，未知心情不能把确认的下班改成召回。同岗心情补读只读本人，不召回同组休息者。
- 完整预演与等待：保留自撤销副表已经触发的明确安排，以最终工作岗位确认组状态；副表否决、实读恢复和失败投影中实际可释放的床位均按真实依赖等待，保留原任务及时间。正常床位或替班争用不新增轮询，不以预演失败提交组状态。
- 旧纠错修复：普通纠错创建时记录内部来源，仅在相关观测、组状态或前序依赖变化后重算尚未执行的目标。失败恢复和组等待恢复均覆盖；重算排除自身过时预约，空安排正常完成。显式副表、开始执行、产物锁定及专门支持保留剩余工作；未知来源的历史任务不猜测迁移。
- 范围与分工：调度 Agent 负责源码调度和回归，本体 Agent 负责 Python 对应路径，独立 Agent 复核真实调用；主 Agent 负责固定源码同步、两份原图长测、来源摘要、导出和交付。保留源码与 Mower 内置版本的维护跑单及原有过滤差异，不整目录覆盖。未修改用户排班、参数、安装配置或术语表。
- 备份：本轮修改前的两仓文件备份均逐项核验，Mower 5237 文件、RIIC 1861 文件；源码备份 SHA-256 为 `4813423c26d0e9f9874a78ccc3495feb34d55bcfa7435f31dd7e27a094312829`。Windows 通用开发 skill 本机没有可读副本，沿用仓库完整开发流程和领域 skill。
- 定向验证：源码 35 文件 628 项通过，本体 11 文件 317 项通过，Mower 内置 24 文件 496 项通过；源码类型检查与生产构建、内置构建、项目结构、skill 包、Mower 来源摘要及治理检查通过。独立复现覆盖普通组确认变化与前序依赖释放后旧召回消除，保持任务对象和时间。冻结的完整预演夹具仍有基线 9 失败、6 通过，未改写该夹具，不能据定向结果声明全套测试通过。
- 长测：通过 Mower 实际收益计算入口，保持两张原图内容，均使用全员满练、seed 42、手动初始库存 0、无无人机、3 天预热和 28 天采样，保留关闭菲亚防呆和表中高级设置。两份均完成 744 小时并成功结算；新版四赤表 82 日均 103807.14，全下班副表版 103978.57。修复前新版四赤表有过时纠错预约流明，阻断自动化回班并导致结算失败；修复后该长时间阻塞消除。两份导出图经实际图片接口生成、目视检查和二维码回导，排班内容与输入一致。
- 长测边界：两表均无期末遗留失败任务或恢复等待。全下班版的令、夕、歌蕾蒂娅、苍苔、引星棘刺和阿罗玛均无采样零心情驻岗；新版四赤表这六人中仅歌蕾蒂娅仍有约 4.56 小时零心情驻岗，不能据完整结算声明全程恢复正常。保留原表配置，未进行真实设备测试或 RIIC 独立入口长测。
- 替换输入复测：用户随后提供“31四赤新版测试 (1)”作为最终测试表，新增歌蕾蒂娅心情低于 6 时启用用尽的副表，删除原同休副表；其余输入按原图读取。相同参数下完成 744 小时并成功结算，82 日均 103789.29，无期末遗留失败或恢复等待。歌蕾蒂娅仍有约 8.53 小时采样零心情驻岗，令、夕、苍苔、引星棘刺及阿罗玛均为 0；保留这一限制，不以成功结算代替完整恢复正确性。
- 文档：同步满员宿舍恢复接管规则，以及额外等待上限仅限制心情差自动等待、明确回满不受其截断及排除组边界，重建 skill 包摘要。沿用已授权 ALEXsun0 fork 的现有 PR 交付，不合并、不安装；远端接收与 CI 状态由最终交付单独核验。

# 2026-10-17 回满执行余量与个人上限离宿同步（实现与定向验证完成）

- 目标：同步 Mower 内置演算的恢复执行修复。个人上限离宿沿用既有提前派发；普通需要回满、组内等待及召回逐人检查实读心情与当前床位的恢复期限，允许在本宿舍操作时间内完成恢复，不把近满写成实读回满。用尽保留既有 10／30 分钟提前派发。
- 范围与分工：主 agent 负责 Mower 本体、内置演算和长周期复测；RIIC 同步 agent 仅修改对应调度模块、定向回归、本计划和模拟规则参考，保留源码特有维护暂停及失败任务过滤、个人空绑组测试。不处理已有上游冲突、不修改用户排班或安装配置。
- 备份：`artifacts/near-recovery-20261017/source-before.zip`，1843 个跟踪文件已逐项重读核验；SHA-256 为 `c24b893ef6d429fd37c8140e90a9c6b4a4817350ab204308dff51044415faa2f`。通用 Windows 开发 skill 本机无可读副本，已读取本仓完整开发流程及领域 skill。
- 验证：覆盖默认 90 秒及现有自定义操作耗时、多成员逐一判断、未知／纯预测／期限已过但未满拒绝、提前上限离宿保留真实心情及组内完成识别。运行定向测试、类型检查、独立目录构建、结构和 skill 包校验；长周期 Mower 结果单独标明入口，不替代 RIIC 独立长测。
- 结果：最终 11 个定向文件共 177 项通过；召回耗时串参新增两项修前失败、修后通过，同时覆盖个人回满与组内等待。类型检查、独立目录生产构建、结构索引、skill 包和差异检查通过，构建仅有既有大 chunk 提示。Mower 主 agent 报告 plan（3）与 243 原表均完成 744 小时且延期换班最终恢复；这是 Mower 入口证据，RIIC 本轮未独立长测或真机验证。
- 交付：沿用用户授权的 ALEXsun0 fork 与 `codex/mower-recent-recovery-sync` 工作分支，通过现有 PR 交付本次修复；不合并或安装，现有上游冲突仍保留。远端接收与最新检查状态在交付报告中单独核验。

# 2026-10-17 本体与演算调度差异修复（实现与定向验证完成）

- 目标：演算按本体遍历完整宿舍并选择首名单回宿管；本体按演算排除空绑组个人轮休对具名组恢复等待的影响，自身回满要求保留。本体提前召回按已有实测近似估计工作消耗和各宿舍单回、普通位恢复速率；模拟保留技能数值预测，两侧沿用关联组续航检查。
- 分工：单回 Agent 修改源码与 Mower 内置对应模块及回归；个人轮休 Agent 修改本体组恢复及调用测试；主 Agent 负责召回依据、集成与交付。
- 备份：artifacts/parity-before-20261017.tar，SHA-256 为 3850becc92b9b386a3d9f17fc7461753d4c5a6f2ee728468a3208579976fb8da，恢复范围为修改前已提交源码。
- 验证：复用同输入差异场景；验证全部槽位、多个宿管只认首位、个人需要回满和关联组回班分别计时，执行定向测试与类型检查。保留用户排班、练度和安装；沿用用户授权的 ALEXsun0 fork 及现有 PR，不合并或安装。
- 当前结果：单回源码43项、Mower内置与收入入口44项通过，类型检查、skill包和结构检查通过；本体最终6文件139项通过，覆盖实测采样、真实召回调用、个人轮休和恢复执行。同输入对照的宿管身份/槽位及关联组、个人回班时刻一致。本体缺少有效记录仍等待；不把近似速率视为精确技能预测。未新增实机或31天长测，原plan14期末保留任务问题不据此宣称修复。
- 交付：本轮修复准备提交现有工作分支并更新两侧原PR；尚未合并或安装。RIIC现有上游合并冲突另行保留，不将源码检查通过视为可直接合并。

# 2026-10-16 恢复用尽副表对组间普通下班的约束（实现与定向验证完成）

- 目标：一组休息期间，副表给其他组的主班设置用尽，阻止这些组按普通心情阈值提前下班；撤销副表后恢复普通判断。实际用尽下班保留，不把用尽改为永久禁止下班。
- 范围：RIIC源码、Mower内置演算及本体对照。主agent负责实现、同步、来源摘要和验证；测试agent独占 src/scheduler/mowerExhaustInterlock.spec.ts；其余现有文件由主agent维护。
- 保留原表、用户配置和现有修复；源码备份 artifacts/exhaust-interlock-20261016/source-before.zip，SHA256已记录。通用Windows工作流skill本机不存在，沿用AGENTS、DEVELOPMENT_WORKFLOW及基建机制skill。
- 验证：普通规划、已保留协调请求、副表切换、真正用尽、重复派发不产生重复任务，以及实际plan14离线推进。仅更新现有fork PR，不合并或安装。
- 纯 alpha 离线复现：普通下班先排队、副表预演随后启用用尽，旧普通安排仍把剩余12心情的主班送入宿舍。修复普通来源在请求、交接、具体任务和合并预演中的传递；按新用尽规则撤销失效部分，保留其他组、真正用尽、已开始及显式副表安排。共享跟随者继续服从其他休息组。
- 最终定向验证：13文件170项通过，类型检查和独立构建通过。历史完整预演15项中的9项失败，在纯HEAD独立副本同样出现，未改写冻结夹具；本轮新用尽预演10项全部通过。实际plan14长测另行记录，不以定向通过声明该表完整31天成功。

# 2026-10-16 替班临时调换、首选恢复与多组召回约束（实现与验证完成）

- 目标：A 的首选 X 被 B 需要时，优先使用 A 的后续候补 Y；B 回班释放 X 后，A 仍休息则恢复 X。保留有效主副表候补顺序和原休息期限。
- 约束：召回前评估所有相关组的候补、床位、心情消耗和可恢复时间，拒绝无法维持到下一次可行休息的召回；明确需要回满及已触发的组内恢复等待仍有效。无变化不重试，不新增轮询或固定冷却。
- 边界：RIIC alpha 演算及 Mower 内置演算；不修改真实排班和 Python 实机调度，不合并或安装。当前分支 codex/mower-recent-recovery-sync，用户已授权通过 ALEXsun0 fork 更新已有 PR。
- 分工：主 agent 负责计划、集成、Mower 同步、长测和交付；实现 agent 独占新替班协调模块、必要的 scheduler 接入与原有 scheduler 类型；测试 agent 独占新替班协调 spec 与本次 artifacts 模拟脚本。双方不修改对方路径、不提交推送。
- 追加机制：单回技能持有者不主动锁单回；多个待恢复候选时不能承接他人的单回，当前仅一名合格待恢复候选时允许承接，始终不能给自身单回。按现有恢复层级和心情缺口分床，避免占用多 Free 宿舍的单回优先位，优先考虑兼容床位或单 Free 宿舍。菲亚梅塔排除及普通目标稳定规则保留。
- 长测补充：实际 100 小时状态证实保留的失败下班任务会因附带宿舍重排阻止已满组正常回班；修复任务准入和依赖释放，并覆盖同组主班互替。原失败任务、原时刻、明确上下班和显式预约保持；仅实际回班后清理失效的附带安排。
- 追加分工与验证：机制 agent 独占共享资格判断、恢复引擎和模拟目标选择；原实现 agent 负责技能身份传递、分床和禁止主动锁单回；测试 agent 保存追加机制前的长测证据。主 agent 负责两侧集成、新机制动态测试和最终长测，不将追加前的通过结果视为追加后的验证。
- 备份：artifacts/replacement-handoff-20261016/source-before.zip，开始前 tracked 工作区干净。Windows 的 agent-dev-workflow skill 本机不存在，搜索本机 skills 后未找到；采用本仓 AGENTS.md、DEVELOPMENT_WORKFLOW.md 与已有领域 skill 执行可用流程。
- 验证：先复现 A/X/Y/B 不能复原及不安全召回，再验证两组、多组串联、循环依赖、首选释放、主副表变化、回满保护、失败任务保留和依赖解除；通过真实演算入口完成长周期离线模拟并检查重复占岗、时间推进和心情范围。相关既有定向回归、类型、独立构建及结构索引检查通过后同步 Mower。

- 最终定向验证：27 套 407 项通过，覆盖替班交接、同组互替、回班依赖释放、单回资格与实际入住、床位顺序和预约、严格回满、离宿观察、主副表、通知与生产终点。类型检查、独立生产构建、结构索引、领域包清单和完整性检查通过；构建保留既有大包提示。未增加测试超时。
- 最终源码长测：原右 1312 表不改，保留显式 30 分钟；全员满练、手动库存零、允许赤金透支、无人机 3-2 经验站，自定义权重经验 1、赤金 0.8、订单 733/2990，种子 4202594152。完成 3 天预热及 28 天采样（744 小时全窗、672 小时采样），72315 个区间、2319 个事件；连续时间、心情范围、唯一占岗、四类工休时长与账本守恒通过，277 个生产文件跑前后摘要一致。
- 长测问题与结果：旧候选中失败下班任务的附带宿舍安排阻止已满深海回班，导致 72–141 小时约 69 小时整组耗尽；真实 100 小时队列单变量对照和最终长测均验证解除。相同输入与种子下，冬时累计涣散 195.8620→115.9724 小时，黑键与绮良各 90.5637→31.6922 小时；新最长连续涣散分别 16.5668、9.5920、9.5920 小时。仍有原表约束下的等待，76 条延后记录中 75 条有恢复标记，自动化旧记录未闭合不能等同于一直等待。
- 诊断边界：原辅助断言把所有任务异常诊断都当作崩溃；最终按具体代码分支区分四类已知保留等待诊断，未知异常和期末未恢复安排失败均为空。完整原始报告与审计保存在本地 artifacts/replacement-handoff-20261016，不提交私有排班。完成演算不等于所有约束消失，也不代表真实游戏收益验证。
- Mower 同步验证：内置演算 327 项定向回归及默认值相关 6 项 Python 测试通过，生产构建含 Worker、文档结构与术语检查通过。相同参数完成 744/672 小时，73083 区间、2372 事件，无重复占岗、时间与资源守恒；冬时仍有 145.4227 小时涣散。两侧保留既有版本差异，不宣称完全等价。
- CI 后续验证：两侧旧预演用例将阶段完成时的真实读房误作纯预测变化。仅修正该测试，分别核验预测不释放失败任务、实读释放后保留原任务和时刻；生产代码、模型和长测输入不变。主 agent 完成两侧单文件同步；源码 3 套 24 项、Mower 3 套 18 项定向验证通过，源码类型、结构与领域包完整性检查通过。31 天证据仍对应未变化的生产代码；源码备份为 artifacts/replacement-handoff-20261016/source-before-preview-test.zip。
- 交付范围：沿用 codex/mower-recent-recovery-sync 和 ALEXsun0 fork 更新源码现有 PR，并同步 Mower 现有工作分支；不合并或安装。源码及私有输入备份保持，最终远端状态以交付记录为准。

# 2026-10-16 单回归属变化后的跨宿舍恢复重排（实现与验证完成）

- 用户反馈：冬时被更高优先级的歌蕾蒂娅挤出单回后，因其他同级住客保位而被分到更慢宿舍。目标是在单回归属发生变化的安排事件中，所有可移动床位重新按恢复层级、个人心情缺口分配；同等条件才保位。无安排变化不搬床，保留固定岗位、预约、隔离和菲亚梅塔恢复规则。
- 范围：RIIC 模拟及 Mower 内置模拟；不修改 Python 本体，也不宣称两者当前完全一致。
- 分工：主 agent 负责实现、来源摘要、文档、验证及两个 PR；riic_remote_audit 仅编写新增宿舍回归并记录基线；现有上游功能保持。
- 基线：RIIC `0cc74f521f3cabeff9f960a4c0ae212c5b44f8b7`，修改前源码备份 `artifacts/sync-mower-20261016/source-before-displacement.zip`。用户配置与排班不改。
- 验证与交付：新增 3 项测试，修复前 2 失败、1 通过，修复后全通过；覆盖跨宿舍接管、个人上限缺口和同条件保位，并验证固定宿管、人员守恒及投影后幂等。最终 23 个定向文件共 315 项通过，类型、构建、skill 摘要、结构与 diff 检查通过。首轮并行期间一个已有默认模型长测试超时，隔离同输入同 90 秒预算复测通过（13.79 秒），最后整组复测无失败；未提高超时或放宽断言。
- 实际排班：Mower 对此前右 1312 表使用相同 2 天预热、7 天采样、满练、种子 42、初始库存 0、无人机 3-2 和自定义权重复跑完成。冬时零心情在岗 86.61→45.51 小时，正常工作 50.56→89.13 小时；仍有零心情及已恢复的分组下班延后，不能据此断言整表问题消除。该长测使用 Mower 集成，RIIC 源码验证以定向回归为准，未运行真机。
- 语义复核：独立只读评审未发现人员丢失、重复分配、预约覆盖或投影重排振荡。恢复层级与心情缺口概念保持原义，此次只补充模拟事件分配规则，不改 Python 调度或术语定义。

---

# 2026-10-16 同步 Mower 近期宿舍恢复修复（实现与验证完成）

- 用户目标：将 Mower 内置演算近期尚未同步的通用修复提交到 RIIC 源码 PR，并核对远端新增内容。仅交付源码 PR，不合并或安装。
- 基线：RIIC origin/main `7309321262834cf0be1c1cd36f0d57345698d874`；Mower 修复来源 `bd3a4fcfd0898ace180d38490718381f08155e41` 和 `c3b1fc985403e6e2fd6092c03885c930dae12622`。已合并的用尽协调、个人轮休、线索与无人机预留保持上游实现；审计其余 vendor 差异，避免将 Mower 专用界面和运行适配覆盖回源码。
- 追加精度修复：生产事件二分由 35 次提高到 48 次；72 小时预热、672 小时采样、100% 经验站理论 224000，旧实现多个步长仅统计 223000。新增五步长精确终点及提前截止对照。来源为 Mower 既有 productionTimeline 修正。
- 目标与边界：完整遵循配置的宿舍普通床及单回床顺序；同级保留实际床位并保护预约；单回无有效确认时选同宿舍最低心情合格干员并保持至失效，菲亚梅塔排除。保留上游新线索技能、个人轮休校验和收益搜索修正。
- 分工：主 agent 负责源码、计划、规则说明、整合、验证和 PR；riic_remote_audit 只读整理远端更新；riic_sync_gap_audit 只读审计共享代码及未同步修复。各自不覆盖其他工作。
- 验证：宿舍新增 28 项基线 20 失败、8 通过，修复后全部通过；生产端点新增 5 项基线全部失败（4 项精确终点漏计，1 项提前计入），修复后全部通过。最终 23 个定向文件共 312 项通过，涵盖床位分配／预约／隔离／恢复率、真实模拟入口、生产资源、会客室线索、收益搜索、个人轮休和失败任务。vue-tsc、独立目录 Vite 构建、结构索引、skill 完整性和 diff 检查通过；构建仅保留既有大 chunk 提示。未执行全量测试、Windows 安装或真机操作。
- 备份：修改前 1820 个跟踪文件已备份并逐项 SHA-256 重读核验；`artifacts/sync-mower-20261016/source-before.zip` 与 `backup-manifest.json`。用户配置与排班不修改。
- 兼容复核：上游的会客室外部加成、祥子进驻联动、宿舍空绑组限制、收益搜索和任务失败处理保持不变。独立只读复审未发现阻塞问题；自动目标／宿管离宿返回路径由位置版本防护，尚无完整动态轨迹用例。为兼容源码现有 TypeScript 目标，将 Mower 的 Array.at(-1) 等价改为下标访问，不提高编译目标。
- 交付：`codex/mower-recent-recovery-sync`；沿用用户明确授权，通过 ALEXsun0 fork 向 Panda-Panta 上游提 PR，不重复请求权限。未找到 Windows 通用开发 skill，已读取本仓库完整开发流程和基建机制 skill。

---


# 2026-10-16 按Mower条件修复床位准入和大报告回传并更新Tools（已完成）

- 授权与优先级：用户选择“修复问题并更新Tools”，并追加“以Mower条件为优先”。以原生配置、组、候补、宿舍/触发条件为准；保持最新原252二赤金JSON/JPG及工作狂名单，不增加延时、阈值或额外防循环policy。真实新生产每次由浏览器crypto即时生成种子，不重播已有请求。
- 基线与保护：本轮test/main/远端均从898e536fe105fe1e7132d165901e09955eb003e3开始；已有UPDATE_PLAN差异为本会话上一轮记录。修改业务前1825个tracked文件ZIP逐项回解核SHA，`artifacts/mower-report-cycle-fix-20261016/source-before.zip` SHA256=a9de56793985b6729051f35ea90f6495112562d877ea6e53a277c65fc7cb97eb。before保全Tools1036文件、真实profile403文件与原JSON/JPG两件，安装1009管理项全部匹配；原表JSON SHA仍08c179dd8e284c7e09aa48cc7728158496215bce39705d90eac49df55ce8cbbe。Tools初始来源f91d94a，旧失败和既有未跟踪用户资料保留。
- 根因与边界：上轮保存240h轨迹深海/感知118.5821–120.2770h密集互相挤床。原生617aef56的常规抢床保护住户tier0..3及7，普通请求者还需有效心情不超过个人上限80%；本地缺这些条件。此前本地全床匹配兜底也超出原生逐人贪心失败边界。本轮只对齐这两处相关条件；原生候补人员匹配、正常合法抢床、空床/预留、组原子性和可选待命保留。最初本地“反向挤出否决”候选已归档到scheduler/rejected-local-policy并完整撤回；ShiftCycle/metadata业务diff为0。旧744h骑士进度片段不冒充同根稳定复现。
- 资源、模块与并行：沿用既有test、领域skill、结构索引和安全同步脚本。fix_report_transport独占Worker/composable及新calculationResultTransport共6文件；fix_shift_churn最终独占alphaDorm、dormAssignment、groupBedMatching spec、新alphaBedTakeover spec及原生oracle JSON共5文件；zero_morale_runtime独占本任务runtime；主agent串行管理计划/文档/来源、Git、构建、安装和全局保全。独立review_transport及zero_morale_rules审查最终候选，无阻断项。子任务没有Git/安装/递归派工。
- 接口与数据保持：小报告兼容complete；大报告start/chunk/end，512KiB保守结构预算、逐块ACK背压，完整计数/层级闭合后发布。保留完整result、原始simulationReport、segments、timeline，不修改bridge输入、窗口或随机策略。普通无环报告树是支持范围；重复身份不保留，循环/过深/不支持类型/超预算字段名受控报错。分块约束单次克隆和排队，Worker原树/派生timeline及UI最终树仍需内存。
- 已完成验证：原始同版本Python AST实际调用takeover/slot/group链与tier/个人心情边界；对应本地红轮25失败/58通过，修复后83/83通过。调度38文件445项、传输/Worker mock/组件5文件63项后，主agent初次整合43文件508/508通过，追加UI随机源后最终515/515通过；vue-tsc通过，安全同步15项通过，结构索引生成并校验、diff检查通过。独立协议10项无RNG探针及独立调度83项复核通过（不重复累加为独立用例总数）。必要日志位于本任务scheduler/transport/review及integration-tests.log。
- 真实静态大报告：已有完整core和timeline仅当静态数据，未调用production/旧请求/seed。真实浏览器sender/Worker/receiver共3298块及ACK，完整333474892字节规范化SHA=90e73fceb5421d54da7a1459c6679b08e713f6b751ea56fc55cc9c93bbd45f93一致；60116片段及全部事件/账本/时间线保留，浏览器错误0。自有宿主精确关闭、载荷核SHA及真实profile403文件/mtime不变；此静态测试不代替真实744h生产。
- 测试范围失误保留：扩展组件验证误跑既有calculationProgress.spec.ts，共4次内建默认workspace bridge：两次seed42、1h预热+2h采样；两次未填production而使用默认seed1、2h采样/step.001。未用原252/旧请求、未改原件；日志transport/component-green.log保留。已向用户说明，2项排除本次新随机生产验收；最终508项明确排除该文件和生产套件。其后生产只走新crypto真实浏览器请求。
- 来源与知识：07:37:53–55Z联网检查确认Mower alpha仍617aef56f233381426107087437262fb6a802287，固定核心原文件路径/字节/SHA/读时见review/upstream-617aef56/source-proof.json。GameData17759cc8及列出六PRTS页面匹配；工具箱character/map、较广旧Mower快照仍stale，保留版本而不宣称整包最新。后勤skill兼容说明/来源/包清单已更新并离线校验22内容文件、56相对引用，包指纹7e87d7da90e2120cc82d5764685d1dd83d802911a052378104498bbb82710a06；独立skill仓库已同步，见本任务交付记录。README/本次更新说明及结构索引已维护。
- 分支与交付：主agent在test完成上述整合；按本项目修复交付约定，仅在自有codex/report-transfer-shift-stability专项分支形成候选提交（负责人主agent、基线898e536、先回test验证、目标main普通PR合并后收尾），不向外部仓库写入。平台已核main无保护/规则集/必需检查；gh本地凭据失效但Git沙箱外dry-run及GitHub连接器可用。commit/合并采用[skip ci]避免含固定seed生产的既有自动套件，不改工作流/保护，不将跳过称CI通过。
- 新随机真实生产已完成：干净候选b9ce124在隔离宿主串行完成240h和744h，分别44.1612s/156.7711s，原始完整core为106660165/410837032字节，timeline为2412275/9716738字节，均分块导出gzip并回解SHA一致。真实传输分别1097/4195块及同数ACK、end计数闭合，无克隆OOM。37/127次等待中分别37/126次已解除；744h深海末端742.524329h起1条等待在结束时仅观察1.475671h，保留未闭合，最长已闭合等待6.984024h，不宣称未来已解除。
- 主agent独立保存报告核对：两窗口连续覆盖、全员四类工时/正常工作拆分、物理无重复、心情0..24和全程/采样/逐笔流量账本通过。Lancet-2、至简、岳羽由加莉分别168h/672h全部0心情原槽占岗，无休息或闲置，回收120%。深海/感知最长亚分钟相邻链均1事件（旧成功240h深海链1018事件）；保留自动化少量成对短事件，不据此宣称全量无活动。槐琥/阿罗玛同属原表用尽/回满名单，两窗口各0.312942h/0.284344h疲劳占岗，明确记录而不改变原Mower条件。所有测试宿主精确关闭，profile403及portable1007字节复核保持。
- 安装前UI核查与追加候选：真实界面默认负seed仍使用Math.random，与本轮新crypto请求约定不一致。先备份b9两文件并核SHA到transport/ui-random-before，随后仅composable与其spec改为每次原生crypto uint32，保留显式seed与测试环境分支，随机源不可用明确失败/清理/可重试。新增7个mock边界先红3失败/24通过，再70/70；主agent再次整合43文件515/515通过，类型通过，Worker/codec/engine未修改。最终新构建已核Worker JS与已验b9完全同字节，复用绑定此实际Worker的长窗证据；正式安装后的真实composable已另做新crypto UI中止/重启/完整240h验收，不通过测试脚本更换RNG或请求值。
- 独立skill已同步：新增相关说明及来源，并带上原计算器main已验收但独立仓库落后的旧说明，未改变GameData目录或独立仓库其他文件。29文件备份ZIP SHA40f295e8f98d555c6b28dfc5d05c65862c339a88260d50039a3405eb94b3e8dc，独立仓库test/main普通推送7955e963d3c0d756d1683500966046e35242e3ff，服务端回读一致，包指纹仍7e87d7da...；格式/离线核验不等于全平台实际导入。
- 最终源码与正式同步：最终候选7ef3f14e1b84270e222a85961a84fd04e97a4b22经普通PR21合并为实际main/test的7a8a690427734e8534a99462b7b0ce1ed6406bfc。真实主线干净构建的全部1006前端与最终候选字节相同，Worker SHA d9e15158b0b56137b46073a4ab4f7e19659938c0dea0e1d35884fbdc185655ce，亦完全等同两新长窗使用构建。Vercel候选及实际main部署成功，Actions工作流0（按约定skip，不称CI通过）。
- Tools已交付：ValidateOnly核载荷后完整备份1036个原安装文件并独立逐件SHA验，安全同步1007载荷、清理4个未改旧管理资源、保留脚本口径28个预存文件。安装完整管理1009项独立核SHA，真正非管理26项及原生EXE/说明均保持，BUILD-INFO版本1.1.2/来源7a8a690/SourceHadTrackedChanges=false。安装manifest SHA eaa1a9da1cde97f2c92e7179423812049f7d11151ef0becd66f0ff6ec1d68f35；回退在本任务install/backup/，BackupVerified=true，未覆盖用户文件。
- 正式安装真实UI已验：实际Tools EXE/入口/Worker核SHA，隔离profile载入原252，真实按钮产生第一次nativecrypto请求后收到2进度主动中止，事件/Worker/提示清理通过；随后同宿主第二次nativecrypto真实按钮请求完整240h，51.3257s、24590片段/449事件、1089块及同数ACK。完整UI报告与timeline、指标DOM、日志/设施和干员甘特图、真实旧回调的synthetic隔离探针通过；不另建receiver、不改RNG或请求值。主agent另解析UI保存数据，三人168h归零占岗、回收120%、物理/全员工时/资源和逐笔账本通过，41等待全解除，最长4.876458h。
- 诊断器失败与证据边界：第一次UI检查在生产前因Vue代理数组返回形式断言失败（posts/workers/crypto均0）；第二目录的首次诊断器在完成真实取消后，第二次确认坐标点击未触发而30s超时（仅1个已取消请求）。两份失败和截图保留，同宿主等待稳定布局再点击尚未发送的第二确认，独立continuation记录成功。未重播任何已发请求，未因此改应用；最终passed不抹去这些工具失败。
- 最终保全与收尾：所有自有宿主按PID/EXE/启动时刻精确关闭，无owned或RIIC残留；主agentpreservation-final复核原JSON/JPG两件、真实profile403文件及目录内容/mtime、26非管理和原生字节、1009管理SHA全通过。源码修改限定本次18文件，既有未跟踪资料保留。主报告artifacts/mower-report-cycle-fix-20261016/REPORT.md，所有候选/失败/完整报告/必要回退备份保留供追溯。最后仅同步本计划的收尾文档提交，和已安装7a8a690程序树一致，不重建相同程序；最终远端文档SHA在本任务delivery-summary.json。未验证真实游戏设备或全部最新版Mower对等，不把末端深海等待写成已经解除。

# 2026-10-16 最新252二赤金的通用0心情工作测试（已完成，默认窗口通过；744h回传失败保留）

- 目标与验收：用户要求检验0心情工作能否用于Lancet-2以外的干员。只读使用当前 `E:\OneDrive\Mower\252二赤金.json`（2026-10-16 14:19:06 +08，11235字节，SHA256=`08c179dd8e284c7e09aa48cc7728158496215bce39705d90eac49df55ce8cbbe`）；原表工作狂名单已含Lancet-2、至简、岳羽由加莉，不改变名单、组绑定、候补或高级设置。分别验收导入编译、0心情继续占岗/不独立申请恢复床、疲劳技能停用及存在性联动、连续长周期和资源账本。每次新生产仅在实际postMessage前由浏览器crypto即时生成种子，不固定或重播旧seed。
- 基线与保护：main/test/origin均为 `898e536fe105fe1e7132d165901e09955eb003e3`，已切换既有test；修改计划前1825个tracked文件已打包并逐项回解核SHA，备份 `artifacts/zero-morale-252-20261016/source-before.zip`，SHA256=`c31757ebe9fa60e999e548286a477ddb2ee57abf3ca5a0b8f365a3293f6db725`。本轮before保全选中JSON/JPG两件、Tools全部1036文件与真实profile403文件，并复制核验两件输入。全目录枚举20件但另6件OneDrive原件读取受限，保留失败记录；本轮不声称完整保全所有其他表，不触碰它们。
- 范围与版本边界：Tools仍为旧构建f91d94a，本次从实际898e536源码独立构建到本任务 `build/dist`，在隔离portable宿主/profile运行，不把旧Tools当最新引擎、不更新正式安装。没有已证实缺陷时只保留测试证据和本计划，不修改业务代码、不推送或重建正式版本。用户原表、干员库、设置与真实浏览器档案保持只读。
- 分工与接口：沿用共同工作边界，主agent独占本计划、备份/保全、Git、构建来源证明和最终 `artifacts/zero-morale-252-20261016/REPORT.md`；`zero_morale_rules` 独占 `rules/`，核查最新规则与纯状态检查（无生产RNG）；`zero_morale_runtime` 独占 `runtime/`，复用上轮raw CDP/分块导出及精确进程关闭，适配源构建portable运行。两子任务先并行只读/准备，主agent确认build与before后再启动单Worker72h预热+672h采样，maxEvents620000；不递归派工，不自行Git/推送/安装。
- 已核查并复用：项目领域skill及simulation/mower兼容说明、DEVELOPMENT_WORKFLOW完整流程、上轮 `artifacts/mower-tools-wait-recheck-20261016/runtime-fixed-control-scope/` 的成功raw CDP和分块导出，不调用旧生成包中的生产或重播seed。主agent复用上轮只读snapshot工具，新增一次性 `preservation.py` 明确只写本任务目录；原生宿主复制与前端构建逐项记录真实来源。结构没有源码新增时只校验，不为测试资料改源码索引。
- 已完成与测试修订：类型/结构/独立构建通过；既有工作狂组5项回归、新原表8个技能快照/16个单步休息决策、5个差距元数据检查通过。首次源构建启动因沙箱进程限制在生产前失败且精确清理，第二启动的唯一744h请求在约992秒进入产出汇总后，DedicatedWorkerGlobalScope.postMessage报“Data cannot be cloned, out of memory”；未回传完整结果，744h验收失败且无core，不将进度到达汇总当验收通过。失败输入、进度、错误和独立Inspector不可用（未pause/成功detach）证据保留。
- 默认窗口实际验收：保持原始排班/规则/分组完全不变，改用应用默认72h预热+168h采样=240h，独立新crypto运行到 `runtime/source-build-default-window/`，没有复用seed或覆盖失败；仅调整窗口，保留segments、候补、宿舍一级满氛围及同一来源构建。实际256.237秒完整成功，60116连续片段、5722事件、27条等待全部闭合（最长骑士4.789253h），物理/四类工时/全程与采样资源账本及无人机跨账均通过。
- 主agent专项结果与边界：以保存core独立逐段统计，Lancet-2、至简、岳羽由加莉三人各168h归零占岗、正心情占岗/休息/闲置均0，原槽不变；双0回收120%覆盖采样168h。纯状态确认岳羽仍计SEES、结城理技能40%保持。其他干员槐琥另有0.051034h涣散占岗（原表用尽名单），不宣称全员无涣散；密集换班活动的根因尚未定位。三人初始均24，采样首段已0，预热未保存逐段轨迹不虚构首次归零精确时间。较短窗口通过不替代744h失败，不证明永久稳定或真实游戏运行。
- 收尾与交付：成功core gzip21023375字节/解压258639224字节，压缩SHA256=`431c7ea63d158b29485f99eaeac78f476c1cd6bb26f5163da8df1e48d6bfb844`，core/timeline均回解核SHA；所有自有宿主/WebView2精确清理，1007项portable字节保持。主agent关闭后after核对原件2、Tools1036、真实profile403内容/大小/mtime无增删改，1824非计划tracked源码SHA不变，preservationPassed=true；唯一tracked差异是本计划记录。主报告 `artifacts/zero-morale-252-20261016/REPORT.md`；没有业务修正，不新建源码提交/PR、远程推送或正式Tools同步。业务结构未变，索引检查一致；已有领域规则正确，无需更新数据或skill包。此前其他任务待交付状态未被本轮测试改写。

# 2026-10-16 Tools实际新版本252二赤金连续等待复查与手算（进行中）

- 当前目标：用户明确“这次只测252二赤金”，替换原四表范围；实际Tools宿主/Worker连续等待复查已完成，最新追加“手动计算这套排班能不能维持换班平衡”。用户确认四间宿舍均一级满氛围，按1000氛围、基础恢复2/h逐组核算工作消耗、恢复、床位和共享候补，再与既有完整轨迹交叉核对。不修改原始排班，不固定或重播种子。原四表本轮取消，准备材料与未完成请求证据保留。
- 基线与保护：main/test起点 `f791154f860f9b8a136aab82f4860be2a94895f2`，Tools构建来源 `f91d94a54313b3d38cd5b6698994e54e916a6bfd`，Worker SHA256=`c03071a8be177f0c12201cb3b5afba2d283c78be198c36b6d85d25a4065c1f12`。1009个当前安装管理文件哈希已核验；修改计划前完整备份1823源码文件并逐项验ZIP，SHA256=`a1dcf4cc9d09b229e3c9fe8a64fe0d39d5fe31b5eb68639aed2549bd6df7d5f5`，证据根为 `artifacts/mower-tools-wait-recheck-20261016/`。既有未跟踪资料及原有分支保留。
- 模式与复用：沿用共同开发边界，主agent管理计划、Git、集成与交付；在test验证，不自动另建任务分支。复用上一轮已实际验证的隔离原生启动/精确关闭、安装Worker SHA检查、原表导入和保全脚本，按本任务独占目录适配；新增缺口仅为四表长窗口批处理与等待生命周期分析。原报告可只读分析，禁止重播其种子。
- 并行分工：`mower_user_compat` 独占本任务 `preservation/` 和 `inputs/`，完整只读快照20个原JSON/JPG、真实用户档案及全部Tools，已核验原4组与追加252二赤金两件输入，所有测试进程结束后做after；`wait_scheduler_audit` 独占 `runtime/`，准备并在主agent明确ready后运行实际安装宿主/Worker，当前仅252二赤金、单Worker，精确清理自己的进程；`wait_trace_forensics` 独占 `analysis/`，建立独立等待判定并复核保存结果，不运行生产或改源码。主agent独占共享入口、源码备份、最终报告和修复决策，子任务不递归派工或操作Git。
- 手算分工与接口：运行子任务追加独占 `manual/bed-supply/`，输出宿舍实际恢复供给、VIP/普通床、菲亚净供给与候补约束；轨迹子任务在 `analysis/manual-work-demand.*` 输出逐组技能消耗和积分式，并从保存状态验证关键等待；主agent独占 `manual/REPORT.md` 整合两侧公式与结论。算术读取原表与技能，不以仿真工休占比反推独立供需；手算本身不运行生产，修复后验收另开一次新随机请求。PRTS已确认承曦格雷伊的0心情作业平台特例，当前activeIds计数与该特例相符，不当作缺陷修改。
- 手算发现的源码范围复核：固定v078 `cc.c.room2` 和当前PRTS“其他设施”仅含发电/制造/贸易/办公室/会客，`morale.ts` 的统一非中枢循环却也对回收站应用公事公办/孤光共照/巴别塔之帜。主力参考态没有玛恩纳，该问题不改变歌蕾蒂娅3.10/h和候床时限推导。追加 `mower_user_regression` 独占 `src/engine/controlMoraleScope.spec.ts` 与本任务 `regression-control-scope/`，独立核对范围并先跑无生产/RNG的失败状态回归；主agent独占最小引擎修正及集成。源码备份沿用本轮1823文件已验证ZIP；确认修正后重验合法五类设施和三名provider、产物来源及必要新随机验收，绝不把旧744h改称修复后运行。
- 追加确认的组床贪心缺陷：最长等待中发现普通tier放松匹配可行窗口，不能用最初满床解释全段。独立最小5人状态在未改调度源码上1失败/2通过：歌tier0先取四张tier5之一，随后四猎人tier2仅剩3张；实际完整匹配应让歌接管tier1、四猎人各占tier5。主agent独占 `mowerDormAssignment.ts` 实现仅在alpha旧贪心失败后完整匹配兜底，保留已有可行分配、整组原子提交、优先级/预留和可选待命；forensics独占新增 `mowerGroupBedMatching.spec.ts` 先红，再覆盖无解/预留不写入及必要边界。保持原表组绑定，允许不同宿舍分别占床；不把整组拆成独立下班，也不改上游仓库。两处修正统一候选审查/验证，再一次新随机完整744h验收。
- 候选验证：控制范围先19通过/3失败，限定范围后22/22通过；组床先1失败/2通过，修复并加可选待命/原分配/输入不写守卫后5/5通过。主agent受影响13文件169项纯规则回归全部通过（含上述控制22项），合计去重174项；类型检查、结构生成/校验、diff检查、安全同步15项通过。没有运行含固定seed的旧生产套件。领域skill既有术语和整组完整预约的规则本来正确，本次修正执行器符合既有领域边界，未改数据或skill包、未新增发布。当前Mower alpha已只读固定为617aef56f233381426107087437262fb6a802287，operators.py与base_schedule.py已保存SHA，组床仍为逐人贪心；本项目新增失败匹配兜底明确为本地修正，不宣称上游已有。
- 独立审查：第二agent未发现阻断问题，10项额外纯状态探针通过，覆盖product-bed与显式预留、activeGroups临时床、完整必选/可选待命、显式回满不可省略、freeRoom保护、失败不写状态/输入和旧分配偏好保持；审查源码SHA稳定。现在固定候选，按test直接晋升main普通推送，再从实际main独立构建/ValidateOnly/全安装备份/安全同步，之后启动新的单次crypto744h；本轮保全新before已完成，原20件/Tools1036文件/profile403文件为当前独立基线，旧漂移证据保留。
- 追加确认的组床贪心缺陷：最长等待中发现普通tier放松匹配可行窗口，不能用最初满床解释全段。独立最小5人状态在未改调度源码上1失败/2通过：歌tier0先取四张tier5之一，随后四猎人tier2仅剩3张；实际完整匹配应让歌接管tier1、四猎人各占tier5。主agent独占 `mowerDormAssignment.ts` 实现仅在alpha旧贪心失败后完整匹配兜底，保留已有可行分配、整组原子提交、优先级/预留和可选待命；forensics独占新增 `mowerGroupBedMatching.spec.ts` 先红，再覆盖无解/预留不写入及必要边界。保持原表组绑定，允许不同宿舍分别占床；不把整组拆成独立下班，也不改上游仓库。两处修正统一候选审查/验证，再一次新随机完整744h验收。
- 运行契约：252二赤金使用一次独立即时浏览器crypto随机，连续72小时预热+672小时采样=744小时；完整保留原表策略、候补和主副表，不为通过修改床位、free_room等设置。输入准备不写seed；在实际postMessage时生成并核对有效seed。事件总步数预算按长窗口同比扩大到620000，不改变异常守卫；初查可用内存约4.65GiB，采用单Worker。完整保存实际安装Worker输出、采样状态/资源账本、事件和请求，实际服务字节与清单一致。
- 等待验收：逐条交叉核对blockedAt、完整后续shift-off、恢复/返班、受影响组员连续占岗/心情及床位/候补状态；特别标出第240、408小时正在等待的同一运行episode之后是否解除。将持续超过24小时、在720小时以前已开始但744仍未解除、报告漏标恢复或排床可行却不执行列为调查信号，不仅凭duration称死锁；期末新等待注明右删失，有限窗口不等于永久无死锁。确认缺陷需建立无固定RNG的状态失败回归，再实施最小修复并验证影响。
- 已验准备与采集边界：完整before为20原件、真实profile401文件/87目录、Tools1036文件/10目录，均0未读；252二赤金独立补充清单 `inputs/252二赤金-input-manifest.json` 与before中原件SHA/大小/mtime一致，原4manifest保持不变。真实profile在本轮before前已发生外部变化，以本轮为准保全。17项无RNG分析器检查及只读旧报告schema/新增断言检查通过，不能算本轮新模拟结果。首次CDP reload/networkidle超时发生在生成种子前；其后旧252搓玉仅post一次新seed4061520712但Worker target装载停滞、进度0，用户改目标后已停止旧batch，不重播；当前正在诊断CDP装载层，不能称排班死锁。
- 实际运行及独立复核：新独立宿主+raw CDP唯一一次即时crypto请求完成72+672=744h，用时108.42秒；97447采样片段连续覆盖、1814排班事件、物理/四类工时及资源无人机跨账通过。125条等待均闭合，其中114条可由采样完整下班事件核验、11条在暖机闭合；24条superset恢复，期末未解0，最长深海9.118191h。歌蕾蒂娅采样累计涣散占岗21.942287h，不能称全员无涣散平衡或永久无死锁。完整核心与timeline单独压缩保全并回解核SHA；导出超时、旧装载失败记录保留，没有重播请求。
- 保全核验边界：20个原件、10个输入副本、Tools全部1036文件/10目录内容和mtime均不变，1822个非计划tracked源码不变；自有宿主和子进程已关闭。真实WebView2档案401→403文件，新增5/删除3/内容变化41/仅mtime变化37，独立after与运行清理差异一致，0未读。测试子进程均指向隔离档案，但尚不能确定真实档案变化的写入者；没有恢复或回写。runtimePassed=true且realProfilePreservationPassed=false，整体不能标全部通过。
- 交付：仅252二赤金的完整结果和最长等待/恢复表、独立分析、真实安装来源及保全证据；如无缺陷只更新已有计划与报告，不重建或覆盖Tools。若有源码修复，按test集成、受影响纯状态和新随机回归、独立审查，验证后直接main普通推送并安全Tools同步，继续跳过含固定seed旧生产的CI，不改保护或强推。维护结构索引与当前记录，不额外新建根计划。

# 2026-10-16 本次修复直接合并main与Tools同步（已完成）

- 当前明确授权：用户要求本次直接合并main并同步 `D:\Tools\R.I.I.C-Calculator`，不创建PR；禁止固定种子和原始排班修改。该指令仅覆盖本次交付，优先于本项目常规PR路径，不改写其他任务的默认约定。
- 实际主线与来源：修复 `f9f0a113fb470f34cbb243250ec166bf1ea639d6`，原已验候选 `8da2e816f37abac9531e2608bb16223dc755d9c3`。main已从 `7309321262834cf0be1c1cd36f0d57345698d874` 正常快进、普通推送并回读为 `f91d94a54313b3d38cd5b6698994e54e916a6bfd`，应用源码与已验候选相同，随后从该实际main独立构建。Tools的BUILD-INFO保留真实构建来源f91d94a；最后的交付记录提交只改本计划，远端最终SHA见本任务 `delivery-summary.json`，不重建内容未变的程序。
- 源码保护：新备份1823个tracked文件逐项核验，`source-before.zip` SHA256=`5211f7ee4ab817e59b8f57e377043cec95370488e2dce420918beea6591a80a6`；安装后1822个非计划源码文件与实际构建输入SHA全部一致。既有未跟踪材料保留，清单见 `artifacts/mower-direct-main-sync-20261016/preflight.json`。
- 自动执行与验证：HEAD使用 `[skip ci]` 避免main推送触发含固定seed旧生产用例的Release回归；远程该提交工作流数量0，未改工作流或保护、未强推、不将跳过写成CI通过。应用字节不变，沿用已验337项、8次独立新随机408小时与独立审查；实际主线另验18项纯判断回归、安全同步15项、类型、独立生产构建、结构索引、领域skill离线包与diff检查通过。所有本轮新生产计算均即时crypto随机、不重播。
- 分工与输出：主agent独占计划、Git、构建和同步；preservation子任务独占本任务 `preservation/`，完成同步契约/15项夹具及前后只读保全；runtime子任务独占 `runtime/`，完成隔离实际安装EXE及Worker验收和精确清理。源码与调度规则没有新增修改。
- Tools交付：ValidateOnly后完整备份1036个原文件，再同步1007个载荷文件（1006前端及BUILD-INFO），只清理4个旧清单内未改资源，保留28个预存文件。脚本及主agent独立SHA复核全部通过，备份在本任务 `install/backup/`，安装manifest SHA256=`550a073b1cc0a3c7fe7e5f18468698d7cfe18c5b988042a2aa8aa124d79a499b`。原生EXE保持原字节；运行后1009个完整管理文件再验无失败，该数含保留的原生宿主文件。
- 实际安装运行：从Tools启动EXE，OS分配loopback端口、独立WebView2档案；核对实际页面入口和Worker SHA后，新crypto种子完整运行342纯钱72小时预热+168小时采样=240小时，59.74秒完成，13条合并下班正确恢复，期末未恢复0，页面/网络/物理与账本检查无错误。仅验证实际宿主和Worker，不等同全面UI或真实游戏验收。测试进程已按PID/路径/启动时间核对后关闭，无残留实例。
- 保全结果：以本次完整before为准，20个OneDrive原JSON/JPG、真实WebView2档案397文件/87目录的内容、大小及修改时间全部不变，无增删和未读取项。252四赤金的JSON/JPG在安装前已与历史基线不同，本次保留当前内容，没有回退或覆盖。Tools干员库、设置等28个预存文件SHA保持。
- 收尾分支约定：用户在本轮安装后更新默认main/test流程，复读最新skill；本地及远程原均无test，从已验main f91d94a建立test承接本交付记录，文档检查后按用户授权直接快进main并普通推送。原codex工作分支保留，不删改其他分支；无额外程序内容变化。当前交付以本节及 `artifacts/mower-direct-main-sync-20261016/REPORT.md` 为准，下文为此前各阶段记录。

# 2026-10-16 四份 Mower 排班换班等待排查与修复（修复及验证完成，已提交推送工作分支）

- 用户授权：继续追查252搓玉、342搓玉、342搓玉（1狗粮）、342纯钱的换班延后，确认调度问题并修复。禁止固定种子及任何原始排班修改；读取既有报告不会重播种子，新模拟每次用crypto即时生成，原表只从已核验副本读取。
- 基线与保护：源码main `7309321262834cf0be1c1cd36f0d57345698d874`，既有tracked差异仅上一轮本计划记录；新的逐项校验源码ZIP、原Git状态及8个输入副本位于 `artifacts/mower-shift-wait-20261016/`，预检清单记载SHA256。所有原始排班、主副表、候补、策略、干员库与安装数据保留。
- 工作包与所有权：主agent独占计划、诊断采集脚本与集成/发布；`wait_trace_forensics`只分析既有4份保存报告、事件和占岗，独占本任务 `forensics/`；`wait_scheduler_audit`只调查真实排床/替班/组返岗与原生参考，独占 `scheduler-audit/`。源码在确认根因、建立失败回归和划定唯一写入路径后再派工；禁止子agent递归派工、提交、推送或安装。
- 初始待证假设：A，等待真实持续至窗口末尾，候补/床位约束合理；B，已经发生分段或成员集合变化的下班，但报告用完全一致单事件匹配而漏标恢复；C，调度确有漏唤醒/旧床或候补锁未释放。先用保存记录建立最小可检验信号，再用运行时随机新样本和状态/任务诊断区分；不将报告未标记恢复直接称永久卡死。
- 已确认根因与实施边界：342纯钱的SEES与深海队实际由合并9人shift-off完成下班（222.728806、238.167016小时），原记录要求成员数完全相等漏标恢复。工作分支 `codex/mower-shift-deferral-evidence`；后续 `wait_scheduler_audit` 独占新增纯判断模块 `src/simulator/shiftDeferrals.ts` 及其无RNG状态测试，先证明旧判断失败再实现“同次成功下班包含全部等待成员”，保留不完整/旧事件拒绝。主agent独占scheduleSimulation.ts的最小接入、记录说明和集成；不把跨时间的零散下班拼成整组恢复。其他4条真实期末等待继续采集和延长观察，未确认缺陷前不改调度规则。
- 复用与接口：沿用 `runCalculationBridge`、`compileRosterSchedule`、`settleRoster`、`scheduleSimulation`、`RuntimeEvent` 和前轮输入/账本校验方式；各表独立随机请求和输出，保存原始失败。若修复记录层，使用独立领域模块及无RNG状态测试，不扩张工作台或抹掉有效等待；若修复调度核心，先定位真实失效边界并校验同组/跨组、宿舍、用尽、常驻、菲亚、全局在岗和资源影响。
- 验证与交付：先失败后修复的纯状态回归、已审定不执行随机生产的定向回归、新随机完整窗口和必要延长窗口、输入不变/占岗/心情/账本、类型/独立构建/结构/领域包检查、独立审查。用户禁止固定种子优先于旧固定seed回归约定，不能执行这些旧用例后声称遵守。若有源码修复，按自有codex分支、正常PR审查合并及实际主线核对、安全预览备份与Tools同步交付，实际权限或外部服务阻断如实记录；没有缺陷时仅交付可核验诊断。
- 最终根因与边界：原6条未恢复记录中，342纯钱SEES与深海队两条是合并9人成功下班事件导致的报告误报；另4条在原窗口确实尚未下班，分别受9/9或10/10恢复床满占、自动化的水月候补被SEES占用约束。原252搓玉歌蕾蒂娅有0.849518小时涣散占岗，记录保留，不称完全无风险。纯状态的床位失败回滚、候补释放重用和离床清理检查通过，没有证实核心调度死锁；没有改原表、清空宿舍或重选候补。
- 修复与独立审查：纯模块 `shiftDeferrals.ts` 只接受同一后续完整shift-off包含原等待全员，保留时间EPS、非空、部分/其他事件类型/跨时刻不拼接守卫。先红15通过3失败，修复后18通过；真实保存6条旧/新谓词复核为0/2恢复，剩余4条仍等待。forensics独立审查通过，确认本修复没有回写排床、任务队列、策略、心情或产出。调度观察层修复未改变游戏机制或领域数据，领域包只校验，无需更新独立skill数据。
- 集成验证：22文件337项无随机生产的定向回归通过（含18项新测试），另5项纯状态检查及12项事件边界检查通过；类型、独立生产构建、结构索引和skill离线包检查通过，保留既有大分包提示。baseline与candidate各4份原表独立新随机观察72小时预热+336小时采样=408小时，原种子不重放，收益不做不同种子精确对比；每份保存任务/床位/候补观测及全报告，最终守恒、物理状态与恢复证据见本任务 `probe-results.json`。
- 合并与安装边界：现有Release工作流只在main合并/推送后执行 `pnpm test`，其中含已知固定seed旧生产用例。用户本轮禁止任何固定种子优先，本次先交付自有工作分支提交，不创建PR、不合并，不触发该工作流、不写Tools；不改保护、不跳过检查来制造可合并状态。源码备份SHA256为 `d44abaf1a8c129773819065c3000969c459443ab229b10b6b53f749b264993e9`；所有实际退出码、随机请求和输入SHA均在本任务artifacts保留。
- 收尾证据：baseline/candidate共8次新随机408小时全部完成并通过采样336小时物理状态/四类时间、全程与采样账本及无人机跨账检查；8种子互异。候选4表未再出现有完整后续下班却未恢复的假等待；252搓玉/342纯钱期末各有0.861012/0.874042小时新等待，真实约束仍保留。8个OneDrive原件与副本SHA256收尾全部相同。用户询问为何采用PR，已解释项目AGENTS第7、8条约定；当前没有创建PR。修复提交 `f9f0a113fb470f34cbb243250ec166bf1ea639d6` 已正常推送到 `origin/codex/mower-shift-deferral-evidence`，提交后实际源码字节与受测/受审文件SHA相同；最终报告为 `artifacts/mower-shift-wait-20261016/REPORT.md`。

# 2026-10-16 用户 Mower 排班测试检查（检查完成，发现1份输入阻断）

- 目标与边界：使用 `E:\OneDrive\Mower` 的实际10组 JSON/JPG，在当前 `main` / `7309321262834cf0be1c1cd36f0d57345698d874` 检查导入导出、二维码、编译校验及72小时预热+168小时采样。保留主副表、策略及候补；发现问题记录原始失败与诊断，不为通过测试关闭副表或改动原始设置。本次为本地验证，不发布或安装软件。
- 保护与备份：tracked 源码起始无差异，既有未跟踪资料保留；1821个源码文件已逐项核验归档，`artifacts/mower-user-plan-check-20261016/source-before.zip` SHA256=`cf563536a6dc25e153a553fa5b415f4a5328a8995d0675fa9f438d929360786c`。20个原始输入只读复制并核验，清单见同目录 `preflight.json`；原表、干员库、浏览器数据和安装配置不写入。
- 模式、资源与归属：沿用已有共同开发边界，主 agent 负责本计划、长周期模拟、数据保护及最终汇总；`mower_user_compat` 负责输入/二维码兼容和编译校验，只写本任务 `compat/`；`mower_user_regression` 负责受影响机制的现有定向回归，只写本任务 `regression/`。本批并行测试与分析，不实施功能变更。复用 `importMowerJson`、`mowerQrCodec`、`runCalculationBridge` / `runScheduleSimulationBridge`、`mowerReportMetrics` 及已有真实输入审计方式；现有审计部分使用历史副本或关闭副表，不直接作为本次原表验收。
- 验证契约：所有原始设置保持，缺失的本地计算选项采用工作台默认并明确记录（潜力模式、理想跑单、无人机投赤金、72/168窗口）；不推断用户练度。用户明确要求永远不使用固定种子，本次每次模拟均在运行时随机生成新种子，仅记录实际值供审计，不固定重播；排除现有固定种子的生产模拟回归。检查输入不变、完整240小时、成功状态、心情0至24、无重复占岗、生产账本守恒、主副表失败/跳过诊断及可解释的迁移提示。逐表记录生产资源、线索、无人机使用/溢出、事件和耗时；各表独立输出，不能以短窗口或纯格式通过替代完整模拟。10份实际输入的副表及group_bindings均为空，不把规则单测写成用户表触发证据。
- 交付标准：出具可复核逐表结果和限制，核对20个源文件哈希及源码差异，结构索引检查无变化。真实游戏/设备、长期收敛和安装运行不属于本次已验证范围；无源码修复时不构建、不提交、不推送、不同步 Tools。
- 实际结果：10张JPG全部解码且与配对JSON一致；10份JSON均符合现有迁移（9份原样结构保持，342二赤二粮只删除4项退役高级设置）。20项输入验收18通过、2失败，均为252四赤金同一组配置阻断：SEES四成员中的回收站岳羽由加莉无候补，无法覆盖整组。3项最小静态诊断通过；已验哈希的Mower ab0a4e5原生方法片段也拒绝该空候补，未声称最新版或实机复现。没有写回诊断修改。
- 长周期结果：9份有效原表分别完成完整240小时；唯一252四赤金在入口被拒绝，无收入报告。每次均用crypto运行时新随机种子，10次请求种子互异，不固定重播。采样168小时逐段占岗/心情/连续覆盖、四类时间（正常工作、涣散占岗、休息、闲置）及全程/采样资源账本核对通过；预热72小时不保存segments，未宣称逐状态断言覆盖预热。252搓玉、342搓玉、342搓玉（1狗粮）、342纯钱共4表期末存在未标记恢复的换班延后，逐项列入报告，不称已恢复或永久卡住。
- 失败与修正如实保留：初版辅助断言漏加exhaustedHours，使5份实际已完成报告误标失败；直接重读保存报告纠正，未重跑种子，原summary、日志和退出码保留。定向回归误纳入1项内部seed42旧生产用例，实际超时68.723秒后停止原轮（退出1），已向用户披露；剔除后只补跑未报告的2文件13项，与原轮已完成的16文件291项合计18文件304项纯规则/调度通过，不称单次整轮全绿。类型与结构检查退出0。
- 保护与交付：20个OneDrive原文件及副本收尾SHA256全部相同；1821个tracked文件重读，仅本计划变化，应用/测试源码、HEAD与源码备份不变。完整报告、原始失败、独立审查及逐表资源位于 `artifacts/mower-user-plan-check-20261016/report.md`。本次只测试检查，无应用源码修复、生产构建、提交、推送、合并或Tools同步；输入分组修订留给后续明确任务。

# 2026-10-15 PR17 集成验收与交付记录（候选验收完成）

- 授权与模式：用户明确要求合并 PR17；共同模式保留外部贡献与自有修复的责任边界，沿用 AGENTS.md / DEVELOPMENT_WORKFLOW.md 的审查、普通合并、实际主线核对及 Tools 安全同步流程。外部贡献分支只读，主 agent 负责合并与安装串行交付。
- 固定输入：当前 main f7022cd40149e71def603844e6c9f1324e6fb5d9，PR17 head 51259b593d803b13a9c09d1d65c0f1155080b052；47 文件涉及多绑组个人轮休、用尽前置协调、会客室线索统计及制造无人机预留。当前 tracked 工作区干净；既有未跟踪资料保留。
- 备份：artifacts/pr17-merge-20261015/source-before.zip，1813 个已跟踪实际文件逐项重读 SHA256 通过，ZIP SHA256=21ddd54aed7a1e609f498f990ab2a50745ddbc7d244cef9963f8931ed49ec26a；完整清单、原 Git 状态同目录保存。
- 任务归属：主 agent 独占本计划、证据、候选快照、全量验证、Git 与安装；pr17_scheduler_review 独占 mowerRosterRules.ts 与 validate.spec.ts；pr17_clues_review 独占新线索效率/外部加成模块及其回归，随后独占 incomeComparison.ts 与其回归；主 agent 独占计划、结构、skill文档、清单及最终疲劳精度用例校准。两独立模块同批修复，完成后互相复审；不改外部贡献者分支。
- 验收：审查最终 head 与主线合并结果，运行类型、源码结构、skill 完整性、完整回归及独立构建；候选变化则重验。确认实际主线源码树后，预览安装清单、备份并校验 Tools 管理文件及用户资料；真实游戏验证单独标未执行。
- 当前外部状态：Vercel status 为 Authorization required to deploy；GitHub branch rules API 返回空，普通合并仍由平台保护准入决定，不改检查、不绕过保护。CLI gh 未认证，使用已连接 GitHub 工具与公开只读 API。

- 审查修复范围：补齐现有目录中的中枢/办公室线索加成及外部提供者解锁门槛；宿舍空列还影响实际换班入口，因此在共享校验层明确个人空列仅支持非宿舍工作主班，宿舍多绑组保留全具名契约。分别先失败回归再实现。原候选全量已停止，不能作为通过记录；类型与独立构建通过仅属于原head。新最终候选需完整验证。
- 红绿证据：线索31项中13项先失败，修复后31项通过，真实模拟/桥接扩大到53项通过；宿舍主副表两项先失败，公共校验修复后3文件87项通过。交叉复审再确认祥子共同进驻只需物理存在，新增单项先失败，修正该条件后4文件54项通过。旧全局资源生产算法未改变。
- 候选与准入：自有集成PR为 https://github.com/Panda-Panta/R.I.I.C-Calculator/pull/19，保留原PR17原始提交。0f80ca2已通过类型与生产构建并启动完整回归；其后仅变更祥子条件与对应回归，最终候选补做受影响回归、类型与构建。结构索引、skill离线完整性、diff检查及15项安全同步测试通过。独立报告和全部日志保存在 artifacts/pr17-merge-20261015/。
- 全量发现的集成回归：原PR新增的 RECEPTION_CLUE_PRODUCTION_MODEL 未进入 incomeComparison 已知诊断列表，真实一周 EXP 搜索将有效候选判为 ineligible；失败整轮已停止并保留 pre-eligibility-full-tests.log。pr17_clues_review 独占 incomeComparison.ts 与既有spec修复；保留未知诊断、账本、窗口和疲劳守卫，修复后再启动最终完整回归。
- 搜索修复验收：原PR17快照中一周搜索可复现同一失败，仅剔除该诊断后同一报告即得到每天428.5714285714 EXP增益；精确添加已知诊断后6文件92项通过，未知诊断仍拒绝。新线索模块、宿舍校验、搜索修复均经另一agent交叉复核，无剩余可操作问题。GameData固定提交仍匹配；freshness报告保留既有工具箱character/Mower整体文件漂移，不宣称全快照最新或自动更新数据。
- 最终测试集覆盖：生产代码固定在0197ddcc15a7df9307891b1b548e1e4e16f5bce7，BASE_URL=/，完整命令为 node node_modules/vitest/vitest.mjs run --maxWorkers=2 --reporter=default --reporter=json --outputFile.json=artifacts/pr17-merge-20261015/verified-full-tests.json。整轮耗时2347.40秒，3230项通过、1项精度断言失败、1项既有外部资料审计跳过，原退出码1和日志完整保留；该精度项修正后单worker单独复验1项通过、退出0（82.29秒）。最终覆盖3231项通过、1项跳过；不把原整轮退出1写成0。后续只修改本计划和该测试，生产代码、构建输入、fixture、seed及策略均未再改变，无需重复未受影响的整套场景。
- 精度来源：原PR17与集成版的14881分段、458事件结构、资源及39次菲亚充能完全相同；仅还原旧无人机模块就精确恢复旧疲劳pin。新增点击时钟使疲劳累计差29.276微秒，小于既有MORALE_EPSILON=1e-8小时（36微秒）；保留原pin，使用显式绝对误差界限并新增39充能守卫。原窗口、收益范围、副表及输入不变等断言均保留，独立复审通过。新旧无人机净账本/事件时刻存在已记录的预期差异，不能称整份报告只是舍入变化。三组完整证据见 fatigue-drift-* 与 review-fatigue-precision-independent.md。
- 构建与检查：0197ddc类型及独立生产构建通过（既有大chunk提示），1006个前端文件和1821个实际输入SHA256记录于 final-inputs.json；精度校准后类型、结构及diff检查再次通过，skill包离线检查及15项安全同步回归通过。集成分支Vercel部署成功；未以其替代本地回归。
- 最终交付核验：实际PR19状态及 artifacts/pr17-merge-20261015/source-delivery.json 记录最终候选、合并提交与实际main树；install/ 保存同步预览、全目录备份、管理与保留文件哈希，runtime/installed/ 保存真实EXE及独立WebView2档案的启动、两次演算往返和线索展示证据。delivery-summary.json仅在这些环节全部实际核验后生成。无真实游戏验证，不将安装文件核对等同于游戏结果。

# 2026-10-15 制造站无人机保留阈值修复（本地实现与验证完成）

- 目标：修正制造站加速的保留数量计算；库存250、保留阈值20应消耗230并保留20，不再误算为仅消耗20。保留原有待办间隔、跑单识别与阈值检查；按用户确认先选最大，再减少保留阈值次数，不以全部消耗替代保留规则。
- 范围与分工：主 agent 修复 scheduler/mowerDroneOperations.ts 并同步 Mower 内置演算；后端 agent 同步 Mower 实际加速的同一数量公式；测试 agent 独占 simulator/mowerManufactureIO.spec.ts，补充真实适配器扣账与产出回归。保留面板默认最大及减少按钮的原有观察语义，不能改成从0增加。主 agent 维护说明、检查和用户表对照。独立审查在候选完成后进行。
- 基线与备份：工作区起初干净；源码备份 artifacts/drone-reserve-20261015/source-before.tar，SHA-256 e42745ea76e080cdc58bc75cbe905fb522dd6c1d73dd20e78bf8bca155b38567。Mower 复用 scheduler-sync 工作区，保留既有预览与 output；不触碰主工作区的 Python 未提交改动。
- 验证：250/20、20/20、低于阈值、阈值0、无跑单全部加速、连续补充与账本守恒；原生调用轨迹、制造站与贸易站无人机定向回归，类型检查和独立构建。用户图采用预热72小时/采样168小时/seed42/经验站1-2；原配置的菲亚防呆关闭会在开局重复微量充能，对照单独标记防呆开启，不修改原表。
- 交付边界：按用户后续授权，将本次修复补入既有 RIIC PR，并为 Mower 本体及内置演算创建修复 PR；不合并、不部署、不写 Windows Tools。领域概念沿用既有无人机加速与库存含义，不修改词汇表。
- 结果：本体与演算均先选 MAX，再减保留阈值；保留默认最大选量与减少按钮含义。旧 alpha 原生夹具保持原提交及原文，28条未受影响轨迹继续核对，12条错误预留轨迹由独立边界和异常契约覆盖。Mower vendor 以局部补丁哈希记录同步，未重标整个来源版本。
- 验证：RIIC 5个定向文件81项、类型检查、独立构建、领域包清单和结构检查通过；Mower 4个定向前端文件108项、后端 TestDroneAccelerate 6项、独立前端构建及治理检查通过。构建保留已有大分包提示，治理检查保留两条归档引用提示。独立审查未发现阻断问题；未做实机验证。首轮 Mower 测试缺少冻结夹具，补齐原始 JSON 后通过。
- 用户表对照：相同防呆开启条件下，72小时预热及168小时采样的82日均从105214.285724升至108528.571439（增加3314.285714）；全程无人机溢出由1602.207750降为0。按采样起点每24小时结算为109000、107200、100700、114200、113000、109200、106400，合计与报告一致。防呆开启与原图不同，不能宣称完全复现，也不能据此确认长期实测差距已消除。完整证据保存在 Mower output/diagnostics/plan-income-105271/。
- 交付状态：RIIC 沿用 codex/riic-exhaust-support-dispatch 及用户授权的 ALEXsun0 fork；Mower 原交流修复已合并，本次新建 codex/drone-reserve-threshold。源码备份保留；提交及远程回读证据保存在 artifacts/drone-reserve-20261015/。
- CI 复核：Mower 前端原有48小时预演用例超过3200区间预算，其余1645项通过。只替换无人机模块的新旧对照分别完成4212和3049区间，小时峰值227和157；新增1163区间中1152来自真实减量点击，连续微步均最多4，换班事件与产出相同。按实测将两仓该用例预算改为4400、小时上限240，保留微步不超过8、完整48小时、输入不变及占岗和心情断言。两仓该文件各8项通过；生产代码未变。

---

# 2026-10-15 会客室线索产量同步（实现与验证完成）

- 目标：按用户要求，将 Mower 线索数量统计及全程开启交流的产量假设补入现有 PR，使用 ALEXsun0 fork 既有工作分支，不合并或部署安装。
- 基线与备份：`bcc39a3728e53d6d9f7fd0f79b8aca2e97653c01`；修改前工作区干净；源码归档和 SHA-256 位于 `artifacts/reception-clues-20261015/source-before.tar` 与同目录校验文件。保留用户干员库、排班、安装配置和浏览器数据。
- 模块与分工：演算 agent 负责独立会客室效率/进度模块、模拟器接入及定向测试；界面 agent 负责报告字段、工作台/导出展示和测试；主 agent 负责规则说明、计划、结构索引、集成验证、审查和 PR 更新。
- 影响范围：实际驻员与心情区间积分，20 小时基础周期；等级、氛围、稀有度、精英阶段、技能条件和暖机进度按 Mower 观察模型同步。跃跃、响石、虎狼丸的交流技能按全程开启计入；不新增信用点或加权收益，不修改调度 Party Time 或交流任务。旧报告缺少字段时隐藏指标并提示重算。
- 验证与交付：覆盖解锁/涣散/空站/同站和全局技能条件、暖机跨界、连续工作暖机技能、完整演算报告、结果与导出、旧报告兼容，保持既有资源与调度回归；执行定向测试、类型检查、独立构建、结构和领域包检查。更新现有 PR 的整体范围与证据，不声称实机或 Windows 安装验证。
- 环境：AGENTS 指定的 Windows 全局 agent-dev-workflow skill 本机未找到，采用仓库 DEVELOPMENT_WORKFLOW.md 和领域 skill 的适用约定。领域概念不变，只同步既有机制与固定模型假设。
- 实现：新增独立会客室效率与进度模块，结果/海报/JSON接入日均和总数，旧报告提示重算。兼容仅闲置库缺少已驻员的既有最高目录回退；显式低练度覆盖，低星采用真实最高精英阶段。伊内丝继承模拟起点有效工作时长，离岗或涣散重置。使用真实中点投影，未修改生产缓存或原调度逻辑。
- 最终验证：11 个定向文件 77 项通过；WorkbenchShell 仅执行线索展示用例，1 项通过、37 项未选；旧报告提示调整后日志组件 9 项复验通过；单次新旧版本对比 1 项通过，合计 79 个不同检查。类型检查、独立 Vite 构建通过，保留既有大分包提示；源码索引、领域包清单和差异检查通过。独立审查发现的初始工作时长遗漏已修复并复核关闭。
- 主线集成复验：正常合入 `f7022cd`，仅本计划顶部记录顺序冲突，保留双方完整内容；主线回收站挂件分配、线索引擎/时间线/演算入口/报告桥接和用尽协调共9个定向文件108项通过。类型检查、独立构建、结构与领域包校验再次通过，构建仍仅报告既有大分包提示。
- 同输入证据：固定历史排班、seed42、alpha、无无人机、0 预热/1h 采样，资源账本、事件、干员工休、设施统计和时间逐项一致；本机一次旧版 17.05s、新版 18.88s。新增中点观察有开销，不声称性能不变或覆盖其他排班。首轮单测试内反复运行对比耗时169s，超过60s测试时限并触发RPC超时；改为单次对比后36s通过，未修改时限或断言。记录位于 `artifacts/reception-clues-20261015/`；临时对比脚本已清理，归档及结果保留在忽略目录。
- 交付：增量提交到既有 `codex/riic-exhaust-support-dispatch` 分支，通过 ALEXsun0 fork 更新原 PR；沿用用户明确授权，不合并主线、不发布独立 skill、不写 Windows Tools。未重跑复杂用户表的完整28天窗口，也未做真实游戏或浏览器截图验收；观察器72h预热+672h采样的确定性手算回归不等同于完整排班长测。


---

# 2026-10-15 回收站挂件自动分配（开发与验收完成）

- 目标与结果：已建回收站与加工站、训练室同属辅助设施优先级，均先于宿舍；同级保持加工站→训练室→回收站的稳定遍历。直接挂件移位、杜林在岗挂件及组合在岗挂件均接入；办公室既有杜林分配顺序保留。
- 边界：仅使用实际建造等级的工位，回收站容量1／2／2；保护已占、Current、候补预留和锁定位，锁定辅助位后继续寻找合法辅助位或宿舍。直接宿舍回退沿用现有驻留语义 groupId=null、dormitoryResident=true，保留第3位置参数调用兼容性。
- 基线与隔离：从 main a59b428 建立独立 managed worktree 的 codex/recycle-pendant-20261015，原目录的 Release 工作、未跟踪资料、干员库、排班和配置未覆盖。后续正常合并保留 PR15 原提交d39faa6及实际主线fb35c076（含087af55技能说明修复），不改写其他分支。
- 模式与并行：主 agent 负责共享领域集合、计划／文档、combinationAllocation.ts 候补保护、集成和Git交付；pendant_impl 独占 smartDormitoryPolicy.ts、combinationEnumeration.ts、combinationEvaluation.ts、molecularSynthesis.ts、globalPerCapitaReplacement.ts；pendant_test 独占对应4个现有spec；两者在红例确认后同批并行，pendant_review 独立复审。共享接口为 PENDANT_AUXILIARY_FACILITIES 和可选 ReadonlySet<string> 锁集合，无数据迁移。
- 审查修复：真实复现并修复锁定位使整组／整次移位被拒、重映射占用候补预留，以及宿舍挂件错误形成排班组；候补完整、锁和既有组合保留后，以物理排班检查确认直接回退有效。复审未发现剩余可操作问题。
- 验证绑定：程序候选 f0d80ae429c8de9e81eb47a812de467e538b05b7，src树 a7782635ed18c449a9a0208cd831d8e3e12316cc；599项程序／测试输入哈希零差异，末尾交付记录只改本计划。完整输入、产物1006文件哈希及结果见 artifacts/recycle-pendant-20261015/verification-summary.json 和 verification-inputs-main.json。
- 最终全量：BASE_URL=/，node node_modules/vitest/vitest.mjs run --maxWorkers=1 --reporter=default --reporter=json --outputFile.json=artifacts/recycle-pendant-20261015/full-serial.json；289文件通过、1文件按既有外部审计开关跳过，3137项通过、1项跳过、0失败、0未处理错误，退出0，耗时3200.62秒。跳过项为 scripts/test-audit.spec.ts 的 RUN_MOWER_LAYOUT_AUDIT=1 外部资料审计，本次未修改默认开关。
- 失败与复测证据：新增机制先记录9项红例及锁定／候补红例；首轮默认双worker全量3120通过、4项超时、2项Vitest进度RPC错误，未作为最终通过证据。Workbench旧60秒用例预算修正来自已合入主线的PR15；其完整37项在Release环境通过。另3项原120／180／60秒预算隔离复测全部通过，随后固定源码单worker整轮复测无错误通过；未修改其fixture、seed、调用和断言。日志分别见 tests-red.log、locks-red.log、direct-lock-red.log、reservation-red.log、full-tests-final.log、timeouts-isolated.log、full-serial.log。
- 影响验证：含实际等级、未建／满位／额外无效槽、锁、Current、候补预留、真实pool→分配→宿舍整理、低练度伊芙利特在回收站使娜斯提生产效率实际增加3个百分点；还覆盖旧黄金场景、243／252、低练度、跑单、主副表、资源守恒、深海疲劳和长期产出。未变更技能数值、游戏数据、原生Mower时间策略或产出权重；实际游戏／设备及安装运行不作为本次已验证内容。
- 其他检查：vue-tsc在最终主线集成后通过；Vite前端构建通过（既有大chunk提示），build-main.exit.txt=0；新增主线技能说明相关21项、Release环境资源路径20项通过；源码结构、既有后勤skill离线完整性及diff --check通过。README已说明用户可感知的分配规则，结构索引保留主线新增路径；本次无新游戏数据导入或独立skill发布。
- 源码交付：自有工作分支已同步，普通PR入口为 https://github.com/Panda-Panta/R.I.I.C-Calculator/pull/16，最终head与实际合并状态以该PR记录为准；本机实际远端／合并提交核对另存 artifacts/recycle-pendant-20261015/source-delivery.json。遵守平台保护，不强推，不使用管理员绕过。
- 安装范围：用户在本次明确选择“暂不安装，只交付源码”；未运行Tools同步、未结束安装程序、未写入用户配置／干员库／主副排班／WebView2档案，安装不属于本次剩余待办。
- 备份与保留：1811个已跟踪实际源码文件完整ZIP备份，逐项重读SHA256校验；source-before.zip的SHA256为421a5044c1043b90227959a16eef5ac3a8fd195c20f8b070c7a058ac3108b677，backup-manifest.json可核对。本次保留源码回退、最新dist、红绿与全量日志及哈希；未生成安装包，不清理其他会话／用户资料。
- 当前状态：实现、最终候选审查、验收、文档及工作分支同步完成；源码主线交付通过PR16记录，Tools按本次要求不执行。

---

# 2026-10-15 修复 Release 创建失败并检查实际程序（已完成）

- 最终范围：完成 Release 故障修复、实际程序检查及通用开发 skill 流程同步。等待期间另一个任务合并了 PR16；用户在本轮明确选择“同时升级 PR16 并检查新版”，因此本次安装包含 PR16，覆盖其先前任务“暂不安装”的交付范围。保留该任务原始记录，不改写已完成的历史选择。
- 基线与保护：从 main a59b428ab6c342cbe254a22b02ecfe6fa6bdbc24 开始，初始 Tools 来源 fe8c0632099c47697b7b38608cedfb665e83a084。实际已跟踪源码1811文件完整ZIP备份并逐项重读SHA256，ZIP为2afd5ea56501b97101be78e323edea0323f9d5201f56c99fb5faffa0dd0f1820；备份清单在 artifacts/release-runtime-repair-20261015/backup-manifest.json。未清理既有未跟踪资料或用户数据；收尾前另备份含PR16的当前计划。
- 已定位的 Release 原因：两次真实 Windows runner 在完整回归步骤出现同样四项失败，并非历史runner分配故障。GITHUB_ACTIONS默认Pages前缀使三个桌面根路径断言失败，20项定向检查原环境17通过/3失败，仅加BASE_URL=/后全部通过；单例排班场景两次在原60000ms预算下超时，实际记录68.399秒，隔离本机原输入通过。修复仅将Release job设为BASE_URL=/、该用例预算改为180000ms，保留fixture、seed42、annotate、调用、全部断言和完整CI准入。PR16真实云端该场景66.502秒通过，验证仍需要该预算。
- 实际运行发现与修复：旧安装EXE能完成演算及草稿往返，但技能页出现FACTION占位符、破损头像HTML/URL。专职riicSkillDescription模块先匹配联动名称，再仅对剩余正文高亮数字并转义文本/属性；保持头像、浮窗、含数字的Lancet-2等名称。阿兰娜、温米和森蚺三条真实DOM红例由失败转为通过，组件11项加纯模块10项共21项通过；未改技能数据、搜索/分类/阶段、CSS或收益规则。
- 分工与复审：release_ci_diagnosis独占CI/单例预算及随后技能显示模块，installed_runtime_check独占实际EXE诊断证据和本任务进程，workflow_skill_update独占通用skill的备份/stage/安装证据；主agent维护唯一计划、结构、Git、发布/安装核验。policy_agents对固定最终候选087af557a8bbf573aa1345efb50423e3f7a7f761独立复审无阻塞，并对929条真实技能描述做完整正文/链接/头像DOM审计。最终候选类型与生产构建、结构索引及既有领域skill完整性通过。
- 源码交付：修复只推送Panda-Panta自有codex/release-runtime-repair-20261015分支，经PR15正常合并为fb35c076c843af0f0a2731d93dc3eaa6d8acb36b，与已测候选树90545d8d5b53f924eea99e12627f2fc328ed6bcf一致。随后快进实际main至PR16合并72ed61dfee9afa971ac43769b0df0edd6e2af319（树75de0477c553eca7e6292f4acbafa081a61e6176），保留上述修复。两PR实际head仓库/合并元数据另存review/pr15-merged-metadata.json、pr16-merged-metadata.json；本次没有向贡献者源分支提交，也未强推或使用管理员绕过。
- 真实云端结果：PR15 Release run38693011585全20步成功，289文件通过/1既有跳过，3108项通过/1既有跳过/0失败，完整回归1427.35秒。最终PR16 Release run38703978190同样全20步成功，3137项通过/1既有跳过/0失败，完整回归1965.33秒；类型、打包、资源校验、上传、tag和GitHub发布均成功，两提交Pages部署也成功。原始job日志与核验摘要在本次artifacts/cloud，未以本机定向检查替代云端结果。
- 已发布资产：分别下载两次真实GitHub Release的便携ZIP和SHA256SUMS，核对实际tag指向、来源提交、GitHub资产摘要、大小、SHA256、CRC、唯一安全路径、1008文件及1000公共资源。最终PR16 ZIP SHA256为2b676100af33cede0f5cf7fc6519543a6362aae2e056af23d17d7125dd746e17，实际入口为index-CWPj7H8l.js和index-DzLcwUyW.css；最终EXE SHA256为66cfcb7be535a161047f862f7dbaecb3b92bb85b7022ec756437f04bc24f6d75。发布包与源码构建证据分别记录，不将本机087包当云端包。
- Tools同步：先完成PR15发布包同步及核验，再按用户追加选择升级PR16；两次均先ValidateOnly、完整备份并逐文件SHA256校验后安全同步。最终1009管理文件、1008云端包文件与安装完全对应，SourceCommit=72ed61d且SourceHadTrackedChanges=false；1036原文件备份重读核对，26既有非管理文件保持哈希，仅删除上次清单登记且未被修改的两项旧资源。完整原始安装回退在本次artifacts/install/backup，PR15中间版本回退在install-pr16/backup，独立复核为install-pr16-independent.json。
- 最终安装运行：启动真实D:/Tools/R.I.I.C-Calculator/R.I.I.C-Calculator.exe，精确验证来源72ed61d/EXE哈希，使用本任务独立WebView2 profile；实际宿主加载上述JS/CSS均HTTP200。两次24小时/0预热后台演算均完成，完整workspace往返及reload保留通过；128条渲染描述无占位符/HTML/src泄漏，阿兰娜作业平台、温米与Lancet-2名称及两头像96x96实际解码正常，全程JS/console错误0、网络失败0。精确核对PID/路径/启动时间后关闭本任务进程，无遗留实例；真实profile397文件内容和写入时间未变，运行后1009管理文件及EXE哈希仍一致。报告与截图在runtime/final-installed-pr16。
- 通用skill已同步：规范源Documents/Codex/2026-10-12/agent-skill-1-2-subagent-3-3/outputs/agent-dev-workflow、全局.agents/skills安装副本及ZIP均加入“自有仓库修复→最终候选审查验证→普通合并→实际主线核对→备份/保留数据/哈希核验后同步”流程，具体仓库/软件路径由项目配置。仅改SKILL.md、references/delivery.md、references/development-modes.md，其他17文件字节/元数据不变；20文件源/安装/stage/ZIP、CRC、源/安装quick_validate及各48相对引用通过，主agent独立重验一致。ZIP SHA256 d045a3b33b34867ad66b7dd46c274999b024e2a889fbff507ea3ee917d9765c3，旧源/安装/ZIP在本次artifacts/skill/backup；规范源无Git，未虚构远程发布。
- 验证边界：原生检查是独立合成输入和实际桌面EXE内WebView2，真实用户profile未加载；PR16自动挂件分配机制采用其3137云端回归与原独立复审证据，本轮未运行原生长优化，也未做真实游戏/设备或新独立会话skill自动加载测试。不可将静态/安装哈希或该轻量运行场景扩张为所有实战结果证明。
- 收尾状态：程序、Release、Tools及安装后运行均已完成。本次收尾仅更新本计划，通过自有文档分支独立复审后普通PR同步；程序安装来源固定72ed61d，后续文档提交不改变程序/测试/构建输入，无需重复构建或覆写Tools。最终文档head/实际主线与证据总索引记录在 artifacts/release-runtime-repair-20261015/delivery.json。


---

# 2026-10-15 固化自有仓库修复与 Tools 交付流程（文档已更新）

- 目标与授权：按用户要求将长期流程写入 AGENTS.md 和 DEVELOPMENT_WORKFLOW.md：修复只提交到自己的仓库分支；不改外部贡献者源分支；完成审查和必要验证后再合并主线，拉取最终代码并备份同步 Tools。
- 基线与备份：开工时 main f9f356be5e06d5f648976af6e868e31a6b9e0398，已跟踪工作区干净；三份拟改文档在 artifacts/own-repo-pr-workflow-20261015/backup 按原字节备份并重读校验，SHA256 见 backup-manifest.json。保留既有未跟踪资料。
- 文件归属：同一批次并行，agent policy_agents 独占 AGENTS.md 中的简明强制约定；agent policy_workflow 独占 DEVELOPMENT_WORKFLOW.md 中的完整顺序与验收。主 agent 独占本计划、集成检查、Git 提交/远程交付与证据；两个子 agent 不递归派工、不提交推送、不操作安装。
- 共享契约：有修复时在 Panda-Panta/R.I.I.C-Calculator 的 codex/ 工作分支保留原贡献、完成修复与验证并审查最终候选；不因 maintainer_can_modify 开启而写入外部贡献者分支。合并使用普通 PR 流程，遵守平台保护，核对实际最终提交/树；候选变化须重验。无修复的外部 PR 沿用正常审查合并，无需额外集成 PR。Tools 仅接收审查通过且已合并的实际软件版本，按既有脚本预览、备份、哈希核对和保留用户数据。
- 验证与交付：核对两文档规则一致、顺序明确、相对引用可达；git diff --check 和源码结构索引 --check。本次仅开发约定和计划文档，无源码、构建输入或运行文件变更，不重跑业务测试/构建或覆写 Tools；核对安装版本并记录软件文件无需更新。使用自己的工作分支提交，审查通过后正常合并并快进本地 main；保存远端和安装状态证据。

- 实施状态：两个文档工作包并行完成，主 agent 核对规则一致、保留原安全同步约定和所有现有文档引用；只改三份开发文档，软件代码和安装输入未变。安装 BUILD-INFO 与管理清单哈希仍为开工前值，来源 fe8c0632099c47697b7b38608cedfb665e83a084，无程序文件需要同步。精确候选的交叉复审、普通 PR 合并及远端实际 SHA 由本次 artifacts/delivery.json 记录；不把文档检查表述为重新运行软件测试。

---

# 2026-10-15 审查并通过 PR12（已完成）

- 目标与授权：按用户“有人发起新的PR，请通过”完成审查、必要修复、批准及正常合并，并沿用已授权的本地源码与 D:/Tools/R.I.I.C-Calculator 同步；用户进一步要求优先遵循 PR11、PR12 的机制，不以旧测试预期回退算法。
- 保护与边界：原 main 7828a7b7a84c9714c002d335af5c70db9191367b，PR12 原 head 00df41c24925029cb223f6fbf76f7d2d870db407。先备份、隔离集成，再统一验证；保留用户干员库、主副表、安装配置、浏览器数据、原有未跟踪资料及前轮 opaque 导出修复。不强推，不覆盖无关本地工作。
- 计划与分工：主 agent 统一维护本计划，负责主线集成、共享调用边界、完整回归、构建、Git 与安装交付；规范和需求两个独立 agent 并行审查，并按明确路径分工修复与交叉复审。主 agent 独占 backupPlans/mowerSourceRuntime 及其两项回归；需求 agent 独占 mowerTaskFailure 模块及其测试；规范 agent 独占 mowerMetadata/mowerAlphaMetadata、专职 mowerTaskDerivation 模块及相关测试；不递归派工，不交叉写入。九个旧契约/长算测试最终由主 agent 整合，结构索引已更新。
- 机制与影响：保留设施产品实测优先、失败原任务及剩余工作保留、相关真实变化恢复、菲亚满心情挂起及共享轮休临时绑定。仅修复三个联动边界：挂起菲亚阻塞独立副表/库存唤醒，隐式共享候补释放未触发恢复，metadata 重派同意图任务绕过原失败准入。独立任务继续执行，真实待执行/在途锁仍生效；共享有效候补、绑定、同组/同房间资源及 consume 后再派生均有回归。
- 修复验证：副表 6 失败→43 通过，共享依赖 3 失败→14 通过并补充47项共享联动，派生准入 8 失败→35 通过；真实任务链重复预演 1→4 改为1→1。两轴交叉复审没有新增阻塞。
- 全量与契约：首轮289文件、3096项为3064通过、31失败、1跳过。对照 PR12 实际机制适配菲亚挂起、实测窗口与24h末尾未完成契约；五个长算文件只调整测试预算和状态预发送，保留业务场景/断言。生产程序此后未改。所有修正用例分批重测并退出0，合计3095通过、1原有跳过、0剩余失败；不是单次全绿运行。原始失败与RPC异常日志完整保留，聚合方法及逐项用例见 verification-aggregate.json。
- 因果与长期证据：原24h/168h回放输出字节一致；24h挂起任务在168h继续运行的相关实测后恢复成功。Gladiia 240h成功、输入未改、9副表触发；单独恢复旧五分钟菲亚规划精确还原旧快照，故只更新测试为PR12新值，不改算法。全量长回放证据压缩包逐项重读验SHA256。
- 构建与一致性：强制类型检查、生产构建（18.71秒、1006前端文件、保留既有大分包提示）、结构索引、领域skill包及15项安全同步测试均通过。生产树15d4c160e560e07e227bad55f09eaa8bb48d8d7c与最终含测试树fda087741a380c02281e23977f252efb2c63b348的差异仅九个测试文件，构建可复用；实际合并树与最终已测树完全一致。
- Git路径与结果：推送贡献者fork的动作被自动审批阻止，没有发生写入；用户询问后改为自己的 Panda-Panta 主仓库集成分支 codex/pr12-reviewed-integration-20261015。PR12 原源head始终未改。PR12批准review 5528510027明确说明修复通过主仓库PR13集成；PR13以head9ac357943930b14850ff22f515bbec296ab59637通过普通merge API合并。实际程序提交fe8c0632099c47697b7b38608cedfb665e83a084，PR11/PR12原始祖先均验证；GitHub已确认PR12、PR13均merged。本地main安全快进、安装准备时已跟踪状态干净；本计划另行普通提交推送，最终文档SHA见delivery.json。
- 源码备份：artifacts/pr12-review-merge-20261015/backup/source-before.zip 包含1805个实际已跟踪文件，逐项重读验哈希，ZIP SHA256 3c678ced23ee74c98e566fd1b5453cd0b01e914f8ae5e55763c898d30ddf8240；修改前测试、程序及完整进行中计划另存同目录备份。快进前验证计划只含本轮增量，保存后临时还原，未覆盖其他编辑。
- Tools交付：1006个构建文件再次逐项验SHA256，先ValidateOnly预览后安全同步；1007管理文件、1036原文件备份、28未管理文件及安装manifest均独立复核通过。只清理5个清单内未修改旧资源；原EXE哈希f3c6955598445d3b500e64b9b600602923c41a7db24408253454f99b0be1ab65未变。BUILD-INFO记录程序来源fe8c063、SourceHadTrackedChanges=false、NativeWrapperUpdated=false。安装回退位于本次artifacts/install/backup；绝对路径及验证明细见delivery.json和installed-verification.json。
- 外部与证据边界：程序提交的GitHub Pages和Vercel部署已成功，Windows Release最后核对仍运行，不将其记为已发布。未启动桌面EXE或真实游戏；plan10振荡、部分豁免、243新28天完整收入对照仍未因本次修复宣称完成。adjustForRunOrders:true底层API仍可按跑单保护重排恢复时刻，当前收益入口固定关闭；独立skill发布和所有平台导入未在本轮执行。
- 收尾：源代码与安装证据完整保存在 artifacts/pr12-review-merge-20261015；临时依赖junction仅在核对准确链接及目标后非递归移除，再通过原生归档工具保留可恢复Git快照。原始用户依赖、未跟踪资料和贡献者分支保留。最终远端SHA与归档结果由delivery.json记录。

---

# 2026-10-15 收益演算修复集成验收

- 本轮实现包含设施产品计数条件、失败任务保留与相关实测恢复、零增量菲亚充能保护、共享成员充能比较修正，以及共享候补的临时组绑定分床。
- 最终候选的 10 个定向文件共 202 项测试、含类型检查的生产构建、源码结构与领域包清单检查通过；此前分项验证和备份位置保留在下述记录。构建保留既有分包提示。
- 原同步 PR 已合并，交付改用从当前主分支创建的 `codex/riic-income-scheduling-fixes` 增量分支，普通推送并新建 PR。Windows 安装目录不可访问，安装同步与实机验证未执行。
- 完整收益差额仍未闭合：243 表修复后未重跑 28 天；rainbow 仅有短窗口；plan10 已定位的高优回班与低优下班振荡尚未修复。不得据定向测试或构建结果宣称这些表已全面收敛或达到预期收益。

---

# 2026-10-15 共享跟班下班分床预演修复

- 目标与来源：同步 Mower 固定提交 `3ad69f15bd95a7fbc0aec0bbd2265bd7230f767f` 的 `get_resting_plan` 临时组状态规则。原生分床前临时提交拟下班组状态，再匹配共享跟班及候补，结束时恢复已确认组状态和绑定。RIIC 缺少这一步，跨组共享跟班仍按旧绑定参与床位判断，合法替班可能被误判为床位不足，使已耗尽主班继续占岗。
- 边界与分工：income_243_diagnosis 修改 `mowerOrdinaryPlanning.ts` 并新增 `mowerSharedRestingGroup.spec.ts`；本 agent 仅同步计划、领域规则、来源清单、包清单及结构索引。预演合并已有安排与本轮下班组变化，成功保留合法床位预约；无论成功或失败都恢复已确认组状态及共享跟班绑定，不提前确认实际换班。不修改用户排班、干员库或安装配置。
- 验证：74 项定向回归通过，日志位于本地 `/tmp/riic-shared-resting-focused-tests.log`；覆盖一个床位可完成合法共享替班、候补不满足时无安排/床位残留、组状态和绑定恢复。原生最小夹具实际调用 `get_resting_plan` 同样准入一个床位并恢复原绑定，日志位于 `/tmp/mower-shared-standby-oracle.log`；该夹具不是完整收益回放。最终候选类型检查与生产构建由主 agent 统一执行。
- 收益证据边界：243 原基线赤金等价龙门币为 69607.14/天；修复后完整预热与 28 天统计窗口尚未重跑，不能据定向回归宣称收益已恢复。rainbow 短跑在 55 秒内仅到 6.776h，不构成完整窗口证据。plan10 已定位高优先级回满提前返岗与低优先级下班判定之间的振荡，尚未修复，不能宣称慢表问题全部解决。
- 状态：源码修复由对应 agent 完成；本轮文档和清单同步，临时诊断文件已移出源码目录，重新生成结构索引并校验。不提交、不推送、不构建，由主 agent 统一交付。

---

# 2026-10-15 收益演算失败预演重复派发修复

- 目标：对用户两份慢表使用真实演算入口和 CPU profile 定位；对照原生任务失败留存机制，阻止相关观测不变时重复失败预演，同时放行独立任务并保留原对象、剩余安排和时间。
- 边界与分工：本 agent 只处理 RIIC 调度失败机制和性能证据；主 agent 处理 Mower 库存输入与集成交付。新增专项失败快照模块，接入任务队列、运行生命周期、调度与完整换班预演，既有产品计数修复保留。不修改用户排班、干员库或安装配置，不添加轮询或冷却。
- 初始证据：第一张 0 预热＋24h 统计耗时 25.23s，2223 个积分区间中 1173 个集中在第19小时；完整换班预演占 CPU 65.57%，并报告副表预演循环。第二张同窗口耗时 4.92s，1368 个区间，当前无相同异常。原生已有 `_retain_failed_task` / `_resume_failed_tasks` 与 DISPATCH/REPLAN 任务视图，模拟器尚未同步。
- 保护与备份：`artifacts/slow-schedule-20261015/source-before.zip` 及逐文件 SHA-256 清单已核验；输入、profile、原始结果仅保存在忽略的本地 artifacts 中。
- 验证：先复现相同失败的重复派发与任务丢失，再覆盖实测变化恢复、预测变化不恢复、独立任务放行及原时间保留；定向回归、两表同参数前后 profile 和结果比较、类型/构建/领域清单与结构检查。模拟结果不宣称真实游戏或 Windows 验收。
- 状态：失败留存及完整窗口结果标记已通过11个定向文件105项；菲亚梅塔实际交换前零增量检查及共享跟班优先级修复通过5个定向文件44项，覆盖默认/alpha、空/具名充能、独立派发及新实测恢复。删除原五分钟轮询，暂停任务参与待办去重。失败留存阶段类型检查通过，空菲亚增量后的最终类型检查与构建由主agent统一执行；规则清单、来源哈希和结构生成/校验通过，临时诊断文件移出后已重新生成结构索引。菲亚改动后3个运行/执行回归文件43项及4项剩余房间/回岗复核通过。两份744h窗口尚未完成：第一张修复后第19小时区间1173降至72，第二张24/25小时仍有527/176次独立成功预演，已定位高优返岗/低优下班振荡，尚未修复。主机内存压力下不据墙钟宣称加速幅度；完整长测及最终集成交付待主agent完成。本agent不提交、不推送。

---

# 2026-10-15 设施产品计数副表条件修复

- 目标：补齐 Mower 收益演算遗漏的 `facility_product_count(product)` 与 `facility_product_type_count()`，使“三赤金”等设施产品及库存复合条件可以编译和执行。
- 边界与分工：受主 agent 委派，仅修改 RIIC 条件解析器、既有定向测试与规则参考/来源清单。复用生产时间线已经按实际观测优先合并的原主表配方，以及产品条件边沿唤醒；主 agent 同步 Mower 并统一提交、远程与 PR 交付。不递归派工，不改用户干员库、排班或安装配置。
- 来源与备份：对照 Mower 本地固定源码的 `Operators.facility_product_count`、`facility_product_type_count`；源码备份及逐项 SHA-256 核验见 `artifacts/facility-product-count-20261015/source-before.zip` 和同目录 `backup-manifest.json`。Windows 全局 workflow skill 本机不可用，使用仓库开发流程和后勤领域 skill 的适用规则。
- 验证：先捕获旧解析器失败，再覆盖六种精确产品数量、不同产品类型、空和未知实际状态、复合库存条件自动有限结算、产品改变同刻唤醒、非法参数拒绝，以及真实 `simulateSchedule` 入口。执行定向测试、类型检查、独立构建、skill 清单校验及结构索引检查；不宣称游戏、Windows 或设备实测。
- 状态：旧解析器在新增回归复现 23 项失败；修复后三个专项文件 103 项全部通过，连同现有副表、切产物、工作台桥接和架构检查共 8 个定向文件 146 项通过。类型检查、独立生产构建、skill 清单重建/校验、结构索引检查和差异检查通过；构建保留既有大分包提示。主表与实际产品投影及既有观测唤醒无需新增调度机制。证据位于上述 artifacts 目录；本 agent 未提交、未推送，Mower 同步与统一交付由主 agent 完成。

---

# 2026-10-15 宿舍低心情额外恢复修复

## 2026-10-15 拉取已合并 PR11 并同步 Tools（已完成）

- 目标与授权：用户已合并新的 PR，要求拉取最新代码并同步 D:/Tools/R.I.I.C-Calculator；只集成 origin/main 已合并源码，不新增机制或改变原用户配置。协作模式：上游贡献由用户负责合并，本轮主 agent 负责本机验证与已授权安装交付。
- 基线与范围：本地 main 5bfc5b14f0603edecd2fcb2967419f080c630baf，已跟踪修改为零；已获取 origin/main 42452749bbf3d499bfb058e8b3061e1d6fba93d6（PR11）。107个变更文件涉及 Mower 宿舍/切表/库存副表/恢复、界面与回归；依赖锁及 desktop 外壳不变。全部既有未跟踪资料保留，发生覆盖冲突即停止对应拉取。
- 备份：artifacts/merged-pr11-sync-20261015/backup/source-before.zip 为实际已跟踪工作文件快照，1760项逐项重读校验，ZIP SHA256 ff6ec364255b18e4372f8f29ced637948d7fe40fb5477f61d9bf99fab5c54a9b；保存清单及原计划；安装同步由既有安全脚本完整备份并逐项验哈希，浏览器档案不在同步写入范围。
- 归属：主 agent 唯一写入 UPDATE_PLAN.md、集成 Git、运行统一检查/构建、安装与收尾记录；独立核验 agent 只读审查固定基线至已合并提交的影响边界、回归入口和同步保留约束，无源码写入、提交、推送或安装权限，不递归派工。
- 顺序：备份并登记本段；快进拉取 origin/main（若远程计划也变更，先保存本段与原字节，快进后重新插入本段）；核验最终集成SHA与远端；执行全量业务回归、强制类型检查、结构/skill离线校验及安全同步脚本测试；按 BASE_URL=/ 独立构建前端，预览同步清单后执行安装及哈希核验。
- 验收：原有干员库、主副排班、未知字段、本地默认250容量与固定无训练计划继续保留；安装文件逐项匹配新构建，原非管理文件未改，完整回退副本可核验；结果区分测试、安装文件和实际桌面启动。无外壳变更沿用现有EXE。主计划维护并普通提交推送，不强推；业务产物来源提交与事后文档提交分别记录。
- 设施旧夹具适配：全量unbuiltFacilities.spec.ts的8项失败源于PR11新增facility_levels约定（缺省支援建筑推断3级、Free-only宿舍视为已建）。保留原未建造测试的无耗电/无床/迁移/模拟断言，夹具显式声明recycle/train/dormitory_4及相应省略支援建筑等级0；原Free-only推断测试改为显式未建空宿舍，新Free-only已建/禁用保留slot契约继续由mowerFacilityLevels.spec覆盖。不修改导入器或用户排班。原测试已备份，复测这两个文件。
- 导出真实回归与写入归属修订：mowerRecycle.spec.ts 的旧不透明回收站数据保留用例在新exportMowerJson等级推断处报错，因重解析含malformed opaque recycle的完整planObj。主agent先备份当前424导入导出模块及该spec并校验哈希；独立agent转为唯一写入src/workbench/compat/mowerJson.ts和mowerRecycle.spec.ts，只在合并不透明房间前保存结构化计划用于等级推断，最终导出继续原样保留未知/异常数据、不捕获吞掉其他错误。其余4项旧夹具按新显式设施等级契约补0，保留原功耗、容量、往返与未知数据断言；主agent不并发写这两文件，负责整合、重建和安装。所有相关失败修复并复测后才能安装，旧424构建被修复版替代。
- 当前状态：已完成。程序来源提交2db91f9ac8a21fc3333f3a6ec2709490757a3c9b已普通推送并核对远端main；它包含已合并PR11及本次最小opaque导出修复、4个旧测试适配。最终完整回归284文件/3024项通过，1项既有跳过，0失败、退出0（679.28秒）；强制类型、结构、skill、15项安全同步测试和最终构建均通过。D:/Tools安装1007文件SHA256逐项核对、1036原文件备份重读核验、28非管理文件原哈希保留、5个未改旧资源按清单清理；独立交付复核全部通过，EXE哈希不变，BUILD-INFO记录来源且SourceHadTrackedChanges=false。安装目录实际前端页面冒烟通过，加载index-DQo3wFTj.js且控制台无错误；未启动桌面EXE或真实游戏/设备。Pages在上述程序提交成功，Windows Release最后查询仍运行，不能当作云端Release成功。后续仅本计划收尾提交；实际最终远端文档SHA见artifacts/merged-pr11-sync-20261015/delivery.json，不改变程序输入，无需重建。
- 备份与整理结果：源码ZIP 1760项已校验，安装完整回退在本次install-fixed/backup；原安装清单与所有用户文件随备份保留。已核对归属和1006项旧构建哈希，移除本任务未安装且已被dist-fixed替代的旧dist；保留当前可用构建、已核验安装回退及单因子诊断证据。临时浏览器页和两个本机预览服务已关闭；历史未跟踪资料不清理。交付总记录与各项manifest在同一artifacts目录。
- 回归发现与最小修复范围：已合并版本全量运行中，smartRosterBranches.spec.ts 两项失败。独立核验确认真实 ProductionReport 契约及唯一工厂均包含 assumptions，而旧 bridge mock 缺少该字段；本轮只在该测试夹具补 assumptions.outputMode=potential，不改生产评分规则、断言、用户输入或当前构建。先保留原测试及失败日志，再仅复测该文件；全量其余结果单独记录，测试单测超时180000ms用于已有CPU密集长模拟。
- 长窗基准归因：mowerGladiiaFatigue.long.spec.ts 冻结 PR10 的旧恢复数值。隔离单因子保留当前全部实现，只替换 dormitoryRecovery.ts 为5bfc旧函数；同一原表/72+168h/seed42得到旧疲劳2.1964869858268696h（旧断言误差4.2e-12）、分数109157.14286728491；新规则疲劳0.007896864444444445h、分数109328.57143867851，两次240h成功、9副表均触发、输入未改且退出0。独立轻量算例确认刺玫与群体恢复在心情<=18时3.15到3.25/h、18.1时不变、菲亚固定2/h。因此仅更新该长期测试名称/注释及当前快照值，其他断言和分数范围保留，不改业务规则；原测试已备份，修后复测。证据在本次artifacts/causal，保留用于解释基准变化。

---

- 目标：按用户确认的规则拆分精二刺玫与撷英调香师的群体恢复和低心情额外恢复。群体恢复取最高；满足各自心情阈值的额外恢复另取最高，二者相加，两个额外 0.1 不累加。
- 边界与分工：主 agent 修改既有 dormitoryRecovery 模块、定向测试及领域参考，再同步 Mower 收益演算的同一模块和真实调用回归；属于单一规则维护，不拆分独立模块或派工。不改用户排班、干员库或安装配置。
- 备份：artifacts/dorm-fatigue-extra-20261015/source-before.zip，逐文件哈希已核验，清单见同目录 backup-manifest.json。
- 验证：先复现与杜林同宿舍的漏算；覆盖双提供者取最高、18/20 阈值、精英阶段、菲亚排除及实际模拟跨阈值。执行相关定向测试、类型检查、独立生产构建、skill 包校验和结构索引检查。
- 交付：沿用既有 RIIC 与 Mower PR 普通推送；本机不能访问 Windows 安装目录，安装同步和 Windows 实测不在已验证范围。Windows 全局 workflow skill 本机仍缺失，沿用仓库 DEVELOPMENT_WORKFLOW.md 和领域 skill。
- 状态：实现和定向验证完成。旧实现复现 9 项失败，修复后宿舍及实际模拟 74 项通过；覆盖独立额外恢复、双提供者最高值、阶段和心情边界，并确认冰酿单 Free 与未满菲亚的群回/单回分类。类型检查、独立生产构建、skill 清单/包校验、结构索引及差异检查通过。Mower 同模块已同步并完成跨阈值与冰酿回归，两个实现字节一致。源码已普通推送并更新 RIIC 既有 PR，Mower 独立修复已提交 https://github.com/ArkMowers/arknights-mower/pull/1440；Mower 最终两个定向文件 40 项通过，来源摘要和文本结构检查通过。Windows 安装和实机仍未验证。

---

# 2026-10-15 响应式排班导入校验修复

- 目标：修复导入排班进入 Vue 状态后，副表心情阈值触发 StructuredClone 失败的问题；Windows 与其他平台共用同一浏览器调用路径。
- 边界与分工：主 agent 修改 `src/workbench/validateBackupPlans.ts` 和既有 `validate.spec.ts`，从已隔离排班读取副表配置，保留原始排班及已有校验规则。简单单点修复不拆分；Mower PR 文案由独立 agent 在另一个仓库整理。
- 保护与备份：`artifacts/reactive-import-validation-20261015/source-before.zip`，逐文件 SHA-256 及 ZIP 哈希见同目录 `backup-manifest.json`；不修改干员库、浏览器数据或安装配置。
- 验证：真实 JSON 导入后包装 Vue 响应式状态，覆盖两种心情阈值字段、原输入不变及无效副表仍阻断；先复现再修复。执行校验及相关组件的定向测试、类型检查、独立生产构建和结构索引检查。
- 交付：提交并普通推送既有 RIIC PR；Windows 安装目录不在本机可访问范围，不宣称已同步或运行验证。仓库引用的 Windows 全局 workflow skill 本机缺失，沿用仓库内 DEVELOPMENT_WORKFLOW.md 和领域 skill 的适用步骤。
- 状态：两种阈值字段在旧代码均复现克隆失败，修复后通过；3 个定向文件共 46 项测试、类型检查、独立生产构建、结构索引生成/校验与差异检查通过。构建保留既有大分包提示。备份、测试前后输出及构建日志保存在上述 artifacts 目录；源码交付沿用既有 PR 普通推送。未执行 Windows WebView 或安装同步。

---

# 2026-10-15 演算端宿舍预约与离宿观测同步

- 目标：继续现有 RIIC 同步分支，将 Mower 本体演算已完成的宿舍预约、达标成员离宿及换人前观测修复同步到计算器；不修改本体源码，不新增游戏规则。
- 来源与范围：Mower `codex/income-validation-dorm-sync` 提交 `ab624c727`；同步 `mowerAlphaDorm.ts`、`mowerOrdinaryPlanning.ts`、`mowerSourceRuntime.ts`、`mowerCompletedDeparture.spec.ts`，将两份本体离线回归适配为计算器正式测试。来源文件以 SHA-256 固定，不将已提交源码表述为已合并上游版本。
- 分工与保护：riic_auto 仅写计算器上述实现、定向测试、来源记录、结构索引及本计划；主 agent 负责集成与统一交付。真实干员库、排班、浏览器数据和安装配置不变。riic_auto 不提交或推送；主 agent 统一提交并更新既有 PR，不同步 Windows 安装。
- 验收：保留同轮先入寝组员，达标成员腾床不召回未恢复组员；离宿前读取实测心情并停止旧恢复推算，FIA、跑单和训练既有读数边界保留。执行相关定向离线回归、类型检查与结构索引生成/校验，不进行真实设备验证。
- 备份：`artifacts/riic-dorm-observation-sync-20261015/source-before.zip`；SHA-256 `140bebfc910ce402ce81500fbc22eb14f47afec916ebfc177b0efd6102d229c0`，逐文件哈希已核验，恢复范围见同目录 `backup-manifest.json`。
- 状态：四个来源文件已同步；`mowerSourceRuntime.ts` 仅增量同步换人前观测，保留 RIIC 既有维护跑单暂停与队列清理，其余三文件与来源字节一致。正式新增七项回归在旧版复现六项失败，修复后七项通过；与达标离宿旧套件合计十八项通过，十一个相关套件共一百五十七项通过。最终类型检查、结构索引生成/校验与差异检查通过，证据位于上述备份目录。Mower 入口另由主 agent 完成三十一天演算（采样约六百七十二小时）；此项仅为外部 Mower 证据，本轮 RIIC 入口不宣称长窗口或真实游戏验证。最终生产构建通过，保留既有大分包提示；主 agent 统一提交并普通推送既有 PR。

---

# 2026-10-14 合并主分支的固定无训练计划规则

- 目标：在 `codex/mower-alpha-compat` 合并最新 `origin/main`，采用 `12d2dc192bcb733fafffedfd60cb57687cb12f8d` 的固定无未完成训练计划语义，解决现有 PR 的合并冲突。
- 分工与边界：native_engine 仅在 RIIC 仓库集成并验证；主 agent 负责最终核对、提交、普通推送和 Mower 同步。本轮不修改真实干员库、排班、浏览器数据或安装配置，不递归派工。
- 保留范围：初始材料库存及库存条件、观测变化唤醒、维护副表暂停理想跑单、普通回满离宿、恢复组员入寝、共享设施等级和已有自动评分改动。移除已退役训练计划 UI/状态/传参，训练条件固定返回无计划并保留诊断。
- 备份：`artifacts/local-scheduler-sync-20261014/before-training-merge.tar.gz`，SHA-256 `c786bd6f9362563d887b4b1483164db200303fca4c5aec9ba6c15feb6adf57c7`。
- 验证：定向覆盖计算配置、持久化/worker 调用、训练条件、库存/观测唤醒、维护与恢复组员；执行类型检查、独立生产构建、skill 清单重建/校验及结构索引生成/校验。
- 状态：已合并 `origin/main` 固定提交 `5bfc5b14f0603edecd2fcb2967419f080c630baf`，4处冲突已解决并暂存。17个定向测试文件共260项通过，类型检查、生产构建、skill校验和结构校验通过；构建输出位于 `artifacts/local-scheduler-sync-20261014/after-training-merge-dist`，仅有既有大分包提示。10个已有同步关键文件与合并前分支提交字节一致；冲突文件仅移除训练状态并保留库存输入和全部观测唤醒。当前保留未提交合并状态，交由主 agent 最终核对、提交和推送；本 agent 不提交或推送。本机 macOS 无法访问维护者的 `D:/Tools/R.I.I.C-Calculator`，Windows 安装目录未同步；此项不在本次合并验证范围。

---

# 2026-10-14 排班同步补充

目标：以 Mower `48ae46989` 为核对版本，同步 `b9ec78a82` 的普通回满离宿观测、`80c97ee60` 的恢复组员保留整组休息，以及维护副表暂停理想跑单规则。将 Mower `c2cd17883` 的共享设施等级适配回计算器，再同步到 Mower 本体演算。一图流仅更新排班编辑器，演算不在范围。

- 来源从已核对的 `3de2b2ac6` 开始比较，逐文件来源摘要和实际边界见 [来源清单](validation/local-scheduler-sync-2026-10-14/upstream-manifest.json)。
- 主 agent 负责备份、计划、集成、固定来源和最终验证；native_engine 负责维护暂停、离宿观测及设施等级；riic_auto 负责自动评分调用路径及恢复组员入寝；plan_ui 负责一图流排班编辑器。
- 影响范围：主副表切换、宿舍心情、理想跑单、设施容量和电力、自动候选评分、本体演算。没有新增干员或技能公式；保留真实干员库、排班、浏览器数据和设备配置。
- 设施等级覆盖导入、编辑后导出、未建造岗位保留、显式容量、电量及旧表推断；恢复组员覆盖替班、床位、预约、显式任务优先和失败原子性。只执行定向离线测试、类型检查、生产构建和结构校验。
- 备份：计算器和一图流各自的 `artifacts/local-scheduler-sync-20261014/source-before.tar.gz`；Mower 使用 `codex/scheduler-sync` 隔离工作区，原工作区未提交改动保留。
- 状态：计算器实现、定向回归、类型检查及生产构建完成。Mower 在隔离工作区固定本次提交，一图流编辑器交付到既有未合并 PR。Windows 安装目录在当前 macOS 主机不可用，保留该交付缺口。维护替班无人机操作、真实训练进度、持久返岗窗口和完整跨宿舍优先分床未移植，不将本轮同步表述为完整本体等价。

---

# 当前更新实施计划

## 2026-10-14 移除训练计划选项（已完成）

- 用户要求：删除「有未完成的训练计划」这一项，全部按无训练计划计算。沿用个人程序 main 推送和 D:/Tools/R.I.I.C-Calculator 安全同步授权；另一个一图流任务的既有计划修改保留，不纳入本次提交。
- 基线与备份：main 04def42eac7462bb14e030a2d45f3666f91c0c01；开工仅 UPDATE_PLAN.md 有既有修改。1759个已跟踪文件归档并逐项校验于 artifacts/training-plan-disabled-20261014/backup/source-before.zip，SHA256 3cf4fb6b6cd88b3f15864506ce1cd22be7d8a657e1f07a3d1030299d698cb593；既有计划文本和 diff 单独保留。
- 共享契约：本地模拟中 op_data.facility_has_mastery_plan('train') 始终为 false；省略状态、旧调用参数或旧持久化 true 都不能改成有计划。保留 Mower 原表触发表达式及原生高级 enable_mastery 的导入导出，训练进度仍不模拟；无训练条件的计算保持原行为。
- 分工：主 agent 唯一写入界面 CalculationConfigModal、workbench/settings、useWorkbenchCalculation、useWorkbenchPersistence 与对应界面/持久化测试，以及本计划、说明、领域 skill 和交付。训练规则 agent 独占 scheduler 的 types、rosterRuntime、compileRosterSchedule、scheduleAdapter、backupExpression、backupPlans 及三个训练条件相关 spec；移除可调训练状态，保留条件解析、短路及其他副表行为，不自行推送或安装。交叉只读审查由双方对实际 diff 执行。
- 验收：旧 true 设置恢复后不再显示或传递；直接编译/模拟无训练状态不报缺失；正条件不触发、否定条件正常触发训练室副表且原表不变；既有组心情/时机/主副表回归、Vue 类型检查、生产构建和结构索引检查通过。
- 交付：仅暂存本任务文件及本计划增量，普通推送并核对远端 SHA；从可证明与提交一致的程序输入构建并通过安全脚本备份/同步，逐文件核对管理文件及原用户文件。维护规则说明与独立 skill 的离线校验和同步，区分文件同步与实际启动证据。
- 当前状态：实现、双方交叉审查和17个相关测试文件226项回归全部通过（界面48、训练规则48、其他副表/编译/架构130）；Vue 强制类型检查、结构与离线 skill 校验退出0，生产构建12.20秒成功。程序提交12d2dc192bcb733fafffedfd60cb57687cb12f8d与远端main一致；独立skill提交3c39b105a9e67a86679a122b61870af43c69bbf3已同步。安装1007管理文件核对、1036原文件备份验证及28非管理文件保留完成。Pages成功，Windows Release仍运行；桌面新进程未启动验收。报告docs/UPDATE_2026-10-14_TRAINING_PLAN.md及本次artifacts保留完整证据。

---

## 2026-10-14 一图流产出算法同步（已完成，PR待合并）

- 目标：将当前云端固定提交 `c144b71697874f1dec67b431842d0ff36364fe58` 的产出计算与必要导入契约同步至一图流 `frontend-v2-plus`，完善编辑器与收益页自动传递。上次 PR277 已合并；网站原快照为 `8885cdc`，本次基于 `upstream/dev` 的 `9832a341` 沿用候选分支 `codex/mower-income-engine-04def42`。
- 恢复增量：用户要求按现在版本继续，已核对本地/云端 main 均为 `c144b71697874f1dec67b431842d0ff36364fe58`，其中 `12d2dc1` 将训练计划状态固定为无。按该固定版本更新运行时快照、网站输入契约/页面/测试；不改变原触发条件和高级 enable_mastery。旧 true/省略均不能开启训练状态，去掉必选门槛，结果明确固定无训练计划。既有随机种子-1及无进度时限继续保留。
- 恢复分工与验收：引擎 agent 独占 engine/ 和外部新版来源审计；兼容 agent 独占 calculate.ts/planInput.ts；测试 agent 独占 scripts/check-mower-engine-update.mjs及必要旧检查修订；主 agent 独占页面面板、计划、构建和交付；浏览器 agent 仅外部UI脚本/证据。共享 inspection.usesMasteryPlanCondition 为说明条件，结果 masteryPlanPresent 始终 false，移除 config 可调项；独立审查负责关键契约核验。验证训练正/负条件、旧true不可恢复、原输入保存、其他机制/实际库/随机/Worker回归；新版本源对照和浏览器完整窗口保留，按变化重跑必要项，最终普通推送必要核心PR。
- 恢复备份：旧候选 a868d6b4 tar 与当前主计划副本在外部 validation/source-sync-2026-10-14/resume-c144b71，SHA256 已核验；旧完整证据保留。仅生成的 public/llms.txt/sitemap.xml 为现有网站工作树改动，其他文件无未提交变化。
- 追加按钮转移验收：用户要求“排班表（Mower）”的现有按钮跳转并自动导入当前排班。已发现 openMowerIncome→saveMowerRosterForIncome(build_plan())→收益页onMounted读取同一存储键的已有实现，先按真实点击确认而不重复建设。95c17543候选备份位于resume-c144b71/transfer。独立审查仅检查现有边界；浏览器验收使用独立profile，通过公开导入/编辑/按钮验证主表、全部副表、替补/绑组、未知字段和高级设置完整，包含未保存修改及二次返回更新；失败保存/解析不得覆盖旧收益或跳走。若发现缺陷，主agent独占入口/存储修复，先保留红证据后按模块边界修正并重验。长测进行期间不写src避免HMR打断；本项不修改算法。
- 按钮实际缺陷与修复边界：独立浏览器首次转交完整成功，back后编辑器标题/主表/副表/高级设置被load_plan()重置；真实截图与新增回归红测已保存。主agent独占planStore.js、check-mower-plan.mjs和Mower编辑器README，使用模块内首次初始化标志保留本会话草稿，不新增持久化协议；显式导入仍替换排班，首次打开/重新载入页面仍按既有初始化。验证25项编辑器回归、真实首次/返回/再编辑/二次传递、保存或解析失败保留；生产最终构建及独立审查跟随新候选。算法源码与已经完成的c144浏览器长测不变。
- 边界：仅更新一图流浏览器 Worker 运行时闭包、必要参数/导入与页面适配及回归。保留每次随机种子 `-1`、一图流真实干员库/练度、原排班和完整成功采样的结果显示及延后提示。原程序业务源码、用户库、安装配置与独立 skill 不在本次修改范围；`D:/Tools/R.I.I.C-Calculator` 已有对应程序交付，本次网站没有本机安装同步对象。
- 备份：网站当前提交归档及本计划副本位于本地一图流验证目录 `validation/source-sync-2026-10-14/backup`；开工时两个源码仓库均无已跟踪本地修改，已有未跟踪资料保留。来源通过固定 Git 对象读取，不把后续本地变化混入快照。
- 分工：快照 agent 独占网站 `theoretical-output/engine/` 及外部同步脚本；兼容 agent 独占 `calculate.ts`、`rosterInput.js` 及新的专用输入适配模块；回归 agent 独占相关 `scripts/check-mower-*.mjs`；主 agent 负责页面入口、计划/结构核验、浏览器长测、集成审查与串行提交/PR。共享公开接口先回报，禁止并发改同一文件或自行推送。
- 影响核验：v078 三名新干员和技能解锁、回收站/14与16 QR、新旧高级配置/副表/共享绑组、alpha 默认、无人机容量250、疲劳深海与低阶段45%边界；固定云端源码为一致性 oracle，不静默更改用户排班或用旧策略冒充最新默认。
- 验收：源与移植哈希/依赖闭包；网站回归和必要新旧自包含用例；原图全部9副表的72h预热+168h采样，显式固定种子对照及浏览器每次随机真实Worker；生产构建、独立审查和必要结构索引检查。仅失败或新增变化触发额外复测；模拟不等于真实游戏/设备验收。
- 浏览器验收追加：网站旧五分钟总时限在随机种子 `363858` 的240h模拟仍推进至82%时强制停止；源主程序工作任务无该总时限。仅调整网站 Worker 生命周期为五分钟无合法单调模拟时间推进才停止，保留源200000积分区间限制、取消和无效报告拒绝。共享默认窗口避免客户端与计算器漂移；独立回归验证有效推进续期、无效/倒退/零进度不续期及超时/取消竞态，不修改算法、排班、种子或采样窗口。
- 交付：必要核心内容普通推送至个人 fork 并向一图流 dev 发起 PR，核对远端 SHA/PR 状态；不直接合并或部署网站。主项目计划仅记录本次集成与交付，程序二进制不变化。
- 当前状态：完成移植和交付，PR待上游审查/合并。固定源c144b71的125来源/移植哈希与闭包通过；新接口/面板固定无训练计划、旧true忽略、正/否定条件源对照通过。当前版本npm check:mower-income退出0，Worker21项；编辑器25项回归与真实按钮19组检查通过，首次/返回/再编辑/二次传递的payload与实际导出JSON严格相同，失败保留及重试通过。当前原图作者参数随机1198905590完成72+168h，全部9副表触发，浏览器与固定源343结果字段一致、23源诊断保留，延后提示与结果共存且旧fatal不存在；未启用Worker Debugger或挑种子。当前生产最终构建退出0，独立审查通过。
- 既有证据复用边界：原图与4公开夹具无训练条件，旧新workspace/compile/runtime全JSON严格相同，复用其旧长窗证据（4公开72+168h、默认随机2971550043的320字段/22源诊断/9副表触发），不宣称这5个长窗在新版本重新运行。当前作者原图新随机完整浏览器与源重放是新增验收。真实登录API/游戏/设备不属于本次运行证据。
- 最终远程：网站候选7823806b2ec5c5f3cda19d796df282ef89b3736b已普通推送fork且服务端SHA一致；[PR293](https://github.com/Arknights-yituliu/frontend-v2-plus/pull/293)已创建并附当前任务，base dev/head codex/mower-income-engine-04def42，OPEN非草稿、MERGEABLE，当前无CI检查项。未合并或部署。源项目仅本计划文档同步，不修改程序业务或已安装文件；本次网站无D:/Tools安装对象。
- 备份/产物与整理：开工site-before.tar SHA256 6B2FE1D3F7F61CF8528CF12BB73675CDB8413F0C239D3925AE99B96DD2D7102B；恢复候选a868备份SHA256 4CC157EAE76F67D33923CB1D24A51EEC5988FFAB3D3183FCCAAF6871E583B4AE，按钮前95备份SHA256 5244EFA70D2F7F1A0F78A9C6603B554B26A895B7958CD930B13BF362DB7A91D9。旧04和新c144证据均保留在外部validation/source-sync-2026-10-14及resume-c144b71。构建生成的public/llms.txt/sitemap.xml仅按本次归属恢复，未提交。按钮验收37份本机资料已逐文件核验SHA移出源码checkout，与独立审查/备份合并保留；外部脚本输出路径修正，不将任何私有fixture、原图、构建、缓存或验证资料纳入PR。网站工作树干净，原用户数据未修改。本计划以docs [skip ci]普通提交同步主项目，最终实际远端文档SHA另存本机交付receipt，不改变固定算法来源。

---

更新日期：2026-10-14。当前目标：核对 GitHub 最新 PR 后，只补齐尚未通过验收的新旧 Mower 排班兼容、排班页可配置无人机上限（默认250）及疲劳深海猎人的歌蕾蒂娅制造加成。保留真实干员库、主副排班、未知字段及安装配置。

## 2026-10-14 当前增量任务（PR10核验后修订）

### 范围与已确认授权

- 本轮最新PR已验证并合并（初验时为草稿）[#10](https://github.com/Panda-Panta/R.I.I.C-Calculator/pull/10)，先验head `779275494fc3890ef248e88b4f1550c4d295f151`，最终集成最新head `0630aa399ab77adac2b9ff032da7d65b42f4afc9`，base `70f6436288640c158f825599373dc9f602f7c931`。连接器列表漏掉此PR，之前“最新#9/无现成修复”的判断已经撤回；最新列表、132文件diff和14项上游来源哈希使用直接GitHub API固定。
- 用户明确选择：**验证通过后，将#10和本次补充合并到main，再同步软件**。正式合并、普通推送及安全安装同步由主agent串行执行，不重复索取日常确认。
- PR10已实现新版格式、真实共享绑组、高级设置/编辑、产物切换、宿舍隔离、默认250及疲劳深海受益。通过隔离验收后直接复用这些实现，跳过本轮重复模块；只补确实缺失的输入/一致性及独立审查缺口。

### 备份、隔离与用户数据

- 开工基线main/远程均70f6436，已跟踪及暂存修改为0；665项既有未跟踪资料保留。开工归档 `artifacts/mower-drone-abyssal-20261014/backup/source-before.zip`，SHA256 `50641aac72b9e0c7e82e472ed6f0436da27b8fd577839a9edb0cb5f410f5833d`。
- 获得PR10后，完整保留本轮候选工作1715文件并逐文件校验：`backup/before-pr10/source-with-current-work.zip`，SHA256 `076a2fe18d8cdda83d986bfcac63241f3cffc400ed6708d2cc2dbe1e58df738c`。重复实现仅退出最终候选，备份和旧验收证据保留。
- PR10原样源码隔离于 `artifacts/mower-drone-abyssal-20261014/pr10/source`，ZIP SHA256 `e2d744ed4053e5cce77c77630635294936fe4d04025e191fbabeca18c9c1f2af`；新增补充在独立 `candidate-source` 开发，避免污染原PR10全量验证。最终由主agent集成回实际Git checkout并从提交构建。
- E:/OneDrive/Mower全部10组JSON/JPG只读取副本并校验SHA256。PR10验收：20项均成功，9JSON原样往返、1旧表只迁移4项明确退役字段；10JPG与配对原JSON相同，7份高级参数120/1/.5、3份100/3/.75，全部编译/运行0error/0warning/0info。旧表迁移有4条提示，原始OneDrive文件不改。

### 当前唯一写入归属与实现契约

1. **主agent：无人机设置/集成/文档交付**。写candidate的 `domain/droneCapacity.ts`/`defaults.ts`/`roster.ts`、workbench store/adapter、独立DroneCapacityInput及PlanToolbar、productionTimeline/scheduleSimulation和专用测试。本地容量默认250，整数非负，保存恢复、旧显式值、静态/动态/库存/候选/副表共用领域解析；原生Mower导出不新增本地容量字段。公开API显式资源覆盖统一影响效率和库存且不改原输入。
2. **主agent：低阶段边界补充**。PR10原疲劳四人40%受益保留并通过验证，跳过重写；仅修 `operatorRules.ts` 中E0/E1错误统一90%的封顶为45%，E2保持90%。用静态及动态既有验收复核提供者、明确名单、个人技能/1%、清零、不复制及贡献守恒。
3. **调度subagent：局部缺口**。只写candidate的 `mowerAlphaMetadata.ts`/`compileRosterSchedule.ts`/`scheduleAdapter.ts`/`backupPlans.ts`和新专用spec。排除多绑follower/非anchor对独立返岗deadline的干扰；只有defined调用选项覆盖导入高级值；显式旧床位dormOrder与原生房间/_low顺序兼容进入alpha且跨副表保持优先级。另将长测中过时的默认模型身份断言同步为PR10的alpha入口，保留产出/时间/数据不变断言。保留PR10所有正确既有实现，不使用本轮平行重复内核。
4. **兼容/来源/独立审查subagent**。不写业务源码，固定PR10来源与真实输入，审查实际选用PR10及补充diff。最新原生metadata已核对alpha ab0a4e5/dbd2ed1，核心共享工作循环和失败预演保护已验证；显式旧兼容模型和真实alpha产品入口分别报告。
5. **来源审查subagent：自动化配员补充**。全量红灯定位自动化候选被PR10原生混合组替班校验全部淘汰：常驻工作狂Lancet-2被生成器错误放入普通休息组且没有替补。新增唯一写入范围为candidate `optimizer/combinationAllocation.ts`及专用组合回归；沿已有常驻/分组契约排除生成的工作狂组成员，保持普通自动化成员组及其联动。先快速生成/编译回归，再受影响完整候选测试；其他路径不可同时写。
6. **疲劳/性能诊断subagent**。只读对照原样PR10与候选长测，分别定位显式旧模型的歌蕾蒂娅疲劳断言和实际练度96h测试的超时；先记录触发与来源，业务修复先回报，不能靠删除断言或提高限时掩盖未定位循环。
7. **最终全量残差的测试契约**。首轮2651项为2589通过、61失败、1既有跳过。原样PR10与候选的完整240h旧模型轨迹/收益逐字节一致，疲劳2.1964869858310814h由原表候补/床位等待形成，修正旧“永不疲劳”名称与固定统计，其他11断言保留。主agent更新默认250相关数值、授权规则文件哈希和PR训练状态Worker参数断言；来源subagent只改孤立回收容量测试中无关的普通组名，11项通过。调度subagent只写8个旧邻域/草案spec及专用src/test床夹具：旧空宿舍不等于原生Free床，保留PR严格校验，不放宽业务validate。性能subagent仅把真实练度spec聚焦现有generate/evaluate公开准入API（仍真实24+72h），完整三阶段由既有集成覆盖；252原三阶段用例在最新自动化修复后隔离复测，不缩断言或限时。

最新PR的b2c3610只读活动观测及0630aa3文档已优先采用；原样PR计划/长测历史保留于docs/UPDATE_2026-10-13_MOWER_ALPHA.md及固定源码归档。本计划为本轮集成和交付的唯一入口。

### 验证与交付标准

- [x] 原基线133项、真实输入20项、PR10精英/疲劳29边界（25通过、4定位低阶段封顶）及原始来源核对完成。
- [x] 重复源码已冻结/备份；共享组12h循环、真实alpha完整候补匹配及失败状态守恒验证通过。
- [x] 必要补充red→green和独立审查完成；冻结候选全量2653通过、1既有跳过、0失败。最新PR活动观测追加127项回归及8组完整数值对照通过，最新类型检查通过；正式提交1111c2d从干净源码类型检查和生产构建成功。
- [x] 维护本计划、源码结构索引、真实最终实现的领域skill与报告；旧候选测试结果只作历史证据，不能当作最终交付验收。
- [x] 按用户已授权合并PR10到main，再提交本次明确补充并普通推送；验证本地/远端SHA及CI状态，不强推、不覆盖无关工作。
- [x] 同步独立skill仓库的固定规则/来源说明与完整离线包；报告Mower来源各自范围，不宣称整套最新版完整移植或所有agent平台实际导入。
- [x] 安全脚本备份并同步 D:/Tools/R.I.I.C-Calculator，逐文件校验管理文件与原用户文件，保留干员库、排班及WebView2；分别报告文件与实际启动验证。

完成证据：PR10 merged=true、程序提交1111c2d远端一致；1007安装管理文件哈希通过、28原非管理文件保留，1036原文件完整备份。Pages成功、Release仍运行，桌面新进程/游戏实测未执行。交付前来源复查见freshness-at-delivery.json，范围内上游有新推进，保留已验证固定快照。

无新机制场景应保留数值；默认235→250、新高级参数/原生旧字段迁移与低阶段45%修正的预期差异单列。静态、动态、真实JSON/JPG、原生源码与设备/游戏证据分层记录。

---

以下保留最新PR10的原计划与历次验证记录；当前集成交付状态以上方本轮清单为准。

## 本次来源与边界

- 计算器基线：`70f6436288640c158f825599373dc9f602f7c931`；Mower alpha：`ab0a4e5bec23f6f8d7c37b0648f05dda28f31866`。
- 干净源码备份：`artifacts/mower-alpha-20261013/source-before.tar.gz`，SHA-256 `72a881f69b9d13547c77f14d76e92a8175c445583d6be5a29e4ef27276c1e617`。
- 在独立克隆的 `codex/mower-alpha-compat` 分支实施，不修改 Mower 源码或个人配置。交付为上游 PR；本次不发布独立 skill 或同步维护者的 Windows 安装。
- 仓库引用的 Windows 私有 `agent-dev-workflow` skill 在本机不可用；使用仓库内 `DEVELOPMENT_WORKFLOW.md` 和基建领域 skill 的可执行流程。

## 分工与验证

1. 兼容层 agent：核对最新主副表、字段与导入导出，在 `src/workbench/compat/` 实现并测试；共享类型修改先协调。
2. 调度 agent：核对副表叠加及配置编译，负责 `src/scheduler/backupPlans.ts` 及其专项模块和测试；共享类型修改先协调。
3. 共享组 agent：实现共享绑组及确认状态、固定宿舍互换与 Free、观察缓存及菲亚流程；按原生函数制作独立离线决策对照。
4. 主 agent：共享类型、计算入口与联动整合，来源和兼容说明，结构索引，针对性测试、类型检查和独立生产构建，最终审查、提交和 PR。

验证覆盖：主副表字段和干员标识往返；副表增减与取消恢复；宿舍顺序和心情上下限；新增字段在实际模拟中的消费；旧输入回归；不支持的机制不得静默计入可信结果。保留历史来源证据，不将更新来源标签冒充全量行为移植。

## 2026-10-14 第二张排班图与训练计划选项

- 新图仅本地验证，保留原表；基于提交 `1e70f5550446a094dec2f47f1a214ebe06ff56ed` 备份到 `artifacts/mower-alpha-20261014-plan2/source-before.tar.gz`，SHA-256 `4db8c714c581254880355eac2f4ff19e01a98e07e6ea3c17fb010b1caeae48a2`。
- 复现：主表省略训练室、副表新增两岗位被拒绝；`group_min_mood` 与 `facility_has_mastery_plan` 条件尚缺适配。
- 校验/副表 agent 负责右侧房间容量和有效副表建房；原生语义 agent 负责两个条件及合成回归；兼容 agent 负责原图24h及72h预热+168h采样；主 agent 负责用户要求的本地训练计划选项、编译参数、联动检查和 PR 更新。
- 模拟选项明确表示整段模拟固定有/无未完成训练计划，不推断真实设备任务，不改变导出 JSON；没有显式输入的程序调用在使用该条件时应报告缺少状态。
- 验证包含导入导出键集、Current叠加、开关两分支、副表取消、工作/宿舍状态，聚焦测试、类型检查、构建和浏览器控件检查。长测未完成时保留诊断，不报告完整长期收益。
- 两种训练计划状态均完成24h；无计划长测在24.2506h复现 `free_room` 的同床释放重入，已保存证据并主动中止，非达到预算失败。已按原生非菲亚宿舍确认流程补上整房计时失效重读；最终新表72h预热＋168h采样通过、50次延后全部恢复，两种训练状态24h通过。第一张表初始12的24h复测通过，其长测未重新执行。本轮18文件254项聚焦测试、类型检查、独立构建和结构校验通过；新增选项及修复随既有草稿PR交付，保留首批交付的长期模拟边界。

## 2026-10-14 第三张排班图预热纠错循环

- 用户报告本地网页预热在约16小时停留超过25分钟。14 QR原图仅存本地产物；默认全24在17.057小时复现宿舍4第三格梅尔纠错重复，5000积分区间仅推进至17.322小时。菲亚12同样复现，区别于前表密集充能。
- 修改前源码备份：`artifacts/mower-alpha-20261014-plan8/fix/source-before.tar`，SHA-256 `560e198c8a3613f866c8aaaef7ba49175d948ebd932f28629769eb715d8a06ff`。
- 兼容agent负责私有图解码、受限复现及长测；审查agent负责固定宿舍/Free与绑组替班的原生语义核对；主agent负责最小调度修复、合成回归、文档和既有PR交付。
- 保留排班、隔离分组、防呆和初始心情策略；验证修复前合成失败、修复后原图72h预热+168h采样及相关宿舍/绑组回归。不要用扩大预算或改变菲亚策略掩盖重复纠错。
- 状态：已修复当前/待执行绑组的动态床判断及具名替班保护；6项合成回归通过。最终250容量下原图全24的72h预热+168h采样40.31秒完成、20005区间，无重复纠错；18段延后中16段恢复，2段残留如实保留。

## 2026-10-14 无人机容量与承曦格雷伊

- 用户确认当前无人机上限为250。领域快照中的巡线框架已为每10架上限增加1%（最多25%），现有公式正确，但默认容量和库存仍为235，导致默认技能只计算23%。
- 容量agent更新共享默认容量、库存溢出、保留量边界及相关数值回归；主agent更新承曦格雷伊默认/覆盖容量测试及交付记录。保留已有显式容量覆盖和原排班触发门槛，不把库存上限与Mower单次切产物策略限额混同。
- 与前项共用修改前源码备份。250满仓、溢出与支出守恒、251非法初值、承曦格雷伊默认25%与最高25%封顶及生产联动已验证，用户图完整复测通过。本轮21文件299测试、类型检查、构建与结构校验通过，准备随既有PR提交。

## 2026-10-14 歌蕾蒂娅长时间闲置

- 私有 plan (10) 原图解码复现：全员初始24、固定无训练计划、room_2_2赤金无人机，72小时预热+168小时采样；歌蕾蒂娅采样闲置12.8538小时，最长一段4.995小时。
- 根因：alpha选人仍使用旧版普通满心情取消分支，缓存24而预测23.21时错误把具名恢复目标改Free并清零消耗速度；固定alpha `ab0a4e5` 不做此取消。修复限定宿舍选人执行边界，保持旧默认来源、个人上限、固定替班和用户排班。
- 备份：`artifacts/mower-alpha-20261014-plan10/fix/source-before.tar`，SHA-256 `4d9bbeb77954fc0cc322903eada42524a0b3e20a36fee09d993fc647538c8587`，对应修改前提交 `e7a6a9d`。
- 主agent负责最小生产修改和交付；审查agent负责固定源码独立合成oracle及执行边界回归；兼容agent负责私有图前后完整模拟和闲置轨迹。私有图片、表、轨迹不提交。
- 第一次修复复测暴露第二处旧规则：alpha组内恢复时间差按首床减后床判断，歌蕾蒂娅先恢复时漏掉4.44小时差值并反复整组返岗。追加按固定源最晚减最早修正，保持阈值、额外等待上限和原排班不变。当前未移植新版normal_return_time持续窗口；验证和结论限定本次故障。
- 验证要求：合成回归修复前失败、修复后通过，当前满心情/旧缓存/个人上限/禁止恢复/默认兼容分支及相关宿舍组回归；原表完整窗口、类型检查、独立构建、结构校验；提交到既有PR。
- 已完成：19文件200项、类型检查、构建与结构校验通过；原图240小时完整结束（86.08秒），歌蕾蒂娅样本闲置12.8538→9.1092小时。剩余长闲置均是实际满24后释放宿舍，强制上班条件未重新激活；63段延后末尾2段未恢复。已备份私有测试并从源码移除；提交e86ca46已推送既有PR。

## 2026-10-14 深海零心情驻留加成

- 用户明确：制造站中的深海干员即使0心情，仍触发歌蕾蒂娅中枢加成，只损失其基础1%进驻效率。旧实现把接受加成的人数传入activeOperators，错误漏掉零心情受益者。
- 目标：仅歌蕾蒂娅的制造联动按物理驻留计数与分配，基础效率和干员自身技能继续按心情失效；保留自动化覆盖、技能阶段、单站90%上限与槐琥不可复制的约束。不得将所有零心情干员恢复为技能生效状态。
- 备份：`artifacts/mower-alpha-20261014-zero-mood/source-before.tar`，SHA-256 `cbb4767d8d851087483478a7402d4fcb4ad39b7fd36e7d9d367d9a0c85fbe330`，基线 `e86ca46`。
- 规则agent负责operatorRules及聚焦回归；兼容agent负责私有策略副本验证，主agent负责联动检查、文档和既有PR交付。原图/表保留，不把用户否定的乌尔比安>23.5条件写入原表。
- 验证：静态零心情名单和实际模拟active集合两入口，0/正心情深海混合、歌蒂自身0心情/不在中枢、自动化覆盖、槐琥复制、总项与个人明细守恒、采样产出；测试、类型检查、独立构建及结构校验。
- 完成：8文件157项通过，类型检查/构建/结构校验通过；常驻四深海0心情工作的副本240小时完成，歌蒂样本闲置仅57.5秒，68段延后均恢复。动态副表试验因循环停止、不交付；原表未覆盖，已验证副本保留本地供用户导入。准备随既有PR提交。

## 2026-10-14 移除宿舍候补临时提优

- 用户明确要求移除模拟器中宿舍候补因低心情临时提升优先级的策略。候补在低心情及0心情时仍保持候补层级；手动指定的优先级、正常主班低心情调度、候补待命及随组返岗保留。
- 基线ac0fdaf，源码备份 `artifacts/mower-alpha-20261014-standby-priority/source-before.tar`，SHA-256 `ea6d4fd03fe42ca2b6bbd47bb6daa4b152d7cb6fbc4bab89b10afdc53e79a1c7`。工作区干净；不修改用户原表。
- 主agent移除临时状态、观察/规划入口及层级分支，更新界面说明和交付；审查agent负责候补分床/接管/观察回归与历史夹具差异说明；兼容agent负责既有私有排班副本完整重放。变更是用户指定的模拟策略，不宣称与保留该策略的历史Mower源码相同。
- 验证覆盖低心情和0心情不提优、不额外保床、正常候补分床和随组返岗、手动优先名单、副表与预演；聚焦测试、类型检查、构建、结构校验后提交既有PR。
- 完成：14个聚焦文件183项通过，4项新行为断言已验证修复前失败；类型检查、独立构建和结构校验通过。既有深海主表零心情工作副本保持同输入，72小时预热+168小时采样约115.08秒完成，18548区间、工休时长、产出及任务计数与修改前一致；歌蒂闲置57.5秒，68段延后全部恢复。临时私有测试已归档移除，本地4173已提供新代码。准备提交既有PR。

## 2026-10-14 候补不参与绑组心情决策及菲亚局部回退

- 用户确认：候补自身心情不影响绑组上下班；仅撤销本轮菲亚相关改动，初始心情保持默认24。新图片与此前同名图内容不同，当前原图在19小时附近出现约9秒一次深海上下班循环，菲亚次数没有同期增长。
- 基线8bc6b66，源码备份 `artifacts/mower-alpha-20261014-standby-group/source-before.tar`，SHA-256 `e7a35a257065bc26b64953497d257a605cb8497e9f683ebd081ea4357f73d37d`；不修改私有原表。
- 主agent修正有绑组候补的普通下班触发/返岗心情决策，保留随组成员及显式副表条件；审查agent按70f6436基线回退菲亚专属调度差异并验证，保留通用宿舍计时/共享组及高级设置导入；兼容agent复测新私有图。初始12仅是既往私有测试输入，生产默认仍24；每小时固定恢复2为基线既有逻辑。
- 验证：低/0心情候补不触发整组下班、不拖延返岗，普通锚点低心情仍触发且带上候补；菲亚旧选人/缓存/阈值行为聚焦测试；当前图片默认全24的72小时预热+168小时样本；类型检查、独立构建、结构校验后提交既有PR。
- 完成：最终代码同输入重放240小时约60.68秒、18958区间，与首轮统计逐值一致。20个聚焦文件共261项通过（重叠运行不累加），末轮Metadata四文件51项通过；类型检查、独立构建及结构校验通过，本地4173已提供新策略说明。新图原配置未改，歌蒂样本闲置50.5秒；末尾红松一段延后未恢复，深海无未恢复延后。准备提交既有PR。

## 2026-10-14 恢复候补宿舍临时提优

- 用户要求恢复候补低于急救线的临时宿舍低优策略，同时保留候补自身心情不触发整组下班、不影响返岗心情判断。固定alpha ab0a4e5的is_group_shift_anchor明确“候补升为低优不改变身份”，resting的shift_candidates排除有绑组候补。
- 基线1660f64；源码备份 `artifacts/mower-alpha-20261014-restore-standby-priority/source-before.tar`，SHA-256 `f359d41d18d95259957a3f275ad38db85db810c2a876c168fe70eafa641af2ca`。不修改菲亚回退或用户原表。
- 主agent恢复临时状态、观察/规划更新、分床层级与副表继承，canStandby保持不依赖临时提优标志；审查agent负责低心情提优/实际回班清除/手动优先及不触发整组下班回归；兼容agent以最新图全24原配置跑72+168小时。
- 验证聚焦宿舍分床、主副表重建、观察及绑组心情边界，类型检查、独立构建、结构校验后提交既有PR。原始历史fixture保持不变，恢复其提优状态断言。
- 完成：17个聚焦文件235项通过，类型检查、独立构建和结构校验通过。最新原图全员默认24、无训练计划、room_2_2赤金无人机，72小时预热+168小时样本约49.94秒完成，18958区间；与前轮工休、事件及产出逐值一致，19小时循环未再出现，歌蒂样本闲置50.5秒。56段延后55段恢复，末尾红松1段仍未恢复。私有测试已归档移除，本地4173已提供更新。准备提交既有PR。

## PR10阶段状态（历史）

适配代码、界面和 578 项聚焦回归已集成，按草稿 PR 交付。原图 14 QR 往返和校验通过。全员初始心情 24 时，原表在 20.0718075 小时耗尽默认 200,000 区间预算；按用户要求仅将菲亚初始心情改为 12 后，24 小时通过，但 72 小时暖机＋168 小时取样在总计 90.6318464 小时再次耗尽预算。关闭菲亚防呆与连续心情观测产生密集微小缺额充能，初始 12 仅推迟问题；长测未完成，不能判定真实四目标排班无效。原策略与四个充能目标均保留。源码通过 ALEXsun0 的 codex/mower-alpha-compat 分支普通推送，上游以草稿 PR 交付，长期模拟问题保持待修复。源码、证据边界及后续所需观测模型工作见 [本次报告](docs/UPDATE_2026-10-13_MOWER_ALPHA.md)。

---

# 上次更新实施记录

更新日期：2026-10-12。目标：按最新 GameData、PRTS、明日方舟工具箱补齐新干员后勤技能，并接入 Mower alpha 的回收站和 14 QR 图片格式。保留真实干员库、排班及旧计算结果。

## 已核对的结构和来源

- UI：`src/components/workbench`；编辑与持久化：`src/workbench`；公共业务类型：`src/domain`；规则：`src/engine`、`src/rules`；原生调度：`src/scheduler`；生产和心情模拟：`src/simulator`；配员搜索：`src/optimizer`。
- `WorkbenchShell` 已拆出 composables；新增机制继续使用独立模块，不向主壳或旧效率计算器堆积规则。
- GameData 固定提交 `17759cc8cdf37388414145d16262a3a06f3ab25e`，v078，客户端 2.7.81。432 名干员，929 条阶段技能；本次新增德·托莱多、旅骨、克莱门莎，共 8 条技能版本。
- Mower alpha 回收站来源固定提交 `7aac30fbf6a89592ffdfbaad0c52e6b64946f81e`。其余已有 Mower 端口保留原固定来源，不宣称整套最新 Mower 全量同步。
- 更新前源码已备份至 `artifacts/gamedata-update-20261012/backup/source-before-gamedata-update.zip`，SHA-256：`9f1a8abb3f552a8facb1c193fff263a68f6dad08ea13241e53bb00769a2b6990`。既有 5 个计算场景已保存更新前基线。

## 顺序、分工与完成标准

1. **结构与规则**（主 agent）：保存项目约定，确认模块边界与备份；完成前合并审核所有并行结果。
2. **算法与联动**（subagent）：拆分新后勤机制；验证克莱门莎同站条件、德·托莱多宿舍与招聘位联动、旅骨技能阶段/配方条件，以及回收站对全局人数、心情、设施等级和其他干员的影响。只修改新规则模块和独立回归测试。
3. **Mower 与模拟**（subagent）：完成回收站旧存档迁移、JSON 主副表/候补往返、实际等级工位、电力、材料计时与收取，14 QR 导出和 14/16 QR 导入；保留旧固定夹具语义。只修改 workbench compatibility、相关 scheduler/simulator 扩展和对应测试。
4. **界面**（subagent）：验证回收站卡片、编辑工位、技能阶段预览、技能检索、日志、排班图；限定 components/workbench 的新增内容与测试。
5. **skill**（subagent）：核对最新三方数据及 Mower 来源，更新规则、覆盖边界和版本清单，准备独立仓库和通用 Agent Skills 包；验证 YAML frontmatter、相对引用、查询脚本及文件哈希。受保护目录的写入由主 agent 统一应用。
6. **结构索引与同步工具**（subagent）：根目录结构图自动生成并可校验；维护更新工作流；准备安全的 D:\Tools 同步脚本，必须备份、校验目标边界、逐文件比较，保留用户配置和数据。只修改约定的文档和工具脚本，不直接发布或覆盖安装。
7. **汇总验证**（主 agent）：全部类型检查、测试、生产构建；5 个既有场景数值与事件基线比较，仅允许来源版本和未建回收站结构等已解释的差异；检查独立审查反馈。测试结果、影响矩阵和限制写入更新报告。
8. **交付同步**（主 agent）：检查远程分支变化后提交、推送已验证源码；发布独立 skill 仓库；备份并同步 D:\Tools\R.I.I.C-Calculator，验证构建清单与哈希。没有成功的动作明确报告，不以文件复制冒充应用运行或实际 agent 导入。

## 影响验证矩阵

| 条件 | 预期 | 证据要求 |
| --- | --- | --- |
| 没有新干员，回收站未建 | 原效率、收益、工休与原生 JSON 不变 | 5 个固定场景前后比较及旧测试 |
| E0/E2 或不同技能槽 | 同槽版本替换，独立槽叠加 | 数据审计和阶段边界测试 |
| 克莱门莎独处/有同事/同事心情为 0 | 同站附加效率和自身心情消耗同时启停 | 数值回归 |
| 德·托莱多在宿舍，办公室额外招聘位变化 | 全体恢复按类别最高值，含自身 | 宿舍多人回归 |
| 回收站 0/1/2/3 级 | 不自动建造；工位 0/1/2/2；耗电 0；基础速度 0/100/100/120% | 导入、校验、计时测试 |
| 回收站驻员、离岗、心情耗尽 | 全局在岗计数按机制范围变化，个人技能停止，基础转化继续 | 联动、模拟与人员状态测试 |
| 回收站满仓/待办收取/暖机 | 暂停、恢复、样本计数正确；不虚构随机材料价值 | 计时及原生收取回归 |
| 旅骨加工两种指定材料/其他配方 | 相对 +90%，10%→19%；其他配方不变 | 加工边界回归 |
| 新旧排班 JSON/图片与既有本地存档 | 数据、候补、其他方案及未知字段保留 | 往返、迁移、二维码测试 |

## PR10阶段状态（历史）

开发、验收和同步完成：来源校验、备份、独立模块、联动与审查通过；全量 2329 项通过、1 项原有跳过；类型检查、生产构建、5 个旧场景完整数值/事件比较通过；安全同步 15 项和打包入口 7 项检查通过。源码提交 `27be2cc` 已普通推送并从干净提交重建产物，独立 skill 仓库及完整 ZIP `v078-20261012.1` 已发布并核对远程 SHA/资产摘要。D:\Tools\R.I.I.C-Calculator 已完整备份并同步，1007 个管理文件哈希核验通过，28 个原有非管理文件保留。GitHub Pages 成功，Windows Release 流水线补录时仍运行；本次未执行桌面启动或所有 agent 产品逐项安装。验收、来源影响矩阵、备份与交付记录见 [本次更新报告](docs/UPDATE_2026-10-12_GAMEDATA_RECYCLE.md)。

## 2026-10-14 默认初始心情使用个人上限

- 用户要求默认初始心情使用干员配置上限；同时核对阿罗玛耗尽任务未刷新是 Mower 源问题还是模拟器移植问题。后续用户明确要求同时修复 Mower 本体的耗尽刷新，并覆盖跑单刷新干员；两边同步过渡规则，不改变用户原表。
- 基线8625d8a；源码备份 `artifacts/mower-alpha-20261014-initial-upper/source-before.tar`，SHA-256 `daaf8cdfcf30480be5185da86ad658f8c353c105ab89b931a9fe0527440d86ac`，修改前工作区干净。
- 主agent负责实现、初始化边界与交付；源码审查agent只读核对固定alpha及可达最新alpha耗尽刷新顺序；兼容agent负责独立初始心情回归及原图72+168小时复测。
- 默认个人上限覆盖令夕模式、铅踝/红云组合、全局与个人心情上限；显式初始心情输入保留，运行途中副表切换不得重置已有心情。无特殊上限的旧场景保持24；菲亚按自身上限初始化，不重做先前回退的充能逻辑。
- 验证：聚焦初始化/主副表/模拟测试、类型检查、独立构建、结构校验；提交既有草稿PR，本地4173源码更新。遵守当前会话范围，不同步Windows安装或发布独立skill。

- 范围追加：副表切换导致刷新配置撤销时，安排任务保留切换前规则，实际移动按新旧规则合并触发耗尽及指定贸易站刷新；安排完成清除，延期保留，预演不改变真实状态。Mower 修复位于独立 alpha 工作树，并单独交付 PR。

- 验收完成：11个聚焦文件143项通过，末轮新增指定贸易站执行顺序回归后相关两文件27项通过；类型检查、生产构建、结构校验通过。原图默认上限与显式全24各完成240小时，阿罗玛原约21.7分钟零心情在岗均消失；令默认12时预热闲置降至约14.12分钟。默认上限回放末尾1段延后在观察窗口内未恢复，显式24全部恢复，完整边界见更新报告。源码与私有证据分离，功能提交 `2b18223` 已普通推送至既有[计算器草稿PR](https://github.com/Panda-Panta/R.I.I.C-Calculator/pull/10)；Mower功能提交 `bca850a1f` 已提交独立[修复PR](https://github.com/ArkMowers/arknights-mower/pull/1425)，其4个聚焦文件116项通过。本地4173已核对提供新初始化与刷新代码。

## 2026-10-14 演算推进过慢提示

- 目标：后台按实际用时上报模拟进度，长时间推进过慢时显示最近涉及的干员、心情、绑组及任务；后台无响应时仅展示最后观察状态，不断言干员有错。提示不改变调度、计算结果或自动停止策略。
- 修改前基线7792754，工作区干净；源码备份 `artifacts/mower-alpha-20261014-stall-diagnostics/source-before.tar`，SHA-256 `1e7498e8519d18ddfefb86d8029739e73cabad3295804e83044856294607dfde`。
- 分工：主agent实现有界诊断采集与模拟上报；UI agent负责worker消息、无响应提示、工具条展示与相关测试；独立测试agent验证采集和模拟结果不变。
- 范围：计算器独立模块、进度通信和显示，更新结构索引及报告，聚焦测试、类型检查、构建后更新现有草稿PR。本轮不改Mower调度或用户原表，不同步Windows安装。

- 提示功能验收：9个聚焦文件94项、类型检查与生产构建通过；只读审查无剩余阻断问题，汇总阶段保留最后观察。继续按用户追加的plan (11)原图调查采样123小时推进缓慢，图表和回放证据保存在独立忽略目录，不改原表。

- 交付：提示功能提交 `b2c3610` 已推送并更新既有草稿PR，本地源码已更新。追加原图调查采用两个明确种子42与20261014，各完成72小时预热加168小时采样，约43.24秒与47.82秒，均未复现123小时停滞。用户随后确认已不再卡住；无法仅凭此前相关干员提示确定原次原因，不调整用户原表或干员配置。

## 2026-10-14 满心情宿舍清退循环

- 用户确认 plan (13) 运行时关闭“搓玉”“卖玉”。同配置采样约10.95小时复现予愿安洁莉娜清退循环：缓存已观察24心情，旧工作耗速使预测略低于24；任务规划立即清退、执行却延期，重复重建后每轮仅推进1微秒。
- 基线0630aa3，源码备份 `artifacts/mower-alpha-20261014-plan13/source-before.tar`，SHA-256 `514229d309d98df6febab25573574177a19426a19a4242360974da63d56168ef`。私有原图、派生配置和轨迹仅留本地。
- 主agent统一alpha普通清退的已观察回满判定；测试agent负责独立合成边界回归；源码审查agent核对原生差异并审查；兼容agent用确认配置完整重放72小时预热加168小时采样。
- 保持位置验证、禁止清退、个人严格上限、未满延期、合并任务逐员判断及旧版路径；不调整时钟、菲亚规则或用户表。验证红绿回归、相关调度测试、类型检查、独立构建、结构校验后提交既有草稿PR。本轮范围为计算器修复，原生同类判定差异另行说明。

- 验收：核心回归修复前失败，修复后12项新增边界与相关调度共126项通过；类型检查、生产构建、结构校验、独立审查通过。本地4173已核对提供修复；同确认配置240小时66.93秒完成、24655区间，未改默认预算或其他策略。准备提交并普通推送现有草稿PR；不改Mower源码或Windows安装。

- 交付：功能提交96cdaa8已普通推送并更新现有草稿PR；本地源码已更新。长测报告成功但私有运行器因60秒同步RPC超时以1退出，此限制已记报告；60段换班延后57恢复、末尾3段未恢复，不将推进修复等同于所有排班等待消失。

## 2026-10-14 最新alpha增量同步

- 本轮联网固定最新alpha为 `3de2b2ac6f1aeff6513b63faaeea4b2369cf8856`；与既有ab0a4e5比较6次提交。范围为计算器可执行的排班/宿舍/副表及对应设置，保持先前用户指定的菲亚回退和模拟假设；不将设备管理、MAA更新等无关代码移植进计算器。
- 基线97f4f19，工作区干净；备份 `artifacts/mower-alpha-20261014-latest/source-before.tar`，SHA-256 `6f169bcc5a3359c975a7d2261a9152c14d7cae3bf52948e56b2dc91961a9f0a1`。
- 隔离agent负责mowerDormIsolation/mowerAlphaDorm及独立回归；兼容agent核对凌晨刷新与自动救急提交及现有接入边界；审查agent负责独立来源oracle和差异审查；主agent负责预演/填床接线、界面说明、来源清单和集成验收。模块所有权明确后实施，已移植的耗尽/跑单刷新按合并后源码再次核对。
- 验收：隔离及预约/单回位/层级边界、相关既有回归、确认配置的72+168小时重放、类型检查、构建和结构校验；普通推送现有PR并更新本地服务，私有表保留本地。不修改Mower源码、Windows安装或发布独立skill。

- 新图追加：342烟火切产物红松原样输入在固定97f4f19复现两类密集任务：关闭防呆的微量充能，以及“自动化切二赤”副表与整组返岗/纠错交替。私有防呆对照仍有后者，不能将全部慢因归于菲亚或宣称开关解决；按用户既有要求不改菲亚策略。
- 对齐范围补充：预演和补床传递预约姓名/床位及显式副表task岗位，保留补床身份；独立审查按最新源核对metadata工作锚点与共享组回班批次状态。每日刷新只在底层调度收到明确相位时生效，默认理想跑单时间不变；完整自动救急入口及训练计划进度尚未接入，不能仅移植窄补丁后宣称支持。

- 验收结果：调度/UI 317项、追加运行时接线6项、产物无人机26项通过；确认plan13完整240小时成功且运行器退出0，65段延后全部恢复，但最长赤金线延后29.24小时并保留共享替班冲突诊断，不能视为零等待。342原表的埃癸斯下班与副表强制上岗冲突已由单步及原生AST核对，完整240小时尚未完成；不改变用户配置掩盖密集任务。
- 同站无人机追加验证：切换完成旧赤金和后续新作战记录共用库存，房间绑定持续有效，每架3分钟基础工作量不乘自然效率；无新增生产规则改动。最终类型检查、独立生产构建、结构检查和diff检查通过；本地4173已返回最新源码，准备普通推送既有草稿PR。构建保留既有大分包提示。

- 交付状态更正：远端原PR已在0630aa3合并，后续96cdaa8、97f4f19及dd8d5a4推送只更新旧分支，未进入已合并PR。本轮改为新建增量草稿PR。已普通合并主分支04def42，保留新增可配置无人机容量、领域规则和契约测试；唯一源码索引冲突用生成器解决。合并后定向35文件401项通过，最终构建及同配置长测重新核验。

- 最终交付：功能dd8d5a4及主分支整合6e5d8db已普通推送，增量[草稿PR](https://github.com/Panda-Panta/R.I.I.C-Calculator/pull/11)已创建。原PR说明恢复为更新前文本，不将新提交记为已合并。最终35文件401项、类型检查、独立构建、结构与diff检查通过；合并后同一确认配置240小时80.27秒含诊断开销完成，运行器退出0，65段延后全恢复，最长29.24小时及共享替班冲突诊断仍保留。源码哈希与复验快照一致；本地4173已提供更新，未同步Windows安装。

## 2026-10-14 库存条件副表与封闭库存模拟

- 用户要求遇到按库存切换的副表时，允许预设物品数量，模拟保持无外源收入。实现原生 inventory_count 与配套 facility_product 条件，有限库存只受模拟内生产、消耗、交付和收取影响，预热到采样连续持有，不重置或自动补料。
- 基线da1b51d3bc142ba1f4e1eb879a060df87f88a5d8，修改前工作区干净；备份 artifacts/mower-inventory-20261014/source-before.tar，SHA-256 7e9a11f9b0101e176dfbfc7564bfd2370ce5550ae5ea7d7baf0502cf3709caf7。Windows私有workflow路径在本机不可用，继续使用本仓 DEVELOPMENT_WORKFLOW.md；沿用不同步Windows安装、不发布独立skill的会话范围。
- 主agent负责生产库存与条件状态接线、集成回归和交付；表达式agent负责安全解析及RuntimeState只读库存/实际产物观测接口；界面agent负责独立初始库存模块、计算对话框、设置持久化及worker传参；审查agent在接线完成后验证资源守恒和副表阈值切换。
- 边界：副表读取六种上游支持资源（赤金、源石碎片、固源岩、装置、龙门币、全部经验折算），新增本地输入不导出到Mower排班。经验单位为经验值。含库存条件自动有限结算，普通未启用库存场景沿用原潜力模式；回收站随机材料未量化，不虚构其具体材料收入。无任意表达式执行。
- 验证：初始数量合法性与零库存、开工扣料、交付扣料、缺料阻塞、阈值进入退出和配方滞回、预热连续性、重复模拟隔离、导入原表、UI/worker接线，定向测试、类型/构建/结构检查后普通推送可用草稿PR。

- 已实现安全库存/实际配方条件、有限库存自动接入、条件边沿唤醒和六项输入校验；结算报告共用实际到账口径，初始库存与预热不重复计收益。审查补充组合搜索保留同一初始预算，有限库存综合候选评选仍保留原限制，不扩大自动生成能力。真实浏览器检查发现对话框高度溢出，已限制视口高度并让内容区滚动。
- 最后追加心情边界回归：库存扣料在积分区间中途触发显式换班时，旧独立心情缓存导致约0.62点偏差；有库存/配方观察条件时改为按实际事件重新积分，无此类条件仍保留旧随机种子隔离路径。未建房间的产物查询采用原主表配方；有限库存说明不再误阻止原有龙门币/经验比较。
- 本轮实现与验证完成：30文件341项通过；最后心情边界/未建房间配方修复后10文件100项复验通过，类型检查、独立构建、结构及skill包校验通过。原私有库存副表全部保留，3+45小时最终复跑成功，与构建并行约28.25秒，账本守恒；浏览器核对六项输入和滚动窗口，未保存测试设置。保留既有大分包提示；不将原表短窗验证等同于任意库存下长期收敛。交付使用现有草稿PR，接收证据保存在 artifacts/mower-inventory-20261014/delivery.json，源码前备份已复核哈希。

## 2026-10-14 演算结束后置顶卡点摘要

- 用户要求停止或结束后置顶保留影响换班计算的信息。保留本次慢速观察、最后任务与已有调度阻塞证据；区分明确报告的约束和仅相关的频繁事件，不凭干员名字推断根因。
- 基线6cc75af，修改前工作区干净，备份 artifacts/mower-bottleneck-20261014/source-before.tar；沿用 DEVELOPMENT_WORKFLOW.md，不同步Windows安装、不发布独立skill。
- 主agent负责独立摘要聚合模块、计算结束/中止/异常/排班变更生命周期接线与集成验收；调度agent负责只读活动证据采集和测试；界面agent负责独立置顶卡片、跨页展示及组件测试。原演算决策、心情、产出和用户排班保持不变。
- 验证覆盖慢后恢复仍保留、成功/失败/主动中止/排班变更、后台无响应、无观察不归因、旧worker消息隔离、新任务重置、只读采集不改变调度、卡片与日志入口、定向回归、类型/构建/结构及PR交付。

- 已实现独立只读发现模块、跨运行阶段摘要聚合、四种结束路径和标题下卡片。历史约束保留并标为曾报告，活动关联不判根因；慢后恢复仍保留，新演算才清除，旧worker隔离。概要数据有界，不写浏览器存储、不改换班或生产策略。
- 验收：8文件99项定向回归、类型检查、独立构建、结构与diff检查通过；本地独立测试数据预览核对折叠与展开，Shell跨页由联动测试验证。备份SHA-256为900fe861ddfd01c90663a69884f4129bf6886fa757340522e7dd894cd8effe78。详情见 validation/mower-bottleneck-2026-10-14/README.md；准备普通推送现有草稿PR。本轮未做用户原表新的慢因复现或Windows安装同步。

## 2026-10-15 用尽前置协调执行边界同步

- 目标：同步 Mower `acd54324d549eec34ef1a0bb9910de4c92cfb7d1` 的用尽前置协调修复，防止普通轮休抢占目标组所需床位；不改变替班匹配与整组召回规则。
- 修改前源码通过 git archive 备份至 `artifacts/exhaust-support-20261015/source-before.tar`，校验 SHA-256。保留用户排班、干员库、配置及浏览器数据。
- 分工：调度子 agent 修改任务标记、运行时接线、换班及副表合并边界并补充定向回归；主 agent 维护来源与规则参考，整合 Mower 内置演算副本并执行最终检查。
- 验证：先复现普通轮休占床及任务合并问题，再检查前置协调、任务克隆、必要副表动作和原有正常轮休，执行定向测试、类型检查、独立构建、结构与领域包校验。源码从最新 main 建立增量 PR，原同步 PR 已合并。
- 范围：本次同步排班执行边界，不修改干员技能数值、生产算法或维护副表规则。不访问真实游戏；本机没有 Windows 安装路径，无法同步该安装，亦不发布独立 skill 包。
- 备份校验：`c3ad7f01a244650c48215a8177ec8f4d804faa72d4f0a8b810a635f11737ebc8`；实际基线为 `a59b428`。最新主线新增仅向 Panda-Panta 自有分支推送的要求；当前 GitHub 账号 ALEXsun0 对该仓库只有 READ 权限，准备完成后需解决远程交付权限或获得用户明确指定的替代路径，不擅自改推外部贡献者分支。
- 实施完成：任务默认 `exhaustSupport=false`，真实用尽协调入口设置标记；前置准备仅处理必要副表，普通整轮和副表合并保留前置任务，预演克隆保留标记。新增自包含用例从运行时生成任务，覆盖换替班、两人组召回、最后床位、克隆与普通纠错。
- 验证完成：新增六项在旧实现全部失败；修复后七文件 74 项通过，独立只读审查六文件 44 项通过且未发现新增阻断项。类型检查、独立 Vite 构建、结构与领域包校验通过，构建保留既有大分包提示。未进行完整收益窗口或真实游戏验证。
- 远程交付：用户明确授权本次通过其 ALEXsun0 fork 新建分支并向上游提交 PR，覆盖自有仓库路径限制。使用普通推送，候选已完成检查；上游合并和 Windows 安装同步尚未完成。

## 2026-10-15 多绑组空列独立休息

- 目标：允许一列空绑组及其个人替班；具名组休息优先，已经休息的共享干员保留恢复安排，仍按宿舍优先级让床。未配置空列的输入保持原行为。
- 分工：主 agent 集成 Mower 与一图流及最终 PR；RIIC 子 agent 仅维护本仓库校验、规则、界面说明和定向回归，不递归分工。用户明确要求更新现有贡献分支 PR，覆盖通用远程限制；本次不合并、不安装同步。
- 范围：基础及副表校验、原生导入导出、调度替班/床位/回班、兼容说明与结构索引。干员库和用户配置不变。
- 备份：artifacts/empty-binding-backup/source-before.tar.gz；SHA-256 见同目录 SHA256SUMS，归档含修改前受版本控制源码。
- 验证：空列校验和往返、个人心情与具名组优先、休息保留和低优让床、旧多绑组回归；执行 TypeScript、定向 Vitest、独立目录构建与结构检查。
- 边界：Windows 全局 agent-dev-workflow skill 在本机不存在，已使用本仓库开发流程；不声称真实游戏、Windows 安装或独立 skill 发布验证。
- 验证结果：最终树 15 个相关 Vitest 文件、187 项测试通过，包含 21 项个人休息规则/事件模拟及 2 项新增主副表往返用例；已有多绑组、床位、用尽支援、回班和导入回归通过。用尽支援错读个人替班的新增用例先复现失败，再修复并通过。TypeScript 检查、独立目录 Vite 构建、结构索引和 skill 离线包校验通过；Vite 仍提示现有大体积分包。
- 审阅修正：旧具名组回班计划直接写入共享主班时仍须保留个人休息；normalize 和完整 prepare 入口先复现失败后修复。补齐候补及低优腾床不召回本人/其他组，个人休息测试增至 18 项，受影响 8 个文件 88 项回归通过。
- 同轮核对：共享主班先个人下班、具名组后下班曾重复预留两床；新增用例复现后修复。复用本轮确认床位、具名替班覆盖个人替班，并释放已替换的个人候补供同轮其他岗位使用；同组主班替班正例与两种同轮候补场景通过。
- 来源完成：Mower 固定为 `8221615b238e391fb4e73d7c8302f518eb201a27`，核对六个提交文件的字节与 SHA-256，并固定至来源清单；Mower 主 agent 报告 11 文件 418 项（个人轮休 24 项）通过。RIIC 最终树 15 文件 187 项通过；主 agent 的个人休息/多绑组/配置三文件复验日志为 `/tmp/riic-empty-binding-parent-tests.log`。
- 状态：本地实现、审阅修正、定向验证及来源固定完成，包清单已重建并通过离线验证；最终提交和普通推送由主 agent 完成。未合并主线或执行 Windows 安装同步，不声称真实游戏、完整长期收益或持续 return_windows 已验证。

## 2026-10-16 组内回满约束与离宿纠错

- 用户要求：同组显式配置回满的所有工作主班均须达到个人恢复上限；组内恢复时间差触发延后回班时，要求本轮随组休息的工作成员全部恢复，不能被显式回满配置短路。先完成者离宿不触发未完成整组回班。
- 修改前工作区干净；源码备份 artifacts/group-return-20261016/source-before.tar，摘要见同目录 SHA256SUMS。沿用现有贡献分支与用户已授权 ALEXsun0 fork，更新现有 PR，不合并、不安装。
- 分工：回班计时 Agent 负责 mowerAlphaMetadata/mowerDormTasks 与新增针对性测试；离宿观测 Agent 负责 mowerSourceRuntime/mowerObservations 及完整运行回归；主 Agent 同步 Mower 固定引擎、补充说明、检查联动与长测、按用户指定的 75 分钟默认阈值验证。已保存的显式阈值保持原值；私有排班仅在测试副本中覆盖为 75。
- 影响与验证：覆盖多名回满、低优工作主班、已满离宿、未完成恢复、单回重排、具名组和个人休息边界；不改变技能恢复数值、产物或干员库。保留未完成任务与实际恢复截止，不添加无依据轮询。验证定向 Vitest、类型、独立构建、源码结构与来源校验，并重放私有右 1312 表。

- 实施完成：组内回满要求累计保存，自动回班先实测再启用副表；单回临时排序保留离宿实测，必须回满者释放前重读恢复期限。个人上限、释放排除和过期组成员按当前有效配置处理。用尽刷新保留已实测回满的闲置成员记录，包括离宿者自身触发刷新；在岗及预测观察仍按原规则失效。失败换班不阻挡通知收取，已到期订单不再生成过去时刻的唤醒。
- 验证完成：源码 16 文件 237 项通过，类型、独立构建、结构与领域包检查通过；Mower 集成 12 文件 162 项及默认值 Python 6 项通过。新增回归先复现失败后通过，独立审查发现的个人上限释放、无效任务和自身刷新边界均已闭环。
- Mower 集成终版按测试副本阈值 75 分钟、2 天预热和 7 天采样成功完成 216 小时。保留 23 条换班延后记录，其中 21 条有后续恢复事件，自动化与末尾红松两条尚无恢复确认；最长已恢复延后约 43.84 小时，不等同于零等待或实测收益。原排班显式 30 分钟和其他设置未改；未执行 RIIC 源码整表长测或真实游戏验收。
- 交付候选已完成本地验证，准备通过用户授权的 ALEXsun0 fork 普通推送并更新现有两个 PR；未合并、未同步 Windows 安装或独立 skill 仓库。

- 远端 Mower 前端检查发现旧候补测试仍在整组等待开启时断言只等锚点恢复；同一断言在源码独立复现。按本轮已确认规则补齐 alpha 与延后回班开关的四种组合：仅 alpha 且开关开启时等候补 12 小时，其余保持 2 小时减 8 分钟。两仓各 2 文件 46 项通过，只更新测试与来源记录，生产代码及已完成的 216 小时回放输入不变。

- 用户明确纠正等待范围：同组只等主班回满，不能扩大为本轮全部休息成员。此前扩大候补等待并据此修改 CI 断言的解释撤回；本轮按当前候补资格排除候补和替班，低优及多绑组主班仍按同组主班处理，显式需要回满与用尽配置保留原有优先级。修正生产筛选、清理旧候补等待名单，并同步界面和规则说明；默认 75 分钟及其他离宿证据修复保留。此前 216 小时结果对应纠正前版本，待重放新候选。

- 用户补充：多绑组不参与延后回班的时间差判断与等待，仍遵守明确设置的需要回满；显式回满完成后仍须满足已触发的单绑主班等待，两项要求不能短路。同步计时、离宿及已离宿主班回班路径，保持其他共享组的休息状态。

- 最终验证：源码 7 个定向套件 172 项通过，类型、生产构建、结构与领域包校验通过；Mower 集成 13 个套件 201 项通过并完成生产构建。新增多绑等待边界在旧逻辑复现 5 项失败，修复后通过；独立复核无阻断。最新 Mower 测试副本按 75 分钟阈值完成 216 小时（预热 48、采样 168），21 次延后中 19 次有后续恢复确认，最长已恢复延后 24.7923 小时；自动化自第 26.1667 小时、红松自第 215.6363 小时的两次延后至结束尚无恢复确认，不等同于零等待。原排班未改，未执行 RIIC 源码整表回放或真实游戏验收。

## 2026-10-17 令在中枢时的岁干员心情消耗

- 目标：修正杯莫停只抵消自身增耗、仍接受同站群体技能增减的问题；令与同中枢岁干员保留基础消耗及中枢人数减免，满员时为 0.75 点/小时。令离开中枢、其他设施及非岁干员不享受此效果。
- 分工：受委派的心情引擎 agent 仅修改心情规则及定向测试，并同步 Mower 内置引擎；主 agent 集成、复核和交付。用户排班、干员库及配置保持原样。
- 来源：固定 GameData v078 的杯莫停在精英 0 阶段 1 级解锁；岁名单为年、夕、令、重岳、黍、余、望。群体增减免疫按用户本轮提供的实际机制修正，不宣称已完成游戏实测。
- 备份：`artifacts/sui-morale-20261017/source-before.tar.gz`，SHA-256 `be686d7cf0430664995cd76aadc4e95b512415d78ef2d5c45a3d7abc607add90`。本机没有 Windows 全局流程 skill，使用项目内开发流程与后勤机制 skill。
- 验证计划：先复现同中枢技能干扰，再覆盖七名岁、非岁、令缺席或其他设施、技能阶段、人数与设施配置、动态换人和跨 12 心情边界；同步两仓定向测试与类型检查。远端提交由主 agent 处理，不合并或同步 Windows 安装。
- 实施与定向验证完成：统一在心情技能增减入口排除受杯莫停保护的中枢岁干员，移除旧的自身正向增耗特判；新增 12 项测试先在旧版复现 11 项失败，修复后全部通过。源码心情、技能与心情端点四文件 91 项通过，Mower 内置同一新增套件 12 项通过，两个心情实现及新增测试字节一致。源码类型检查发现既有 `mowerSourceRuntime.spec.ts:219` 对可选 `initialMorale` 的未检查访问，已交主 agent 修复；不将类型检查标为通过。

## 2026-10-17 用尽支援执行同步

- 主 agent 同步 Mower 的用尽支援修复至源码调度层：用尽请求跳过普通续航预测及自动心情差导致的整组等满，明确设置 `restInFull` 的成员仍受保护；最终副表状态重新校验替班及入宿能力。复用失败的支援任务并保留原请求时间，避免同一状态下按微秒重复重建。
- 分工：主 agent 维护调度代码与相关测试；心情子 agent 仅补充此计划和结构索引，不修改调度文件。验证与交付按主 agent 的最终集成结果填写。
- 集成前证据：主 agent 已报告 Mower 用尽支援定向 UI 46 项通过；旧心情引擎下 plan3、243 各完成 744 小时且阿罗玛耗尽时长为 0。心情引擎修复改变调度时序，以上长测不作为新候选验收，待主 agent 重放。


本轮最终验证：杯莫停修正后的 Mower 内置演算对原 plan3、243 使用全满练度、种子 42、零初始库存、3 天预热及 28 天采样，均完成 744 小时，时间连续、驻员唯一性及心情范围检查无违规；两表阿罗玛耗尽在岗为 0 小时。plan3 仅显式工作狂 Lancet-2 有耗尽在岗，约 536.259 小时；243 无耗尽在岗。源码自身没有独立重跑这两个整表，仍保留维护跑单等与内置版的原有适配差异。

本轮源码定向验证：心情及关联 91 项、替班和失败依赖 52 项、含原生调度入口的 55 项测试通过（套件有重叠，不求和）；类型检查通过，修正既有测试对可选 initialMorale 的类型访问。独立前端构建、源码结构检查、skill 清单验证通过。未操作 Windows 安装目录、用户原排班或实际设备。修复已以 79790582f377ef0be15ad2ba93dba8f5aaaeba35 普通推送至已有 fork PR，未合并。


本轮合并 origin/main 的 8787c11：保留主线控制技能设施范围、床位完整匹配和报告回传更新；计划记录保留双方历史并重生成源码索引及 skill 清单。只更新工作分支与现有 PR，不向 main 推送、不安装。合并后 15 个受影响文件 279 项测试、类型检查、独立构建、结构索引及 skill 清单验证通过；之前两表 744 小时来自未合并此主线更新的 Mower 内置版，不等价为合并后的 RIIC 整表结果。


## 2026-10-17 宿舍选人执行顺序同步

- 目标：同步 Mower 宿舍选人修复，来源提交 f7854732b92605bb74a853cce27af76b8ea41d29；普通入宿先筛选合法住客，再执行恢复排序；临时保留住客遵守个人心情上限，观察校验使用实际选中名单。
- 基线：4c1be6e0a224b56af346396891042e003e888867，工作区干净。源码备份 `artifacts/dorm-selection-parity-20261017/source-before.tar`，SHA-256 `fc515853161207037cd804371a84bb763a889decdb462dccef81483b06cf44d9`。本机缺少 Windows 私有流程 skill，沿用项目 DEVELOPMENT_WORKFLOW.md。
- 分工：主 agent 修改 src/scheduler/mowerSelection.ts、mowerDormRecovery.ts、mowerSourceRuntime.ts，维护计划、结构索引与交付；测试 subagent 仅移植 src/scheduler/mowerDormSelectionParity.spec.ts。保留用户排班、干员库和安装配置。
- 验证：新增用例先在旧逻辑复现，再验证普通入宿、临时保留、个人上限、名单观察和恢复任务；运行相关调度测试、类型检查、独立构建、结构索引及 skill 包校验。模块证据不冒充整表长测或真实游戏验收。
- 交付：按用户既有授权普通推送 ALEXsun0 fork 的 codex/mower-recent-recovery-sync 分支，更新现有源码 PR；不合并、不同步 Windows 安装。实现、验证及普通推送已完成，现有源码 PR 已更新。

- 本轮验证：新增 7 项在修改前全部失败，同步后通过；11 个定向文件 102 项通过，覆盖入宿准入、普通和临时选人、个人上限、恢复排序、实际任务入口、单回路由、菲亚保留观察、床位预约及源码独有维护跑单。类型检查、独立 Vite 构建、结构索引、skill 包完整性和查询检查通过；构建保留既有大分块提示。没有重新执行整表长测或真实设备验收。
- 独立复核无阻断：选人和宿舍恢复模块与固定 Mower 来源逐字一致，运行入口仅保留本仓已有维护跑单、失败任务调度及副表过滤差异。本轮不修改领域 skill 内容或数据，包清单无需重建。
- 远端核对：源码提交 cc0b373ee36da666b2d31c4fc369eb21f84eb990 已被 ALEXsun0 fork 接收，现有源码 PR 的 head 一致且无合并冲突。Vercel 预览检查因要求团队授权而失败；本地构建通过，未完成远端预览部署。未合并或安装。

## 2026-10-24 Mower 运行调度同步

- 目标：对照 Mower alpha `84e3926c0f36045d7baeb1ac050f815b40952d6d`（已合入宿舍候选分床变更 `71fc94e031636a8843b8b3cfc430a3e0b5f65257`），同步动态住客回满降级、实读回满住客腾床、候补保持身份、必需成员先分床，以及副表预演与函数解析差异。
- 基线：计算器主线 `1092f3f`；原工作目录与已有未提交修改保留，本次使用独立 `codex/mower-runtime-parity-20261024` 分支。源码备份 `artifacts/mower-runtime-parity-20261024/source-before.tar`，SHA-256 `65d43efcb8a7cd474254b4a6ea37bd0ba7966fa8d2dd43b7263a68e53ec9f406`。
- 分工：源码同步 agent 维护宿舍身份、准入、分配、观测和相关测试；差异核查 agent 维护副表预演失效预约、函数条件和相关测试；主 agent 集成本体固定源码并处理一图流前端。用户排班、干员库和安装配置不在修改范围。
- 验证与交付：先用聚焦用例复现差异，覆盖受影响宿舍和副表调度后执行类型检查、独立构建、结构索引与 skill 校验；向用户 ALEXsun0 fork 提交同步 PR，不合并主线或同步 Windows 安装。理想跑单、忽略点击耗时和无自动专精仍是模型边界，离线验证不等于游戏实测。

- 用户补充初始条件：所有菲亚梅塔从 16 心情开始，忽略其默认满值及手填覆盖，主副表首次登记共用规则，后续切表和恢复不重置；其他干员初始心情保持原值。

- 一致性复核补充：合入本体固定引擎已先行的离岗恢复、固定床位恢复实读、整房计时失效、独立房间回班拆分及副表组状态保留，避免源码同步回退这些行为。主 agent 负责运行入口合并与统一验证，新增宿舍定向 34 项及相关 15 文件 279 项的先前结果仅覆盖对应阶段；最终候选仍待统一检查。

- 接续修正与验证：新增离宿测试原先关闭不养闲人，却要求派生队列保留普通清退；另将实际已达个人上限者仅标为预测，无法代表未完成恢复。按原生清退与派生任务重建规则补齐四种组合：开启时有效未满读数保留原床期限，旧预测触发实读后使用新的恢复期限；关闭时保留床位和整组回班任务。生产实现未因这些断言修改。三个相关文件 82 项通过，日志 `artifacts/mower-runtime-parity-20261024/departure-final.log`；完整候选仍待主 agent 串行综合回归、类型检查及构建。
- 来源补齐：本轮清单增加 alpha 的组内恢复、宿舍恢复、宿舍层级、替班工作时长复查与低心情替班核对文件，均从固定提交读取字节与 SHA-256。宿舍变更的原始来源和最终合入状态单独标注；菲亚初始 16 心情单列为用户演算条件，不作为本体默认规则。

- 综合回归首轮发现两项历史元数据期望落后于固定 alpha：个人清退在预演回班后仍保留原床位，组内恢复差的额外等待上限从正常回班时刻（最早恢复前 8 分钟）计算。保留两份历史 JSON 原始来源与输出，在使用这些输入的测试中明确当前来源及新期望；三个相关文件 56 项通过，日志 `artifacts/mower-runtime-parity-20261024/metadata-final.log`。未据此改动生产实现。
- skill 检查：14 个本轮固定来源文件的字节数与 SHA-256 均与 Git 提交对象一致；包格式、相对引用和源码结构校验通过。联网时效检查总体为 unknown：GameData、Mower 回收与历史排班来源请求失败，工具箱和 PRTS 返回 stale；结果保存在 `artifacts/mower-runtime-parity-20261024/skill-freshness.json`，本轮不据此更新游戏数据或宣称全部来源已确认最新。

- 最终来源复查：Mower alpha 已推进至 `84e3926c0f36045d7baeb1ac050f815b40952d6d`，宿舍变更 `71fc94e031636a8843b8b3cfc430a3e0b5f65257` 已合入。当前来源清单按最终 alpha 重读文件字节与 SHA-256，另保留首次对照提交和宿舍实现来源；新增的回收站上报重试变更不涉及本次演算范围。
- 菲亚调用方回归：旧测试的满值、0 或 23 初始心情改为验证统一 16 起始。运行态满对满保留测试先确认初始值，再设置已恢复的满心情；模拟测试实际恢复至第 4 小时后继续检查未完成充能任务、观察窗口、无轮询及新观测解除。暖机测试确认恢复前不充能、充能后重新暖机，单回测试确认菲亚不接受外部单回。两个受影响文件 30 项通过，日志 `artifacts/mower-runtime-parity-20261024/fiammetta-consumers-final.log`；生产实现未因此修改。

- 菲亚联动补查：单回候选测试将其他未满目标设为 18/20 心情，确保初始 16 的菲亚仍更低，却不能获得外部单回；恢复缓存测试延至 6.5 小时，确认第 4 小时首次充能、半秒离岗和返回后的完整一小时暖机缓存边界。两个文件 25 项通过，日志 `artifacts/mower-runtime-parity-20261024/fiammetta-cache-targets-final.log`。四个已修调用方测试文件合计 55 项通过；最终类型复查由主 agent 串行执行。

- 前一阶段候选集成验证：41 个核心定向文件共 724 项已覆盖，综合运行 722 项通过，另两项旧元数据期望更新后连同相关用例 56 项通过；菲亚调用方四文件 55 项及另四个相关文件 58 项通过，套件有重叠，不累加为独立总数。该阶段类型检查和生产构建通过；以下继续记录随后发现的运行修复及最终验证。未执行多日整表长测或实际设备验收。


- 末轮运行修复：Mower 的既有无训练计划夹具在约 14.161647 小时反复派发相同失败请求，队列累积空任务。定点检查确认实际驻员和观测未变，只有“远牙动态低优”的副表条件位翻转：远牙与野鬃具有相同保存心情 `14.999999999819444` 和时间戳，推断消耗速率分别为 `0.6500000000126072`、`0.6500000000126084`，精确不等式在浮点边界变化。原生 `arknights_mower/solvers/base_schedule.py` 的 `_task_failure_snapshot`（固定 alpha 的第 523 行起）仅保存相关安排、预约、设施和观测，不把全局副表条件列表作为重新准入证据。源码同步这一边界，相关排班和产物变化仍可解除失败；反复无关条件变化保留原任务和原时间。未改变数值比较规则，不宣称消除了所有浮点条件变化。
- 替班检查修复：原生任务阶段完成后，在确定外层运行返回时刻前同步普通工作替班的心情检查；只有新建、恢复或因相关新证据提前到期的检查才能打断已确定的返回时刻。重复查询同一到期检查不再擦除运行边界；新增最小回归检查原任务、原时间和后续实际读取。没有增加冷却、轮询、任意等待或积分上限。
- 宿舍行为保留：未来普通个人清退按移动后的实读床位重建，不长期预约可移动床位；到期、强制上限、保留执行、产物锁定和未具名清退继续保护。普通填床不推断整组回班，保留完整候选匹配和高层级住客接管；历史独立休息辅助函数及源码特有的维护跑单分支继续保留。
- 最终定向证据：源码五文件 122 项通过，覆盖替班检查、失败保留、宿舍候选、独立休息和普通休息；旧的全局条件快照在新增无关条件回归中真实失败，修复后通过。Mower 实际收益入口的原始 24 小时无训练计划夹具连同失败保留和替班检查共三文件 50 项通过，计算设置和成功断言保持原样；主 agent 随后确认 Mower 最终 49 文件 896 项及治理检查通过。上述短周期演算不代替多日长测或真实游戏验收。日志保存在 `artifacts/mower-runtime-parity-20261024/runtime-loop-final.log`、`runtime-loop-condition-before.log`、`mower-income-training-final.log`；源码最终类型检查通过。
- 最终构建与冻结：源码类型检查、独立目录生产构建、结构索引及差异空白检查通过，Vite 构建保留既有大分块提示；构建日志 `artifacts/mower-runtime-parity-20261024/runtime-loop-build.log`。新增运行修复完成后重新构建，未沿用修复前的构建结果。源码候选交由主 agent 提交并核验远端；本 agent 未提交、合并或安装。
