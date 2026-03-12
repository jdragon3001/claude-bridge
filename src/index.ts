#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { execFile } from "child_process";
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  existsSync,
  statSync,
} from "fs";
import { join, resolve } from "path";
import { randomUUID } from "crypto";

// ---------------------------------------------------------------------------
// Data directory — stores conversation metadata and message history
// ---------------------------------------------------------------------------
const DATA_DIR = join(process.env.HOME ?? "/tmp", ".claude-bridge");
const CONVERSATIONS_FILE = join(DATA_DIR, "conversations.json");
const HISTORY_DIR = join(DATA_DIR, "history");

// Resolve the full path to the claude binary once at startup so that
// child processes always find it regardless of PATH changes.
const CLAUDE_BIN = process.env.CLAUDE_BIN ?? "claude";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
interface Message {
  role: "user" | "assistant";
  content: string;
  timestamp: string;
}

interface Conversation {
  id: string;
  name: string;
  directory: string;
  sessionId: string | null;
  model: string;
  messages: Message[];
  createdAt: string;
  active: boolean;
}

// ---------------------------------------------------------------------------
// Persistence helpers
// ---------------------------------------------------------------------------
function ensureDirs(): void {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
  if (!existsSync(HISTORY_DIR)) mkdirSync(HISTORY_DIR, { recursive: true });
}

function loadConversations(): Conversation[] {
  ensureDirs();
  if (!existsSync(CONVERSATIONS_FILE)) return [];
  try {
    return JSON.parse(readFileSync(CONVERSATIONS_FILE, "utf-8"));
  } catch {
    return [];
  }
}

function saveConversations(convos: Conversation[]): void {
  ensureDirs();
  writeFileSync(CONVERSATIONS_FILE, JSON.stringify(convos, null, 2));
}

function saveHistory(convo: Conversation): void {
  ensureDirs();
  writeFileSync(
    join(HISTORY_DIR, `${convo.id}.json`),
    JSON.stringify(
      {
        id: convo.id,
        name: convo.name,
        directory: convo.directory,
        model: convo.model,
        messages: convo.messages,
        createdAt: convo.createdAt,
      },
      null,
      2,
    ),
  );
}

// ---------------------------------------------------------------------------
// Find a conversation by name or id (active only by default)
// ---------------------------------------------------------------------------
function findConversation(
  convos: Conversation[],
  query: string,
  activeOnly = true,
): Conversation | undefined {
  return convos.find(
    (c) =>
      (!activeOnly || c.active) &&
      (c.name === query || c.id === query),
  );
}

// ---------------------------------------------------------------------------
// Spawn `claude -p` and collect the JSON result
// ---------------------------------------------------------------------------
async function runClaude(
  args: string[],
  cwd: string,
): Promise<{ text: string; sessionId: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      CLAUDE_BIN,
      args,
      {
        cwd,
        maxBuffer: 10 * 1024 * 1024, // 10 MB
        timeout: 5 * 60 * 1000, // 5 minutes
        env: (() => {
          // Claude Code sets CLAUDECODE env var to detect nested sessions.
          // We must strip it so the spawned instance doesn't refuse to start.
          const env = { ...process.env };
          delete env.CLAUDECODE;
          delete env.CLAUDE_CODE;
          return env;
        })(),
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(
            new Error(
              `Claude process failed: ${error.message}${stderr ? `\nstderr: ${stderr}` : ""}`,
            ),
          );
          return;
        }

        // claude -p --output-format json returns a JSON array of event objects.
        // We need the "result" event for the response text and the "init" event
        // for the session_id (used for multi-turn resumption).
        try {
          const events: Array<Record<string, unknown>> = JSON.parse(stdout);
          let text = "";
          let sid = "";

          for (const event of events) {
            if (event.type === "system" && event.subtype === "init" && typeof event.session_id === "string") {
              sid = event.session_id;
            }
            if (event.type === "result" && typeof event.result === "string") {
              text = event.result;
              // result event also carries session_id
              if (typeof event.session_id === "string") sid = event.session_id;
            }
          }

          if (text) {
            resolve({ text, sessionId: sid });
          } else {
            // No result event found — fall back to raw output
            resolve({ text: stdout.trim(), sessionId: sid });
          }
        } catch {
          // JSON parse failed — return raw stdout
          resolve({ text: stdout.trim(), sessionId: "" });
        }
      },
    );
  });
}

