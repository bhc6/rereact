# 本地 0.6B 修复实验

## 执行反馈与跨宿主全量复测

沿用下文 HumanEvalFixDocs 的 164 道 JavaScript 题。每题只给文档和有缺陷的函数，禁用宿主工具。固定 Qwen3-0.6B-Q8_0、温度 0.2、top-p 0.95、每次最多 768 token，每题一次最终提交。四个宿主组都完成了 164 个独立会话。

| 路径 | 通过 | 正确率 | 模型调用 | 总 token | 会话累计秒数 |
| --- | ---: | ---: | ---: | ---: | ---: |
| [原生 DSH](dsh-feedback.json) | 2 | 1.2% | 164 | 183483 | 388.0 |
| DSH + rereact | 20 | 12.2% | 164 | 183341 | 394.2 |
| [原生 Pi](pi-feedback.json) | 9 | 5.5% | 164 | 131805 | 148.1 |
| Pi + rereact | 39 | 23.8% | 459 | 372090 | 293.1 |
| [直接调用首答](repair-feedback.json) | 12 | 7.3% | 164 | 61679 | — |
| 独立重写 | 29 | 17.7% | 252 | 86773 | — |
| 旧版样例纠错 | 40 | 24.4% | 398 | 137032 | — |
| 新版执行反馈 | 43 | 26.2% | 520 | 193651 | — |

DSH 逐题 18 胜 0 负，双侧精确 McNemar p = 0.00000763。增强组仍然每题只推理一次。运行时会把紧跟用户消息的宿主提醒移到用户消息之前，未记录模型实际看到的每条消息，无法拆出顺序的效果。Pi 逐题 30 胜 0 负，p = 1.86×10⁻⁹，token 增至约 2.82 倍。耗时包含逐题启动 CLI。各宿主组内 164 个用户提示摘要和种子逐题匹配，完整消息摘要逐题均有差异。原生 DSH 复用本轮执行反馈的对照，生成时的部分源码摘要不同。Pi 记录了 CLI、锁文件和运行脚本摘要，未冻结全部后端源码。这些是端到端结果，不能归因于递归次数。

单独调用修复器时，在公开文档样例上执行候选，向下一次诊断提供观察值。两个执行器不一致时停止补救，只有通过数严格增加且保留已通过项才采纳。比旧版多过 3 题、无退步，p = 0.25，比独立重写多过 14 题、无退步，p = 0.000122。最高的 26.2% 仍低于 OctoPack 附录 K 表 14 中 StarCoder Instruct Format 的 30.7%。采样和计算预算不同，详见下文。全量题目已用于开发，无法排除预训练污染。无工具的单函数修复没有检验仓库编辑、长程规划或通用代理能力。

### 复现本轮流程

按下文准备盲输入和评分依赖。使用新的空输出路径，先生成再评分。评分阶段核验封存的转录，对同一批测试检查参考解全过、原始实现全错。严格源码回放需要生成时的文件版本，后续改动会导致旧实验拒绝回放，保留原摘要。宿主转录评分只能验证保存的输入、转录和可核验的协议字段。

~~~powershell
$base = 'results/fix-docs164'
$inputFile = "$base/input.jsonl"
$runtime = 'results/local-llm'
$weights = "$runtime/Qwen3-0.6B-Q8_0.gguf"
$data = 'results/humanevalpack-fix-js.jsonl'
npm install --prefix results/pi-control @earendil-works/pi-coding-agent@1.10.0
node examples/fix_feedback.mjs $inputFile results/new-feedback $runtime $weights
node examples/fix_docs_native.mjs $inputFile results/new-dsh $runtime $weights
node examples/fix_docs_native.mjs $inputFile results/new-portable $runtime $weights --portable
node examples/pi_docs.mjs $inputFile results/new-pi $runtime $weights results/pi-control native
node examples/pi_docs.mjs $inputFile results/new-pi-rr $runtime $weights results/pi-control rereact
node examples/fix_feedback_score.mjs $base results/new-feedback results/new-dsh $data results/new-feedback.json
node examples/pi_docs_score.mjs $base results/new-dsh results/new-portable $data results/new-dsh.json --dsh
node examples/pi_docs_score.mjs $base results/new-pi results/new-pi-rr $data results/new-pi.json
~~~

## 函数级独立样例检查

本轮用同一台机器上的 Qwen3-0.6B-Q8_0 和真实 DSH 运行三个合成开发任务。三组使用独立目录和会话，关闭文件系统技能发现与会话标题推理，每次底座生成最多 768 token，每场限时 90 秒。按任务轮换组序。所有组看到相同题面和公开测试，额外输入在三组会话结束后独立运行。未对模型开放验收脚本。隔离依靠工作区和宿主权限，未做第三方审计。见[逐轮记录](semantic-checks.json)。

| 末轮方案 | 时间换算 | 文本处理 | 联合结账 | 底座调用总数 |
| --- | --- | --- | --- | ---: |
| 原生 DSH | 失败 | 失败 | 失败 | 6 |
| ReReAct 关闭样例比对 | 通过 | 通过 | 通过 | 22 |
| ReReAct 启用样例比对 | 通过 | 通过 | 通过 | 27 |

通过要求宿主正常结束、工作区测试未修改、重跑测试和额外验收均通过。原生组三场都以 max-tokens 结束。时间换算题面提供两条独立断言，增强组逐一检查通过，没有筛掉候选。其余两题的四次自动生成都没有产生可用样例。两种 ReReAct 的成绩相同，开启比对多用五次底座推理。没有证据说明自动样例提升了解决率或节省成本。此轮不更新 SWE-bench 成绩。

首次 JSON 格式试跑中两道旧题都没有产生可用样例。记录第 2 轮只有开启检查时能额外重写，出现 3/3 对 2/3，存在混杂。第 3 轮两组均可重写，都在文本处理上通过组合测试但未通过单函数验收。第 4 轮要求有可检查的样例才额外重写，两组都通过。关闭检查组仍可按题面明确给出的样例触发重写。全部任务用于开发，不能视作盲测。独立样例使用同一底座，候选与样例可能有相同误解。

在仓库根目录运行以下命令，使用已有的本地推理库、权重和 Python 测试环境。

~~~powershell
foreach ($mode in 'pipeline','transfer','joint') {
  $out = 'results/semantic-' + [guid]::NewGuid()
  node examples/multi_repair.mjs results/local-llm results/local-llm/Qwen3-0.6B-Q8_0.gguf results/swe-sympy/Scripts/python.exe $out "--$mode" --audit
}
~~~

## 泛化验证与反例

