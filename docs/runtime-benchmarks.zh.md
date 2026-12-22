# ReReAct 本地推理运行时评测

本页记录固定版本的完整分项。后续的[停止判定、递归加深与原文回查实验](recovery-benchmarks.zh.md)另报，保留初始分数和失败案例。

**结论。** 在本机 Qwen3-0.6B 上，ReReAct 扩展了可以处理的输入长度。LongBench v2 Short 中，64 道超出本地窗口的题有 63 道生成了可解析回答。对全部 180 题，递归策略比首尾截断少答对 4 题，双侧配对检验 p = 0.481。现有结果不足以证明准确率提高、降低幻觉、更快、更省或达到更大模型水平。

## LongBench v2 公开分项

同一个 Short 分项，比较的是表 2 无 CoT 的普通准确率。公开行直接取自论文，其他四舍五入到一位小数。模型窗口、聊天模板和输出预算并不完全相同。只对本机同底座运行做配对分析。

| 方法 | 答对 | 准确率 | Wilson 95% 区间 | 正常停止时中位耗时 | 已报告 token |
| --- | ---: | ---: | ---: | ---: | ---: |
| Qwen3-0.6B，无上下文 | 47/180 | 26.1% | 20.2–33.0% | 0.114 秒 | 42,110 |
| Qwen3-0.6B，首尾截断 | 53/180 | 29.4% | 23.3–36.5% | 3.387 秒 | 4,557,430 |
| Qwen3-0.6B，ReReAct | 49/180 | 27.2% | 21.2–34.1% | 3.387 秒 | 6,259,755 |
| Llama-3.1-8B-Instruct，论文 | — | 35.0% | — | — | — |
| Qwen2.5-7B-Instruct，论文 | — | 36.1% | — | — | — |

ReReAct 对截断 7 胜、11 负、162 平。对无上下文 26 胜、24 负、130 平，p = 0.888。无上下文、截断、ReReAct 分别有 2、1、1 条达到生成上限，均能解析。另有 1 条 ReReAct 请求超出处理预算，无用量记录，按错误计入。该题仅原始提示已有 806,475 个本地 token。Short 是数据集的长度标签，不能直接当作本地模型能容纳的 token 数。

| 切片 | 题数 | 无上下文答对 | 截断答对 | ReReAct 答对 | 对截断胜负 | 双侧 p |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 全部超出 32,768 token | 64 | 21 | 20 | 16 | 7 / 11 | 0.481 |
| 递归成功且可回放 | 63 | 21 | 19 | 16 | 7 / 10 | 0.629 |
| 去重后 | 81 | 25 | 28 | 25 | 3 / 6 | 0.508 |
| 去重且超窗 | 29 | 12 | 11 | 8 | 3 / 6 | 0.508 |

有 85 题与项目先前跑过的题目 ID 一致。按归一化问题匹配排除了 97 题，再按近重复原文排除 2 题。保留的 81 题仍可能存在预训练污染。超窗成功的切片有事后选择偏差，仅用来诊断。

**证据与代价。** 所有 63 棵树都能回放。253 个叶块、190 次合并覆盖 11,703,601 个 UTF-16 单元。只有 1 个叶块带符合检测规则的逐字引文。不宜把树的覆盖率作为回答正确或引用可靠的证据。截断与 ReReAct 的请求累计耗时分别为 603.0 与 699.4 秒，后者高约 16.0%，已报告 token 高约 37.4%。该开销包含额外推理。耗时受冷启动和同机其他测试影响，未测电耗或计费。

**先前 32 题的反例。** 未截断直答只有 8 题能完成，按全部题目计 4/32。截断 7/32，ReReAct 11/32，对截断 4 胜、0 负，p = 0.125。补跑无上下文即有 10/32，ReReAct 对其 4 胜、3 负，p = 1。试验与 Short 重合 17 题。小样本上的提升方向没有在完整 Short 上复现。

**独立核对。** 作者 `pred.py` 的 `extract_answer` 对 668 条记录的解析与本地脚本全部一致，含无有效输出记录。所核对的作者脚本 SHA-256 为 `ab63f77866a1c0dc770582bc3fe6b014c3b4be4667399b0ee267075780c6a138`。另在盲输入副本注入额外文本及答案字段，两个推理入口均在加载权重前拒绝了异常输入。

## BFCL V4 公开分项

仅比较 Non-Live Multiple AST 和 Non-Live Irrelevance，不计算 BFCL 总榜分数。公开行使用同一版本原始逐题记录。Irrelevance 不含 Live Irrelevance，不能拿这里的数值与网页汇总列直接比较。

| 方法 | 多选工具与参数 AST | 不应调用时无有效调用 |
| --- | ---: | ---: |
| 本机 Qwen3-0.6B，普通接口 | 143/200，71.5% | 216/240，90.0% |
| 本机 Qwen3-0.6B，ReReAct | 143/200，71.5% | 216/240，90.0% |
| 公开 Qwen3-0.6B (FC) | 172/200，86.0% | 198/240，82.5% |

