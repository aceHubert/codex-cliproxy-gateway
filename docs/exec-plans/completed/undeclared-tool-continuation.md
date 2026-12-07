# 未声明工具调用的纠错续轮

状态：已完成（2026-11-17 桥接驱动器与四插件接入，同日补接 zcode 与 agy 驱动器级续轮；
2026-12-07 归档，归档时的验证结果见「归档补记」）
创建日期：2026-11-17

## 目标

上游模型整轮只产出无法映射回已声明工具的调用时，网关不再以一行文字公告终结该轮，而是在同轮内把被吞调用作为纠错工具结果回填上游并有限重发，让模型改用已声明工具或给出正文回答；现有「吞调用 + 公告 + stop」行为降级为重试耗尽后的兜底。

## 范围

- 包含：llm-bridge 容错层的结果外露与续轮驱动器、纠错历史消息构造、opencode-zen/qoder/codebuddy/zcode 四插件的续轮接入与 agy 公告统一、测试与文档。
- 不包含：把未声明调用直接放行回客户端的方案（协议风险，见决策记录）、修改目录能力声明、修改 alpha/search 链路、无界自动重试。

## 背景

- 事故复盘：`~/.agent-proxy-gateway/logs/opencode-zen-v1-responses-http-20261117095900.log`（2026-11-17 09:59，opencode-zen/hy4-flash-free）。
  - 客户端当轮声明 `functions.exec`（安全名 `tool_functions___exec__`），194k 上下文的历史/摘要里存在旧会话 `functions.exec_command` 引用。
  - 模型直接调用历史见过的 `tool_functions___exec_command`；骨架匹配零命中（`…_exec_command` 与 `…_exec` 不匹配、不以前缀结尾），容错层吞掉调用并注入公告，stop_reason 降级为 `stop`。
  - 整轮输出仅 84 token 的公告行，客户端视为最终回复；模型自纠只发生在用户下次发言后（后续日志 100141 的推理摘要证实模型已理解纠正但仍只产出正文文本）。
- 相关代码：`packages/llm-bridge/src/output.ts` 的 `tolerateUndeclaredToolCalls`（461-496，单向变换，无法重发上游）、`remapUndeclaredToolName`（429）；`packages/agy/src/search-loop.ts`（既有续轮先例：吞内部调用、回填 functionResponse、续轮换 requestId 保留 sessionId）；`packages/opencode-zen/src/convert.ts`、`packages/qoder/src/index.ts`、`packages/codebuddy/src/index.ts`（各插件 forward 重发点）；`packages/agy/src/response.ts:653`（agy 私有的同义公告，需统一）。
- 已知约束：容错层在客户端输出渲染器内部，公告文本是即时流出的；插件层才有上游重发能力；qoder 上游对不成对的工具历史直接 400；续轮重发会按上游计费重复消耗 194k 级输入 token。

## 风险

- 风险：流式语义变化（为判定"整轮全被吞"需 withholding 工具调用事件到 message_end）；续轮重复计费与延迟；上游续轮仍回吐同一未声明名；纠错历史形状与各上游协议不配对导致 400；取消传播跨越多次上游调用。
- 缓解：文本/思考增量照常实时流出，仅工具调用事件与终态 withheld（Codex 在 done 前不执行工具，延迟无害）；单轮最多 1 次纠错续轮、单请求总预算 2 次并打日志标记；重试耗尽回退现有公告+stop 行为；纠错消息由 llm-bridge 按目标协议统一构造（chat：assistant.tool_calls + role=tool 错误结果；responses：function_call + function_call_output），qoder/codebuddy 复用桥接配对校验；信号经 `AbortSignal.any` 贯穿全部续轮。

## 里程碑

1. 桥接层方案收敛：容错层外露"整轮全吞"判定与被吞调用清单（含参数缓冲），新增续轮驱动器 helper（事件转发 + 判定点 + 纠错历史构造），合成事件单测。
2. 插件接入第一阶段：opencode-zen（事故通道）forward 接驱动器，假上游两段式（先未声明、重试后已声明）验收客户端收到合法调用；重试耗尽回退现行为。
3. 插件接入第二阶段：qoder（续轮换 request_id 保留 session，走 queue-aware infer）与 codebuddy 同款接入；agy 统一两处公告文案与判定逻辑。
4. 验证与收尾：全量 `bun run check`、受控公开查询复演 hy4 场景、docs 更新与历史记录。

## 验证方式

- 命令：定向 `bun run test`（新增 opencode-zen/qoder/codebuddy/agy 续轮用例）及 `bun run check`。
- 手工检查：请求日志确认续轮请求成对（调用+纠错结果）、重试次数与计费标记可见、无未配对工具历史进入上游。
- 观测检查：受控公开查询复演"模型调用历史工具名"场景，确认同轮内改选已声明工具、任务不中断；重试耗尽路径仍输出明确公告。

## 进度记录