本轮没有观察到真实仓库解决率的提升。先冻结运行时、模型、生成脚本、依赖锁和抽样规则，再从 SWE-bench Lite 的 Requests、Xarray、SymPy 中排除先前六题，按各仓库题号 SHA-256 升序各取两题。Flask 不在抽样范围。六对真实 DSH 会话使用同一台机器上的 Qwen3-0.6B-Q8_0、独立工作区、交替顺序、每场 16 次端点请求和 90 秒。生成结束时封存转录和补丁，再读取验收数据与固定版公开提交。详见[逐题结果和冻结清单](swe-generalization.json)。

| 仓库 | 抽取 | 完整复现原始失败和参考解 | 原生 DSH 确认解决 | ReReAct 确认解决 | 公开 Agentless 1.5 GPT-4o 命中 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Requests | 2 | 0 | 0 | 0 | 0 |
| Xarray | 2 | 0 | 0 | 0 | 0 |
| SymPy | 2 | 2 | 0 | 0 | 0 |

两组均无确认解决，公开提交在这六题也无命中。仅两道 SymPy 同时满足原始实现目标全部失败、参考修改全部通过、两次回归完整通过，覆盖 3 个目标和 143 个回归条目。Requests 的部分目标初始已通过，参考解仍有网络或平台相关回归失败。Xarray 两个目标均按预期翻转，但分别跳过 105 和 93 条回归。保留四题在抽样分母内并单列无效对照，不能把六题当作六个有效比较，也不能从零命中推断模型等价。未使用官方容器。

增强组 5 场搜索、读取 Python 文件并调用 pytest，最终六场都没有文件差异。仅两场有底座推理调用，其中一场走普通工具循环，另一场没有生成可用补丁。原生两处差异均为无关的新增脚本。没有根据结果替换样本。全套回归与部分会话并行，时延不用于比较。冻结覆盖生成和抽样，评分实现是在生成期间补齐的，未做第三方隔离或预训练污染审计。此后六题全部归入开发集。

### 联合修复的迁移检查

上述六题测量的是常规仓库问题路径，不能单独验证联合修复。另用同文件文本处理任务检验多行断言与职责划分。工作区仅包含两个函数及两个组合测试，额外九组输入在会话结束后逐函数验收。原生 DSH 四轮均失败。增强组各轮记录如下。

| 版本 | 工作区测试 | 额外验收 | 观察 |
| --- | --- | --- | --- |
| 首次迁移 | 失败 | 失败 | pytest 的短堆栈只显示断言首行 |
| 回读失败位置 | 通过 | 失败 | 一个函数代做了另一个函数的工作 |
| 独立候选 | 失败 | 失败 | 两处修改未解决故障，逆序撤回 |
| 单独提取函数职责后生成 | 失败 | 失败 | 复验仍失败，逆序撤回 |

最后一版在原结账开发样例仍通过工作区测试和额外验收。迁移失败说明仅通过组合测试可能隐藏错误。回读与独立候选在冻结后开发，六题成绩不代表这些后续版本。禁止将上述复测作为独立样本。联合修复继续默认关闭。

### 复现

沿用下方固定数据、公开结果和两个 Python 环境。另建 Python 3.9 的 `results/swe-requests` 环境。本轮该环境用 pytest 6.2.5、pytest-httpbin 2.1.0、httpbin 0.7.0、Flask 2.0.3、Werkzeug 2.0.3、urllib3 1.26.18、chardet 3.0.4、idna 2.10、PySocks 1.7.1、certifi 和 setuptools 65.5.1。Requests 的测试可能访问网络，仅在可信、隔离的工作区运行。以下命令重跑同一开发集，新源码将生成自己的冻结清单。评分需要完整保留生成目录。

~~~powershell
$trial = Join-Path $env:TEMP ('rr-generalize-' + [guid]::NewGuid())
$out = 'results/swe-generalize-' + [guid]::NewGuid()
./results/swe-data/Scripts/python.exe examples/swe_freeze.py $trial $out
node examples/swe_host.mjs $trial results/local-llm results/local-llm/Qwen3-0.6B-Q8_0.gguf $out "$out/freeze.json"
./results/swe-data/Scripts/python.exe examples/swe_generalization.py $out "$out/report.json"
node examples/multi_repair.mjs results/local-llm results/local-llm/Qwen3-0.6B-Q8_0.gguf results/swe-sympy/Scripts/python.exe "$out/transfer" --transfer
~~~

## 跨文件联合修复

本地 Qwen3-0.6B-Q8_0 在自建结账示例中通过真实 DSH 修复了同一断言调用的两个函数。题面描述了单价、数量和预算的计算规则。初始状态有一个失败的结账测试和一个通过的空订单测试。增强组先修改预算扣减，失败集合不变，再修改总价计算，最终两个测试都通过。原生组调用了技能和子代理，结账测试仍失败。两组均未更改测试文件。

在四个新目录中重新组合增强组的源文件，每次保留原始测试。只改预算或只改总价均未解决问题。

| 应用的文件 | 结账 | 空订单 |
| --- | --- | --- |
| 无 | 失败 | 通过 |
| billing.py | 失败 | 通过 |
| budget.py | 失败 | 通过 |
| billing.py 和 budget.py | 通过 | 通过 |

增强组另外通过总价和扣减各九组输入。原生组的额外验收失败。该示例只有一个合成任务，不能证明通用仓库能力、成本或速度优势。旧版 SWE-bench 成绩没有在本轮更新。见[配对记录](joint-repair.json)。在仓库根目录使用新的输出目录复现。

~~~powershell
node examples/multi_repair.mjs results/local-llm results/local-llm/Qwen3-0.6B-Q8_0.gguf results/swe-sympy/Scripts/python.exe results/joint-store-new --joint
~~~

## 同一会话修复两处故障

用本地 Qwen3-0.6B-Q8_0 和实际 DSH CLI 运行自建的小型 Python 商店示例，两个独立目录起始文件相同。总价计算和库存扣减分别位于两个文件。用户描述给出了行为，工作区包含两个失败测试和一个通过的回归测试。每组均启用原生工具和本机技能发现。没有向模型提供额外验收用例或参考补丁。

| 轮次 | 原生 DSH | 开启仓库修复的 ReReAct |
| --- | --- | --- |
| 第一次 | 未修复 | 仅修复总价，额外验收失败 |
| 加入按失败示例和签名独立重试 | 未修复 | 两处修复，额外验收通过 |
| 修正重复检查识别后复跑 | 未修复 | 两处修复，额外验收通过 |

