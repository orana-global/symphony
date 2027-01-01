#!/opt/homebrew/bin/node
import { Entry } from "@napi-rs/keyring";

const clientId = "8b83f77851a41f17dc388622d6016e8a";
const actor = "3e1385c9-84bc-41f3-8bf6-d30ebff6fc79";
const scope = "read,write,app:assignable";
const service = "global.orana.symphony.linear";

async function linear(path: string, init: RequestInit) {
  const response = await fetch("https://api.linear.app" + path, {
    ...init,
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok && response.status !== 401)
    throw Error("Linear request failed");
  return response.status === 401 ? null : response.json();
}

async function verify(access: string) {
  const result = await linear("/graphql", {
    headers: {
      Authorization: "Bearer " + access,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query: "{viewer { id } organization { urlKey }}" }),
  });
  if (!result) return false;
  if (
    result.data?.viewer?.id !== actor ||
    result.data?.organization?.urlKey !== "oranaglobal"
  )
    throw Error("Unexpected Linear identity");
  return true;
}

export async function authorization(
  cache: Pick<Entry, "getPassword" | "setPassword">,
  credential: Pick<Entry, "getPassword">,
) {
  const saved = JSON.parse(cache.getPassword() ?? "null");
  if (
    saved?.scope === scope &&
    saved.until > Date.now() + 86400000 &&
    (await verify(saved.access))
  )
    return saved.access;
  const secret = credential.getPassword();
  if (!secret) throw Error("Missing Symphony credential");
  const token = await linear("/oauth/token", {
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: secret,
      scope,
    }),
  });
  if (
    !token?.access_token ||
    !token.expires_in ||
    !(await verify(token.access_token))
  )
    throw Error("Invalid Symphony token");
  const session = {
    scope,
    access: token.access_token,
    until: Date.now() + 1000 * token.expires_in,
  };
  cache.setPassword(JSON.stringify(session));
  return session.access;
}

if (import.meta.main) {
  try {
    if (process.stdout.isTTY) throw Error("Requires a pipe");
    process.stdout.write(
      JSON.stringify({
        Authorization:
          "Bearer " +
          (await authorization(
            new Entry(service + ".token", clientId),
            new Entry(service, clientId),
          )),
      }),
    );
  } catch {
    console.error("Symphony could not verify its Linear app identity.");
    process.exitCode = 1;
  }
}