两种本地模式共 880 次请求，最长输入 920 token，无递归。按题比较工具调用、文本和结束状态，全部一致。与公开预测相比，本机两种模式在 Multiple 上均为 12 胜、41 负，在 Irrelevance 上均为 20 胜、2 负。两项比较各自的 Holm 校正后 p 值约为 0.000163。这个结果描述两套系统的差异。不能把较高的拒调用分数归因于递归。

每组在 Multiple 上返回 183 次工具调用、16 次正常文本和 1 次长度耗尽。在 Irrelevance 上返回 24 次工具调用、210 次正常文本和 6 次长度耗尽。按官方口径，后者 6 次均没有有效调用，计为正确。若要求正常结束，则只有 **210/240，87.5%**。公开存档未提供等价的结束标记，严格口径只用于本机敏感性检查。无调用得分无法说明拒绝理由或自然语言回复正确。

## 评测协议与泄漏审计

2026 年 12 月 21 日在同一台 Windows 机器上评测。模型为 Qwen 官方 Qwen3-0.6B-Q8_0.gguf，Node 24.22.3，node-llama-cpp 3.22.4，RTX 5070 Laptop，Vulkan 单序列，窗口 32,768 token，batch 512，关闭思考。各次调用前清空序列历史。只经本地回环接口推理，未接入仓库、搜索服务、缓存答案或外部判分模型。BFCL 仅记录工具选择，不执行工具。

**可以核查的隔离。** LongBench v2 数据文件的 SHA-256 与发布方一致。准备阶段只把正文、问题和四个选项写入作者模板，无上下文组只含问题和四个选项。BFCL 只导出单轮用户消息和函数定义，打散类别顺序。推理脚本固定校验清单和 GGUF 摘要，实际请求不带题号、类别、难度、参考答案、评语、分组或评分。两种模型 ID 共享底座。子调用只见任务、策略和对应材料或子笔记。推理进程没有加载评分程序，答案只在离线阶段用于判分。准备、推理与评分采用同机进程隔离，没有操作系统级文件访问隔离或第三方盲评。

**可追溯性。** 主实验逐次记录请求摘要，轮换顺序。回放时从固定输入重建请求，检查顺序、组别、条数、重复字段、用量、原始日志及递归树摘要。每棵树对原始消息按 UTF-16 半开区间校验全部叶块、合并顺序、笔记指纹和匹配的引文。精确匹配仅核验单段引文是否在对应范围中出现。提取器只识别带双引号且长度在限定范围内的文本，每个节点最多记录一段。最终回答没有逐断言证据标注。原文区间完整不保证笔记保留全部语义，摘要也无法对抗能同时改写整套日志和审计文件的人。

**污染边界。** 公开题可能进入过预训练或微调。无上下文对照只能估计不给原文时的答题水平，无法区分猜测、先验知识和记忆。BFCL 两个分项都在协议校准时运行过，不能当成未见留出集。Short 全分项保留项目旧题以对齐公开分母，同时另报去重敏感性分析。两者都不属于独立预注册的盲测。

**去重口径。** 依次与项目已有 24 题开发、48 题对照、32 题试验和本轮排序更早的题比较。折叠空白、忽略大小写后问题或全文一致即标记。另对连续 12 词序列统一按 CRC32 模 64 等于零取样。两边至少各 32 个不同样本，交集达到较小集合的 80% 即标记为近重复。该启发式仅用于追加分析，无法穷尽改写、跨语言或局部重叠。没有按正确性选择样本。32 题试验自身只与前两组和组内更早的题比较。

**统计口径。** 主比较是 Short 上 `rereact` 对同权重首尾截断，比较组在运行前写入清单。全分母计分，解析失败及请求失败记错。两侧精确 McNemar 检验使用正确性不一致的配对。胜、负分别为只在 ReReAct 或只在基线上答对，平局包含双方同错。按题计算 Wilson 95% 区间。BFCL 两个对公开记录的比较另报 Holm 校正值。其余切片和对照为探索性分析。题目共享文档或工具使独立性假设可能偏强。每组每题单次生成，区间不包含换种子、硬件或模型引起的变化。

### LongBench v2

依据 Bai 等，ACL 2025，DOI `10.18653/v1/2025.acl-long.183`，表 2 的 Short 零样本无 CoT 列。使用作者的 `pred.py` 模板替换顺序与答案正则。去除星号后优先解析带括号的标准句，再解析不带括号的标准句。长度耗尽时仍按已有文本解析。作者脚本对空回复会跳过，本报告保留全部 180 题并计错。没有把 Short 分项与 503 题总分混用。

三组最终生成均为温度 0.1、种子 42、最多 128 token。截断组沿用首尾等分策略，用本地 GGUF 分词器各留 16,128 token 并分别解码，给聊天模板和输出预留空间。原论文各模型窗口与分词器不同。ReReAct 先尝试完整消息，确认超窗才递归，最多 16 个叶块，内部调用贪心解码、每次最多 192 token。回传各级笔记、原始请求边界及有限的稀有词匹配原文行。关闭可选的有损摘录。故策略差异也包含额外计算和关键词线索，不能单独归因于树状调度。