- [x] 桥接层判定外露与续轮驱动器完成（`packages/llm-bridge/src/continuation.ts`，transform 形态，8 个合成事件单测）。
- [x] opencode-zen 接入并验收（五个渲染调用点统一接 `continuation`，两段式事故复演用例）。
- [x] qoder/codebuddy 接入验收（qoder 续轮重走排队恢复层并保留计费增补；codebuddy 凭据/身份头同源重建）；agy 公告文案与桥接统一（含边界白名单更新）。
- [x] zcode 接入验收（补充遗漏的第五个插件）：复用 startLeg 续腿机制，把视觉续跑的 nextUpstream 提为共享 resumeUpstream（逐次重签），未声明调用经吸收块缓冲后在 message_stop 裁决纠错续腿或统一公告降级；opencode-zen 同协议字节透传路径不在覆盖范围（透传契约，见决策记录）。
- [x] agy 驱动器级续轮接入（原列技术债，提前做掉）：帧驱动器内实现同款裁决——被吞调用（含原 thoughtSignature）缓冲、轮末整腿全吞时回放 functionCall/functionResponse、换 requestId 保留 sessionId、toolConfig ANY 翻 AUTO，经 streamInfer 重发；原生搜索模式下不叠加（search-loop 拥有续轮语义）。
- [x] 全量验证：`bun run check`（zcode 补接入后 1448 通过；agy 接入后其定向 148 用例通过，全量绿等并行工作合入后复跑）。

## 归档补记

- 2026-12-07：计划从 `active/` 移入 `completed/`；未覆盖的边界（opencode-zen 同协议字节透传
  路径、agy 原生搜索模式下不叠加续轮）登记到 `docs/exec-plans/tech-debt-tracker.md`。
- 归档时的验证（在 `fix/undeclared-tool-continuation` 分支上，含其后合入的按地域账号选择）：
  `bun run check` 全量通过——lint、包边界、构建、九个 workspace 类型检查、1480 个测试 0 失败；
  `CODEX_CLIPROXY_SKIP_TESTS=1 bun run release:check`（PR 的 CI 口径）通过。
- 归档时顺带修正三处用例：
  - `test/realtime.test.ts` 的 `catalogWithCacheFallback` 用例按 `GatewayPlugin` / `ModelEntry`
    契约补齐类型（此前 `tsc` 报 4 个错误）。
  - `test/codebuddy-model-sync.test.ts` 的期望值跟上「目录三个出口统一去重」：同地域 cli/work
    的同名模型在目录出口合并，两族各自的 profile 缓存仍各存一份。
  - `test/plugin-search-routing.test.ts` 的压缩请求体断言改为按字节内容比较（运行时返回
    `Buffer` 时原型不同导致 `deepEqual` 失败，主干上同样复现）。

## 决策记录

- 2026-11-17：选择网关侧纠错续轮（参照 agy search-loop 先例），否决"历史身份兜底映射直接放行回客户端"方案——后者依赖各客户端对未声明调用的容错行为，ZCode 等客户端可能硬报错，且向客户端发送未声明调用本身破坏协议契约。续轮预算定为单轮 1 次、单请求 2 次，平衡自纠成功率与重复计费。
- 2026-11-17：否决"保留 tool_calls 终态不降级、让客户端自动下一轮"方案——自动下一轮的触发器是客户端可见的工具调用项而非 stop_reason 字段；调用被吞后 tool_calls 终态是零调用项的畸形终态，客户端不会据此重发（当完成、报协议错误或空转乒乓），降级为 stop 是必要卫生。自动续轮只能由网关侧驱动。
- 2026-11-17：工具调用事件 withholding 到 message_end 再决定放行或续轮；文本流不受影响。理由：判定"整轮全吞"只能在上游终态做出，而客户端单 HTTP 响应无法在终态后再扩展事件源，必须先拦后决。
- 2026-11-17：驱动器定为 transform 形态（首轮事件由插件管线解析后传入，驱动器只负责裁决与续轮重发），比"接管首个响应解析"更适配各插件既有 parse 链（qoder 信封解包、opencode-zen 多协议）。
- 2026-11-17（修订）：zcode 最初被排除在范围外是枚举遗漏——它同样消费桥接容错（自有帧驱动器内），已补接入；其 anthropic 纠错历史（tool_use/tool_result 对）复用视觉续腿的重签重发实现。opencode-zen 同协议字节透传路径（chat→chat / responses→responses 流式）不经渲染器、无事件可见性，按透传契约保持不覆盖，如需覆盖须先放弃字节透传语义，暂不列入。
- 2026-11-17：统一公告保留被吞工具名回显（桥接层长期行为、本次事故诊断的关键线索），仅继续屏蔽参数与畸形名变体；agy 原先"不回显名字"的更严格口径让位于跨插件一致性与可诊断性。agy 的驱动器级续轮随后补做完成；原生搜索模式（web_search 已声明）下不叠加纠错续轮——search-loop 已拥有该请求的续轮语义，两套续轮混跑的边界留给后续真实上游取证再评估。
