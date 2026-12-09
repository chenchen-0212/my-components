import { Annotation, END, START, StateGraph } from '@langchain/langgraph'
import type OpenAI from 'openai'
import type { CircuitBreaker } from './circuit-breaker.js'

export const AgentState = Annotation.Root({
  messages: Annotation<any[]>({
    reducer: (current, update) => [...current, ...update],
    default: () => [],
  }),
  steps: Annotation<string[]>({
    reducer: (current, update) => [...current, ...update],
    default: () => [],
  })
})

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