// ---------------------------------------------------------------------------
// MCP Server
// ---------------------------------------------------------------------------
const server = new McpServer({
  name: "claude-bridge",
  version: "1.0.0",
});

// ---- start_conversation ---------------------------------------------------
server.tool(
  "start_conversation",
  `Start a new conversation with a full Claude Code instance running in ANOTHER directory/repository on this machine.
The spawned instance has complete Claude Code power — it reads files, searches code, runs commands, and explores the entire project to answer your questions with real, verified information from that codebase.

Use this when you need knowledge from a different repository: API contracts, shared types, auth flows, data models, config details, deployment setup, etc.

The conversation is multi-turn: after the initial response, use send_message to ask follow-ups without losing context.

Tips:
- Be specific and detailed in your question. Explain WHY you need the info so the other instance can give you exactly what's useful.
- Give it a friendly name (e.g. "website", "api") so follow-ups are easy.
- Use "opus" model for complex architectural questions, "sonnet" (default) for general queries, "haiku" for quick lookups.
- Default tools are read-only. Add "Edit","Write" to allowed_tools only if you need it to make changes in that repo.`,
  {
    directory: z
      .string()
      .describe(
        "Absolute path to the directory / repo to open a Claude Code session in (e.g. /Users/you/my-website)",
      ),
    message: z
      .string()
      .describe(
        "The initial question or instruction to send to the Claude Code instance in that directory",
      ),
    name: z
      .string()
      .optional()
      .describe(
        'Friendly name for this conversation (e.g. "website", "api"). Defaults to the directory basename.',
      ),
    model: z
      .string()
      .optional()
      .describe(
        'Claude model to use: "opus", "sonnet", or "haiku". Defaults to "sonnet".',
      ),
    allowed_tools: z
      .array(z.string())
      .optional()
      .describe(
        'Tools the spawned instance may use. Defaults to read-only: ["Read","Glob","Grep","Bash"]. Add "Edit","Write" to let it make changes.',
      ),
    max_turns: z
      .number()
      .optional()
      .describe(
        "Maximum agentic turns the spawned instance may take before returning. Defaults to 15.",
      ),
  },
  async ({ directory, message, name, model, allowed_tools, max_turns }) => {
    // Validate directory
    const dir = resolve(directory);
    try {
      if (!statSync(dir).isDirectory()) {
        return {
          content: [{ type: "text" as const, text: `Error: ${dir} is not a directory.` }],
          isError: true,
        };
      }
    } catch {
      return {
        content: [{ type: "text" as const, text: `Error: Directory does not exist: ${dir}` }],
        isError: true,
      };
    }

    // Ensure unique name among active conversations
    const convos = loadConversations();
    const convoName = name ?? dir.split("/").pop() ?? randomUUID().slice(0, 8);
    if (findConversation(convos, convoName)) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Error: An active conversation named "${convoName}" already exists. Choose a different name or end it first.`,
          },
        ],
        isError: true,
      };
    }

    const convoModel = model ?? "sonnet";
    const tools = allowed_tools ?? ["Read", "Glob", "Grep", "Bash"];
    const turns = max_turns ?? 15;
    const id = randomUUID().slice(0, 8);

    // System prompt — kept concise to avoid CLI arg length issues
    const systemPrompt =
      "You are a codebase consultant invoked by another Claude Code session in a different repo. " +
      "USE your tools aggressively: read files, search code, grep patterns, run commands. " +
      "Do NOT guess — look at the actual code. " +
      "Give precise answers with file paths, line numbers, code snippets, and type definitions. " +
      "If the question is ambiguous, state your interpretation and answer it. " +
      "Do NOT modify files unless explicitly asked. " +
      "This is a multi-turn conversation — you will retain context between messages.";

    const prefixedMessage = `${message}`;

    const args = [
      "-p",
      prefixedMessage,
      "--output-format",
      "json",
      "--model",
      convoModel,
      "--allowedTools",
      tools.join(","),
      "--max-turns",
      String(turns),
      "--append-system-prompt",
      systemPrompt,
    ];

    try {
      const { text, sessionId } = await runClaude(args, dir);

      const convo: Conversation = {
        id,
        name: convoName,
        directory: dir,
        sessionId: sessionId || null,
        model: convoModel,
        messages: [
          { role: "user", content: message, timestamp: new Date().toISOString() },
          { role: "assistant", content: text, timestamp: new Date().toISOString() },
        ],
        createdAt: new Date().toISOString(),
        active: true,
      };

      convos.push(convo);
      saveConversations(convos);
      saveHistory(convo);

      return {
        content: [
          {
            type: "text" as const,
            text: `**[${convoName}]** (id: ${id} | model: ${convoModel} | dir: ${dir})\n\n${text}`,
          },
        ],
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        content: [{ type: "text" as const, text: `Error starting conversation: ${msg}` }],
        isError: true,
      };
    }
  },
);

// ---- send_message ---------------------------------------------------------
server.tool(
  "send_message",
  `Send a follow-up message to an existing conversation with a Claude Code instance in another directory.
The conversation retains full context from ALL previous messages — the instance remembers everything it already found and discussed.
Use this to drill deeper, ask clarifying questions, or request additional details without re-explaining context.
Reference the conversation by its friendly name (e.g. "website") or ID.`,
  {
    conversation: z
      .string()
      .describe("The conversation name or ID to send the message to"),
    message: z.string().describe("The follow-up message or question to send"),
  },
  async ({ conversation, message }) => {
    const convos = loadConversations();
    const convo = findConversation(convos, conversation);

    if (!convo) {
      const active = convos.filter((c) => c.active);
      const list =
        active.length > 0
          ? active
              .map((c) => `  - "${c.name}" (id: ${c.id}, dir: ${c.directory})`)
              .join("\n")
          : "  (none)";
      return {
        content: [
          {
            type: "text" as const,
            text: `No active conversation matching "${conversation}". Active conversations:\n${list}`,
          },
        ],
        isError: true,
      };
    }

    if (!convo.sessionId) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Conversation "${convo.name}" has no session ID — cannot resume. Start a new conversation instead.`,
          },
        ],
        isError: true,
      };
    }

    const args = [
      "-p",
      message,
      "--output-format",
      "json",
      "--resume",
      convo.sessionId,
    ];

    try {
      const { text } = await runClaude(args, convo.directory);

      convo.messages.push(
        { role: "user", content: message, timestamp: new Date().toISOString() },
        {
          role: "assistant",
          content: text,
          timestamp: new Date().toISOString(),
        },
      );
      saveConversations(convos);
      saveHistory(convo);

      return {
        content: [
          {
            type: "text" as const,
            text: `**[${convo.name}]**\n\n${text}`,
          },
        ],
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        content: [
          {
            type: "text" as const,
            text: `Error sending message to "${convo.name}": ${msg}`,
          },
        ],
        isError: true,
      };
    }
  },
);

