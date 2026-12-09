# claude-bridge

An MCP server that lets one Claude Code session hold a conversation with Claude Code running in another folder or repo.

Use it when you're working in one project and need answers from another, for example "ask the API repo how its auth endpoint works", without switching windows.

## Tools

| Tool | What it does |
|---|---|
| `start_conversation` | Opens a Claude Code session in a given directory and sends the first message |
| `send_message` | Continues that conversation, keeping its context |
| `end_conversation` | Closes it |
| `list_conversations` | Lists the open conversations |

Each message runs `claude -p` in the target directory, with a limited tool list and a turn cap. Conversation metadata is stored in `~/.claude-bridge/`.

## Install

```bash
npm install
npm run build
claude mcp add claude-bridge -- node /absolute/path/to/claude-bridge/build/index.js
```

This needs the `claude` CLI on your PATH. Set `CLAUDE_BIN` to use a different binary.

## Safety

The bridged session runs with your own credentials and can read the target directory. By default it is told not to modify files, but that is an instruction, not a sandbox. Only point it at directories you trust.

## Status

A working prototype built for personal use. It is not affiliated with Anthropic.

## Licence

[MIT](LICENSE)