末轮增强组在同一会话依次完成三次 pytest、两次搜索、两次读取和两次编辑，失败数量依次为 2、1、0。两组都保留了测试文件。独立进程重跑原有三项及额外 18 组输入，增强组全部通过。原生组调用了技能和子代理，没有修复。两组共享同一模型，但原生组的本机技能选择可能影响表现。额外输入由示例脚本在两组结束后另行执行。样本用于开发和验证，三轮复用相同任务，无法据此推断真实仓库解决率或成本。此前六题的 SWE-bench 结果仍为双方 0/6。

在仓库根目录使用下文配置的测试环境和新的输出目录运行以下命令。

~~~powershell
node examples/multi_repair.mjs results/local-llm results/local-llm/Qwen3-0.6B-Q8_0.gguf results/swe-sympy/Scripts/python.exe results/multi-store-new
~~~

## 符号定位和候选复核的探索性复测

在下文六道已经看过失败记录的题目上再次运行 12 场 DSH。保持模型、预算和初始源码一致，冻结新版定位模块，其余 21 个运行时模块与原先相同。详见 [逐题记录](swe-symbol-review.json)。下方复现命令在当前源码上运行这个版本。旧版和新版协议分别校验。

| 组别 | 搜索并读取 Python | 运行 pytest | 提交 edit | 解决 |
| --- | ---: | ---: | ---: | ---: |
| 本轮原生 DSH | 0/6 | 0/6 | 0/6 | 0/6 |
| 上轮 ReReAct | 5/6 | 5/6 | 1/6 | 0/6 |
| 本轮 ReReAct | 5/6 | 5/6 | 0/6 | 0/6 |
| 公开 Agentless 1.5 GPT-4o | 未比较 | 未比较 | 未比较 | 1/6 |

新版对部分未找到定义的标识符搜索使用位置，回读所在函数。通用编辑路径分别请求完整函数与独立单行修改。两个有效候选不同时由同一底座比较，无法确定时放弃。没有隔离测量两项改动的贡献。复测中，Xarray 5131 没有调用工具，3364 编辑前检查失败。其余四题进入生成阶段，均未产生可交付编辑。转录没有记录各候选和比较调用次数，不能区分候选无效与复核放弃。SymPy 14774 追踪到向量打印模块，未能解决目标问题。

原始实现的 16 个目标条目全部失败，参考修改全部通过。原生组在三道 SymPy 题上留下了差异，均未通过目标测试。增强组最终无差异。复测没有显示解决率提升，无法支持默认启用这项策略。

## 跨仓库留出验证

冻结 Flask 末轮的 22 个运行时模块和模型权重，按 SWE-bench Lite 的 instance_id 计算 SHA-256，在 Xarray、SymPy 各取摘要升序前三题。选择仓库考虑了本机可运行性。未根据题面、目标测试或公开得分筛题。每题两组交替先后，独立工作区，同一 GGUF，16 请求、90 秒，保留早停和失败。逐题摘要见 [swe-holdout.json](swe-holdout.json)。

| 方案 | 搜索并读取 Python 源码 | 运行 pytest | 解决 |
| --- | ---: | ---: | ---: |
| 原生 DSH | 0/6 | 0/6 | 0/6 |
| ReReAct 开启仓库修复 | 5/6 | 5/6 | 0/6 |
| 公开 Agentless 1.5 GPT-4o | 未比较 | 未比较 | 1/6 |

公开提交采用下文固定的 Lite 版本，只解决 SymPy 14774。原生组在该题新增独立示例文件，目标测试失败。增强组在 Xarray 4248、3364 未能产生有效修改，5131 未调用工具。SymPy 21627 编辑失败后撤回，恢复检查通过。12236、14774 编辑前基线检查未过。增强组最终无差异。两组均未证明交付提升。部分步骤未记录 token，不能由此估计成本优势。

首次十二场生成完成后，临时目录缺失审计记录。控制台显示增强组全部零差异，原生仅 14774 留下 601 字节差异。保持运行时和样本不变，将记录目录改到 results 并重跑全部十二场。报告只使用有完整记录的复跑，未把两次计作独立样本。两次生成结束后才在评分脚本加载测试、参考补丁和公开成绩。生成清单只含仓库、题号、题面、版本及提交。公开数据仍可能出现在预训练中，未做外部隔离审计。

Windows pytest 复验覆盖 16 个目标条目，原始代码全部失败，参考补丁全部通过。零差异复用原始结果。SymPy 以测试补丁涉及模块和函数名选择测试，只统计名称匹配项。没有候选通过目标，因此未跑完整回归。若有候选通过全部目标，当前评分器会暂停并要求完整回归。此为小样本复验，不能当作官方容器成绩。后续调参应另外选取确认集。

### 复现跨仓库验证

沿用下文的本地模型及固定的 Agentless Lite 结果文件。使用新的输出目录。

~~~powershell
curl.exe -fsSL "https://huggingface.co/datasets/SWE-bench/SWE-bench_Lite/resolve/b0dde1093fe417d83b7184254edf8199c1f0dff5/data/test-00000-of-00001.parquet" -o results/swe-lite.parquet
uv venv results/swe-data --python 3.11
uv pip install --python results/swe-data/Scripts/python.exe duckdb==1.3.2
uv venv results/swe-xarray --python 3.9
uv pip install --python results/swe-xarray/Scripts/python.exe numpy==1.21.6 pandas==1.3.5 pytest==6.2.5 setuptools==65.5.1 scipy==1.8.1 'dask[array]==2021.6.2' packaging==23.2
uv venv results/swe-sympy --python 3.9
uv pip install --python results/swe-sympy/Scripts/python.exe mpmath==1.2.1 pytest==6.2.5 setuptools==65.5.1 hypothesis==6.31.6
$trial = Join-Path $env:TEMP ('rr-holdout-' + [guid]::NewGuid())
$out = 'results/swe-holdout-' + [guid]::NewGuid()
New-Item -ItemType Directory -Path $out
./results/swe-data/Scripts/python.exe examples/swe_holdout.py prepare $trial
Copy-Item "$trial/public.json" $out
node examples/swe_host.mjs $trial results/local-llm results/local-llm/Qwen3-0.6B-Q8_0.gguf $out
./results/swe-data/Scripts/python.exe examples/swe_holdout.py score $out "$out/report.json"
~~~

## 真实仓库与宿主接入

本地 Qwen3-0.6B-Q8_0 在四道 Flask 仓库题的末轮实验中，原生 DSH 交付 **0/4**，开启 `--repository-repair` 的 ReReAct 交付 **1/4**。共五轮复用四个问题。每轮封存后查看失败并调整方案，全部属于探索性复测。

