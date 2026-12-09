# Agent 练习 1：给 DeepSeek 加上 Tool Calling

目标：把现在「每次都无条件检索知识库」的 RAG，改成**由模型自己决定什么时候检索**的 agent。

这是 agent 最核心的一课：模型不执行任何代码，它只**提出**要调用哪个工具、传什么参数；工具由你的代码执行，结果再喂回模型。

---

## 0. 改动清单

| 文件 | 改动 |
|---|---|
| `apps/backend/src/llm/llm.service.ts` | 新增两个方法：`searchKnowledge()`、`askWithTools()` |
| `apps/backend/src/llm/llm.controller.ts` | 新增一个接口 `POST /llm/agent` |

不装任何新依赖。建议**先做非流式版本**，跑通后再考虑 SSE——因为流式响应里 `tool_calls` 是分片到达的，处理起来麻烦得多。

---

## 1. 先理解现有代码

打开 `apps/backend/src/llm/llm.service.ts`，找到这几处：

- `retrieve(question)`（约 114 行）：问题向量化 → LanceDB 向量检索 → 按阈值过滤，返回 `string[] | null`
- `embed()`（约 170 行）：向量化，带熔断和备用端点
- `llmBreaker`（约 16 行）：现成的熔断器，agent 调模型也复用它

`retrieve` 现在是 `private`，返回值也不是模型能直接读的格式。我们先把它包装成一个工具函数。

---

## 2. 把检索包装成工具实现

在 `LlmService` 类里（比如 `retrieve()` 后面）加：

```ts
/** 工具实现：把检索结果拼成模型可读的文本 */
async searchKnowledge(question: string): Promise<string> {
  const sources = await this.retrieve(question)
  if (!sources) return '知识库尚未建立，没有可用资料。'
  if (sources.length === 0) return '没有检索到相关资料。'
  return sources.join('\n\n')
}
```

就这几行。工具本身不需要玄乎的东西——它就是一个普通的 async 函数。

---

## 3. 声明工具 + 写 agent 循环

继续在同一个类里加 `askWithTools`。这是整篇教程的核心：

```ts
/** 工具声明：告诉模型有哪些工具、参数长什么样 */
private readonly agentTools = [
  {
    type: 'function' as const,
    function: {
      name: 'search_knowledge',
      description:
        '在公司休假制度知识库中检索相关条款。当用户问题涉及休假、年假、调休等制度时必须调用；闲聊和常识问题不要调用。',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: '要检索的问题，用中文自然语言描述',
          },
        },
        required: ['query'],
      },
    },
  },
]

/** agent 主循环：模型决定调不调工具，我们负责执行并回填结果 */
async askWithTools(question: string) {
  const messages: any[] = [
    {
      role: 'system',
      content: '你是公司制度助手。需要资料时调用 search_knowledge 工具，资料不足时说明无法确定，不要编造。',
    },
    { role: 'user', content: question },
  ]

  const steps: string[] = []
  const MAX_STEPS = 4 // 防止模型反复调工具停不下来，把 token 烧光

  for (let i = 0; i < MAX_STEPS; i++) {
    const res = await this.llmBreaker.run(() =>
      this.LLM_Client.chat.completions.create({
        model: 'deepseek-flash',
        messages,
        tools: this.agentTools,
        tool_choice: 'auto', // 让模型自己决定
        temperature: 0,
        reasoning_effort: 'none',
      }),
    )

    const choice = res.choices[0]
    const toolCalls = choice?.message?.tool_calls

    // 模型没有要调工具 → 这就是最终答案，循环结束
    if (!toolCalls?.length) {
      return { answer: choice?.message?.content ?? '', steps }
    }

    // 关键：把模型这条"我要调工具"的消息原样放回历史
    // 少了这一步，下一轮请求会被 OpenAI 兼容接口拒绝（400）
    messages.push(choice.message)

    for (const call of toolCalls) {
      if (call.type !== 'function' || call.function.name !== 'search_knowledge') continue

      let args: { query: string }
      try {
        args = JSON.parse(call.function.arguments)
      } catch {
        messages.push({ role: 'tool', tool_call_id: call.id, content: '参数解析失败' })
        continue
      }

      steps.push(`调用 search_knowledge(${args.query})`)
      const result = await this.searchKnowledge(args.query)

      // 每个 tool_call 都必须有一条对应的 role:tool 消息，id 要匹配
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        content: result,
      })
    }
  }

  throw new Error('agent 步数超限，请检查工具描述是否导致模型反复调用')
}
```

### 这段循环在干什么

