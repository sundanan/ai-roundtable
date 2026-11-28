---
name: ai-roundtable
description: "AI圆桌（一问十答，旧称一问九答）：把问题同时发给10家AI（千问/豆包/元宝/智谱/文心/Kimi/DeepSeek/MiniMax/MiMo/StepFun）并汇总成五段结构总结。消息含「AI圆桌」「一问九答」「问问各家AI」「多家AI对比」等触发词且带有明确问题时使用。"
---

# AI 圆桌（一问十答）

把问题同时发给 10 家 AI，产出五段总结（主要共识/次要共识/分歧观点/个性观点/综合意见）+ 各家原文附录。
本机常驻服务：HTTP `127.0.0.1:8765`。**触发**：消息含触发词且带明确问题；仅提到「AI圆桌」本身（如「AI圆桌是什么」）先澄清，不发起。

## 调用（异步两步）

**1. 受理**：剥离触发词得到问题（「AI圆桌 武汉下一步重点」→「武汉下一步重点」），固定问全部 10 家。双引号/反斜杠/换行需 JSON 转义。

    curl -sS --max-time 10 -X POST http://127.0.0.1:8765/ask \
      -H 'Content-Type: application/json' -d '{"question":"<问题>","async":true}'

成功返回 `{"ok":true,"requestId":"async-xxx","poll":"..."}`；若另一轮正在进行则返回
`{"ok":true,"queued":true,"requestId":"queue-xxx","position":N,"poll":"..."}`（202）——
两者处理方式相同：拿到 requestId 轮询 poll 即可。受理后立即回复用户：
「已发给 10 家 AI，通常 1~3 分钟（深度研究类最长约 20 分钟），完成即发您」；
`queued:true` 时补一句「当前有另一轮在进行，已自动排队第 N 位」。

**2. 轮询**（每 15~20 秒；`queued`/`running` 都继续等，`done` 取 `item`）：

    curl -sS --max-time 10 'http://127.0.0.1:8765/ask/status?id=<requestId>'

## 结果（state=done 取 item）

- **默认**：把 `item.summary` 截到第一个「附录：」之前的五段正文**完整**发在聊天里（不发文件）；单条放不下按「一、~五、」分段发送，标题保持完整。
- **覆盖率必须说明**：`item.successCount`/`item.total`（或数 `item.replies[]` 里 `state:"done"` 的家数）。有未交卷家时，在报告末尾加一行：
  「本轮 8/10 家交卷；未交卷：Kimi、MiMo」。总结仅基于成功家，如实说明即可，不必展开原因。
- **用户问某家**（如「Kimi 怎么说」）：从 `item.replies[]` 按 `name` 找到该家，发其 `text` 原文；该家 `attachDropped:true` 表示其附件上传失败、本轮为纯文本回答。
- `summary` 为空：告知总结生成失败，各家回复仍可按上一条逐家提供。

## 异常

- **429 busy**：另一轮进行中且排队已满（最多 3 个），告知稍候再发，不要并发发起。
- **连不上 / 503**：先 `systemctl --user start ai-roundtable`，等 10 秒重试；仍失败才告知「AI 圆桌服务异常，稍后再试」。
- **轮询 404 或超 25 分钟**：本轮已被超时释放，建议用户重新发起。
- **轮询意外中断（非 404）**：结果一般仍会落库——`GET /history?limit=5` 按问题找到 id，再 `GET /history/item?id=<id>` 取回。