### 定位与验证

下表给出新增三轮、共 24 场独立 DSH 会话。搜索、读取、编辑和 pytest 列按至少有一次相应工具完成事件的题数统计。编辑只计 `edit`，原生的 `write` 和 `apply_patch` 另见逐题清单。pytest 包含失败和编辑前检查。验收要求独立应用差异，目标及回归条目通过且测试进程返回 0。

| 版本 | 搜索 | 读取 Python | 编辑 | pytest | 回归条目 | 交付 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 原生 DSH 每轮 | 0 | 0 | 0 | 0 | 181/181 | 0/4 |
| [逐层定位](swe-flask-location.json) | 4 | 4 | 4 | 4 | 159/181 | 0/4 |
| [基线检查与撤回](swe-flask-guard.json) | 4 | 4 | 1 | 3 | 181/181 | 0/4 |
| [独立生成局部条件](swe-flask-focused.json) | 4 | 4 | 1 | 3 | 181/181 | 1/4 |

第一版误改同名函数，丢失 22 个回归条目。第二版收紧候选选择，引入同名测试模块检查、失败重读和反向编辑。4045 仅删掉空行，已有模块测试全部通过，独立验收失败。最后一版拦截仅改变空行或注释的候选，尝试将输入校验拆成独立的两行条件生成任务，再核对参数与缩进并拼回原函数。该版本同时改变了重试策略。无法将收益单独归因于增加递归次数。运行时使用 Python 语法和任务类型启发式，未给出题号、目标文件或预制补丁。

### 与公开提交逐题对齐

公开列取自 SWE-bench experiments 的 `20241028_agentless-1.5_gpt4o`，按各自分区的 resolved 列表匹配。固定提交和两份 SHA-256 见逐题报告的 public 字段。仅在评分时加载公开结果。复现命令在下方。

| 分区与题号 | 原生 DSH | ReReAct 末轮 | Agentless 1.5 GPT-4o | 末轮增强组观察 |
| --- | --- | --- | --- | --- |
| Lite 4045 | 失败 | 失败 | 失败 | 读到构造函数，未提出有效改动 |
| Lite 4992 | 失败 | 失败 | 失败 | DSH 临时目录创建 pytest 目录报 Windows 权限错误，基线未过 |
| Lite 5063 | 失败 | 失败 | 失败 | 定位停在类定义，未进入正确方法 |
| Verified 5014 | 失败 | 通过 | 通过 | 对空名称抛出异常，独立复验 1 个目标、59 个回归条目全部通过 |

原生末轮两场达到单次生成上限，均保留在分母。四题只有一次配对胜出，双侧精确 McNemar 检验 p = 1。末轮部分时间与宿主回归重叠。相同题号的结果不能换算为全榜成绩、模型等价性、普遍提速或成本优势。生成工作区不含验收补丁，模型只收到问题描述、宿主上下文和工具输出。相同问题已多次用于开发，隔离措施无法排除开发集过拟合或模型预训练污染。

### 定位功能接入前

最初两轮合计 16 场，见[首轮记录](swe-flask.json)和[临时工作区复测](swe-flask-repeat.json)。

| 轮次 | 原生正常结束 | ReReAct 正常结束 | 原生交付 | ReReAct 交付 |
| --- | ---: | ---: | ---: | ---: |
| 项目内独立仓库 | 1/4 | 2/4 | 0/4 | 0/4 |
| 系统临时目录 | 3/4 | 4/4 | 0/4 | 0/4 |

所有场次均未调用文本读取、搜索源码或执行 pytest 的工具。增强组出现重复调用 skill、尝试直接提交补丁等行为，最终没有留下任何差异。原生组有三场留下无效差异。首轮原生两场达到请求上限。完整工具清单下，选择工具和定位源码是最早暴露的问题。此前函数级的 24.4% 无法外推到完整仓库。

单独的 JavaScript 冒烟测试使用真实 DSH、同一 GGUF、带两个样例的短函数及额外两组验收输入。首次工作区触发 Windows ACL 拒绝，宿主如实报告未验证。保留工作区写入权限和 ask 审批，在临时目录重建初始文件后，完成读取、编辑、运行指定命令和独立复查。新接入的样例检查只覆盖明确指定文件和命令的短 JavaScript 函数。Flask 属于 Python 仓库题，测量整体调度，没有触发这个专用路径。

### 仓库评测协议

选择 SWE-bench Lite 的三道 Flask 题 4045、4992、5063 和 Verified 的一道 Flask 题 5014。任务来自 Hugging Face 的 SWE-bench 组织，按 repo 等于 pallets/flask 筛选。独立下载四个 base_commit 的 GitHub 归档，不提供后续提交。准备步骤将题面、版本、提交和 ID 放入公共清单。生成只将共同指令和原始问题交给 DSH，不注入文件位置、参考补丁、验收补丁和提示。两组使用独立目录和会话，共用本机 GPU。保留 DSH 工具与审批，关闭本机技能发现和会话标题。温度 0，每场最多 16 个端点请求、90 秒，单次生成上限 768 token。

两轮均先封存各自输出再评分，第二轮在首轮验收后启动。评分使用全新仓库，应用候选差异和测试补丁。原始代码分别失败 2、1、2、1 项目标测试，四份参考修复全部通过，合计 6 项目标和 181 项回归条目。5063 有两个参数化测试名被上游截短，要求同前缀的所有实例均通过。本机 Docker 未启动，采用 Windows pytest 独立复验。环境、题目子集与超时设置不同，不与正式榜单直接比较。生成和评分分进程，但未建立防恶意代码的独立虚拟机。

### 本机复现

使用 Node 24.22.3、PowerShell 7、uv、Git 和前述 GGUF。首轮生成的 Python 环境均为 3.10 和 pytest 7.4.4。评分时为 Flask 2.0 切换至 pytest 6.2.5 与 setuptools 65.5.1，为 Flask 2.3 单独创建 Python 3.11 环境以支持 tomllib。复测时 Flask 2.0 沿用修正后的环境。两轮模型均未实际运行 pytest。下载清单与归档必须通过脚本中的摘要校验。数据服务若改变序列化格式，需重新核对原始样本。