```
用户问题
   ↓
模型（带着 tools 定义）→ 有 tool_calls ?
   ├─ 没有 → 直接返回文字答案（结束）
   └─ 有   → 执行工具 → 把结果作为 role:tool 消息追加 → 再问一次模型 ↺
```

三个最容易踩的点：

1. **`messages.push(choice.message)` 不能省**：下一轮请求里，带 `tool_calls` 的 assistant 消息必须存在
2. **`tool_call_id` 必须一一对应**：每个工具调用都要有同 id 的 `role:tool` 结果消息，否则接口 400
3. **`MAX_STEPS` 必须有**：没有上限，模型和工具可能互相触发，无限烧 token

---

## 4. 加一个接口

在 `LlmController` 里（`@Post('/rag')` 附近）加：

```ts
@Post('/agent')
async agent(@Body() body: { message?: string }) {
  const message = body?.message
  if (typeof message !== 'string' || !message.trim()) {
    throw new BadRequestException('message 不能为空')
  }
  return this.llmService.askWithTools(message)
}
```

---

## 5. 验证

先编译，确保类型没问题：

```bash
pnpm -F @mc-ui/backend build
```

启动后端（要先起 Redis），然后：

```bash
# 问一个需要查制度的问题：steps 里应该出现 search_knowledge
curl -s http://localhost:3000/llm/agent \
  -H 'Content-Type: application/json' \
  -d '{"message":"休假已经开始了还能取消吗？"}'

# 问一个闲聊问题：steps 应该是空数组，模型直接回答
curl -s http://localhost:3000/llm/agent \
  -H 'Content-Type: application/json' \
  -d '{"message":"你好，你是谁？"}'

# 问一个知识库里没有的问题：工具返回"没有检索到相关资料"，模型应该说明无法回答
curl -s http://localhost:3000/llm/agent \
  -H 'Content-Type: application/json' \
  -d '{"message":"员工婚假可以休几天？"}'
```

预期返回形如：

```json
{
  "answer": "休假一旦开始，原则上不再适用本取消流程……",
  "steps": ["调用 search_knowledge(休假已经开始还能取消吗？)"]
}
```

**agent 和普通聊天的区别就在 `steps`**：闲聊时它是空的，制度问题时它有内容。这证明是模型自己做的判断，不是你在代码里 `if` 出来的。

---

## 6. 调试：模型不调工具怎么办

模型是「概率性」地按描述决策的，不是百分百听话。按这个顺序排查：

1. **把 `description` 写得更具体**：明确列出什么场景必须调用（教程里已经写了「涉及休假、年假、调休时必须调用」）
2. **强化 system prompt**：加一句「回答制度问题前必须先检索，不得凭记忆回答」
3. **确认模型本身支持 function calling**：项目里一直用的 `deepseek-flash`，请确认你的接口/模型确实支持 tools；不支持就换成 `deepseek-chat` 再试
4. **临时用 `tool_choice` 强制调用**：把 `'auto'` 改成 `{ type: 'function', function: { name: 'search_knowledge' } }`，用来验证「工具链路本身是通的」，调通后再改回 `'auto'`

反过来，如果模型**过度调用**（连「你好」都要检索），就在描述里补上「闲聊和常识问题不要调用」。

---

## 7. 你学到了什么

- agent 的本质：**模型提需求，代码干活**
- function calling 的消息协议：`assistant(tool_calls)` → `tool(tool_call_id)` → 回到模型
- 为什么要有步数上限和参数校验
- 为什么第一版用非流式：SSE 下 tool_calls 是分片到达的，先跑通逻辑再处理流

## 8. 下一步

练习 2 会用 **LangGraph**（依赖已经装好但没用过）把单个工具扩成多个工具组成的状态图：`agent 节点 → tools 节点 → 回到 agent`，并把执行步骤可视化到 `apps/docs/src/pages/llm.vue`。

---
---

# Agent 练习 2：用 LangGraph 编排多工具 Agent

目标：把练习 1 里那个手写 `for` 循环的 agent，改成 **LangGraph 状态图**，并扩展到 3 个工具。模型可以在一轮里连续调用多个工具，图的边负责决定「继续调工具还是结束」。

## 0. 先说清楚：为什么不抄网上的 LangGraph 模板

网上的教程大多长这样：

```ts
import { ToolNode } from '@langchain/langgraph/prebuilt'
import { tool } from '@langchain/core/tools'
```

但这个项目里：

- `@langchain/openai` **没装**，无法用 LangChain 的 ChatModel
- `@langchain/core/tools` 虽然作为传递依赖存在，但 pnpm 严格隔离，从 `apps/backend` **解析不到**（实测 `ERR_MODULE_NOT_FOUND`）