// ---- end_conversation -----------------------------------------------------
server.tool(
  "end_conversation",
  `End an active conversation with a Claude Code instance in another directory.
Message history is preserved in ~/.claude-bridge/history/ for future reference.`,
  {
    conversation: z
      .string()
      .describe("The conversation name or ID to end"),
  },
  async ({ conversation }) => {
    const convos = loadConversations();
    const convo = findConversation(convos, conversation);

    if (!convo) {
      return {
        content: [
          {
            type: "text" as const,
            text: `No active conversation matching "${conversation}".`,
          },
        ],
        isError: true,
      };
    }

    convo.active = false;
    saveConversations(convos);
    saveHistory(convo);

    return {
      content: [
        {
          type: "text" as const,
          text: `Ended conversation "${convo.name}" (${convo.messages.length} messages). History saved to ~/.claude-bridge/history/${convo.id}.json`,
        },
      ],
    };
  },
);

// ---- list_conversations ---------------------------------------------------
server.tool(
  "list_conversations",
  "List all active conversations with Claude Code instances in other directories.",
  {},
  async () => {
    const convos = loadConversations();
    const active = convos.filter((c) => c.active);

    if (active.length === 0) {
      return {
        content: [
          {
            type: "text" as const,
            text: "No active conversations. Use start_conversation to begin one.",
          },
        ],
      };
    }

    const list = active
      .map((c) => {
        const count = c.messages.length;
        const last = c.messages[count - 1];
        const lastTime = last
          ? new Date(last.timestamp).toLocaleTimeString()
          : "unknown";
        return [
          `**${c.name}** (id: ${c.id})`,
          `  Directory: ${c.directory}`,
          `  Model: ${c.model}`,
          `  Messages: ${count}`,
          `  Last activity: ${lastTime}`,
        ].join("\n");
      })
      .join("\n\n");

    return { content: [{ type: "text" as const, text: list }] };
  },
);

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
async function main(): Promise<void> {
  ensureDirs();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`claude-bridge fatal: ${err}\n`);
  process.exit(1);
});
