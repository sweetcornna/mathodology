# 按问题组织数学建模

Codex 和 Claude Code 共用 [建模任务提示词](../.claude/workflows/mathodology-award-submission.md)。
它是任务简报，不是固定步骤。[比赛侧重点](../.claude/workflows/mathodology-contest-variants.md)
根据实际题目与规则调整，不沿用往年的页数、时间或 AI 政策。

## 围绕四个问题工作

| 问题 | 对应工作 |
|---|---|
| 答案要支持什么决策？ | 阅读题目、数据和当前规则，只澄清会影响解法的缺失约束。 |
| 最简单的有用模型是什么？ | 定义变量、单位、机制、目标和约束，解释为何值得增加复杂度。 |
| 什么会改变结论？ | 比较公平基线，检查误差与可行性，检验关键假设和不利情景。 |
| 读者如何看清证据？ | 选择有用图表，解释结果和不确定性，保留可追踪的计算。 |

依据新证据随时回到相关问题。需要时用简短文字记录假设和选择，没有固定
文件或交接格式。宿主支持时可让专业角色处理有边界的问题，并共享必要上下文、
image2 回答和文件所有权。小任务可由一个 agent 完成。

## 图表工作

使用 [图表预设技能](../.claude/skills/mathodology-figure-presets/SKILL.md)，从问题和数据
出发选择预设，改写绘图与图注提示词。参考素材和合成样张是教学材料，不是本题
证据。图中的单位、估计量、区间和结论必须来自实际计算。

首次设计图表时询问是否有 image2，以及通过工具、已配置接口还是手动使用。
本任务已有回答则沿用；等待时继续分析与数值绘图。有真实入口才调用，否则
交付手动提示词或继续常规绘图。不新建接入框架、不索取聊天密钥、不把通用
图像工具冒称 image2。image2 可辅助配图、机制图和版式；数值层由数据驱动。

无 image2、尚未回答或只能手动使用时，默认运行 [绘图代码模板](../.claude/skills/mathodology-figure-presets/templates/README.md)，传入本题数据生成 PNG/PDF。根据真实数据调整代码，不只交付待执行提示词。

## 让文件把环节串起来

[工作台](../.claude/skills/mathodology-workbench/SKILL.md)给五个环节一套可执行的约定：
`problem/questions.json` 写清每问的交付物和评价指标；实验用 `mtd.py run` 运行并留下记录；
代码把结果写进 `results/*.json`；绘图脚本读取结果文件；论文用 `\res{文件.键}` 引用数值。
`mtd.py status` 汇报每个环节。在比赛工作区内，Claude Code 钩子会在会话开始和结束时
运行静态检查并读取仍有效的 LaTeX 日志；编辑论文时检查改动，运行 shell 命令后同步发生变化的结果。
交付前手动运行 `mtd.py check --compile` 编译并检查论文。报告与论文不一致时，以结果为准改论文或重跑实验。
`mtd.py init --paper-template cumcm`（或 `mcm`、`stats`、`huawei`、`mathorcup`、`apmcm`）
从对应赛事的论文骨架开始，并加上已核实的[格式检查](../.claude/skills/mathodology-workbench/references/contest-formats.md)；仍以当年官方规则为准。
模型会根据题面和你的说明判断赛事并说明选了哪个模板；赛事不明确或规则尚未核实时会先问你。在 Studio 新建项目时选了赛事，就直接按所选赛事生成模板。

## 审阅与交付

使用 [审稿问题](../.claude/skills/mathodology-award-gates/SKILL.md) 检查论证，不预测奖项。
核对论文方法与代码、核心结论与证据，并按论文尺寸检查密集图表。检查真正
编译的页面；可选 PDF 总览工具帮助发现排版问题，但不能代替细看。修复实质
错误，并清楚说明不确定性。

提交前用 [参考文献核验脚本](../.claude/skills/mathodology-evidence-search/scripts/verify_refs.py)
检查参考文献和论文源文件。按请求交付论文、图表、代码或计算说明、已核实引用和复现步骤，遵守本次比赛
的匿名、页数和 AI 使用要求。源码和论文遵守
[署名约定](../.claude/skills/mathodology-workbench/SKILL.md#source-and-paper-attribution)，
去掉 Agent、模型、工具或工作区的生成署名，在赛事指定位置保留必要的 AI 使用披露。
已有成果可以直接继续，不需要补建阶段日志。