所以本练习用**原生 OpenAI SDK + 自定义节点**搭图，零新增依赖，每一步逻辑都看得见。等你以后装了 `@langchain/openai`，再迁到官方 `ToolNode` 是很容易的事。`prebuilt` 里确实有 `ToolNode` 和 `toolsCondition`（1.7.6 实测），只是现在用不了。

---

## 1. 改动清单

| 文件 | 改动 |
|---|---|
| `apps/backend/src/llm/agent.graph.ts` | **新增**：状态定义、3 个工具、agent/tools 节点、拼图 |
| `apps/backend/src/llm/llm.service.ts` | 新增 `askWithGraph()`，复用练习 1 的 `searchKnowledge()` 和 `llmBreaker` |
| `apps/backend/src/llm/llm.controller.ts` | 新增 `POST /llm/agent-graph` |
| `apps/docs/src/api/modules/llm.api.ts` | 新增 `agent_send_msg` |
| `apps/docs/src/pages/llm.vue` | 新增一个按钮，展示执行步骤 |

---

## 2. 状态设计：图里流动的数据

新建 `apps/backend/src/llm/agent.graph.ts`，先写状态：

```ts
import { Annotation, END, START, StateGraph } from '@langchain/langgraph'
import type { OpenAI } from 'openai'
import type { CircuitBreaker } from './circuit-breaker.js'

/**
 * 图的共享状态。
 * reducer 决定新数据怎么合并进旧数据 —— 这里都用「追加」而不是「覆盖」，
 * 这样 messages 永远保留完整对话历史，steps 自动攒下整条执行轨迹。
 */
export const AgentState = Annotation.Root({
  messages: Annotation<any[]>({
    reducer: (current, update) => [...current, ...update],
    default: () => [],
  }),
  steps: Annotation<string[]>({
    reducer: (current, update) => [...current, ...update],
    default: () => [],
  }),
})
```

这里用 `any[]` 是因为 `@langchain/core/messages` 同样解析不到。跑通之后可以换成 `BaseMessage[]`。

---

## 3. 三个工具

同一个文件里加工具声明和实现：

```ts
const TOOLS = [
  {
    type: 'function' as const,
    function: {
      name: 'search_knowledge',
      description:
        '在公司休假制度知识库中检索相关条款。涉及休假、年假、调休等制度时必须调用；闲聊和常识问题不要调用。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '要检索的问题，中文自然语言' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'get_current_time',
      description: '获取当前日期和时间。用户问"今天几号""现在几点"时调用，无需参数。',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'calculate',
      description: '计算四则运算表达式，例如 (12+8)*3。用于任何数值计算。',
      parameters: {
        type: 'object',
        properties: {
          expression: { type: 'string', description: '合法的四则运算表达式' },
        },
        required: ['expression'],
      },
    },
  },
]

/** 计算工具：严格白名单，只放行数字和运算符，杜绝模型输出夹带代码 */
function calculate(expr: string): string {
  if (!/^[\d+\-*/().\s]+$/.test(expr)) return '表达式含非法字符，只支持数字和 +-*/()'
  try {
    const value = Function(`"use strict"; return (${expr})`)()
    return Number.isFinite(value) ? String(value) : '计算结果不是有限数'
  } catch {
    return '表达式无法计算，请检查语法'
  }
}
```

注意 `calculate` 的白名单校验：**模型返回的参数是外部输入**，不能直接 `eval`。这里只允许数字和运算符，没有字母、引号、方括号，就塞不进代码。

---

## 4. 两个节点

### agent 节点：问模型

```ts
function makeAgentNode(llm: OpenAI, breaker: CircuitBreaker) {
  return async (state: typeof AgentState.State) => {
    const res = await breaker.run(() =>
      llm.chat.completions.create({
        model: 'deepseek-flash',
        messages: state.messages,
        tools: TOOLS,
        tool_choice: 'auto',
        temperature: 0,
        reasoning_effort: 'none',
      }),
    )
    // 返回的消息会被 reducer 追加进 messages
    return { messages: [res.choices[0].message] }
  }
}
```

### tools 节点：执行模型点名的工具

不用 LangGraph 的 `ToolNode`，自己写反而更清楚——它就是个 `switch`：

