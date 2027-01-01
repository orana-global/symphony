import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const directory = join(
  process.env.CODEX_HOME || join(homedir(), ".codex"),
  "symphony-threads",
);
const file = join(directory, encodeURIComponent(process.cwd()));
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
  const server = spawn("codex", ["app-server"], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const input = createInterface({ input: process.stdin });
  const output = createInterface({ input: server.stdout });
  let start: { id: number | string; line: string } | undefined;
  let ready = false;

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
if (process.argv[2] === "--archive") {
  if (saved) {
    execFileSync("codex", ["archive", saved], { stdio: "inherit" });
    unlinkSync(file);
  }
} else {
  runServer(saved);
}