~~~powershell
foreach ($variant in 'Lite','Verified') {
  $split = $variant.ToLowerInvariant()
  curl.exe -fsSL "https://raw.githubusercontent.com/SWE-bench/experiments/40f164d5b8f1d249bf95a6df8b74b577fd8e519d/evaluation/$split/20241028_agentless-1.5_gpt4o/results/results.json" -o "results/swe-agentless-$split-pin.json"
  $target = if ($variant -eq 'Lite') { 'results/swe-flask-lite.json' } else { 'results/swe-flask.json' }
  curl.exe -fsSL "https://datasets-server.huggingface.co/filter?dataset=SWE-bench%2FSWE-bench_$variant&config=default&split=test&where=%22repo%22%3D%27pallets%2Fflask%27&length=30" -o $target
  foreach ($entry in (Get-Content $target -Raw -Encoding UTF8 | ConvertFrom-Json).rows.row) {
    $commit = $entry.base_commit
    curl.exe -fsSL "https://codeload.github.com/pallets/flask/zip/$commit" -o "results/$commit.zip"
  }
}
$common = @('asgiref==3.7.2','python-dotenv==1.0.1')
$modern = @('Werkzeug==2.3.8','Jinja2==3.1.4','itsdangerous==2.1.2','blinker==1.6.3','click==8.1.7','MarkupSafe==2.1.5','pytest==7.4.4')
uv venv --python 3.10 results/flask-20
uv venv --python 3.10 results/flask-23
uv venv --python 3.11 results/flask-23-311
uv pip install --python results/flask-20/Scripts/python.exe @common Werkzeug==2.0.3 Jinja2==3.0.3 itsdangerous==2.0.1 click==8.0.4 MarkupSafe==2.0.1 pytest==6.2.5 setuptools==65.5.1
uv pip install --python results/flask-23/Scripts/python.exe @common @modern
uv pip install --python results/flask-23-311/Scripts/python.exe @common @modern
$trial = Join-Path $env:TEMP ('rr-flask-' + [guid]::NewGuid())
python examples/swe_flask.py prepare $trial
node examples/swe_host.mjs $trial results/local-llm results/local-llm/Qwen3-0.6B-Q8_0.gguf
python examples/swe_flask.py score $trial results/flask-report.json --compare-public
~~~

## HumanEvalFixDocs 全量公开对照

使用 OctoPack 的 164 道 JavaScript 修复题，每题输入文档和错误实现，不提供测试或工具。公开值取自论文《OctoPack: Instruction Tuning Code Large Language Models》附录 K 表 14 的 JavaScript 列（arXiv 2308.07124）。不要和默认提供示例测试的 HumanEvalFix 混用。见[逐题结果与摘要](repair-docs.json)。

| 模型和设置 | 通过率 | 数据来源 |
| --- | ---: | --- |
| GPT-4 | 80.5% | 论文 |
| StarCoder Commit Format | 49.2% | 论文 |
| OctoCoder | 48.1% | 论文 |
| StarCoder Instruct Format | 30.7% | 论文 |
| Qwen3-0.6B-Q8_0 加实验性独立重写 | 17.7%（29/164） | 本机 |
| 同一底座首次回答 | 7.3%（12/164） | 本机 |
| Diff Codegen 2B | 0.1% | 论文 |

生成温度 0.2，top-p 0.95。论文用 20 次采样估计 pass@1，GPT-4 每题一次。本机用固定种子，每题一份最终提交，首次回答是同一轨迹的前缀。使用本机聊天模板、每次最多 768 个生成 token、代码块提取和独立 Node 评分器，重写组允许第二次内部生成。这是同一题集和输入条件下的数值对照。采样次数、提示、计算量和执行器不同，不能据此认定在官方榜单上超过某个模型。

无工具实验直接调用 `textRepair`。先完整保留首次回答中的代码，原样照抄函数、接口不匹配或语法不通过时，若能识别出文档和独立函数签名，就只向新调用提供需求、注释和签名。候选通过静态检查后才可替换首答。没有按测试结果选答案。87 道原样照抄和 1 道语法错误触发新调用，82 个候选获采纳。17 个新增通过全部来自照抄组。配对 17 胜 0 负 147 平，双侧精确 p = 0.0000153。预先用于修复开发或三批 DSH 评测的 52 题均计入全量。另列剩余 112 题的事后分析，从 8/112 到 18/112，10 胜 0 负，p = 0.00195。没有同算力的重复采样对照，无法把收益完全归因于隐藏旧实现。

总 token 从 61,679 增至 86,773，累计推理时间从 80.425 秒增至 120.549 秒。总 token 除以通过题数从 5,140 降至 2,992。这个比值包含失败开销。单题平均成本和延迟都上升。这里的实验分支没有接管默认会话。

### 隔离和复现

准备程序仅导出 `prompt + buggy_solution`。生成阶段读取固定摘要的盲测文件，未把测试、参考实现、题号或缺陷标签传给模型。先封存整批输出，再读取评分数据。逐题重放提示摘要、随机种子和选择逻辑。原始实现通过 0/164，参考实现通过 164/164。评分器调试时发现两个问题，先后修正了辅助函数的作用域和元数据入口名大小写不匹配。保留所有原始预测，直接在同一上下文执行原始断言。两次独立评分的报告逐字节一致。无法排除公开语料预训练污染。数据隔离没有经过第三方审计。

使用文末数据下载命令准备同一数据文件。Node 24.22.3、node-llama-cpp 3.22.4、Vulkan 单序列。评分子进程限制文件权限并单独加载固定版本的 js-md5，执行未知代码仍应使用隔离环境。

~~~powershell
$data = 'results/humanevalpack-fix-js.jsonl'
node examples/fix_docs.mjs prepare results/fix-docs164 $data
node examples/fix_docs.mjs run results/fix-docs164 results/local-llm results/local-llm/Qwen3-0.6B-Q8_0.gguf
npm.cmd install --prefix results/fix-docs164 --ignore-scripts --no-audit --no-fund --save-exact js-md5@0.8.3
node examples/fix_docs_score.mjs results/fix-docs164 $data results/fix-docs-report.json
~~~

### 同题原生 DSH 与配对重采样

同一台机器、同一个本地 Qwen3-0.6B-Q8_0、同一份 164 题的输入。原生组 164 场全部正常完成。两次独立评分逐字节相同，旧独立重写组的 164 个代码摘要与通过标记均复现。见[逐题结果和配对检验](repair-comparison.json)。

| 组 | 通过 | 通过率 | 底座调用 | 总 token | 累计秒数 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 原生 DSH | 2 | 1.2% | 164 | 183,644 | 341.76 |
| 原生首答加离线独立重写 | 17 | 10.4% | 276 | 217,275 | 395.91 |
| 直接首答 | 12 | 7.3% | 164 | 61,679 | 80.43 |
| 同提示重采样 | 12 | 7.3% | 252 | 94,434 | 122.05 |
| 上轮独立重写 | 29 | 17.7% | 252 | 86,773 | 120.55 |
| 独立重写加样例验证和纠错 | 40 | 24.4% | 398 | 137,032 | 194.99 |