32 题试验较早运行，选择范围是 50,000–92,999 个字符 8 题和 150,000–309,999 个字符 24 题。最终温度为零，另有未截断直答。事后补跑同温度无上下文对照。前 96 次请求没有记录逐请求摘要，只能核对清单、日志和递归树。试验与 Short 部分重合，不可合并样本量。

### BFCL V4

依据 Patil 等，ICML 2025，PMLR 267，48371–48392。固定 BFCL-Result 的 2025-12-16 存档，模型 `qwen3-0.6b-FC`。评分使用 `bfcl-eval==2025.12.17` 的原始 Python AST checker，导入时仅提供该模型的 `underscore_to_dot=True` 映射。对结构化输出复现官方非空函数调用判定。两个分项共 440 个任务，有 434 条不同用户问题。题目与可用工具合并后全部唯一。用公开原始输出重算的 440 个判定全部与归档一致。

早期试跑发现另一版输入有一处差异，随后又发现本地转换缺少官方 float 参数说明及 any 映射，涉及 138 题。正式版本的 440 条用户消息和 797 个函数定义均与固定版本的 `convert_to_tool` 输出核对。整套重跑，未从旧版择优替换。公开 API 启用思考，本地 GGUF 使用贪心解码，输出上限 192 token。聊天模板、量化、思考和限额均可能影响成绩。相同题目和指标允许对比分项，公开 API 与本地之间的差距不能解释为 ReReAct 的净效应。

## 本地复现

在仓库根目录、已安装项目的 Python 环境与 Node 24.22.3 下运行。先在 `native` 安装锁定依赖。本例将文件保存在已忽略的 `results`。使用新目录复跑，推理拒绝覆盖现有事件日志。只需要复算公开 BFCL 判定时，跳过模型推理，在下载评分包和存档后运行不带第三个位置参数的 `examples.score_bfcl`。

```powershell
$runtime = "results/local-llm"
$weights = "$runtime/Qwen3-0.6B-Q8_0.gguf"
$data = "results/data.json"
$template = "results/lbv2-zero-shot.txt"
$control = "results/lbv2-no-context.txt"
$wheel = "results/bfcl-board-scoring"
New-Item -ItemType Directory -Force $runtime | Out-Null
npm.cmd ci --prefix native --ignore-scripts --no-audit --no-fund
npm.cmd install --prefix $runtime --no-audit --no-fund node-llama-cpp@3.22.4
curl.exe -fL https://huggingface.co/Qwen/Qwen3-0.6B-GGUF/resolve/main/Qwen3-0.6B-Q8_0.gguf -o $weights
curl.exe -fL https://huggingface.co/datasets/zai-org/LongBench-v2/resolve/main/data.json -o $data
curl.exe -fL https://raw.githubusercontent.com/THUDM/LongBench/main/prompts/0shot.txt -o $template
curl.exe -fL https://raw.githubusercontent.com/THUDM/LongBench/main/prompts/0shot_no_context.txt -o $control

foreach ($split in "pilot","short","control") {
    $name = if ($split -eq "pilot") {"32"} else {$split}
    $out = "results/rr-lbv2-$name"
    python -m examples.runtime_longbench prepare $data $template $out --split $split --control $control
    node examples/runtime_longbench.mjs $out $runtime $weights
    node examples/runtime_longbench.mjs $out $runtime $weights --audit
    python -m examples.runtime_longbench score $data $template $out --split $split --control $control
}

python -m pip install --no-deps --target $wheel bfcl-eval==2025.12.17
$commit = "cadd76a8dc62984e7bf15ecaf358f070bae745cc"
$base = "https://raw.githubusercontent.com/HuanzhiMao/BFCL-Result/$commit/2025-12-16"
foreach ($type in "result","score") {
    foreach ($group in "multiple","irrelevance") {
        $file = "BFCL_v4_${group}_${type}.json"
        curl.exe -fL "$base/$type/qwen3-0.6b-FC/non_live/$file" -o "results/$file"
    }
}
python -m examples.score_bfcl $wheel results
node examples/runtime_bfcl.mjs prepare results/rr-bfcl-fc "$wheel/bfcl_eval/data"
node examples/runtime_bfcl.mjs run results/rr-bfcl-fc $runtime $weights
python -m examples.score_bfcl $wheel results results/rr-bfcl-fc
python -m examples.runtime_report results results/runtime-benchmarks.json
```

[机器可读报告](runtime-benchmarks.json)只保留汇总、校验值和按清单顺序排列的二元判定。BFCL 在打散后的清单内按类别过滤，保持相对顺序。`verdicts` 的 1 表示正确，`filtered_mask` 的 1 表示通过去重筛选，其他掩码的 1 表示符合对应条件。可直接对两列逐位计算胜负和。具体文本、选项、正确答案、模型回复与递归笔记留在本机。
