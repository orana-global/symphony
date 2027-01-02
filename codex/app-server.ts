import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  globSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const home = process.env.CODEX_HOME || join(homedir(), ".codex");
const directory = join(home, "symphony-threads");
const archive = process.argv[2] === "--archive";
const workspace = (archive && process.argv[3]) || process.cwd();
const file = join(directory, encodeURIComponent(workspace));
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

function readThread() {
  try {
    const id = readFileSync(file, "utf8");
    if (!uuid.test(id)) throw new Error("Invalid saved Symphony thread ID");
    return id;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

function saveThread(id: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temp = join(directory, randomUUID());
  writeFileSync(temp, id, { flag: "wx", mode: 0o600 });
  renameSync(temp, file);
}

function runServer(saved: string | undefined) {
  const helper = join(import.meta.dirname, "linear-headers.ts");
  const server = spawn(
    "codex",
    [
      "app-server",
      "-c",
      "plugins.linear@openai-curated-remote.enabled=false",
      "-c",
      "apps.asdk_app_69a089a326dc8191b32a3f2553f5be2c.enabled=false",
      "-c",
      'mcp_servers.linear_symphony.url="https://mcp.linear.app/mcp"',
      "-c",
      "mcp_servers.linear_symphony.required=true",
      "-c",
      "mcp_servers.linear_symphony.startup_timeout_sec=30",
      "-c",
      "mcp_servers.linear_symphony.http_headers_helper=" +
        JSON.stringify(helper),
    ],
    {
      stdio: ["pipe", "pipe", "inherit"],
    },
  );
  const input = createInterface({ input: process.stdin });
  const output = createInterface({ input: server.stdout });
  let start: { id: number | string; line: string } | undefined;
  let ready = false;
  let turnStarted = false;
  let previousUsage: Record<string, number> | undefined;

  input.on("line", (line) => {
    if (!ready && !start) {
      const request = JSON.parse(line);
      if (request.method === "thread/start") {
        if (request.params.dynamicTools) {
          request.params.dynamicTools = request.params.dynamicTools.filter(
            (tool: { name: string }) => tool.name !== "linear_graphql",
          );
          line = JSON.stringify(request);
        }
        start = { id: request.id, line };
        if (saved) {
          const { cwd, approvalPolicy, sandbox } = request.params;
          line = JSON.stringify({
            id: request.id,
            method: "thread/resume",
            params: {
              threadId: saved,
              cwd,
              approvalPolicy,
              sandbox,
              excludeTurns: true,
            },
          });
        }
      }
    }
    server.stdin.write(line + "\n");
  });

  output.on("line", (line) => {
    const reply = JSON.parse(line);
    if (reply.method === "turn/started") turnStarted = true;
    if (
      saved &&
      reply.method === "thread/tokenUsage/updated" &&
      reply.params.threadId === saved
    ) {
      const { total } = reply.params.tokenUsage;
      if (!turnStarted) previousUsage = { ...total };
      if (previousUsage) {
        for (const key of Object.keys(total)) {
          total[key] = Math.max(0, total[key] - (previousUsage[key] ?? 0));
        }
        line = JSON.stringify(reply);
      }
    }
    if (
      reply.method === "item/tool/call" &&
      reply.params.tool === "linear_graphql"
    ) {
      const error = {
        code: -32601,
        message: "Use the Codex Linear connector.",
      };
      server.stdin.write(JSON.stringify({ id: reply.id, error }) + "\n");
      return;
    }
    if (start && !ready) {
      if (reply.id === start.id && !reply.method) {
        if (
          saved &&
          reply.error?.code === -32600 &&
          reply.error.message === "no rollout found for thread id " + saved
        ) {
          saved = undefined;
          server.stdin.write(start.line + "\n");
          return;
        }
        if (!reply.error) {
          const id = reply.result?.thread?.id;
          if (
            typeof id !== "string" ||
            !uuid.test(id) ||
            (saved && id !== saved)
          )
            throw new Error("Unexpected Codex thread ID");
          if (!saved) saveThread(id);
          ready = true;
        }
      }
    }
    process.stdout.write(line + "\n");
  });

  input.on("close", () => server.stdin.end());
  process.once("SIGTERM", () => server.kill("SIGTERM"));
  process.once("SIGINT", () => server.kill("SIGINT"));
  server.on("close", (code) => {
    input.close();
    process.exitCode = code ?? 1;
  });
}

const saved = readThread();
if (archive) {
  if (saved) {
    // Desktop can hold the writer lock or have already archived this session.
    const archived = globSync(`archived_sessions/rollout-*-${saved}.jsonl`, {
      cwd: home,
    });
    if (
      archived.length ||
      spawnSync("codex", ["archive", saved], {
        cwd: import.meta.dirname,
        stdio: "inherit",
        timeout: 15_000,
      }).status === 0
    ) {
      unlinkSync(file);
    } else {
      process.exitCode = 1;
    }
  }
} else {
  runServer(saved);
}