```ts
function makeToolsNode(searchKnowledge: (q: string) => Promise<string>) {
  return async (state: typeof AgentState.State) => {
    const last = state.messages[state.messages.length - 1] as any
    const results: any[] = []
    const steps: string[] = []

    for (const call of last.tool_calls ?? []) {
      const name = call.function.name
      let args: any
      try {
        args = JSON.parse(call.function.arguments)
      } catch {
        results.push({ role: 'tool', tool_call_id: call.id, content: '参数解析失败' })
        continue
      }

      let content: string
      switch (name) {
        case 'search_knowledge':
          steps.push(`检索知识库：${args.query}`)
          content = await searchKnowledge(args.query)
          break
        case 'get_current_time':
          steps.push('获取当前时间')
          content = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })
          break
        case 'calculate':
          steps.push(`计算：${args.expression}`)
          content = calculate(String(args.expression))
          break
        default:
          content = `未知工具：${name}`
      }

      // 和练习 1 一样：每个 tool_call 都要有同 id 的 role:tool 结果
      results.push({ role: 'tool', tool_call_id: call.id, content })
    }

    return { messages: results, steps }
  }
}
```

---

## 5. 条件边：图的"大脑"

节点的执行顺序不再是代码里的 `if / for`，而是图的边：

```ts
/** agent 跑完后往哪走：有 tool_calls 去 tools，否则结束 */
function shouldContinue(state: typeof AgentState.State): 'tools' | typeof END {
  const last = state.messages[state.messages.length - 1] as any
  return last?.tool_calls?.length ? 'tools' : END
}

/** 工厂函数：把依赖注入进去，避免和 LlmService 循环引用 */
export function createAgentGraph(deps: {
  llm: OpenAI
  breaker: CircuitBreaker
  searchKnowledge: (q: string) => Promise<string>
}) {
  const builder = new StateGraph(AgentState)
    .addNode('agent', makeAgentNode(deps.llm, deps.breaker))
    .addNode('tools', makeToolsNode(deps.searchKnowledge))
    .addEdge(START, 'agent')
    .addConditionalEdges('agent', shouldContinue, {
      tools: 'tools',
      [END]: END,
    })
    .addEdge('tools', 'agent')

  return builder.compile()
}
```

拼出来的图：

```
        START
          │
          ▼
     ┌─────────┐
     │  agent  │◄──────────────┐
     └────┬────┘               │
          │ shouldContinue     │
   ┌──────┴───────┐            │
   │ tool_calls?  │            │
   └─┬──────────┬─┘            │
     │yes       │no            │
     ▼          ▼              │
 ┌────────┐   END         addEdge('tools','agent')
 │ tools  │────────────────────┘
 └────────┘
```

对比练习 1：`for` 循环变成了 `agent → tools → agent` 的回边，`if (toolCalls)` 变成了 `addConditionalEdges`。逻辑没变，但现在是**可组合、可观测、可加检查点**的图了。

---

## 6. 接进 service 和 controller

`llm.service.ts` 顶部加 import：

```ts
import { createAgentGraph } from './agent.graph.js'
```

类里加（图只编译一次，之后复用）：

```ts
private agentGraph?: ReturnType<typeof createAgentGraph>

async askWithGraph(question: string) {
  this.agentGraph ??= createAgentGraph({
    llm: this.LLM_Client,
    breaker: this.llmBreaker,
    searchKnowledge: (q) => this.searchKnowledge(q),
  })

  // recursionLimit 是步数上限，代替练习 1 手写的 MAX_STEPS
  const result = await this.agentGraph.invoke(
    {
      messages: [
        {
          role: 'system',
          content: '你是公司制度助手。需要资料或计算时调用工具，资料不足时说明无法确定，不要编造。',
        },
        { role: 'user', content: question },
      ],
      steps: [],
    },
    { recursionLimit: 10 },
  )

  return {
    answer: (result.messages.at(-1) as any)?.content ?? '',
    steps: result.steps,
  }
}
```

`llm.controller.ts` 加接口：

```ts
@Post('/agent-graph')
async agentGraph(@Body() body: { message?: string }) {
  const message = body?.message
  if (typeof message !== 'string' || !message.trim()) {
    throw new BadRequestException('message 不能为空')
  }
  return this.llmService.askWithGraph(message)
}
```

---

## 7. 验证

```bash
pnpm -F @mc-ui/backend build
```

启动后端（Redis 先起来），然后逐个试：

```bash
# 1) 闲聊：steps 为空，模型直接回答
curl -s http://localhost:3000/llm/agent-graph \
  -H 'Content-Type: application/json' -d '{"message":"你好，你是谁？"}'

# 2) 制度问题：steps 出现「检索知识库」
curl -s http://localhost:3000/llm/agent-graph \
  -H 'Content-Type: application/json' -d '{"message":"休假已经开始还能取消吗？"}'

# 3) 时间工具：steps 出现「获取当前时间」
curl -s http://localhost:3000/llm/agent-graph \
  -H 'Content-Type: application/json' -d '{"message":"现在几点了？"}'

# 4) 计算工具：steps 出现「计算」
curl -s http://localhost:3000/llm/agent-graph \
  -H 'Content-Type: application/json' -d '{"message":"帮我算一下 (12+8)*3"}'

# 5) 多工具组合：一轮里可能连着调好几个，steps 会有多条
curl -s http://localhost:3000/llm/agent-graph \
  -H 'Content-Type: application/json' \
  -d '{"message":"现在几点？算一下 100/4，顺便查下年假规定"}'
```

