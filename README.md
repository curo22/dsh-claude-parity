# Claude 对齐层（dsh-claude-parity）

把 Claude 的思考纪律、输出形态、多模态看图习惯，做成每轮强制生效的机制，而不是一条建议。

## 为什么做这个

DeepSeek 系模型的思考链是纯 RL 训练出来的副产品（GRPO 只看最终答案对错，思考过程无塑形），所以它的自我怀疑密度、分支策略、输出形态都和 Claude 不一样。这些差异里有一部分是提示词能补的，有一部分不能。这个插件只针对**能补的那部分**，并且用三通道保证它真的被执行。

判断依据来自三轮调研，关键结论：

- 同一份权重换脚手架，DeepSWE 差 8.7 分、Terminal-Bench 差 6.5 分。功能最全的 Claude Code（69.8）输给功能最少的 mini-SWE（74.2）——工具越多掉得越多。（HF 模型卡自带成绩表）
- DeepSeek V4.1 Flash 的 effort 标签不可信：τ-bench 20 条任务上 low 档平均 3,916 reasoning tokens，high 档只有 2,714，high 只在 7/20 条上比 low 想得多。别用标签判断，要自己量。
- DS 特有的失败是**转换损耗**：推理里算出 "refund -296, not including 1072?"，然后告诉客户没问题。思考链对了，输出错了。
- 守规矩这件事最好补：few-shot 对 DeepSeek/Qwen 的格式收益 +20~25%，对 GPT/Claude 只有 +10~15%。

## 三个通道

### A 静态提示词段

注册到 `systemPrompt`，`order: 4700`（排在 tool-use-reminder 的 4800 之前）。内容是八条工作纪律：

1. 动手前先定框（产物 / 硬约束 / 完成标准）
2. 候选方案不超过三个，并且立刻淘汰
3. 事实、推断、猜测分开标
4. 不许用填充语假装在思考
5. 推理里存疑的地方，答案里不许变成确定
6. 默认散文，列表要有理由
7. 图和附件必须真的看
8. 交付前自己过一遍

### B 每轮注入

`agent/pre-step` 在 `step === 1` 时注入一条 notice。会检查这一轮的输入：带图就升级多模态措辞并写出图片数量，材料超过 4000 字就要求先复述需求。

notice 的 id 用 FNV-1a 双路混合生成——同一段文本永远得到同一个 id，不会因为每轮 id 变化而打断 prompt cache。

### C 收尾拦截

`agent/turn-stopping` 里用 `agent.steer()` 真正打回。三项检查，各最多触发 1 次，总上限 3 次：

| 检查 | 触发条件 | 对应的缺口 |
|---|---|---|
| 一致性 | 推理里疑点标记 ≥3，答案里有断言词，且没有任何保留措辞 | 转换损耗（DS 特有） |
| 多模态 | 本轮有图，但没调用任何看图工具，答案里具体细节 <2 处 | 多模态空转 |
| 交付 | 答案说"已完成/已生成"，但本轮没有任何写入类工具调用 | 交付空转 |

打回时说清要做什么，并且明确"不要重写整篇答案，只补这几句"——避免为了过检查而重写导致质量下降。

## 安装

```powershell
# 已装好的情况，重装用同一个命令（会覆盖）
plugin_manager action=install_bundle target="C:\Users\罗雨\新目录\dsh-claude-parity"
```

安装结果看 `application` 字段：`applied` 才是生效，`warnings` 为空才算干净。

重装时会返回 `error.code: "ambiguous-install"`，同时 `changed: false`。这是包管理器的歧义判断（已经用 link 装过一次，再按路径装同一个人），不是插件出错——装完之后 `plugin_manager list_plugins` 里仍然是 `enabled: true`、`fiberPhase: "active"`。已经验证过。

## 自测

```powershell
cd "C:\Users\罗雨\新目录\dsh-claude-parity"
node verify.mjs
```

23 项断言，用 mock 宿主把三个通道真跑一遍，不碰真实会话。覆盖：段注册与内容、step1 注入与 step2 不注入、带图升级措辞、子 agent 跳过、reject 透传、三项拦截各自的触发与不误报、同一检查只打回一次、重复 apply 不重复挂载。

改代码之后先跑这个，别靠"应该能跑"。


## 配置

在 `cordis.patch.yml` 的 config 里改：

| 键 | 默认 | 说明 |
|---|---|---|
| `sectionOrder` | 4700 | 提示词段顺序，要小于 4800 |
| `outputDiscipline` | true | 散文优先、禁填充语 |
| `thinkingDiscipline` | true | 定框、候选淘汰 |
| `certaintyTiers` | true | 事实/推断/猜测三档 |
| `multimodalGuard` | true | 看图检查 |
| `consistencyGuard` | true | 推理与答案一致性检查 |
| `deliveryGuard` | true | 声称完成但无写入的检查 |
| `skipSubagents` | true | 子 agent 不注入不拦截 |
| `exemptChat` | true | 闲聊豁免 |
| `maxTotalSteersPerTurn` | 3 | 每轮 steer 总上限 |

## 实现细节（改代码前先看这几条）

都是核对过宿主源码和既有插件的，不是猜的：

- 提示词段注册是 `host.systemPrompt.section(section)`，返回 disposer，不是"注册成功"标志。
- 全局 ctx 收不到 scoped agent 的事件，三个监听必须传 `{ global: true }`。
- `agent/assistant-stream` 的 **chunk 帧没有 `turn` 字段**，只有 start 帧有。所以必须先靠 start 帧把 turn 记进 record，再累积 chunk——直接读 chunk 帧的 turn 会永远拿到 undefined。
- `tools/pre-execute` 的工具名在 `exec.name`，不是 `payload.toolName`。
- `tools/pre-execute` 是 waterfall，必须 `return next()`，否则会拦掉工具派发。
- 不能用 `step > 1` 当"已经打回"的判据。调过工具的轮次 step 必然 ≥2，用它放行会把后面的拦截全废掉。只能用各自计数器。
- 同 turn 重试（revision 变化）时，start 帧会重置 reasoning / text，避免把两次 attempt 的内容拼在一起。

## 已知局限

- 一致性检查是启发式的：靠疑点标记词和断言词的密度判断，会有误报和漏报。它的价值在于**提醒模型回看**，不在于精确判定。
- 只在 DeepSeek 系模型上验证过。换成其它模型时，标记词表可能要调。
- 不解决"想多深"和"路径长度"这两个 prompt 改不动的问题。要动它们得调 effort 档位和脚手架，不是这个插件的职责。
- 没有实测过 long-turn 下 steer 的实际拦截率。装了之后建议观察几轮，看是否出现该打回却没打回的情况。

## 参考

- Claude 4 system prompt 拆解：<https://simonwillison.net/2025/May/25/claude-4-system-prompt/>
- DeepSeek 思考模式参数：<https://api-docs.deepseek.com/guides/thinking_mode/>
- effort 标签不可信的实测：<https://www.reddit.com/r/DeepSeek/comments/1xjudza/>
- 转换损耗的完整 write-up：<https://outsideengineer.substack.com/p/thinking-harder-doesnt-help-ai-catch>
- 复现代码：<https://github.com/brianna-rose05/thinking-harder-silent-failures>
- 循环 bug 讨论：<https://github.com/deepseek-ai/deepseek-harness/discussions/11943>
