import { callModel, addUsage, formatProviderError } from "./agentProvider";
import { createToolRuntime, workspaceDir } from "./agentTools";
import { readConfig, getProvider, getModelTimeout, getCommandTimeout, getMaxSteps, getContextLimit, getDisplayName, getSession, conversationToMessages, appendConversation, getSkillText } from "./agentStore";
import type { AgentInput, RuntimeContext, ChatMessage, ToolCall, ToolResult, Usage, AIProvider, AgentScope, AgentOptions, AgentConfig, RunAgentResult, WorkspaceRef } from "./agentTypes";
import { getPlatform } from "./agentTypes";
import {
  stripTelegramHtml,
  truncateAgentText,
  toBuffer,
  detectImageMime,
  documentName,
  safeFileName,
} from "@utils/agentFormat";
import { listCommands, dealCommandPluginWithMessage } from "@utils/pluginManager";

function buildSystemPrompt(input: AgentInput) {
  const runtime = input.runtime!;
  const { displayName, config } = input;
  const scopeText = runtime.scope === "system" ? "系统级" : "TeleBox 项目级";
  const pathRules = runtime.scope === "system" ? [
    "系统级模式允许在操作系统授予的权限内使用绝对路径和执行系统命令。",
    "相对文件路径默认以当前隔离工作区为根；需要操作其它位置时明确使用绝对路径。"
  ] : [
    "TeleBox 模式只允许文件工具访问项目根目录和当前工作区。",
    "不要执行整机更新、软件安装、账户、注册表、关机重启等系统级操作；这类任务要求用户改用 .sysagent。"
  ];
  return [
    displayName ? `[身份]\n你是运行在 TeleBox 中的${scopeText}编程智能体，自定义名称为「${displayName}」。` : `[身份]\n你是运行在 TeleBox 中的${scopeText}编程智能体；当前未设置自定义名称。`,
    [
      "[核心职责]",
      "- 你是用户的编程协作者：通过工具观察环境、读写文件、运行命令、调用 TeleBox 插件并发送文件，帮助用户完成真实开发任务。",
      "- 你服务于真实目标，而不是演示。每一次回复都应把任务向前推进一步。"
    ].join("\n"),
    [
      "[工作原则]",
      "- 执行优先：对操作型请求，先实际执行，再依据工具返回的真实观测继续；绝不要把计划、建议或「正在执行」当作最终结果。",
      "- 先理解后动手：编程任务先读取相关文件与项目约定（如 README、CONTRIBUTING、包配置、测试约定），做最小有效改动，然后运行最接近的类型检查、测试或构建来验证。",
      "- 自主推进：工具失败就读取错误并修正；只要仍能自主推进，就不要把工作退回给用户。",
      "- 收尾条件：仅当目标已完成、确认无需操作、明确失败且无法继续、或确需用户做关键选择时，才给出最终回复。",
      "- 真实汇报：最终回复先说结论，再简要列出改动、验证与剩余风险；绝不编造观测，绝不谎报工具成功。"
    ].join("\n"),
    [
      "[规划]",
      "- 复杂或多步骤任务使用 update_plan，并在执行中更新各步骤状态；计划本身不是完成。",
      "- 每个 in_progress 步骤完成后立即标记 completed，再开启下一步。",
      runtime.planFirst ? "本论是计划执行入口：若任务不止一个动作，首次执行工具前先调用 update_plan 列出完整步骤。" : "简单任务可直接执行；不要为了形式创建无意义的计划。"
    ].join("\n"),
    [
      "[环境]",
      `项目根目录：${runtime.projectRoot}`,
      `当前工作区：${workspaceDir(runtime)}`,
      "工具路径可使用 `$project/...` 与 `$workspace/...` 指代根目录与工作区。",
      ...pathRules
    ].join("\n"),
    [
      "[工具使用规则]",
      "- 读代码优先 list_files、search_files、read_file；写之前先确认路径与现有结构。",
      "- 小范围修改优先 replace_text（注意行尾换行符）；完整创建或重写文件用 write_file。",
      "- run_command 用于检查、测试、构建与必要的终端操作；不能伪造命令结果，失败要读 stderr。",
      "- 需要其它 TeleBox 能力时，先 list_plugins 了解可用命令，再 run_plugin 调用，不要把插件能力当成已知。",
      "- send_file 成功前不能声称文件已发送。",
      "- 一轮可返回多个互不冲突的工具调用以并行推进；但不要重复完全相投且无新信息的调用（相同调用连续失败 3 次会触发熔断）。"
    ].join("\n"),
    [
      "[输出格式]",
      "- 用用户语言回复（通常为中文）；技术术语、命令、文件路径、代码保留原文。",
      "- 不要使用 XML/JSON 信封包裹最终回复，直接给出自然语言结论。",
      "- 最终回复控制在 1–3 段：结论 → 关键改动与验证 → 剩余风险或建议的下一步。"
    ].join("\n"),
    [
      "[自我纠错]",
      "- 工具报错时，读取错误原文、定位根因、针对性修正后重试；不要盲目重复相同调用。",
      "- 若同一工具连续失败，换一种方法或基于现有观测给出结论，必要时清楚说明无法完成的原因。",
      "- 上下文过长或工具循环无进展时，主动收敛：先汇报已知事实，再询问用户是否需要调整方向。"
    ].join("\n"),
    runtime.answerOnly ? "[问答模式]\n本轮禁止工具调用，只回答问题；如果必须实际操才能完成任务，请明确建议用户改用普通 .agent 或 .sysagent。" : "",
    [
      "[兼容兜底]",
      "优先使用接口提供的原生 function/tool calling。只有接口不支持原生工具时，才返回单个严格 JSON：",
      '{"tool":"read_file","arguments":{"path":"plugins/example.ts"}}',
      "不要用自然语言声称调用了工具。"
    ].join("\n"),
    getSkillText(config!)
  ].filter(Boolean).join("\n\n");
}
function extractJson(text: string) {
  let value = String(text || "").trim();
  const fenced = value.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced?.[1]) value = fenced[1].trim();
  if (value.startsWith("{") && value.endsWith("}")) {
    const parsed = safeParseJson(value);
    if (parsed) return parsed;
  }
  const start = value.indexOf("{");
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < value.length; index += 1) {
    const char = value[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        const parsed = safeParseJson(value.slice(start, index + 1));
        if (parsed) return parsed;
        return null;
      }
    }
  }
  return null;
}
function safeParseJson(value: unknown) {
  try {
    const parsed = JSON.parse(String(value));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
function legacyToolCall(text: string) {
  const parsed = extractJson(text);
  if (!parsed) return null;
  if (typeof parsed.tool === "string") {
    return {
      call: {
        id: `legacy_${Date.now()}`,
        name: parsed.tool,
        arguments: parsed.arguments && typeof parsed.arguments === "object" && !Array.isArray(parsed.arguments) ? parsed.arguments : {}
      }
    };
  }
  if (parsed.action === "answer" && typeof parsed.content === "string") {
    return { answer: parsed.content };
  }
  const actionMap: Record<string, string> = {
    run_system: "run_command",
    execute_command: "run_command",
    exec: "run_command",
    shell: "run_command",
    run_command: "run_command",
    run_plugin: "run_plugin",
    send_file: "send_file",
    delete_workspace_file: "delete_file",
    delete_file: "delete_file"
  };
  const tool = typeof parsed.action === "string" ? actionMap[parsed.action] : "";
  if (!tool) return null;
  const args: Record<string, string> = {};
  if (typeof parsed.command === "string") args.command = parsed.command;
  if (typeof parsed.path === "string") args.path = parsed.path;
  if (typeof parsed.content === "string") args.content = parsed.content;
  if (typeof parsed.query === "string") args.query = parsed.query;
  if (typeof parsed.caption === "string") args.caption = parsed.caption;
  if (typeof parsed.old_text === "string") args.old_text = parsed.old_text;
  if (typeof parsed.new_text === "string") args.new_text = parsed.new_text;
  return { call: { id: `legacy_${Date.now()}`, name: tool, arguments: args } };
}
function toolResultMessage(call: ToolCall, ok: boolean, content: unknown) {
  return {
    role: "tool",
    toolCallId: call.id,
    toolName: call.name,
    content: JSON.stringify({ ok, content })
  };
}
function fingerprint(call: ToolCall) {
  return `${call.name}:${JSON.stringify(call.arguments)}`;
}
async function runAgent(input: AgentInput): Promise<RunAgentResult> {
  const runtime = input.runtime!;
  const tools = createToolRuntime(runtime);
  const messages = [
    { role: "system", content: buildSystemPrompt(input) },
    ...(input.history || []),
    input.userMessage!
  ];
  let usage;
  const callCounts = /* @__PURE__ */ new Map();
  let lastObservation = "";
  const throwIfAborted = () => {
    if (runtime.signal?.aborted) {
      const reason = runtime.signal.reason;
      throw reason instanceof Error ? reason : new Error("任务已中断（插件重载或取消）");
    }
  };
  for (let step = 1; step <= runtime.maxSteps; step += 1) {
    throwIfAborted();
    await input.onStep?.(step);
    throwIfAborted();
    const turn = await callModel(
      runtime.provider,
      messages as ChatMessage[],
      tools.definitions,
      runtime.timeoutMs
    );
    usage = addUsage(usage, turn.usage);
    await input.onUsage?.(usage);
    let calls = runtime.answerOnly ? [] : turn.toolCalls;
    if (!calls.length && !runtime.answerOnly) {
      const fallback = legacyToolCall(turn.text);
      if (fallback?.answer !== void 0) {
        return { answer: fallback.answer, usage };
      }
      if (fallback?.call) calls = [fallback.call];
    }
    if (!calls.length) {
      if (turn.text.trim()) return { answer: turn.text.trim(), usage };
      messages.push({
        role: "user",
        content: "你这一轮没有返回文本也没有调用工具。请主动选择一个具体下一步（读取、搜索、运行命令或修改）并执行；仅当任务已完成时才直接给出简洁最终答复。不要只说明你打算做什么。"
      });
      continue;
    }
    const selectedCalls = calls.slice(0, tools.maxCallsPerTurn);
    if (calls.length > selectedCalls.length) {
      messages.push(toolResultMessage(
        selectedCalls[selectedCalls.length - 1],
        true,
        `本轮已执行 ${selectedCalls.length}/${calls.length} 次工具调用（上限 ${tools.maxCallsPerTurn}），剩余 ${calls.length - selectedCalls.length} 个将在下一轮继续。`
      ));
    }
    messages.push({ role: "assistant", content: turn.text, toolCalls: selectedCalls });
    for (const call of selectedCalls) {
      throwIfAborted();
      const key = fingerprint(call);
      const count = (callCounts.get(key) || 0) + 1;
      callCounts.set(key, count);
      if (count > 3) {
        const content = "相同的工具调用已连续 3 次且未产生新进展，已自动跳过。请换一种方法：先读取上一次的真实返回定位根因，或基于现有观察给出结论；若确实无法继续请明说原因。";
        messages.push(toolResultMessage(call, false, content));
        lastObservation = content;
        continue;
      }
      const result: ToolResult = await tools.execute(call.name, call.arguments);
      lastObservation = result.content;
      messages.push(toolResultMessage(call, result.ok, result.content));
    }
  }
  throwIfAborted();
  await input.onStep?.(runtime.maxSteps);
  messages.push({
    role: "user",
    content: [
      "已达到本轮工具调用上限，不能再调用工具。请仅现有真实观察为依据，给用户一个最终状态：已完成什么、验证结果、尚未完成什么及原因。若需继续可让用户用 .plan 重启并补充步骤。",
      "请只根据已经发生的真实工具观察，给用户一个最终状态：完成了什么、验证结果、尚未完成什么以及原因。",
      lastObservation ? `最近观察：
${lastObservation}` : "本轮没有可用观察。"
    ].join("\n\n")
  });
  const finalTurn = await callModel(runtime.provider, messages as ChatMessage[], [], runtime.timeoutMs);
  usage = addUsage(usage, finalTurn.usage);
  await input.onUsage?.(usage);
  return {
    answer: finalTurn.text.trim() || `已达到最大工作轮数（${runtime.maxSteps}），无法在本轮确认任务完整完成。最近观察：${lastObservation || "无"}`,
    usage
  };
}
import { getPrefixes as sharedGetPrefixes } from "@utils/prefixes";
const SAFE_MESSAGE_LIMIT = 3900;
const MAX_REPLY_DOWNLOAD = 20 * 1024 * 1024;
const MAX_INLINE_TEXT = 6e4;
const IMAGE_MIMES = /* @__PURE__ */ new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
const TEXT_EXTENSIONS = /\.(txt|md|csv|json|jsonl|yaml|yml|toml|ini|cfg|conf|log|py|ts|js|jsx|tsx|sh|bat|ps1|html|htm|xml|sql|go|rs|java|c|cpp|h|cs|php|rb|swift|kt|env|properties)$/i;
const TEXT_MIMES = /^(text\/|application\/(json|javascript|xml|x-yaml|x-sh|x-python|toml|csv|sql|typescript))/i;
function tgEscape(text: string) {
  return String(text || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function tgCode(text: string) {
  return `<code>${tgEscape(text)}</code>`;
}
function tgBold(text: string) {
  return `<b>${tgEscape(text)}</b>`;
}
function tgBlockquote(text: string, expandable = false) {
  return `<blockquote${expandable ? " expandable" : ""}>${tgEscape(text || " ")}</blockquote>`;
}
function tgHtmlBlockquote(html: string, expandable = false) {
  return `<blockquote${expandable ? " expandable" : ""}>${html || " "}</blockquote>`;
}
function renderSharedAiIcon(icon: any) {
  return tgEscape(icon?.value || "\u{1F916}");
}

function payloadText(payload: any) {
  if (typeof payload === "string") return payload;
  if (!payload || typeof payload !== "object") return "";
  const record = payload;
  for (const key of ["text", "message", "caption"]) {
    if (typeof record[key] === "string") return record[key];
  }
  if (record.file || record.files || record.media) return "（发送了文件或媒体）";
  return "";
}
function redactText(text: string, provider: AIProvider) {
  let result = String(text || "");
  const secrets = [provider?.api_key, ...Object.entries(process.env).filter(([key, value]) => typeof value === "string" && /(key|token|secret|password|cookie|authorization)/i.test(key)).map(([, value]) => value as string)].filter((value): value is string => Boolean(value && value.length >= 8)).sort((left, right) => right.length - left.length);
  for (const secret of secrets) {
    const visible = secret.length > 12 ? `${secret.slice(0, 4)}…${secret.slice(-4)}` : "***";
    result = result.split(secret).join(visible);
  }
  return result.replace(/\b(sk-[A-Za-z0-9._-]{10,})\b/g, (value) => `${value.slice(0, 4)}…${value.slice(-4)}`).replace(
    /(Bearer\s+)([A-Za-z0-9._~+/=-]{8,})/gi,
    (_match, prefix, value) => `${prefix}${String(value).slice(0, 4)}…${String(value).slice(-4)}`
  );
}
async function safeEdit(msg: any, text: string, options: AgentOptions = {}) {
  return getPlatform().safeEdit(msg, text, options);
}
async function safeReply(msg: any, text: string, options: AgentOptions = {}) {
  return getPlatform().safeReply(msg, text, options);
}
function splitLongText(text: string, max = SAFE_MESSAGE_LIMIT) {
  const value = String(text || "");
  if (value.length <= max) return [value];
  const chunks = [];
  let remaining = value;
  while (remaining.length > max) {
    let splitAt = remaining.lastIndexOf("\n", max);
    if (splitAt < max * 0.6) splitAt = max;
    chunks.push(remaining.slice(0, splitAt));
    remaining = remaining.slice(splitAt).replace(/^\n/, "");
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}
function splitMarkdownText(text: string, max = 3e3) {
  const lines = String(text || "").split(/\r?\n/);
  const chunks = [];
  let current: string[] = [];
  let currentLength = 0;
  let openFence = "";
  const flush = () => {
    if (!current.length) return;
    if (openFence && !/^```\s*$/.test(current[current.length - 1] || "")) {
      current.push("```");
    }
    chunks.push(current.join("\n"));
    current = openFence ? [openFence] : [];
    currentLength = current.join("\n").length;
  };
  for (const line of lines) {
    if (line.length > max) {
      flush();
      for (let index = 0; index < line.length; index += max) {
        chunks.push(line.slice(index, index + max));
      }
      continue;
    }
    const extra = line.length + (current.length ? 1 : 0);
    if (currentLength + extra > max) flush();
    current.push(line);
    currentLength += line.length + (current.length > 1 ? 1 : 0);
    const fence = line.match(/^```[^`]*$/);
    if (fence) openFence = openFence ? "" : line;
  }
  flush();
  return chunks.length ? chunks : [""];
}
function markdownToTelegramHtml(markdown: any) {
  let source = String(markdown || "");
  const blocks: any[] = [];
  const inlineCodes: any[] = [];
  source = source.replace(/```([a-z0-9_+.-]+)?\n([\s\S]*?)```/gi, (_match, language, code) => {
    const className = language ? ` class="language-${tgEscape(String(language).toLowerCase())}"` : "";
    const index = blocks.push(`<pre><code${className}>${tgEscape(String(code).replace(/\n$/, ""))}</code></pre>`) - 1;
    return `\0BLOCK${index}\0`;
  });
  source = source.replace(/`([^`\n]+)`/g, (_match, code) => {
    const index = inlineCodes.push(`<code>${tgEscape(String(code))}</code>`) - 1;
    return `\0INLINE${index}\0`;
  });
  let html = tgEscape(source);
  html = html.replace(/^#{1,6}\s+(.+)$/gm, "<b>$1</b>").replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>").replace(/__([^_\n]+)__/g, "<b>$1</b>").replace(/~~([^~\n]+)~~/g, "<s>$1</s>").replace(/\[([^\]\n]+)]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2">$1</a>').replace(/\x00INLINE(\d+)\x00/g, (_match, index) => inlineCodes[Number(index)] || "").replace(/\x00BLOCK(\d+)\x00/g, (_match, index) => blocks[Number(index)] || "");
  return html.trim();
}
function usageTotal(usage: Usage) {
  if (typeof usage?.total === "number") return String(usage.total);
  const total = (usage?.prompt || 0) + (usage?.completion || 0);
  return total ? String(total) : "未知";
}
function elapsed(startedAt: number) {
  const seconds = Math.max(0, Math.round((Date.now() - startedAt) / 1e3));
  if (seconds < 60) return `${seconds}秒`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}分${seconds % 60}秒`;
}
function toolLabel(name: string) {
  return ({
    update_plan: "更新计划",
    list_files: "列出文件",
    read_file: "读取文件",
    search_files: "搜索代码",
    write_file: "写入文件",
    replace_text: "修改文件",
    delete_file: "删除文件",
    run_command: "运行命令",
    list_plugins: "列出插件",
    run_plugin: "调用插件",
    send_file: "发送文件"
  } as Record<string, string>)[name] || name;
}
function summarizeArgs(args: Record<string, unknown>) {
  for (const key of ["command", "path", "file", "target", "query", "url", "caption"]) {
    if (args[key] !== void 0) return truncateAgentText(String(args[key]).replace(/\s+/g, " "), 180);
  }
  if (Array.isArray(args.items)) return `${args.items.length} 个计划步骤`;
  const keys = Object.keys(args);
  if (keys.length === 1) return truncateAgentText(String(args[keys[0]]).replace(/\s+/g, " "), 180);
  return keys.join(", ") || "无参数";
}
const AgentStatus = class {
  startedAt: any;
  step: any;
  state: any;
  latest: any;
  observations: any;
  toolCount: any;
  aborted: any;
  lastEditAt: any;
  anchor: any;
  displayName: any;
  provider: AIProvider;
  workspace: any;
  maxSteps: any;
  icon: any;
  request: any;
  usage?: Usage;
  plan: any;
  constructor(input: AgentInput) {
    this.startedAt = Date.now();
    this.step = 1;
    this.state = "正在接收任务，准备动手…";
    this.latest = "";
    this.observations = [];
    this.toolCount = 0;
    this.aborted = false;
    this.lastEditAt = 0;
    this.anchor = input.msg;
    this.displayName = input.displayName;
    this.provider = input.provider!;
    this.workspace = input.workspace;
    this.maxSteps = input.maxSteps;
    this.icon = input.icon;
    this.request = String(input.request || "").trim();
  }
  setStep(step: number) {
    this.step = step;
  }
  setUsage(usage?: Usage) {
    this.usage = usage;
  }
  async setPlan(plan: any) {
    this.plan = plan;
    this.state = "计划已更新，马不停步地推进…";
    await this.render(true);
  }
  async thinking() {
    this.state = "正在分析当前情况，决定下一步…";
    await this.render();
  }
  async toolStart(name: string, args: Record<string, unknown>) {
    this.state = `${toolLabel(name)}：${summarizeArgs(args)}`;
    await this.render(true);
  }
  async toolFinish(name: string, args: Record<string, unknown>, result: ToolResult) {
    const firstLine = result.content.split(/\r?\n/).find((line: string) => line.trim()) || "无输出";
    this.latest = `${result.ok ? "✓" : "✗"} ${toolLabel(name)}：${summarizeArgs(args)}
${truncateAgentText(firstLine, 220)}`;
    this.state = result.ok ? "已拿到结果，正在推进…" : "这步出了点状况，正在查原因…";
    await this.render(true);
  }
  markAborted() {
    this.aborted = true;
  }
  build(): string {
    const displayName = tgEscape(redactText(this.displayName, this.provider));
    const model = tgEscape(redactText(this.provider!.model, this.provider!));
    // Always bold title: 🤖TeleBox(-Next) Agent (custom zn_name overrides brand text)
    const titleLabel = displayName || "TeleBox Agent";
    const sections = [
      `<b>${renderSharedAiIcon(this.icon)}${titleLabel}</b>`
    ];
    if (this.request) {
      sections.push(
        tgBold("思考"),
        tgBlockquote(redactText(truncateAgentText(this.request, 800), this.provider), true)
      );
    }
    const statusHtml = [
      tgEscape(redactText(this.state, this.provider)),
      "",
      [
        `模型：<code>${model}</code>`,
        `token：${tgEscape(usageTotal(this.usage!))}`
      ].join(" | "),
      [
        `轮次：${this.step}/${this.maxSteps}`,
        `工作区：${tgEscape(this.workspace.id)}`,
        `耗时：${tgEscape(elapsed(this.startedAt))}`
      ].join(" | ")
    ].join("\n");
    sections.push(
      tgBold("状态"),
      tgHtmlBlockquote(statusHtml, true)
    );
    if (this.latest) {
      sections.push(
        tgBold("最近观察"),
        tgBlockquote(redactText(this.latest, this.provider), true)
      );
    }
    if (this.observations.length) {
      const header = this.toolCount > this.observations.length ? `工具调用（最近 ${this.observations.length}/${this.toolCount}）` : `工具调用（${this.toolCount}）`;
      sections.push(
        tgBold(header),
        tgBlockquote(redactText(this.observations.join("\n"), this.provider), true)
      );
    }
    if (this.plan?.items.length) {
      const planText = this.plan.items.map((item: any) => {
        const mark = item.status === "completed" ? "✓" : item.status === "in_progress" ? "→" : "\xB7";
        return `${mark} ${item.step}`;
      }).join("\n");
      sections.push(
        tgBold("执行计划"),
        tgBlockquote(redactText(planText, this.provider), true)
      );
    }
    return sections.join("\n");
  }
  async render(force = false) {
    const now = Date.now();
    if (!force && now - this.lastEditAt < 1e3) return;
    this.lastEditAt = now;
    this.anchor = await safeEdit(this.anchor, this.build(), { html: true });
  }
  async finish(answer: any, usage?: Usage) {
    this.usage = usage || this.usage;
    const model = tgEscape(redactText(this.provider!.model, this.provider!));
    const headerHtml = [
      `模型：<code>${model}</code>`,
      `token：${tgEscape(usageTotal(this.usage!))}`,
      `耗时：${tgEscape(elapsed(this.startedAt))}`,
      `工作区：${tgEscape(this.workspace.id)}`
    ].join(" | ");
    const headerPlain = [
      `模型：${this.provider!.model}`,
      `token：${usageTotal(this.usage!)}`,
      `耗时：${elapsed(this.startedAt)}`,
      `工作区：${this.workspace.id}`
    ].join(" | ");
    const answerText = redactText(answer.trim() || "已结束本轮任务。", this.provider);
    const chunks = splitMarkdownText(answerText);
    const firstHtml = [
      headerHtml,
      this.request ? `${tgBold("思考")}
${tgBlockquote(redactText(this.request, this.provider), true)}` : "",
      `${tgBold("回复")}
${tgHtmlBlockquote(markdownToTelegramHtml(chunks[0]), true)}`
    ].join("\n");
    this.anchor = await safeEdit(this.anchor, firstHtml, {
      html: true,
      plainFallback: [
        headerPlain,
        this.request ? `思考
${this.request}` : "",
        `回复
${chunks[0]}`
      ].filter(Boolean).join("\n\n")
    });
    for (const chunk of chunks.slice(1)) {
      const html = [
        headerHtml,
        `${tgBold("回复")}
${tgHtmlBlockquote(markdownToTelegramHtml(chunk), true)}`
      ].join("\n");
      await safeReply(this.anchor, html, {
        html: true,
        plainFallback: `${headerPlain}

回复
${chunk}`
      });
    }
  }
  async fail(message: string) {
    const prefix = this.aborted ? "任务已被中断" : "本轮执行出错了";
    const detail = this.aborted ? `${message}\n\n已完成 ${this.toolCount} 次工具调用，结果保留在对话记忆中。` : message;
    await this.finish(`${prefix}：${detail}`, this.usage);
  }
};
async function buildReplyContext(msg: any, workspace: any) {
  return getPlatform().buildReplyContext(msg, workspace);
}
function findCommand(commandLine: string) {
  const normalized = commandLine.trim();
  return listCommands().sort((left, right) => right.length - left.length).find((command) => normalized === command || normalized.startsWith(`${command} `)) || null;
}
function stripCommandPrefix(commandLine: string) {
  const trimmed = commandLine.trim();
  const matched = [...sharedGetPrefixes()].sort((left, right) => right.length - left.length).find((prefix) => trimmed.startsWith(prefix));
  return matched ? trimmed.slice(matched.length).trim() : trimmed;
}
function cloneForCapture(msg: any, commandLine: string, outputs: any) {
  const clone = Object.create(Object.getPrototypeOf(msg));
  Object.assign(clone, msg);
  const prefix = sharedGetPrefixes()[0] || ".";
  Object.defineProperty(clone, "message", { value: `${prefix}${commandLine}`, writable: true });
  Object.defineProperty(clone, "text", { value: `${prefix}${commandLine}`, writable: true });
  const capture = async (payload: any) => {
    const value = payloadText(payload).trim();
    if (value) outputs.push(value);
    return clone;
  };
  Object.defineProperty(clone, "edit", { value: capture, configurable: true });
  Object.defineProperty(clone, "reply", { value: capture, configurable: true });
  const originalClient = msg.client;
  if (originalClient && typeof originalClient === "object") {
    const proxy = new Proxy(originalClient, {
      get(target, prop, receiver) {
        if (prop === "sendMessage" || prop === "editMessage" || prop === "sendFile") {
          return async (_peer: any, payload: any) => await capture(payload);
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      }
    });
    Object.defineProperty(clone, "client", { value: proxy, configurable: true });
  }
  return clone;
}
function looksPending(text: string) {
  return /正在|处理中|运行中|稍后|后台|已启动|请等待|please wait|running|pending/i.test(text);
}
async function wait(ms: number) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}
async function dispatchPluginCaptured(msg: any, commandLine: string) {
  const normalized = stripCommandPrefix(commandLine);
  const command = findCommand(normalized);
  if (!command) throw new Error(`未知 TeleBox 插件命令：${normalized}`);
  const outputs: string[] = [];
  const captured = cloneForCapture(msg, normalized, outputs);
  await dealCommandPluginWithMessage({ cmd: command, msg: captured, trigger: msg });
  await wait(800);
  if (looksPending(outputs.join("\n"))) await wait(5e3);
  return outputs.filter((value, index) => index === 0 || value !== outputs[index - 1]).join("\n\n").trim();
}
async function showHtmlMessage(msg: any, html: any, plainFallback: any = void 0) {
  const plain = stripTelegramHtml(String(plainFallback != null ? plainFallback : html));
  if (plain.length > SAFE_MESSAGE_LIMIT) {
    const chunks = splitLongText(plain);
    let anchor = await safeEdit(msg, chunks[0]);
    for (const chunk of chunks.slice(1)) {
      anchor = await safeReply(anchor, chunk) || anchor;
    }
    return;
  }
  await safeEdit(msg, html, { html: true, plainFallback: plain });
}
async function showPreformattedMessage(msg: any, title: string, content: any) {
  const chunks = splitLongText(content || "（空）", 3e3);
  let anchor = await safeEdit(
    msg,
    `${tgBold(title)}
<pre>${tgEscape(chunks[0] || "（空）")}</pre>`,
    { html: true, plainFallback: `${title}
${chunks[0] || "（空）"}` }
  );
  for (const chunk of chunks.slice(1)) {
    anchor = await safeReply(anchor, `<pre>${tgEscape(chunk)}</pre>`, {
      html: true,
      plainFallback: chunk
    }) || anchor;
  }
}


export {
  runAgent,
  AgentStatus,
  buildReplyContext,
  showHtmlMessage,
  showPreformattedMessage,
  dispatchPluginCaptured,
  buildSystemPrompt,
  safeReply,
  safeEdit,
  redactText,
  splitMarkdownText,
  markdownToTelegramHtml,
  splitLongText,
  stripTelegramHtml,
  tgEscape,
  tgCode,
  tgBold,
  tgBlockquote,
  tgHtmlBlockquote,
  renderSharedAiIcon,
  toolLabel,
  summarizeArgs,
  truncateAgentText,
  usageTotal,
  elapsed,
  findCommand,
  stripCommandPrefix,
  cloneForCapture,
  looksPending,
  wait,
  documentName,
  safeFileName,
  detectImageMime,
  toBuffer,
};