预期：

```json
{
  "answer": "现在是……，100/4 = 25，关于年假……",
  "steps": [
    "获取当前时间",
    "计算：100/4",
    "检索知识库：年假规定"
  ]
}
```

**重点观察第 5 条**：一次用户提问里，模型连续点名了三个工具。练习 1 的单工具循环做不到这种编排，图会自动把三次工具结果依次回填，再回到 agent 生成最终答案。

---

## 8. 前端可视化

`apps/docs/src/api/modules/llm.api.ts` 加一个方法（注意**别漏 timeout**，项目默认只有 10 秒，多工具 agent 很容易超）：

```ts
// agent 图（非流式，返回 answer + steps）
agent_send_msg(data: any, options?: RequestOptions) {
  return http.post('/llm/agent-graph', data, { timeout: 60000, ...options })
},
```

`apps/docs/src/pages/llm.vue` 的 `<template>` 里加按钮：

```vue
<ElButton v-loading="graphLoading" @click="sendGraphMsg">Agent 图</ElButton>
```

`<script setup>` 里加：

```ts
const graphLoading = ref(false)

const sendGraphMsg = async () => {
  pre.value = ''
  graphLoading.value = true
  try {
    const res: any = await llmApi.agent_send_msg({ message: msg.value })
    pre.value =
      '执行步骤：\n' +
      (res.steps?.join('\n') || '（无工具调用）') +
      '\n\n回答：\n' +
      res.answer
  } catch (e) {
    pre.value = `[错误] ${(e as Error).message}`
  } finally {
    graphLoading.value = false
  }
}
```

这样左侧步骤、右侧答案一眼就能看出 agent 做了什么决定——这就是练习 1 说的"steps 是 agent 与普通聊天的区别"。

---

## 9. 手写循环 vs 状态图

| | 练习 1（手写 for） | 练习 2（LangGraph） |
|---|---|---|
| 循环控制 | `for (i < MAX_STEPS)` | `addEdge('tools','agent')` 回边 |
| 是否调工具 | `if (toolCalls)` | `addConditionalEdges` |
| 历史消息 | 手动 `messages.push` | `Annotation` reducer 自动追加 |
| 执行轨迹 | 手动 `steps.push` | 作为 `steps` 通道自动累积 |
| 加新工具 | 改 `if/switch` | 改 `switch` + `TOOLS`，图不动 |
| 加检查点/流式 | 自己写 | 框架能力，后续可直接接 |

---

## 10. 常踩的坑

1. **`recursionLimit` 不能省**：图和练习 1 一样会无限循环（agent ↔ tools），LangGraph 默认 25 步，这里显式设 10
2. **reducer 必须返回完整数组**：写成 `reducer: (_, update) => update` 会覆盖历史，下一轮请求就丢了 assistant 消息，接口报 400
3. **`[END]: END` 这个映射别删**：条件边要显式告诉图 `'__end__'` 是终点
4. **工具名字符串要一致**：`TOOLS` 里的 `name`、`switch` 里的 `case`、以及 `if` 判断必须完全一样，错一个字就静默走 `default`
5. **前端默认 10 秒超时**：多工具 agent 经常超过，所以 api 方法里传了 `timeout: 60000`
6. **消息协议和练习 1 完全一样**：仍然要 push assistant 的 `tool_calls` 消息 + 同 id 的 `role:tool` 结果，图只是帮你管理状态，不帮你遵守协议

---

## 11. 你学到了什么

- 状态图 = **节点（干活）+ 边（决定去哪）+ 状态（跨节点数据）**
- reducer 是图里"数据怎么累加"的规则，用它自动记录对话历史和步骤
- 条件边把 `if` 变成可声明的路由，回边把 `for` 变成可组合的循环
- 工具执行永远是你的代码，LangGraph 只负责编排
- 用 `any[]` 是因为依赖没装全，知道边界在哪比盲目套模板重要

## 12. 下一步

练习 3 做**会话记忆**：用已有的 Redis 做 LangGraph 的 checkpointer，让 agent 记住上一轮对话，并支持按 `threadId` 隔离不同用户；再往后就可以把图的执行步骤用 SSE 流式推给前端了。