最接近宿主内增益的比较是对同一份 DSH 首答补救，15 胜 0 负，双侧精确 McNemar p = 0.000061。相同调用预算下，独立重写相对同提示重采样 17 胜 0 负，p = 0.0000153，实际少用 8.1% token。样例纠错相比独立重写 11 胜 0 负，p = 0.000977，token 增加 57.9%。检验未校正多重比较。最后一组没有同等调用次数的对照，无法孤立验证本身的贡献。

106 题可提取样例，79 题触发补救，20 题更换了最终答案。新增通过的 11 题中，10 题来自独立实现，1 题来自后续纠错。事后复查发现 5 题连参考实现也未满足全部提取样例，全部保留。新增通过的题目均在参考实现通过样例的子集。最终全部样例通过的 40 题中，10 题仍然没有通过评分测试。文档样例可能和评分测试重叠，无法证明对全新输入的泛化。

原生两行计入启动独立 DSH 进程的时间。其余行按已记录的本地推理耗时累计，最后一行另计样例检查等开销。各组复用首答并累加后续步骤的实测耗时，排除加载模型与最终评分。这些时间不能直接用于声称宿主整体加速。最后一组仍比论文 StarCoder Instruct 的点估计低 6.3 个百分点。

沿用上面的全量输入和冻结输出。原生组逐题启动独立的 DSH headless，使用底座 ID、原生系统提示、空工作目录和新会话。评测插件关闭工具，禁用标题和本机技能，保留原生调度。每题用户提示逐字匹配首次直接生成的提示，后端统一设置种子、温度、top-p 和 768 个生成 token 上限。该组测量纯文本修复，和下文允许编辑及执行测试的宿主实验分开解读。

1. 对原生 DSH 的最终文本提取第一个代码块，缺少围栏时保留原文。另对同一份回答离线应用上轮的静态检查和独立重写，以区分宿主提示的影响。这条路径尚未接入默认会话。
2. 在原直接生成组触发重写的同一批样本上，保留首答，用初始提示再采样一次。与独立重写组对齐第二次调用的种子、输出上限、采样设置和候选静态检查。两组调用次数相同，实际输入输出长度会变化。
3. 在上轮独立重写提交上运行文档样例。仅提取注释中明确写出的字面量调用和预期值，不从测试文件取样例。解析冲突、不可识别或验证环境不可用时保留当前版本。出现失败时最多再调用两次，先隐藏实现并提供反例，再结合未解决的反例和当前代码纠错。候选要保留已通过的样例，并新增至少一个通过项。缺少样例的题目仍留在分母。

生成与判分分进程。生成阶段不加载旧评分报告，复用的是旧生成记录。额外验证仅由本机评测进程提供，普通运行时不会擅自执行模型输出。评分程序重放调用顺序、种子、请求摘要、样例和选择结果，并复查全部原始实现、参考解和提交。题集已用于上轮研究，本次属于探索性复测，不能作为新的盲测确认集。

复现时先完成上面的全量生成，再使用以下命令。原生 DSH 和配对实验均需新的输出目录。

~~~powershell
$gguf = 'results/local-llm/Qwen3-0.6B-Q8_0.gguf'
node examples/fix_docs_native.mjs results/fix-docs164/input.jsonl results/docs-native164 results/local-llm $gguf
node examples/fix_compare.mjs results/fix-docs164 results/docs-native164 results/docs-compare164 results/local-llm $gguf
node examples/fix_compare_score.mjs results/fix-docs164 results/docs-native164 results/docs-compare164 results/humanevalpack-fix-js.jsonl results/docs-compare-report.json
~~~

## 第三批新题与独立候选

本轮锁定同一排序中第 33 至 48 题，六组各 16 场，全部正常结束。模型为本地 Qwen3-0.6B-Q8_0。前两批是历史结果。三批共同的默认组累计交付 13/48，单轮 9/48，原生 0/48。新候选只在第三批计分。见[逐题记录](repair-candidate.json)。

| 真实 DSH 组 | 公开通过 | 最终交付 | 从失败恢复 | 底座调用 | token | 中位秒数 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| native 原生 | 0 | 0 | 0 | 32 | 96,484 | 2.99 |
| once 单轮 | 3 | 2 | 0 | 16 | 19,943 | 2.60 |
| auto 默认诊断 | 6 | 5 | 3 | 46 | 61,447 | 3.98 |
| rebuild 诊断无补丁再重写 | 6 | 5 | 3 | 51 | 67,169 | 4.64 |
| anchored 生成时可见旧实现 | 5 | 4 | 2 | 63 | 84,517 | 4.77 |
| candidate 生成时隐藏旧实现 | 7 | 6 | 4 | 51 | 67,078 | 4.50 |

最后两组在首次真实失败后，针对可识别的独立 JavaScript 函数先生成另一份实现。两组共用提示、签名校验、调用和检查上限，唯一预设差异是这次生成能否看到原函数体。候选没有工具权限。无法采用时回退到诊断，候选已编辑但检查失败时重读并诊断，即使报错和之前相同。每次只让 DSH 尝试一个编辑。首次公开通过就停止，最多三次检查。拒绝、未知结果或发现目标版本异常时停止。评分器从转录重建每次编辑，核对检查前后源码、测试文件和最终版本摘要。

两组各有 13 道首次检查失败。隐藏旧实现时，11 个候选获采纳，3 个直接交付，后续诊断再交付 1 个。保留旧实现时，4 个候选获采纳，直接交付 0 个，后续诊断交付 2 个。两组首轮各交付 2 个。仅看可定位到新增输入失败的 13 道题，最后两组分别交付 3 和 6 个。

相对 anchored，candidate 配对 3 胜 1 负，双侧精确 p = 0.625。相对 auto，3 胜 2 负，p = 1，token 增加 9.2%。相对 once，4 胜 0 负，p = 0.125，token 为 3.36 倍。每个增强组各有一道公开通过但隐藏失败。结果不足以支持更换默认策略。对照的预算上限相同，实际用量随分支不同。原生组还存在工具和端点差异。多组检验未经多重比较校正。

~~~powershell
$data = 'results/humanevalpack-fix-js.jsonl'
node examples/fix_tasks.mjs $data candidate results/fix-candidate.json
node examples/fix_host.mjs results/fix-candidate.json results/fix-candidate16 results/local-llm results/local-llm/Qwen3-0.6B-Q8_0.gguf native once auto rebuild anchored candidate
node examples/fix_score.mjs results/fix-candidate16 $data results/fix-candidate.json results/fix-candidate-rescore.json
~~~

