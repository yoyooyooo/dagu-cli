import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { chmod, mkdtemp, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { apiRoot, loadConfig } from "../src/config.ts";
import { buildUrl } from "../src/http.ts";
import { operations } from "../src/openapi.ts";
import { CliError } from "../src/errors.ts";
import { run, toEnvelope, type CommandSpec } from "../src/program.ts";

// Keep this file off the operator credential file. Config cases set their own path.
const missingConfigFile = join(tmpdir(), `dagu-cli-no-such-config-${process.pid}.json`);
process.env.DAGU_CONFIG_FILE = missingConfigFile;
process.env.HOME = join(tmpdir(), `dagu-cli-isolated-home-${process.pid}`);
delete process.env.DAGU_CONTEXT;

const commands = JSON.parse(readFileSync(new URL("../spec/commands.json", import.meta.url), "utf8")) as CommandSpec[];
const execute = (argv: readonly string[]) =>
  Effect.runPromise(run(argv).pipe(Effect.catch((error) => Effect.succeed(toEnvelope(error instanceof CliError ? error : new CliError({ code: "INTERNAL", message: "Internal error.", retryable: false }))))));

describe("command tree", () => {
  test("covers every OpenAPI operation exactly once", async () => {
    const ids = new Set((await Effect.runPromise(operations)).map((operation) => operation.operationId));
    const mapped = commands.map((command) => command.operationId);
    expect(new Set(mapped).size).toBe(mapped.length);
    expect(new Set(mapped)).toEqual(ids);
    expect(commands).toHaveLength(227);
  });

  test("root help exposes nouns, not operation ids", async () => {
    const help = await execute([]);
    const names = ((help.result as { commands: { command: string }[] }).commands).map((item) => item.command);
    expect(names).toContain("dag");
    expect(names).toContain("run");
    expect(names).toContain("admin");
    expect(JSON.stringify(help)).not.toContain("ListDAGs");
    expect(names).not.toContain("operations");
  });

  test("skills split daily commands from admin", async () => {
    const core = await execute(["skills", "get", "core"]);
    const admin = await execute(["skills", "get", "admin"]);
    const coreText = JSON.stringify(core.result);
    const adminText = JSON.stringify(admin.result);
    expect(coreText).toContain("dagu-cli dag list");
    expect(coreText).toContain("dagu-cli run get <name> <dagRunId>");
    expect(coreText).not.toContain("api-key create");
    expect(adminText).toContain("dagu-cli admin api-key create");
  });

  test("named query flags and the step-log stream default are sent", async () => {
    const seen: string[] = [];
    const original = globalThis.fetch;
    const previousKey = process.env.DAGU_API_KEY;
    const previousUrl = process.env.DAGU_BASE_URL;
    process.env.DAGU_API_KEY = "test-key";
    process.env.DAGU_BASE_URL = "http://127.0.0.1:8080";
    globalThis.fetch = (async (input: string | URL | Request) => {
      seen.push(String(input));
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    try {
      const listed = await execute(["run", "list", "--limit", "5"]);
      const logged = await execute(["run", "step", "log", "demo", "run-1", "build"]);
      const streamed = await execute(["run", "step", "log", "demo", "run-1", "build", "--stream", "true"]);
      expect(listed.ok).toBe(true);
      expect(logged.ok).toBe(true);
      expect(streamed.ok).toBe(true);
      expect(seen[0]).toContain("limit=5");
      expect(seen[1]).toContain("stream=false");
      expect(seen[2]).toContain("stream=true");
    } finally {
      globalThis.fetch = original;
      if (previousKey === undefined) delete process.env.DAGU_API_KEY;
      else process.env.DAGU_API_KEY = previousKey;
      if (previousUrl === undefined) delete process.env.DAGU_BASE_URL;
      else process.env.DAGU_BASE_URL = previousUrl;
    }
  });

  test("an unknown filter names the accepted flags", async () => {
    const envelope = await execute(["dag", "search", "--limit", "1"]);
    expect(envelope.ok).toBe(false);
    expect(envelope.error?.message).toContain("--query");
    expect(envelope.error?.message).toContain("--q");
  });

  test("dag start sends the file name on the path", async () => {
    const seen: string[] = [];
    const original = globalThis.fetch;
    const previousKey = process.env.DAGU_API_KEY;
    const previousUrl = process.env.DAGU_BASE_URL;
    process.env.DAGU_API_KEY = "test-key";
    process.env.DAGU_BASE_URL = "http://127.0.0.1:8080";
    globalThis.fetch = (async (input: string | URL | Request) => {
      seen.push(String(input));
      return new Response(JSON.stringify({ dagRunId: "run-1" }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    try {
      const envelope = await execute(["dag", "start", "demo.yaml", "--body", "{\"params\":\"{}\"}"]);
      expect(envelope.ok).toBe(true);
      expect(envelope.command).toBe("dag start");
      expect(seen[0]).toBe("http://127.0.0.1:8080/api/v1/dags/demo.yaml/start");
    } finally {
      globalThis.fetch = original;
      if (previousKey === undefined) delete process.env.DAGU_API_KEY;
      else process.env.DAGU_API_KEY = previousKey;
      if (previousUrl === undefined) delete process.env.DAGU_BASE_URL;
      else process.env.DAGU_BASE_URL = previousUrl;
    }
  });

  test("webhook trigger uses the webhook token instead of the API key", async () => {
    let authorization = "";
    const original = globalThis.fetch;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      authorization = new Headers(init?.headers).get("authorization") ?? "";
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const previous = process.env.DAGU_API_KEY;
    delete process.env.DAGU_API_KEY;
    try {
      const envelope = await execute(["webhook", "trigger", "demo.yaml", "--token", "hook-secret"]);
      expect(envelope.ok).toBe(true);
      expect(authorization).toBe("Bearer hook-secret");
      expect(JSON.stringify(envelope)).not.toContain("hook-secret");
    } finally {
      globalThis.fetch = original;
      if (previous) process.env.DAGU_API_KEY = previous;
    }
  });
});

describe("config", () => {
  const previous = {
    key: process.env.DAGU_API_KEY,
    token: process.env.DAGU_API_TOKEN,
    url: process.env.DAGU_BASE_URL,
  };
  const restore = () => {
    const assign = (name: string, value: string | undefined) => {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    };
    assign("DAGU_API_KEY", previous.key);
    assign("DAGU_API_TOKEN", previous.token);
    assign("DAGU_BASE_URL", previous.url);
    process.env.DAGU_CONFIG_FILE = missingConfigFile;
  };

  test("env beats private automation.json, and --base-url beats env", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dagu-cli-config-"));
    const file = join(dir, "automation.json");
    await writeFile(file, JSON.stringify({ key: "file-key", baseUrl: "https://file.example" }));
    await chmod(file, 0o600);
    process.env.DAGU_CONFIG_FILE = file;
    process.env.DAGU_API_KEY = "env-key";
    process.env.DAGU_BASE_URL = "https://env.example";
    delete process.env.DAGU_API_TOKEN;
    try {
      const fromEnv = await Effect.runPromise(loadConfig({}));
      expect(fromEnv.baseUrl).toBe("https://env.example/api/v1");
      expect(fromEnv.apiKey === "env-key").toBe(true);
      const fromFlag = await Effect.runPromise(loadConfig({ baseUrl: "https://flag.example" }));
      expect(fromFlag.baseUrl).toBe("https://flag.example/api/v1");
      expect(fromFlag.apiKey === "env-key").toBe(true);
      delete process.env.DAGU_API_KEY;
      delete process.env.DAGU_BASE_URL;
      const fromFile = await Effect.runPromise(loadConfig({}));
      expect(fromFile.baseUrl).toBe("https://file.example/api/v1");
      expect(fromFile.apiKey === "file-key").toBe(true);
    } finally {
      restore();
    }
  });

  test("a missing file uses DAGU_API_TOKEN and the loopback default", async () => {
    process.env.DAGU_CONFIG_FILE = join(tmpdir(), `dagu-cli-absent-${process.pid}.json`);
    delete process.env.DAGU_API_KEY;
    delete process.env.DAGU_BASE_URL;
    process.env.DAGU_API_TOKEN = "token-alias";
    try {
      const config = await Effect.runPromise(loadConfig({}));
      expect(config).toEqual({ baseUrl: "http://127.0.0.1:8080/api/v1", apiKey: "token-alias" });
    } finally {
      restore();
    }
  });

  test("an unprivate or linked config file fails without echoing the key", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dagu-cli-open-"));
    const file = join(dir, "automation.json");
    await writeFile(file, JSON.stringify({ key: "file-key" }));
    await chmod(file, 0o644);
    const link = join(dir, "link.json");
    await symlink(file, link);
    delete process.env.DAGU_API_KEY;
    delete process.env.DAGU_API_TOKEN;
    try {
      for (const path of [file, link]) {
        process.env.DAGU_CONFIG_FILE = path;
        const result = await Effect.runPromise(loadConfig({}).pipe(Effect.catch((cause) => Effect.succeed(cause))));
        expect(result).toBeInstanceOf(CliError);
        expect(JSON.stringify(result)).not.toContain("file-key");
      }
    } finally {
      restore();
    }
  });

  test("credentials and /mcp are rejected without copying them into the error", async () => {
    process.env.DAGU_CONFIG_FILE = missingConfigFile;
    process.env.DAGU_API_KEY = "env-key";
    try {
      for (const baseUrl of ["https://user:url-secret@dagu.example", "https://dagu.example/mcp"]) {
        const result = await Effect.runPromise(loadConfig({ baseUrl }).pipe(Effect.catch((cause) => Effect.succeed(cause))));
        expect(result).toBeInstanceOf(CliError);
        expect(JSON.stringify(result)).not.toContain("url-secret");
      }
    } finally {
      restore();
    }
  });
});

describe("params sugar", () => {
  const previous = { key: process.env.DAGU_API_KEY, url: process.env.DAGU_BASE_URL };
  const restoreEnv = () => {
    if (previous.key === undefined) delete process.env.DAGU_API_KEY;
    else process.env.DAGU_API_KEY = previous.key;
    if (previous.url === undefined) delete process.env.DAGU_BASE_URL;
    else process.env.DAGU_BASE_URL = previous.url;
  };

  const capture = async (argv: readonly string[]) => {
    const seen: { url: string; body: string | undefined; contentType: string | null }[] = [];
    const original = globalThis.fetch;
    process.env.DAGU_API_KEY = "test-key";
    process.env.DAGU_BASE_URL = "http://127.0.0.1:8080";
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({
        url: String(input),
        body: typeof init?.body === "string" ? init.body : undefined,
        contentType: new Headers(init?.headers).get("content-type"),
      });
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    try {
      const envelope = await execute(argv);
      return { envelope, seen };
    } finally {
      globalThis.fetch = original;
      restoreEnv();
    }
  };

  test("repeatable --param becomes a compact params string", async () => {
    const { envelope, seen } = await capture([
      "dag", "start", "herdr-settle",
      "--param", "agent_name=x",
      "--param", "webhook_url=https://example.test/hook",
      "--param", "agent_name=last",
    ]);
    expect(envelope.ok).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("http://127.0.0.1:8080/api/v1/dags/herdr-settle/start");
    expect(seen[0]?.body).toBe('{"params":"{\\"agent_name\\":\\"last\\",\\"webhook_url\\":\\"https://example.test/hook\\"}"}');
  });

  test("--body siblings stay put and --param values are not coerced", async () => {
    const { envelope, seen } = await capture([
      "dag", "start", "herdr-settle",
      "--body", '{"singleton":true}',
      "--param", "id=007",
      "--param", "flag=true",
    ]);
    expect(envelope.ok).toBe(true);
    expect(seen[0]?.body).toBe('{"singleton":true,"params":"{\\"id\\":\\"007\\",\\"flag\\":\\"true\\"}"}');
  });

  test("a value may contain '=' and spaces, including an empty value", async () => {
    const { envelope, seen } = await capture([
      "dag", "start", "herdr-settle",
      "--param", "msg=hello world=x",
      "--param", "webhook_url=",
    ]);
    expect(envelope.ok).toBe(true);
    expect(seen[0]?.body).toBe('{"params":"{\\"msg\\":\\"hello world=x\\",\\"webhook_url\\":\\"\\"}"}');
  });

  test("params file is the base and a later --param string replaces that key", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dagu-cli-params-"));
    const file = join(dir, "params.json");
    await writeFile(file, '{"age":30,"ok":true}');
    const { envelope, seen } = await capture(["dag", "start", "herdr-settle", "--params-file", file, "--param", "age=31"]);
    expect(envelope.ok).toBe(true);
    expect(JSON.parse(seen[0]?.body ?? "{}").params).toBe('{"age":"31","ok":true}');
  });

  test("an explicit empty params file still sends {}", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dagu-cli-params-empty-"));
    const file = join(dir, "empty.json");
    await writeFile(file, "{}");
    const sent = await capture(["dag", "start", "herdr-settle", "--params-file", file]);
    const omitted = await capture(["dag", "start", "herdr-settle"]);
    expect(sent.envelope.ok).toBe(true);
    expect(JSON.parse(sent.seen[0]?.body ?? "{}").params).toBe("{}");
    expect(omitted.envelope.ok).toBe(true);
    expect(omitted.seen[0]?.body).toBe("{}");
    expect(omitted.seen[0]?.contentType).toBe("application/json");
    expect(JSON.parse(omitted.seen[0]?.body ?? "null")).not.toHaveProperty("params");
  });

  test("enqueue with no params sends {} so the server keeps defaultParams", async () => {
    const omitted = await capture(["dag", "enqueue", "transcript-daily-scan"]);
    const sync = await capture(["dag", "start", "sync", "transcript-daily-scan"]);
    const override = await capture(["dag", "enqueue", "transcript-daily-scan", "--param", "drain=0"]);
    const explicit = await capture([
      "dag",
      "enqueue",
      "transcript-daily-scan",
      "--body",
      '{"params":"analysis_concurrency=\\"2\\" drain=\\"0\\""}',
    ]);
    for (const item of [omitted, sync]) {
      expect(item.envelope.ok).toBe(true);
      expect(item.seen[0]?.body).toBe("{}");
      expect(item.seen[0]?.contentType).toBe("application/json");
      expect(JSON.parse(item.seen[0]?.body ?? "null")).not.toHaveProperty("params");
    }
    expect(omitted.seen[0]?.url).toBe("http://127.0.0.1:8080/api/v1/dags/transcript-daily-scan/enqueue");
    expect(JSON.parse(override.seen[0]?.body ?? "{}").params).toBe('{"drain":"0"}');
    expect(JSON.parse(explicit.seen[0]?.body ?? "{}").params).toBe('analysis_concurrency="2" drain="0"');
    const rename = await capture(["dag", "rename", "demo"]);
    expect(rename.envelope.ok).toBe(true);
    expect(rename.seen[0]?.body).toBeUndefined();
  });

  test("enqueue, start sync, and spec runs get the same params string", async () => {
    const args = ["--param", "agent_name=x"] as const;
    const enqueue = await capture(["dag", "enqueue", "herdr-settle", ...args]);
    const sync = await capture(["dag", "start", "sync", "herdr-settle", ...args]);
    const startSpec = await capture(["run", "start", "spec", ...args]);
    const enqueueSpec = await capture(["run", "enqueue", "spec", ...args]);
    const params = '{"agent_name":"x"}';
    expect(enqueue.seen[0]?.url).toBe("http://127.0.0.1:8080/api/v1/dags/herdr-settle/enqueue");
    expect(sync.seen[0]?.url).toBe("http://127.0.0.1:8080/api/v1/dags/herdr-settle/start-sync");
    expect(startSpec.seen[0]?.url).toBe("http://127.0.0.1:8080/api/v1/dag-runs");
    expect(enqueueSpec.seen[0]?.url).toBe("http://127.0.0.1:8080/api/v1/dag-runs/enqueue");
    for (const item of [enqueue, sync, startSpec, enqueueSpec]) {
      expect(item.envelope.ok).toBe(true);
      expect(JSON.parse(item.seen[0]?.body ?? "{}").params).toBe(params);
    }
  });

  test("bad params files, a second file, the wrong command, a non-object body, and a pre-set params field do not fetch", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dagu-cli-params-bad-"));
    const nested = join(dir, "nested.json");
    const list = join(dir, "list.json");
    const ok = join(dir, "ok.json");
    const infinite = join(dir, "infinite.json");
    await writeFile(nested, '{"meta":{"a":1}}');
    await writeFile(list, "[]");
    await writeFile(ok, '{"age":30}');
    await writeFile(infinite, '{"n":1e309}');
    const cases = [
      ["dag", "start", "herdr-settle", "--params-file", nested],
      ["dag", "start", "herdr-settle", "--params-file", list],
      ["dag", "start", "herdr-settle", "--params-file", ok, "--params-file", ok],
      ["dag", "start", "herdr-settle", "--params-file", infinite],
      ["dag", "list", "--param", "agent_name=x"],
      ["dag", "start", "herdr-settle", "--body", '{"params":"{}"}', "--param", "agent_name=x"],
      ["dag", "start", "herdr-settle", "--body", "[]", "--param", "agent_name=x"],
      ["dag", "start", "herdr-settle", "--param", "bad key=secret-token"],
    ];
    for (const argv of cases) {
      const { envelope, seen } = await capture(argv);
      expect(envelope.ok).toBe(false);
      expect(envelope.error?.code).toBe("USAGE");
      expect(envelope.error?.message).not.toContain("Unknown flag");
      expect(seen).toHaveLength(0);
    }
    const nestedResult = await capture(["dag", "start", "herdr-settle", "--params-file", nested]);
    expect(nestedResult.envelope.error?.message).toContain(JSON.stringify("meta"));
    expect(nestedResult.envelope.error?.message).not.toContain('{"a":1}');
    const preset = await capture(["dag", "start", "herdr-settle", "--body", '{"params":"{}"}', "--param", "agent_name=x"]);
    expect(preset.envelope.error?.message).toContain("body.params is already set");
    const spaced = await capture(["dag", "start", "herdr-settle", "--param", "bad key=secret-token"]);
    expect(spaced.envelope.error?.message).toContain(JSON.stringify("bad key"));
    expect(spaced.envelope.error?.message).not.toContain("secret-token");
  });

  test("--params-file - reads a scalar object from stdin", async () => {
    const { Readable } = await import("node:stream");
    const original = process.stdin;
    const stream = Readable.from([Buffer.from('{"hook":"https://example.test/h"}')]);
    Object.defineProperty(stream, "isTTY", { value: false });
    Object.defineProperty(process, "stdin", { configurable: true, value: stream });
    try {
      const { envelope, seen } = await capture(["dag", "start", "herdr-settle", "--params-file", "-"]);
      expect(envelope.ok).toBe(true);
      expect(JSON.parse(seen[0]?.body ?? "{}").params).toBe('{"hook":"https://example.test/h"}');
    } finally {
      Object.defineProperty(process, "stdin", { configurable: true, value: original });
    }
  });

  test("leaf help documents the params sugar and other leaves do not", async () => {
    const start = await execute(["dag", "start", "--help"]);
    const list = await execute(["dag", "list", "--help"]);
    const sync = await execute(["dag", "start", "sync", "--help"]);
    const enqueue = await execute(["dag", "enqueue", "--help"]);
    const startSpec = await execute(["run", "start", "spec", "--help"]);
    const enqueueSpec = await execute(["run", "enqueue", "spec", "--help"]);
    const text = "Repeat --param key=value and/or pass --params-file <object.json>. Values are stringified into body.params. Other fields stay on --body.";
    for (const help of [start, sync, enqueue, startSpec, enqueueSpec]) {
      expect(help.ok).toBe(true);
      expect((help.result as { params?: string }).params).toBe(text);
    }
    expect(list.ok).toBe(true);
    expect(JSON.stringify(list.result)).not.toContain("--params-file");
  });
});

describe("dag params", () => {
  const previous = { key: process.env.DAGU_API_KEY, url: process.env.DAGU_BASE_URL };
  const restoreEnv = () => {
    if (previous.key === undefined) delete process.env.DAGU_API_KEY;
    else process.env.DAGU_API_KEY = previous.key;
    if (previous.url === undefined) delete process.env.DAGU_BASE_URL;
    else process.env.DAGU_BASE_URL = previous.url;
  };
  const canned = {
    suspended: false,
    errors: [],
    spec: "PROMPT_SENTINEL",
    latestDAGRun: { prompt: "PROMPT_SENTINEL" },
    dag: {
      name: "dispatch-herdr",
      type: "graph",
      description: "dispatch",
      labels: ["purpose=dispatch"],
      tags: ["PROMPT_SENTINEL"],
      defaultParams: "PROMPT_SENTINEL",
      params: ["host=box"],
      steps: [{ command: "PROMPT_SENTINEL" }],
      paramDefs: [
        { name: "callback", type: "string", description: "Deprecated alias" },
        { name: "host", type: "string", default: "box", description: "Worker host" },
      ],
    },
  };

  const respond = async (argv: readonly string[], status: number, body: unknown) => {
    const seen: string[] = [];
    const original = globalThis.fetch;
    process.env.DAGU_API_KEY = "test-key";
    process.env.DAGU_BASE_URL = "http://127.0.0.1:8080";
    globalThis.fetch = (async (input: string | URL | Request) => {
      seen.push(String(input));
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    try {
      return { envelope: await execute(argv), seen };
    } finally {
      globalThis.fetch = original;
      restoreEnv();
    }
  };

  test("is derived, so the operation bijection still has one GetDAGDetails", () => {
    const derived = JSON.parse(readFileSync(new URL("../spec/derived.json", import.meta.url), "utf8")) as { argv: string[]; operationId: string }[];
    expect(derived.map((command) => command.argv.join(" "))).toEqual(["dag params"]);
    expect(commands.filter((command) => command.operationId === "GetDAGDetails")).toHaveLength(1);
    expect(commands.some((command) => command.argv.join(" ") === "dag params")).toBe(false);
  });

  test("help and core list dag params without changing dag get", async () => {
    const paramsHelp = await execute(["dag", "params", "--help"]);
    const dagHelp = await execute(["dag", "--help"]);
    const getHelp = await execute(["dag", "get", "--help"]);
    const core = await execute(["skills", "get", "core"]);
    const names = ((dagHelp.result as { commands: { command: string }[] }).commands).map((item) => item.command);
    expect(paramsHelp.ok).toBe(true);
    expect(paramsHelp.result).toMatchObject({
      usage: "dagu-cli dag params <fileName>",
      method: "GET",
      path: "/dags/{fileName}",
      query: ["remoteNode"],
      localFlags: ["include-deprecated"],
      skill: "core",
    });
    expect(names).toContain("params");
    expect(names).toContain("get");
    expect(getHelp.result).toMatchObject({ usage: "dagu-cli dag get <fileName>", query: ["remoteNode"], skill: "core" });
    expect(JSON.stringify(getHelp)).not.toContain("include-deprecated");
    expect(JSON.stringify(core.result)).toContain("dagu-cli dag params <fileName>");
  });

  test("missing file name prints help and the wrong arity is usage", async () => {
    const missing = await execute(["dag", "params"]);
    const extra = await execute(["dag", "params", "demo", "extra"]);
    expect(missing).toMatchObject({ ok: true, command: "help" });
    expect((missing.result as { usage?: string }).usage).toBe("dagu-cli dag params <fileName>");
    expect(extra.ok).toBe(false);
    expect(extra.error?.code).toBe("USAGE");
  });

  test("projects a canned GetDAGDetails body and passes remoteNode through", async () => {
    const { envelope, seen } = await respond(
      ["dag", "params", "dispatch-herdr", "--remoteNode", "worker-1", "--include-deprecated", "false"],
      200,
      canned,
    );
    expect(envelope).toMatchObject({
      ok: true,
      command: "dag params",
      status: 200,
      result: {
        fileName: "dispatch-herdr",
        source: "paramDefs",
        omittedDeprecated: ["callback"],
        params: [{ name: "host", type: "string", default: "box", description: "Worker host" }],
      },
    });
    expect(seen).toEqual(["http://127.0.0.1:8080/api/v1/dags/dispatch-herdr?remoteNode=worker-1"]);
    const text = JSON.stringify(envelope);
    expect(text).not.toContain("PROMPT_SENTINEL");
    expect(text).not.toContain("latestDAGRun");
    expect(text).not.toContain("defaultParams");
    expect(envelope.result).not.toHaveProperty("body");
  });

  test("dag get still returns the raw details body", async () => {
    const { envelope, seen } = await respond(["dag", "get", "dispatch-herdr"], 200, canned);
    expect(envelope.command).toBe("dag get");
    expect(envelope.result).toMatchObject({
      command: "dag get",
      operationId: "GetDAGDetails",
      method: "GET",
      path: "/dags/{fileName}",
      body: canned,
    });
    expect(seen).toEqual(["http://127.0.0.1:8080/api/v1/dags/dispatch-herdr"]);
  });

  test("include-deprecated is local, and a bad value or --param does not fetch", async () => {
    const kept = await respond(["dag", "params", "dispatch-herdr", "--include-deprecated", "true"], 200, canned);
    expect(kept.seen[0]).toBe("http://127.0.0.1:8080/api/v1/dags/dispatch-herdr");
    expect((kept.envelope.result as { omittedDeprecated: string[]; params: { name: string }[] }).omittedDeprecated).toEqual([]);
    expect((kept.envelope.result as { params: { name: string }[] }).params.map((param) => param.name)).toEqual(["callback", "host"]);

    const original = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async (_input: string | URL | Request) => {
      calls += 1;
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    try {
      const bad = await execute(["dag", "params", "dispatch-herdr", "--include-deprecated", "maybe"]);
      const sugar = await execute(["dag", "params", "dispatch-herdr", "--param", "host=box"]);
      const unknown = await execute(["dag", "params", "dispatch-herdr", "--limit", "1"]);
      expect(bad.error?.code).toBe("USAGE");
      expect(sugar.error?.message).toContain("--param/--params-file");
      expect(unknown.error?.message).toContain("--remoteNode");
      expect(unknown.error?.message).toContain("--include-deprecated");
      expect(calls).toBe(0);
    } finally {
      globalThis.fetch = original;
    }
  });

  test("HTTP errors keep the server body and a bad 200 does not", async () => {
    const missing = await respond(["dag", "params", "missing"], 404, { code: "not_found" });
    expect(missing.envelope).toMatchObject({
      ok: false,
      command: "dag params",
      status: 404,
      error: { code: "HTTP_404" },
      result: { body: { code: "not_found" } },
    });
    const broken = await respond(["dag", "params", "dispatch-herdr"], 200, { spec: "PROMPT_SENTINEL" });
    expect(broken.envelope.ok).toBe(false);
    expect(broken.envelope.error?.code).toBe("PROJECTION");
    expect(broken.envelope.result).toBeUndefined();
    expect(JSON.stringify(broken.envelope)).not.toContain("PROMPT_SENTINEL");
  });
});

describe("transport failures", () => {
  const withBase = async (baseUrl: string, assert: () => Promise<void>) => {
    const previousKey = process.env.DAGU_API_KEY;
    const previousUrl = process.env.DAGU_BASE_URL;
    process.env.DAGU_API_KEY = "test-key";
    process.env.DAGU_BASE_URL = baseUrl;
    try {
      await assert();
    } finally {
      if (previousKey === undefined) delete process.env.DAGU_API_KEY;
      else process.env.DAGU_API_KEY = previousKey;
      if (previousUrl === undefined) delete process.env.DAGU_BASE_URL;
      else process.env.DAGU_BASE_URL = previousUrl;
    }
  };

  const withFetch = async (impl: unknown, assert: () => Promise<void>) => {
    const original = globalThis.fetch;
    globalThis.fetch = impl as typeof fetch;
    try {
      await withBase("http://127.0.0.1:9", assert);
    } finally {
      globalThis.fetch = original;
    }
  };

  const listen = (handler: (socket: net.Socket) => void) => new Promise<net.Server>((resolve) => {
    const server = net.createServer(handler);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });

  const portOf = (server: net.Server): number => {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("expected a TCP port");
    return address.port;
  };

  const closeServer = (server: net.Server) => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });

  const closedPort = async (): Promise<number> => {
    const server = await listen(() => undefined);
    const port = portOf(server);
    await closeServer(server);
    return port;
  };

  const readHttpRequest = (socket: net.Socket): Promise<{ method: string; head: string; body: string }> => new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const onError = (error: Error) => reject(error);
    const onData = (chunk: Buffer) => {
      chunks.push(chunk);
      const raw = Buffer.concat(chunks);
      const separator = raw.indexOf("\r\n\r\n");
      if (separator < 0) return;
      const head = raw.subarray(0, separator).toString("utf8");
      const length = Number(head.match(/content-length:\s*(\d+)/i)?.[1] ?? "0");
      const body = raw.subarray(separator + 4);
      if (body.length < length) return;
      socket.off("data", onData);
      socket.off("error", onError);
      resolve({ method: head.split(" ")[0] ?? "", head, body: body.subarray(0, length).toString("utf8") });
    };
    socket.on("data", onData);
    socket.on("error", onError);
  });

  test("connect refusal names the target unreachable and does not mention credentials", async () => {
    await withFetch(async () => {
      throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1"), { code: "ECONNREFUSED" });
    }, async () => {
      const envelope = await execute(["run", "list"]);
      expect(envelope.ok).toBe(false);
      expect(envelope.status).toBeUndefined();
      expect(envelope.error).toEqual({
        code: "TRANSPORT",
        message: "Target is unreachable (ECONNREFUSED). No HTTP response was received.",
        retryable: true,
        transport: "ECONNREFUSED",
      });
      expect(JSON.stringify(envelope)).not.toMatch(/credential/i);
      expect(JSON.stringify(envelope)).not.toContain("127.0.0.1");
    });
  });

  test("bun ConnectionRefused is the unreachable ECONNREFUSED class", async () => {
    await withFetch(async () => {
      throw Object.assign(new Error("Unable to connect. Is the computer able to access the url?"), { code: "ConnectionRefused" });
    }, async () => {
      const envelope = await execute(["run", "list"]);
      expect(envelope.status).toBeUndefined();
      expect(envelope.error).toEqual({
        code: "TRANSPORT",
        message: "Target is unreachable (ECONNREFUSED). No HTTP response was received.",
        retryable: true,
        transport: "ECONNREFUSED",
      });
      expect(JSON.stringify(envelope)).not.toMatch(/credential/i);
    });
  });

  test("an abort timeout stays uncertain even though no HTTP status arrived", async () => {
    await withFetch(async () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    }, async () => {
      const envelope = await execute(["run", "list"]);
      expect(envelope.error).toEqual({
        code: "TRANSPORT",
        message: "Request failed before a confirmed HTTP result. The outcome may be unknown.",
        retryable: true,
        transport: "TIMEOUT",
      });
      expect(JSON.stringify(envelope)).not.toMatch(/credential/i);
    });
  });

  test("an unclassified fetch failure does not echo the exception", async () => {
    await withFetch(async () => {
      throw new Error("socket blew up secret-token");
    }, async () => {
      const envelope = await execute(["run", "list"]);
      expect(envelope.error).toEqual({
        code: "TRANSPORT",
        message: "Request failed before a confirmed HTTP result. The outcome may be unknown.",
        retryable: true,
        transport: "UNKNOWN",
      });
      expect(JSON.stringify(envelope)).not.toContain("secret-token");
    });
  });

  test("HTTP 401 stays an auth rejection without a transport class", async () => {
    await withFetch(async () => new Response(JSON.stringify({ message: "nope" }), { status: 401 }), async () => {
      const envelope = await execute(["run", "list"]);
      expect(envelope.status).toBe(401);
      expect(envelope.error).toEqual({
        code: "HTTP_401",
        message: "Dagu returned HTTP 401.",
        retryable: false,
      });
    });
  });

  test("a first connection refusal stays unreachable and does not mention credentials", async () => {
    const port = await closedPort();
    await withBase(`http://127.0.0.1:${port}`, async () => {
      const envelope = await execute(["run", "list"]);
      expect(envelope.status).toBeUndefined();
      expect(envelope.error).toEqual({
        code: "TRANSPORT",
        message: "Target is unreachable (ECONNREFUSED). No HTTP response was received.",
        retryable: true,
        transport: "ECONNREFUSED",
      });
      expect(JSON.stringify(envelope)).not.toMatch(/credential/i);
    });
  });

  test("a POST accepted with 303 is not replayable when the redirect port refuses", async () => {
    const refused = await closedPort();
    let method = "";
    let body = "";
    const redirector = await listen((socket) => {
      void readHttpRequest(socket).then((request) => {
        method = request.method;
        body = request.body;
        socket.write(`HTTP/1.1 303 See Other\r\nLocation: http://127.0.0.1:${refused}/next\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok`);
        socket.end();
      }).catch(() => socket.destroy());
    });
    try {
      await withBase(`http://127.0.0.1:${portOf(redirector)}`, async () => {
        const envelope = await execute(["admin", "api-key", "create", "--body", "{\"name\":\"probe\"}"]);
        expect(method).toBe("POST");
        expect(body).toContain("probe");
        expect(envelope.ok).toBe(false);
        expect(envelope.status).toBeUndefined();
        expect(envelope.error).toEqual({
          code: "TRANSPORT",
          message: "An HTTP response was received before a later failure. The final result is not confirmed; do not replay the original request.",
          retryable: false,
          transport: "ECONNREFUSED",
        });
        expect(JSON.stringify(envelope)).not.toContain("No HTTP response was received.");
        expect(JSON.stringify(envelope)).not.toMatch(/credential/i);
      });
    } finally {
      await closeServer(redirector);
    }
  });

  test("a followed 303 POST continues as GET without the API key", async () => {
    let landMethod = "";
    let landHead = "";
    let landBody = "";
    const target = await listen((socket) => {
      void readHttpRequest(socket).then((request) => {
        landMethod = request.method;
        landHead = request.head;
        landBody = request.body;
        socket.write("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}");
        socket.end();
      }).catch(() => socket.destroy());
    });
    const redirector = await listen((socket) => {
      void readHttpRequest(socket).then(() => {
        socket.write(`HTTP/1.1 303 See Other\r\nLocation: http://127.0.0.1:${portOf(target)}/land\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
        socket.end();
      }).catch(() => socket.destroy());
    });
    try {
      await withBase(`http://127.0.0.1:${portOf(redirector)}`, async () => {
        const envelope = await execute(["admin", "api-key", "create", "--body", "{\"name\":\"probe\"}"]);
        expect(envelope.ok).toBe(true);
        expect(envelope.status).toBe(200);
        expect(landMethod).toBe("GET");
        expect(landHead.toLowerCase()).not.toContain("authorization");
        expect(landHead).not.toContain("test-key");
        expect(landBody).not.toContain("probe");
      });
    } finally {
      await closeServer(redirector);
      await closeServer(target);
    }
  });

  test("a 401 whose body is cut off stays HTTP_401", async () => {
    const server = await listen((socket) => {
      let sent = false;
      socket.on("error", () => undefined);
      socket.on("data", () => {
        if (sent) return;
        sent = true;
        // Yield before FIN. An immediate destroy/end can hide the status line from Linux Bun.
        socket.write("HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: 40\r\nConnection: close\r\n\r\n{\"message\":\"no");
        setTimeout(() => socket.end(), 0);
      });
    });
    try {
      await withBase(`http://127.0.0.1:${portOf(server)}`, async () => {
        const envelope = await execute(["run", "list"]);
        expect(envelope.status).toBe(401);
        expect(envelope.error).toEqual({
          code: "HTTP_401",
          message: "Dagu returned HTTP 401.",
          retryable: false,
        });
        expect(envelope.error?.transport).toBeUndefined();
        expect(JSON.stringify(envelope)).not.toContain("No HTTP response was received.");
        expect(JSON.stringify(envelope)).not.toContain("TRANSPORT");
      });
    } finally {
      await closeServer(server);
    }
  });

  test("a POST 201 whose body is cut off is not success and is not replayable", async () => {
    let method = "";
    const server = await listen((socket) => {
      let sent = false;
      socket.on("error", () => undefined);
      socket.on("data", (chunk: Buffer) => {
        if (!method) method = chunk.toString("utf8").split(" ")[0] ?? "";
        if (sent) return;
        sent = true;
        socket.write("HTTP/1.1 201 Created\r\nContent-Type: application/json\r\nContent-Length: 40\r\nConnection: close\r\n\r\n{\"message\":\"no");
        setTimeout(() => socket.end(), 0);
      });
    });
    try {
      await withBase(`http://127.0.0.1:${portOf(server)}`, async () => {
        const envelope = await execute(["admin", "api-key", "create", "--body", "{\"name\":\"probe\"}"]);
        expect(method).toBe("POST");
        expect(envelope.ok).toBe(false);
        expect(envelope.status).toBeUndefined();
        expect(envelope.error).toMatchObject({
          code: "TRANSPORT",
          message: "An HTTP response was received before a later failure. The final result is not confirmed; do not replay the original request.",
          retryable: false,
        });
        expect(JSON.stringify(envelope)).not.toContain("No HTTP response was received.");
        expect(JSON.stringify(envelope)).not.toContain("outcome may be unknown");
        expect(JSON.stringify(envelope)).not.toMatch(/credential/i);
      });
    } finally {
      await closeServer(server);
    }
  });

  test("a POST 303 followed by a short 200 body is not success and is not replayable", async () => {
    let landMethod = "";
    const target = await listen((socket) => {
      let sent = false;
      socket.on("error", () => undefined);
      socket.on("data", (chunk: Buffer) => {
        if (!landMethod) landMethod = chunk.toString("utf8").split(" ")[0] ?? "";
        if (sent) return;
        sent = true;
        socket.write("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 40\r\nConnection: close\r\n\r\n{\"message\":\"no");
        setTimeout(() => socket.end(), 0);
      });
    });
    let redirectMethod = "";
    const redirector = await listen((socket) => {
      void readHttpRequest(socket).then((request) => {
        redirectMethod = request.method;
        socket.write(`HTTP/1.1 303 See Other\r\nLocation: http://127.0.0.1:${portOf(target)}/land\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
        socket.end();
      }).catch(() => socket.destroy());
    });
    try {
      await withBase(`http://127.0.0.1:${portOf(redirector)}`, async () => {
        const envelope = await execute(["admin", "api-key", "create", "--body", "{\"name\":\"probe\"}"]);
        expect(redirectMethod).toBe("POST");
        expect(landMethod).toBe("GET");
        expect(envelope.ok).toBe(false);
        expect(envelope.status).toBeUndefined();
        expect(envelope.error).toMatchObject({
          code: "TRANSPORT",
          message: "An HTTP response was received before a later failure. The final result is not confirmed; do not replay the original request.",
          retryable: false,
        });
        expect(JSON.stringify(envelope)).not.toContain("No HTTP response was received.");
        expect(JSON.stringify(envelope)).not.toContain("outcome may be unknown");
        expect(JSON.stringify(envelope)).not.toMatch(/credential/i);
      });
    } finally {
      await closeServer(redirector);
      await closeServer(target);
    }
  });
});

describe("url", () => {
  test("joins the API root and encodes path values", () => {
    expect(apiRoot("https://dagu.example")).toBe("https://dagu.example/api/v1");
    const operation = {
      operationId: "GetDAGDetails",
      method: "GET" as const,
      path: "/dags/{fileName}",
      tag: "dags",
      summary: "",
      parameters: [{ name: "fileName", location: "path" as const, required: true, description: "" }],
      bodyProperties: [],
      bodyRequired: false,
    };
    expect(buildUrl({ baseUrl: "https://dagu.example", operation, path: { fileName: "a b.yaml" }, query: { remoteNode: "worker-1" } })).toBe(
      "https://dagu.example/api/v1/dags/a%20b.yaml?remoteNode=worker-1",
    );
  });
});
