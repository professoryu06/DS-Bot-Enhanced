# DS Bot Enhanced — Phase 1 Multi-Bot Isolation & Windows Runtime Hardening

> **Upstream Attribution / 上游致谢**  
> This repository is an enhanced community fork built on top of [Fei2411/DS-Bot](https://github.com/Fei2411/DS-Bot) (`v0.3.10`, Apache-2.0 License). All original architecture, desktop UI, DSH integration, and license terms belong to the upstream authors.

---

## Why This Fork Exists / 改造背景

When running **multiple local-CLI Bots in parallel on Windows** (e.g., CodeBuddy ACP, Codex CLI, Claude Code across 6–25 business Bots in long-running desktop sessions), we hit four systemic reliability issues in real production workloads:

1. **Shared `cwd` & ACP Session Bleed**：多个本地 CLI Bot 共享同一工作目录或会话状态时，工具执行路径、记忆文件与 CLI 会话上下文容易串台。
2. **Windows Orphan / Leaked Child Process Trees**：Electron 关闭、Bot 驱逐、会话重置或宿主异常退出时，Windows 下直接 `kill()` 父进程往往杀不掉由 CLI 派生的子进程树（Node/Python/PowerShell/MCP 子进程），导致内存和句柄持续泄漏。
3. **Scaling Contention Above Default Concurrency**：当团队扩展到 20–25 个本地 CLI Bot 时，需要可配置的总并发上限、后台任务配额、LRU 公平驱逐与释放唤醒机制，避免后台任务挤占前台交互槽位或造成内存打爆。
4. **ACP / JSON-RPC Disconnect Edge Cases**：在 `open` 竞态期间取消/关闭、子进程中途退出或断管后晚到的 stdout 分包，容易触发挂起不返回（fallback hang）、僵尸子进程复活或晚到消息串入新会话。

---

## Key Enhancements (Phase 1) / 核心改进清单

### 1. Per-Bot Workspace Validation & Process Isolation
- **Files**: `ds-bot/src/host/bot-runtime/workspace.js`, `ds-bot/src/host/local-agents/adapter.js`
- Canonical workspace resolution & validation before spawning any local CLI process (`workDir` isolation per Bot).
- Single-flight close barrier and claim protection so concurrent open/close/evict calls on the same Bot session never race or spawn duplicate CLI processes.
- Structured, secret-sanitized ACP lifecycle trace logging (`ds-bot/src/host/bot-runtime/trace-log.js`) recording `prompt_sent`, `tool_activity`, `stop_reason_received`, `close_live`, and errors without leaking credentials.

### 2. Native Windows Process-Tree Guard (`dsbot-proc-guard.exe`)
- **Files**: `ds-bot/native/proc-guard/main.c`, `build.mjs`, `README.md`, `ds-bot/src/host/bot-runtime/proc-guard.js`, `process-tree.js`, `app/electron-builder.yml`
- Lightweight native C11 helper compiled reproducibly with Zig (`92,672 bytes`), unpacked cleanly via Electron `asarUnpack`.
- Uses an anonymous Windows **Job Object** (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, no breakaway), explicit handle-list inheritance isolation (`PROC_THREAD_ATTRIBUTE_HANDLE_LIST`), and per-launch named-pipe token authentication.
- Guarantees that closing, evicting, or crashing the host immediately terminates the entire descendant process tree with **zero leaked processes**.
- Prebuilt Windows binary SHA-256 (`ds-bot/native/proc-guard/dsbot-proc-guard.exe`):
  `AD5E41A8372966CBBCC76252EE250F18E9BE624B95F2211816C6F5CE63C58521`

### 3. 25-Bot / 10-Concurrency Configurable LRU Process Pool
- **Files**: `ds-bot/src/host/bot-runtime/pool.js`, `eviction.js`, `idle-reaper.js`
- Built-in defaults tuned for multi-Bot desktop teams, all overridable via environment variables:
  | Environment Variable | Default | Description |
  |---|---:|---|
  | `DSBOT_PROCESS_LIMIT` | `10` | Maximum concurrent live local-CLI processes (recommend `6` on 16 GB RAM hosts, `10` on 32 GB+) |
  | `DSBOT_BG_PROCESS_LIMIT` | `2` | Maximum concurrent background/scheduled CLI processes (prevents background jobs from starving foreground chats) |
  | `DSBOT_IDLE_CLOSE_MS` | `600000` (10 min) | Idle timeout before automatically reaping inactive CLI processes |
- True LRU eviction prioritizing foreground business turns over background jobs, plus post-finish claim release wakeup so queued requests resume immediately.

### 4. Hardened `JsonRpcPeer`, `AcpEngine`, `ClaudeSession`, and `CodexSession`
- **Files**: `ds-bot/src/host/local-agents/jsonrpc.js`, `acp.js`, `claude.js`, `codex.js`, `discover.js`, `engines.js`, `index.js`
- Prevents post-close late inbound stdout frames from bleeding into newly restored sessions.
- Eliminates mid-open zombie CLI respawns when a session is cancelled during initialization.
- Ensures post-disconnect pending JSON-RPC requests fail fast instead of hanging forever.

---

## Verification Summary / 验证结果

| Check | Result |
|---|---|
| `bot-runtime` test suite (`12` new test files: concurrency, eviction, idle, lifecycle matrix, pool, proc-guard, process-tree, scale, trace, workspace, engines, acp-pool) | **105 / 105 PASS** |
| Existing `local-agents` + `run-mode` regression tests | **243 / 246 PASS** (3 upstream environment-skipped cases) |
| Live Windows E2E (CodeBuddy ACP multi-turn + session reuse + live model switch + `dispose()`) | **PASS** — `dsbot-proc-guard.exe`: `0 → 1 → 0`, `poolActive`: `1 → 0`, `error_events`: `0`, `0` leaked child processes |

---

## Building From Source / 本地构建说明

```bash
# 1. (Optional) Rebuild Windows proc-guard binary with Zig
node ds-bot/native/proc-guard/build.mjs

# 2. Run bot-runtime unit & integration tests
cd ds-bot
node --test test/bot-runtime-*.test.js

# 3. Package Windows desktop app
cd ../app
pnpm run pack
```