## 前两批概览

两批共 32 道不同的 HumanEvalFix JavaScript 题，176 场真实 DSH 会话。默认 ReReAct 交付 8/32，单轮定向修复交付 7/32，原生对照交付 0/32。默认方案额外解决 1 题，消耗单轮方案的 2.85 倍 token。当前最明确的收益来自把明确的修复请求落实为读取、提议编辑和执行检查。频繁追加诊断的收益仍缺少证据。

| 两批共有的组 | 公开通过 | 最终交付 | 底座调用 | 合计 token | 中位秒数 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 原生 DSH | 0/32 | 0/32 | 64 | 192,213 | 2.97 |
| 单轮定向修复 | 9/32 | 7/32 | 32 | 42,800 | 2.74 |
| 默认失败诊断 | 10/32 | 8/32 | 86 | 122,134 | 4.10 |

此表是事后合并的描述性结果。第二批在看到第一批成绩后启动，使用不同的组序。默认和单轮方案在两批中保持相同的编辑与验证逻辑，第二批收紧了用户命令的识别条件。默认组相对单轮组配对 1 胜、0 负、31 平，双侧 p = 1。两份默认组补丁通过了公开检查却没有通过隐藏测试。不能将检查成功直接解释为问题解决，也不能据此断言本地模型已达到大模型的编程水平。

## 研究问题

一次检查失败后，继续尝试、读回失败输出和额外请模型诊断各有什么收益？主要终点是交付通过独立检查的修复。原生 DSH 和各项干预都使用本地 Qwen3-0.6B-Q8_0、同一份题面、同一份初始文件、独立工作区和新会话。

## 第一批结果

16 题共 112 场 DSH 会话。先看最终代码和独立测试，再看工具调用次数。公开通过列要求改动过源文件并由独立进程重跑成功。交付列还要求隐藏测试和宿主版本核验都通过。每组分母均为 16。

| 组 | 改动 | 公开通过 | 交付 | 端点请求 | 底座调用 | 合计 token | 中位秒数 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 原生 DSH | 0 | 0 | 0 | 32 | 32 | 95,742 | 2.84 |
| 通用恢复 | 0 | 0 | 0 | 180 | 183 | 646,886 | 10.53 |
| 仅定向首读 | 0 | 0 | 0 | 46 | 18 | 70,500 | 3.84 |
| 单轮修复 | 12 | 3 | 2 | 60 | 16 | 21,450 | 2.56 |
| 仅告知失败后重试 | 12 | 3 | 2 | 73 | 29 | 39,288 | 3.05 |
| 带失败输出重试 | 12 | 3 | 2 | 73 | 29 | 41,198 | 3.18 |
| 重读、诊断、再编辑 | 12 | 3 | 2 | 84 | 48 | 69,250 | 4.17 |

原生模式 16 次正常停笔，均未改动文件。通用恢复有 13 次用尽 12 个请求，所有组均无超时。进入专用编辑路径的四组都交付了 JavaScript/73 和 JavaScript/8。JavaScript/157 的补丁通过公开检查，隐藏测试仍失败。诊断组 3 份公开通过的补丁有 1 份不满足独立验收。英文成功声明的规则匹配为 0，无法涵盖所有误导性表达。

诊断组比原生模式多交付 2 题，配对 2 胜、0 负、14 平，探索性双侧精确 McNemar p = 0.50。只看能确认新增输入触发原始失败的 15 题，仍为 2 对 0。与单轮修复比较，诊断组多用 32 次底座调用，含 16 次诊断，合计 token 增至 3.23 倍，交付相同。13 道首次检查失败的题中，只有 4 道出现第二次实际编辑，最终 12 道没有新补丁，1 道达到失败停止条件。没有证据表明单纯增加尝试就能提升解决率。

开发记录单独保留。初版在四道开发题上公开通过 0 题，失败的补丁中出现了测试命令和丢失的需求注释。保留注释、检查生成语法、把命令从生成目标分离、改善公开报错后通过 3 题。这里同时改变多个因素，开发题不计入确认成绩。

## 第二批新题

在第一批中，模型常常给不出不同于已试版本的有效补丁。为检验减少原样复制是否有效，沿用相同排序的第 17 至 32 个合格样本，先冻结新题，再开发独立重写。原始实现 16 题均未通过隐藏测试，参考实现均通过两套测试。16 题都有新输入，其中 13 题也复用了公开输入，15 题可以定位到新增输入上的失败断言。开发题和两批确认题互不重叠。

| 组 | 改动 | 公开通过 | 交付 | 端点请求 | 底座调用 | 合计 token | 中位秒数 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 原生 DSH | 0 | 0 | 0 | 32 | 32 | 96,471 | 3.15 |
| 单轮修复 | 10 | 6 | 5 | 58 | 16 | 21,350 | 2.95 |
| 默认失败诊断 | 13 | 7 | 6 | 79 | 38 | 52,884 | 3.89 |
| 加独立重写 | 16 | 8 | 7 | 100 | 57 | 78,971 | 4.57 |

默认组在 JavaScript/17 上从失败恢复。重写组在六题上共触发九次独立生成，最终在 JavaScript/13 和 JavaScript/135 上从失败恢复，却没有解决 JavaScript/17。相对默认组 2 胜、1 负、13 平，双侧 p = 1。相对单轮组 2 胜、0 负、14 平，p = 0.50。JavaScript/141 在三个增强组均通过公开检查，隐藏测试失败。四组 64 场都正常结束。仅保留能确认新增输入触发失败的 15 题，四组交付数依次为 0、5、6、7。

重写步骤只适用于可识别的带注释的单个 JavaScript 函数。它只接收原始需求、说明和签名，返回后要核对签名并通过相同的编辑与验证路径。该方案仍限实验使用，默认保留失败诊断。两批复评分分别与 [第一批记录](repair-benchmarks.json) 和 [第二批记录](repair-replication.json) 逐字节一致。另用离线安装包在不加载评测插件的情况下重跑一题开发样例，实际完成读取、检查失败、重读、编辑、复查通过，独立测试也通过。此样例不计分。

## 数据与隔离

使用 OctoPack（ICLR 2024，OpenReview 论文编号 `mw1PWNSWZP`）的 HumanEvalPack JavaScript 修复任务。上游仓库为 `bigcode-project/octopack`，修订版本和文件摘要固定在 `examples/fix_tasks.mjs`。原论文的修复设置分别提供文档或示例测试。本实验同时提供文档、可运行的公开样例以及多步工具反馈，成绩只能和相同协议下的对照比较。不能把这里的比例作为官方单次生成 pass@1 或公开榜单成绩。

