import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";

const adapter = fileURLToPath(new URL("./app-server.ts", import.meta.url));
const first = "01996259-bf2d-7bb5-b75a-64093ed381c2";
const second = "01996259-bf2d-7bb5-b75a-64093ed381c3";
const start = {
  id: 2,
  method: "thread/start",
  params: {
    cwd: "/ticket",
    approvalPolicy: "on-request",
    sandbox: "workspace-write",
    dynamicTools: [{ name: "linear_graphql" }],
  },
};
const cleanStart = { ...start, params: { ...start.params, dynamicTools: [] } };

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "orana-symphony-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(
    join(home, "codex"),
    `#!/bin/sh
if [ "$1" = archive ]; then
  echo "$2"
else
  test "$1" = app-server || exit 1
  case "$*" in
    *apps.asdk_app_*.enabled=false*mcp_servers.linear_symphony.required=true*http_headers_helper=*linear-headers.ts*) ;;
    *) exit 1 ;;
  esac
  exec cat
fi
`,
    { mode: 0o700 },
  );
  return (issue: string) => {
    const cwd = join(home, issue);
    mkdirSync(cwd, { recursive: true });
    const env = { PATH: home + ":" + process.env.PATH, CODEX_HOME: home };
    return {
      archive: () =>
        execFileSync(process.execPath, [adapter, "--archive"], {
          cwd,
          env,
          encoding: "utf8",
        }).trim(),
      launch() {
        const child = spawn(process.execPath, [adapter], {
          cwd,
          env,
          stdio: ["pipe", "pipe", "inherit"],
          timeout: 5000,
        });
        const lines = createInterface({ input: child.stdout })[
          Symbol.asyncIterator
        ]();
        return {
          async exchange(message: unknown) {
            child.stdin.write(JSON.stringify(message) + "\n");
            return JSON.parse((await lines.next()).value);
          },
          async close() {
            child.stdin.end();
            assert.deepEqual(await once(child, "exit"), [0, null]);
          },
        };
      },
    };
  };
}

function success(id: string) {
  return { id: start.id, result: { thread: { id } } };
}

test("review redispatch resumes the same thread with the current policy until removal", async (t) => {
  const ticket = fixture(t);
  const a = ticket("ENG-1");
  const run = a.launch();
  const init = { method: "initialize", id: 1 };
  assert.deepEqual(await run.exchange(init), init);
  assert.deepEqual(await run.exchange(start), cleanStart);
  const event = { method: "thread/started", params: {} };
  assert.deepEqual(await run.exchange(event), event);
  assert.deepEqual(await run.exchange(success(first)), success(first));
  await run.close();

  const other = ticket("ENG-2").launch();
  assert.deepEqual(await other.exchange(start), cleanStart);
  await other.exchange(success(second));
  await other.close();

  const review = a.launch();
  assert.deepEqual(await review.exchange(start), {
    id: 2,
    method: "thread/resume",
    params: {
      threadId: first,
      excludeTurns: true,
      cwd: "/ticket",
      approvalPolicy: "on-request",
      sandbox: "workspace-write",
    },
  });
  assert.deepEqual(await review.exchange(success(first)), success(first));
  const tool = {
    id: 2,
    method: "item/tool/call",
    params: { tool: "linear_graphql" },
  };
  assert.deepEqual(await review.exchange(tool), {
    id: tool.id,
    error: { code: -32601, message: "Use the Codex Linear connector." },
  });
  const otherTool = { ...tool, params: { tool: "another_tool" } };
  assert.deepEqual(await review.exchange(otherTool), otherTool);
  await review.close();
  assert.equal(a.archive(), first);
  assert.equal(a.archive(), "");
  assert.equal(ticket("ENG-2").archive(), second);
});

test("only missing history retries the start without the injected Linear tool", async (t) => {
  const ticket = fixture(t)("ENG-3");
  const fresh = ticket.launch();
  await fresh.exchange(start);
  await fresh.exchange(success(first));
  await fresh.close();

  const retry = ticket.launch();
  assert.equal((await retry.exchange(start)).method, "thread/resume");
  const error = { id: 2, error: { code: -32600, message: "thread busy" } };
  assert.deepEqual(await retry.exchange(error), error);
  await retry.close();

  const recovery = ticket.launch();
  assert.equal((await recovery.exchange(start)).params.threadId, first);
  assert.deepEqual(
    await recovery.exchange({
      id: 2,
      error: {
        code: -32600,
        message: "no rollout found for thread id " + first,
      },
    }),
    cleanStart,
  );
  await recovery.exchange(success(second));
  await recovery.close();
  assert.equal(ticket.archive(), second);
});

test("redispatch unarchives the saved thread and retries the same resume once", async (t) => {
  const ticket = fixture(t)("ENG-7");
  const fresh = ticket.launch();
  await fresh.exchange(start);
  await fresh.exchange(success(first));
  await fresh.close();

  const archived = (id: string) => ({
    id: start.id,
    error: {
      code: -32600,
      message: `session ${id} is archived. Run \`codex unarchive ${id}\` to unarchive it first.`,
    },
  });
  const unarchive = {
    id: start.id,
    method: "thread/unarchive",
    params: { threadId: first },
  };

  const other = ticket.launch();
  await other.exchange(start);
  assert.deepEqual(await other.exchange(archived(second)), archived(second));
  await other.close();

  const failed = ticket.launch();
  await failed.exchange(start);
  assert.deepEqual(await failed.exchange(archived(first)), unarchive);
  const busy = { id: start.id, error: { code: -32600, message: "busy" } };
  assert.deepEqual(await failed.exchange(busy), busy);
  await failed.close();

  const retry = ticket.launch();
  const resume = await retry.exchange(start);
  assert.equal(resume.method, "thread/resume");
  assert.deepEqual(await retry.exchange(archived(first)), unarchive);
  assert.deepEqual(await retry.exchange(success(first)), resume);
  assert.deepEqual(await retry.exchange(archived(first)), archived(first));
  await retry.close();

  const recovery = ticket.launch();
  assert.deepEqual(await recovery.exchange(start), resume);
  assert.deepEqual(await recovery.exchange(archived(first)), unarchive);
  assert.deepEqual(await recovery.exchange(success(first)), resume);
  assert.deepEqual(await recovery.exchange(success(first)), success(first));
  await recovery.close();
  assert.equal(ticket.archive(), first);
});

test("a redispatch reports only new tokens across all its turns", async (t) => {
  const ticket = fixture(t)("ENG-4");
  const usage = (inputTokens: number, outputTokens: number) => ({
    method: "thread/tokenUsage/updated",
    params: {
      threadId: first,
      tokenUsage: {
        total: {
          inputTokens,
          outputTokens,
          totalTokens: inputTokens + outputTokens,
        },
        last: { inputTokens: 30, outputTokens: 3 },
      },
    },
  });
  const run = ticket.launch();
  await run.exchange(start);
  await run.exchange(success(first));
  assert.deepEqual(await run.exchange(usage(100, 10)), usage(100, 10));
  await run.close();

  const review = ticket.launch();
  await review.exchange(start);
  assert.deepEqual(await review.exchange(usage(100, 10)), usage(0, 0));
  await review.exchange(success(first));
  await review.exchange({ method: "turn/started" });
  assert.deepEqual(await review.exchange(usage(130, 13)), usage(30, 3));
  await review.exchange({ method: "turn/started" });
  assert.deepEqual(await review.exchange(usage(160, 16)), usage(60, 6));
  await review.close();
});
