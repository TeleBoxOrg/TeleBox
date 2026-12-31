import type { RuntimeContext, CommandResult, ToolResult, AgentScope } from "./agentTypes";
import { getPlatform } from "./agentTypes";
import { getPrefixes as sharedGetPrefixes } from "@utils/prefixes";
import * as path from "path";
import * as fs from "fs";
import { exec, execFile } from "child_process";
import { listCommands, getPluginEntry } from "@utils/pluginManager";
import { getGlobalClient } from "@utils/runtimeManager";
const MAX_TOOL_OUTPUT = 2e4;
const MAX_TEXT_READ = 2 * 1024 * 1024;
const MAX_WRITE_SIZE = 4 * 1024 * 1024;
const MAX_SEND_SIZE = 50 * 1024 * 1024;
const MAX_LIST_ENTRIES = 300;
const MAX_TOOL_CALLS_PER_TURN = 8;
const BLOCKED_PLUGIN_COMMANDS = /* @__PURE__ */ new Set(["agent", "plan", "sysagent", "sysplan", "ai", "exec"]);
const OBJECT_SCHEMA = "object";
function schema(properties: Record<string, unknown>, required: string[] = []) {
  return {
    type: OBJECT_SCHEMA,
    properties,
    required,
    additionalProperties: false
  };
}
const TOOL_DEFINITIONS = [
  {
    name: "update_plan",
    description: "创建或更新执行计划。适用于多步骤或复杂任务：先列出所有步骤，执行时逐步把当前步骤标记 in_progress、完成后标记 completed。每次只能有一个 in_progress。计划是进度记录，不是最终结果。",
    parameters: schema(
      {
        explanation: { type: "string", description: "为什么这样调整计划，可省略" },
        items: {
          type: "array",
          minItems: 1,
          maxItems: 12,
          items: schema(
            {
              step: { type: "string" },
              status: {
                type: "string",
                enum: ["pending", "in_progress", "completed"]
              }
            },
            ["step", "status"]
          )
        }
      },
      ["items"]
    )
  },
  {
    name: "list_files",
    description: "列出目录下的文件与子目录，快速了解项目结构。需要找文件位置或整体布局时优先用它；需要文本匹配用 search_files。",
    parameters: schema({
      path: { type: "string", description: "目录路径，默认当前根目录" },
      recursive: { type: "boolean", description: "是否递归，默认 false" },
      max_entries: { type: "integer", minimum: 1, maximum: MAX_LIST_ENTRIES }
    })
  },
  {
    name: "read_file",
    description: "读取文本文件的内容，可用 start_line/end_line 截取指定行范围。修改任何文件前必须先读取它；大文件只读需要的部分。",
    parameters: schema(
      {
        path: { type: "string" },
        start_line: { type: "integer", minimum: 1 },
        end_line: { type: "integer", minimum: 1 }
      },
      ["path"]
    )
  },
  {
    name: "search_files",
    description: "用 ripgrep 在文件中搜索文本或正则表达式，返回文件名:行号:匹配行。找代码、定义、错误信息时主用它；用 glob 限定文件类型、用 fixed_string 做纯文本匹配。",
    parameters: schema(
      {
        query: { type: "string" },
        path: { type: "string", description: "搜索目录，默认当前根目录" },
        glob: { type: "string", description: "可选 glob，例如 *.ts 或 src/**" },
        fixed_string: { type: "boolean", description: "按纯文本搜索，默认 false" },
        max_results: { type: "integer", minimum: 1, maximum: 300 }
      },
      ["query"]
    )
  },
  {
    name: "write_file",
    description: "创建新文件或完整重写文件。默认 overwrite 会覆盖原文件；修改已有文件前必须先 read_file，小范围改动用 replace_text 更安全。",
    parameters: schema(
      {
        path: { type: "string" },
        content: { type: "string" },
        mode: { type: "string", enum: ["overwrite", "append"] }
      },
      ["path", "content"]
    )
  },
  {
    name: "replace_text",
    description: "在文件中精确替换一段文本，适合小范围编辑。old_text 必须与文件中的内容完全一致（注意行尾换行符）；默认只替换第一处，设 replace_all 可全部替换。",
    parameters: schema(
      {
        path: { type: "string" },
        old_text: { type: "string" },
        new_text: { type: "string" },
        replace_all: { type: "boolean" }
      },
      ["path", "old_text", "new_text"]
    )
  },
  {
    name: "delete_file",
    description: "删除单个文件。以删除文件、不能删目录；路径受工作区限制。删除前确认内容不再需要。",
    parameters: schema({ path: { type: "string" } }, ["path"])
  },
  {
    name: "run_command",
    description: "运行终端命令，返回 exit_code、stdout、stderr。用于构建、测试、检查、代码格式化等必要的终端操作。命令失败时读 stderr 定位原因；不能伪造结果。",
    parameters: schema(
      {
        command: { type: "string" },
        cwd: { type: "string", description: "工作目录；TeleBox 模式下必须位于项目内" },
        timeout_ms: { type: "integer", minimum: 1e3, maximum: 864e5 }
      },
      ["command"]
    )
  },
  {
    name: "list_plugins",
    description: "列出当前可用的 TeleBox 插件命令（不含被屏蔽的命令）。想用某个能力但不确定命令名时先调用它，再用 run_plugin 执行。",
    parameters: schema({})
  },
  {
    name: "run_plugin",
    description: "调用一个 TeleBox 插件命令。。command 不带前缀，例如 `ping` 或 `ssr status`；可用 run_plugin 调用的能力覆盖原生工具之外的业务。禁止递归调用 agent/sysagent/ai/exec。",
    parameters: schema({ command: { type: "string" } }, ["command"])
  },
  {
    name: "send_file",
    description: "把工作区中已存在的文件发送到当前 Telegram 对话。只能发送已生成的文件；成功返回后才能告知用户文件已发送。",
    parameters: schema(
      {
        path: { type: "string" },
        caption: { type: "string" }
      },
      ["path"]
    )
  }
];
function truncate(text: string, max = MAX_TOOL_OUTPUT) {
  const value = String(text || "");
  return value.length <= max ? value : `${value.slice(0, max)}
…（工具输出已截断）`;
}
function asString(value: unknown, fallback = "") {
  return typeof value === "string" ? value : value === void 0 ? fallback : String(value);
}
function asInt(value: unknown, fallback: number, min: number, max: number) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Math.min(max, Math.max(min, Number.isFinite(parsed) ? parsed : fallback));
}
function within(root: string, target: string) {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative === "" || !relative.startsWith("..") && !path.isAbsolute(relative);
}
function workspaceDir(context: RuntimeContext): string {
  return context.workspace?.dir ?? context.projectRoot ?? ".";
}
function defaultRoot(context: RuntimeContext) {
  return context.scope === "telebox" ? context.projectRoot ?? "." : workspaceDir(context);
}
function resolveAgentPath(context: RuntimeContext, rawPath: unknown, fallback = ".") {
  let requested = asString(rawPath, fallback).trim().replace(/^['"]|['"]$/g, "") || fallback;
  let base = defaultRoot(context);
  if (/^(?:\$workspace|workspace:)(?:[\\/]|$)/i.test(requested)) {
    requested = requested.replace(/^(?:\$workspace|workspace:)[\\/]?/i, "");
    base = workspaceDir(context);
  } else if (/^(?:\$project|project:)(?:[\\/]|$)/i.test(requested)) {
    requested = requested.replace(/^(?:\$project|project:)[\\/]?/i, "");
    base = context.projectRoot ?? ".";
  }
  const resolved = path.resolve(base, requested || ".");
  if (context.scope === "telebox" && !within(context.projectRoot ?? ".", resolved) && !within(workspaceDir(context), resolved)) {
    throw new Error("TeleBox 智能体不能访问项目目录以外的路径；请使用 .sysagent 执行系统级任务");
  }
  return resolved;
}
function relativeDisplay(context: RuntimeContext, target: string) {
  if (within(context.projectRoot ?? ".", target)) {
    return path.relative(context.projectRoot ?? ".", target) || ".";
  }
  if (within(workspaceDir(context), target)) {
    return `$workspace/${path.relative(workspaceDir(context), target) || "."}`;
  }
  return target;
}
async function collectFiles(context: RuntimeContext, root: string, recursive: boolean, limit: number) {
  const output: string[] = [];
  const visit = async (directory: string) => {
    if (output.length >= limit) return;
    const entries = await fs.promises.readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (output.length >= limit) break;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        output.push(`${relativeDisplay(context, absolute)}/`);
        if (recursive) await visit(absolute);
      } else if (entry.isFile()) {
        const stat = await fs.promises.stat(absolute);
        output.push(`${relativeDisplay(context, absolute)} (${stat.size} bytes)`);
      }
    }
  };
  await visit(root);
  return output;
}
function runProcess(command: string, cwd: string, timeoutMs: number, signal?: AbortSignal): Promise<CommandResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    if (signal?.aborted) {
      resolve({
        exitCode: 1,
        stdout: "",
        stderr: "任务已中断，命令未执行",
        timedOut: false,
        durationMs: 0,
        killed: true,
      });
      return;
    }
    const child = exec(
      command,
      { cwd, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        const record = error as any;
        if (error && /maxbuffer/i.test(String(error.message || record?.code || ""))) {
          resolve({
            exitCode: 0,
            stdout: String(stdout || ""),
            stderr: `${String(stderr || "")}\n[输出超过 16MB 上限，已被截断]`,
            timedOut: Boolean(record?.killed) && Date.now() - started >= timeoutMs - 100,
            durationMs: Date.now() - started,
            truncated: true
          });
          return;
        }
        resolve({
          exitCode: typeof record?.code === "number" ? record.code : error ? 1 : 0,
          stdout: String(stdout || ""),
          stderr: String(stderr || ""),
          timedOut: Boolean(record?.killed) && Date.now() - started >= timeoutMs - 100,
          durationMs: Date.now() - started,
          killed: Boolean(record?.killed) || Boolean(signal?.aborted),
        });
      }
    );
    const onAbort = () => {
      try {
        child.kill("SIGTERM");
        setTimeout(() => {
          try { child.kill("SIGKILL"); } catch { /* ignore */ }
        }, 1500).unref?.();
      } catch { /* ignore */ }
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
      child.on("exit", () => signal.removeEventListener("abort", onAbort));
    }
  });
}
function runRg(args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      "rg",
      args,
      { cwd, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        const code = typeof error?.code === "number" ? error.code : error ? 2 : 0;
        if (error && code !== 1) {
          reject(new Error(String(stderr || error.message)));
          return;
        }
        resolve({ code, stdout: String(stdout || ""), stderr: String(stderr || "") });
      }
    );
  });
}
function assertCommandAllowed(command: string, scope: AgentScope) {
  if (scope === "system") return;
  const dangerous = [
    /\b(?:shutdown|reboot|restart-computer|format|diskpart|bcdedit)\b/i,
    /\b(?:winget|choco|scoop|apt|apt-get|dnf|yum|pacman|brew)\s+(?:install|uninstall|remove|upgrade|update)\b/i,
    /\breg(?:\.exe)?\s+(?:add|delete|import)\b/i,
    /\bnet\s+(?:user|localgroup)\b/i,
    /\bgit\s+(?:reset\s+--hard|clean\s+-[^\s]*[fd])\b/i,
    /\bRemove-Item\b[^\r\n]*(?:-Recurse|-Force)/i,
    /\b(?:rm|rmdir)\b[^\r\n]*(?:-rf|-fr|\/s)\b/i
  ];
  if (dangerous.some((pattern) => pattern.test(command))) {
    throw new Error("该命令超出 TeleBox 项目模式的安全边界；请改用 .sysagent 明确执行系统级任务");
  }
}
function stripPluginPrefix(commandLine: string) {
  const trimmed = commandLine.trim();
  const matched = [...sharedGetPrefixes()].sort((left, right) => right.length - left.length).find((prefix) => trimmed.startsWith(prefix));
  return matched ? trimmed.slice(matched.length).trim() : trimmed;
}
function formatCommandResult(command: string, cwd: string, result: CommandResult) {
  return truncate(
    [
      `command: ${command}`,
      `cwd: ${cwd}`,
      `exit_code: ${result.exitCode}${result.timedOut ? " (timeout)" : ""}`,
      `duration_ms: ${result.durationMs}`,
      `stdout:
${result.stdout.trim() || "(empty)"}`,
      `stderr:
${result.stderr.trim() || "(empty)"}`
    ].join("\n")
  );
}
function validatePlan(args: Record<string, any>) {
  if (!Array.isArray(args.items) || !args.items.length) {
    throw new Error("计划 items 不能为空");
  }
  const items = args.items.slice(0, 12).map((item: any) => {
    if (!item || typeof item !== "object") throw new Error("计划步骤格式无效");
    const record = item;
    const step = asString(record.step).trim();
    const status = asString(record.status);
    if (!step || !["pending", "in_progress", "completed"].includes(status)) {
      throw new Error("计划步骤必须包含 step 和有效 status");
    }
    return { step, status };
  });
  if (items.filter((item: any) => item.status === "in_progress").length > 1) {
    throw new Error("计划中最多只能有一个 in_progress 步骤");
  }
  return { explanation: asString(args.explanation).trim() || void 0, items };
}
async function executeTool(context: RuntimeContext, name: string, args: Record<string, any>) {
  if (context.signal?.aborted) {
    throw new Error("任务已中断（插件重载或取消）");
  }
  if (name === "update_plan") {
    const plan = validatePlan(args);
    await context.onPlanChange(plan);
    return {
      ok: true,
      title: "计划已更新",
      content: [
        plan.explanation || "计划已更新",
        ...plan.items.map((item: any, index: number) => `${index + 1}. [${item.status}] ${item.step}`)
      ].join("\n")
    };
  }
  if (name === "list_files") {
    const target = resolveAgentPath(context, args.path, ".");
    const stat = await fs.promises.stat(target);
    if (!stat.isDirectory()) throw new Error("目标不是目录");
    const limit = asInt(args.max_entries, 120, 1, MAX_LIST_ENTRIES);
    const files = await collectFiles(context, target, Boolean(args.recursive), limit);
    return {
      ok: true,
      title: "目录已读取",
      content: files.length ? files.join("\n") : "(empty directory)"
    };
  }
  if (name === "read_file") {
    const target = resolveAgentPath(context, args.path);
    const stat = await fs.promises.stat(target);
    if (!stat.isFile()) throw new Error("目标不是文件");
    if (stat.size > MAX_TEXT_READ) throw new Error(`文件过大：${stat.size} bytes`);
    const buffer = await fs.promises.readFile(target);
    if (buffer.includes(0)) {
      const ext = path.extname(target).toLowerCase();
      throw new Error(`该文件看起来是二进制文件（含有 NUL 字节），无法作为文本读取。请改用其他方式处理此类型文件${ext ? `（${ext}）` : ""}。`);
    }
    const text = buffer.toString("utf-8");
    const lines = text.split(/\r?\n/);
    const start = asInt(args.start_line, 1, 1, Math.max(1, lines.length));
    const end = asInt(args.end_line, Math.min(lines.length, start + 499), start, lines.length || start);
    const body = lines.slice(start - 1, end).map((line, index) => `${String(start + index).padStart(5, " ")} | ${line}`).join("\n");
    return {
      ok: true,
      title: "文件已读取",
      content: truncate(
        `file: ${relativeDisplay(context, target)}
lines: ${start}-${end}/${lines.length}
${body}`
      )
    };
  }
  if (name === "search_files") {
    const query = asString(args.query).trim();
    if (!query) throw new Error("query 不能为空；请提供搜索关键词");
    const target = resolveAgentPath(context, args.path, ".");
    const maxResults = asInt(args.max_results, 120, 1, 300);
    const rgArgs = ["-n", "--no-heading", "--color", "never", "-m", String(maxResults)];
    if (Boolean(args.fixed_string)) rgArgs.push("-F");
    const glob = asString(args.glob).trim();
    if (glob) rgArgs.push("-g", glob);
    rgArgs.push(asString(args.query), target);
    const result = await runRg(rgArgs, context.projectRoot ?? ".");
    return {
      ok: true,
      title: "搜索完成",
      content: truncate(result.stdout.trim() || "No matches found.")
    };
  }
  if (name === "write_file") {
    const target = resolveAgentPath(context, args.path);
    const content = asString(args.content);
    if (Buffer.byteLength(content, "utf-8") > MAX_WRITE_SIZE) {
      throw new Error("单次写入内容超过 4 MB");
    }
    const existing = await fs.promises.stat(target).catch(() => null);
    if (existing?.isDirectory()) throw new Error("目标是目录");
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    const overwritten = existing && !existing.isDirectory() ? existing.size : 0;
    if (asString(args.mode) === "append") await fs.promises.appendFile(target, content, "utf-8");
    else await fs.promises.writeFile(target, content, "utf-8");
    const stat = await fs.promises.stat(target);
    return {
      ok: true,
      title: "文件已写入",
      content: `file: ${relativeDisplay(context, target)}\nsize: ${stat.size} bytes${overwritten ? `\noverwritten: 原文件 ${overwritten} bytes 已被覆盖` : ""}`
    };
  }
  if (name === "replace_text") {
    const target = resolveAgentPath(context, args.path);
    const stat = await fs.promises.stat(target);
    if (!stat.isFile()) throw new Error("目标不是文件");
    if (stat.size > MAX_TEXT_READ) throw new Error("文件过大，无法文本替换");
    const oldText = asString(args.old_text);
    const newText = asString(args.new_text);
    if (!oldText) throw new Error("old_text 不能为空");
    const current = await fs.promises.readFile(target, "utf-8");
    const candidates = [oldText, oldText.endsWith("\n") ? oldText.slice(0, -1) : `${oldText}\n`];
    let matched = candidates.find((candidate) => current.includes(candidate));
    if (!matched) throw new Error("文件中没有找到 old_text；请重新读取文件后精确匹配（注意行尾换行符）");
    const count = current.split(matched).length - 1;
    const next = Boolean(args.replace_all) ? current.split(matched).join(newText) : current.replace(matched, newText);
    await fs.promises.writeFile(target, next, "utf-8");
    return {
      ok: true,
      title: "文件已修改",
      content: `file: ${relativeDisplay(context, target)}\nreplacements: ${Boolean(args.replace_all) ? count : 1}`
    };
  }
  if (name === "delete_file") {
    const target = resolveAgentPath(context, args.path);
    const stat = await fs.promises.stat(target);
    if (!stat.isFile()) throw new Error("只能删除单个文件，不能删除目录");
    await fs.promises.unlink(target);
    return {
      ok: true,
      title: "文件已删除",
      content: `file: ${relativeDisplay(context, target)}
size: ${stat.size} bytes`
    };
  }
  if (name === "run_command") {
    const command = asString(args.command).trim();
    if (!command) throw new Error("command 不能为空");
    assertCommandAllowed(command, context.scope ?? "private");
    const cwd = resolveAgentPath(context, args.cwd, defaultRoot(context));
    const stat = await fs.promises.stat(cwd);
    if (!stat.isDirectory()) throw new Error("cwd 不是目录");
    const timeoutMs = asInt(args.timeout_ms, context.commandTimeoutMs ?? 12e4, 1e3, 864e5);
    if (context.signal?.aborted) throw new Error("任务已中断，命令未执行");
    const result: CommandResult = await runProcess(command, cwd, timeoutMs, context.signal);
    return {
      ok: result.exitCode === 0,
      title: result.exitCode === 0 ? "命令执行完成" : "命令执行失败",
      content: formatCommandResult(command, cwd, result)
    };
  }
  if (name === "list_plugins") {
    const rows = listCommands().filter((command) => !BLOCKED_PLUGIN_COMMANDS.has(command.toLowerCase())).map((command) => {
      const entry = getPluginEntry(command);
      return `${command}${entry?.plugin?.name ? ` — ${entry.plugin.name}` : ""}`;
    });
    return { ok: true, title: "插件列表", content: rows.join("\n") || "(none)" };
  }
  if (name === "run_plugin") {
    const command = stripPluginPrefix(asString(args.command));
    const key = command.split(/\s+/, 1)[0]?.toLowerCase();
    if (!command || !key) throw new Error("插件命令不能为空");
    if (BLOCKED_PLUGIN_COMMANDS.has(key)) throw new Error(`禁止递归调用插件命令：${key}`);
    const output = await context.dispatchPlugin(command, context.msg) as unknown as string;
    return {
      ok: true,
      title: "插件已执行",
      content: truncate(output || `插件命令已执行：${command}（没有捕获到文本输出）`)
    };
  }
  if (name === "send_file") {
    const target = resolveAgentPath(context, args.path);
    const stat = await fs.promises.stat(target);
    if (!stat.isFile()) throw new Error("发送目标不是文件");
    if (stat.size <= 0) throw new Error("文件为空");
    if (stat.size > MAX_SEND_SIZE) throw new Error("文件超过 50 MB 发送上限");
    const client = context.msg.client || await getGlobalClient();
    if (!client?.sendFile) throw new Error("Telegram client 不支持发送文件");
    const caption = asString(args.caption).trim() || `文件：${path.basename(target)}`;
    await getPlatform().sendFile(client, context.msg, target, caption);
    return {
      ok: true,
      title: "文件已发送",
      content: `file: ${relativeDisplay(context, target)}
size: ${stat.size} bytes`
    };
  }
  throw new Error(`未知工具：${name}`);
}
function createToolRuntime(runtime: RuntimeContext) {
  return {
    definitions: runtime.answerOnly ? [] : TOOL_DEFINITIONS,
    maxCallsPerTurn: MAX_TOOL_CALLS_PER_TURN,
    execute: async (name: string, args: Record<string, any>) => {
      await runtime.onToolStart(name, args);
      let result;
      try {
        result = await executeTool(runtime, name, args);
      } catch (error) {
        result = {
          ok: false,
          title: "工具执行失败",
          content: error instanceof Error ? error.message : String(error)
        };
      }
      await runtime.onToolFinish(name, args, result);
      return result;
    }
  };
}

export { createToolRuntime, workspaceDir };
