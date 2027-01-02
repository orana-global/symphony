import assert from "node:assert/strict";
import { test } from "node:test";
import { authorization } from "./linear-headers.ts";

const cached = {
  scope: "read,write,app:assignable",
  access: "cached",
  until: Date.now() + 3 * 86_400_000,
};
const identity = {
  viewer: { id: "3e1385c9-84bc-41f3-8bf6-d30ebff6fc79" },
  organization: { urlKey: "oranaglobal" },
};

test("reuse a verified token without accessing the app secret", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ data: identity }),
  );
  assert.equal(
    await authorization(
      {
        getPassword: () => JSON.stringify(cached),
        setPassword: () => assert.fail(),
      },
      { getPassword: () => assert.fail() },
    ),
    "cached",
  );
});

test("reject another actor or workspace without falling back to another credential", async (t) => {
  for (const data of [
    { ...identity, viewer: { id: "someone-else" } },
    { ...identity, organization: { urlKey: "another" } },
  ]) {
    const request = t.mock.method(globalThis, "fetch", async () =>
      Response.json({ data }),
    );
    await assert.rejects(
      authorization(
        {
          getPassword: () => JSON.stringify(cached),
          setPassword: () => assert.fail(),
        },
        { getPassword: () => assert.fail() },
      ),
      /Unexpected Linear identity/,
    );
    request.mock.restore();
  }
});

test("replace a revoked token only after verifying the fresh actor", async (t) => {
  const calls: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (url: string, options: RequestInit) => {
      assert.equal(options.redirect, "error");
      calls.push(url);
      if (calls.length === 1) return new Response(null, { status: 401 });
      if (calls.length === 2)
        return Response.json({ access_token: "fresh", expires_in: 3600 });
      return Response.json({ data: identity });
    },
  );
  let stored = "";
  const access = await authorization(
    {
      getPassword: () => JSON.stringify(cached),
      setPassword: (value: string) => {
        stored = value;
      },
    },
    { getPassword: () => "fixture" },
  );
  assert.equal(access, "fresh");
  assert.equal(JSON.parse(stored).access, "fresh");
  assert.deepEqual(calls, [
    "https://api.linear.app/graphql",
    "https://api.linear.app/oauth/token",
    "https://api.linear.app/graphql",
  ]);
});

test("renew old credentials when delegation access is added", async (t) => {
  t.mock.method(
    globalThis,
    "fetch",
    async (url: string, options: RequestInit) => {
      if (url.endsWith("/graphql")) return Response.json({ data: identity });
      assert.equal(
        (options.body as URLSearchParams).get("scope"),
        cached.scope,
      );
      return Response.json({ access_token: "assignable", expires_in: 3600 });
    },
  );
  const access = await authorization(
    {
      getPassword: () => JSON.stringify({ ...cached, scope: undefined }),
      setPassword: (value) =>
        assert.equal(JSON.parse(value).scope, cached.scope),
    },
    { getPassword: () => "fixture" },
  );
  assert.equal(access, "assignable");
});