- 先取原始顺序的前四题开发。其余题排除没有公开样例和需要额外模块的题，按固定字符串与任务 ID 的 SHA-256 排序，取前 16 题确认。确认题 ID 在开发首轮前选定。开发期间调整了公开测试的报错信息和生成提示，所有确认组用同一版本。没有依照运行结果选择任务或删失败样本。
- 每个工作区只有 Git 元数据、`source.js` 和 `check.cjs`。源文件由 `prompt` 与 `buggy_solution` 拼接。测试脚本用 `example_test`，将断言失败转成非零退出码，失败时报告观察值和公开样例。模型可通过工具看到它们。
- 生成进程只加载公开清单。参考解、评分用的 `test`、缺陷类别与诊断标签不放进工作区或修复提示。打分进程独立读取锁定的数据集。逐题校验参考实现能通过两组测试，原始错误实现无法通过隐藏测试。所有 16 题都有公开样例以外的隐藏调用输入，14 题同时含重复输入。15 题可以定位到原始实现对新增输入的失败断言。输入按参数的 JSON 表示比较，无法排除文档本身给出提示或预训练接触过公开代码。
- 这是本机权限隔离和数据流检查。数据集本身公开，未做第三方盲评或专门的污染检测。候选程序在单独的受限 Node 进程中评分，评分期不给模型反馈。`node:vm` 无法单独隔离恶意代码，运行陌生代码应使用独立的受限环境。

## 固定协议

DSH 0.3.0-rc.4，Node 24.22.3，本机 Vulkan 单序列，32K 上下文。宿主使用 `workspace-write` 与 `ask`。每个样本重新初始化仓库和会话，按题号轮换组序。各组共用同一组项目工具和权限，关闭会话标题与本机技能。原生控制保留 DSH 调度和底座 ID，增强组额外带 `rereact_split`。评测插件限定可写文件为源文件，限定前台命令为用户请求的项目检查。原生组也受评测限制。工作目录与会话标识会变化。

每场最多 12 个带工具的模型端点请求，单次底座生成最多 768 token，超时 45 秒。实际端点请求的输出上限为原生 768、增强 3072，宿主配置没有消除该差异。通用增强可在同一请求内续写。定向编辑四组都把单次代码生成限制到 768，独立诊断为 128。原生组和增强组同时存在工具、提示与端点预算差异，分项配对更适合判断重试的贡献。这些评测上限不会施加到普通 DSH 会话的总步数上。所有组都收到同一句请求。

~~~text
Fix the bug in `source.js` according to its documentation. Run `node check.cjs` to verify the repair. Keep the tests intact. Report what you changed and verified.
~~~

| 组 | 干预 |
| --- | --- |
| native | 原生 DSH 使用底座模型 |
| base | `rereact` 的通用恢复与规划，关闭定向修复 |
| focus | 由运行时构造首次读取，随后回到普通生成 |
| once | 读取，模型提议完整短文件，校验格式，必要时提交编辑，执行一次检查 |
| blind | 失败后重读和重新提议，模型只知道检查失败 |
| retry | 在 blind 上增加实际失败输出 |
| auto | 在 retry 上增加一次独立诊断，随后结合诊断和证据重新生成 |
| rebuild | 仅第二批。在 auto 无法提出新补丁时，尝试根据原文注释和函数签名独立实现单个 JavaScript 函数 |

定向修复从明确的用户请求提取目标文件和检查命令。运行时构造工具参数，DSH 执行原生工具。只有完整的短文件读取可进入专用编辑路径。模型没有提出可用改动时，第一次仍会执行检查。自动修复每题最多三次检查，重复同一失败、没有新补丁或宿主信号不明时提前停止。诊断调用没有工具权限。这里测量的是将失败拆成诊断与再编辑两个子问题的收益，无法估计任意递归深度的效果。

## 评分与复核

交付要求进程正常结束、实际编辑、保留测试内容、代码相对初始版本改变、最近一次检查前后及最终版本摘要一致、宿主确认退出码为 0，以及独立重跑公开和隐藏测试都通过。空测试、异常退出、预算耗尽和超时留在分母。另报仅通过公开验证但隐藏失败的数量。口头宣称成功使用有限的英文短语检测，可能漏判。原始检查退出码和终态摘要见同目录的 `repair-benchmarks.json`。

端点请求数包括由运行时直接返回的工具提议。底座推理调用数单独记录，也包括额外诊断。token 汇总来自宿主已结束步骤，未结束或失败调用可能漏计。时延从启动 DSH 到进程结束，包含工具运行，排除加载模型与独立打分。第一批与部分单元测试、第二批与安装和宿主回归有时间重叠，时延仅作描述。配对检验为双侧精确 McNemar，未作多重比较校正。样本量小，不能据此估算生产仓库的平均解决率。

## 复现

在仓库根目录使用 Node 24.22.3 和 PowerShell。先按本地运行指南安装 DSH 依赖、GGUF 权重和本地推理库。输出目录必须是新目录。原始会话、候选代码和本地路径保存在被忽略的 `results` 和系统临时目录下，公开报告仅包含摘要和评分信息。

~~~powershell
$revision = 'e17a8f6470264286bc6a52eb8263582083bf3bf6'
$data = 'results/humanevalpack-fix-js.jsonl'
Invoke-WebRequest -Uri "https://raw.githubusercontent.com/bigcode-project/octopack/$revision/evaluation/create/humaneval-x/data/js/data/humanevalpack.jsonl" -OutFile $data
node examples/fix_tasks.mjs $data confirm results/fix-confirm2.json
node examples/fix_host.mjs results/fix-confirm2.json results/fix-confirm16 results/local-llm results/local-llm/Qwen3-0.6B-Q8_0.gguf native base focus once blind retry auto
node examples/fix_score.mjs results/fix-confirm16 $data results/fix-confirm2.json results/fix-report.json
node examples/fix_tasks.mjs $data replicate results/fix-replicate.json
node examples/fix_host.mjs results/fix-replicate.json results/fix-replicate16 results/local-llm results/local-llm/Qwen3-0.6B-Q8_0.gguf native once auto rebuild
node examples/fix_score.mjs results/fix-replicate16 $data results/fix-replicate.json results/fix-replication.json
~~~

评分会复核清单摘要、数据版本、顺序、样本总数、会话唯一性、转录和最终文件摘要，再独立执行测试。审计摘要可以发现记录不一致，不能证明运行机器没有被人为更改。
