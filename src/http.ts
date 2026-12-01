import { Effect } from "effect";
import { apiRoot } from "./config.ts";
import { CliError } from "./errors.ts";
import type { Operation } from "./openapi.ts";

const UNREACHABLE_TRANSPORT = new Set([
  "ECONNREFUSED",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EAI_NONAME",
  "ENETDOWN",
  "EHOSTDOWN",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
]);

const UNCERTAIN_TRANSPORT = new Set([
  "TIMEOUT",
  "ABORT",
  "ECONNRESET",
  "ECONNABORTED",
  "EPIPE",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "UNKNOWN",
]);

const transportToken = (cause: unknown): string => {
  const direct = readTransportToken(cause);
  if (direct) return direct;
  if (typeof cause === "object" && cause !== null && "cause" in cause) {
    const nested = readTransportToken(cause.cause);
    if (nested) return nested;
  }
  return "UNKNOWN";
};

const readTransportToken = (cause: unknown): string | undefined => {
  if (typeof cause !== "object" || cause === null) return undefined;
  if ("code" in cause && typeof cause.code === "string" && (UNREACHABLE_TRANSPORT.has(cause.code) || UNCERTAIN_TRANSPORT.has(cause.code))) {
    return cause.code;
  }
  if ("name" in cause && cause.name === "TimeoutError") return "TIMEOUT";
  if ("name" in cause && cause.name === "AbortError") return "ABORT";
  return undefined;
};

/** Classify a fetch failure without echoing the raw exception or mentioning credentials. */
export const transportFailure = (cause: unknown): CliError => {
  if (cause instanceof CliError) return cause;
  const transport = transportToken(cause);
  const unreachable = UNREACHABLE_TRANSPORT.has(transport);
  return new CliError({
    code: "TRANSPORT",
    message: unreachable
      ? `Target is unreachable (${transport}). No HTTP response was received.`
      : "Request failed before a confirmed HTTP result. The outcome may be unknown.",
    retryable: true,
    transport,
  });
};

export type CallInput = {
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly operation: Operation;
  readonly path: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, unknown>>;
  readonly body: unknown;
  readonly bodyKind: "json" | "form" | "bytes" | "none";
  readonly headers: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
};

const encode = (value: unknown): string => {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
};

const encodeBody = (input: Pick<CallInput, "body" | "bodyKind" | "operation">): { readonly contentType: string; readonly body: BodyInit } | undefined => {
  if (input.body === undefined || input.operation.method === "GET" || input.bodyKind === "none") return undefined;
  if (input.bodyKind === "bytes") {
    if (!(input.body instanceof Uint8Array)) throw new CliError({ code: "USAGE", message: "This command requires --body-file.", retryable: false });
    const copy = new ArrayBuffer(input.body.byteLength);
    new Uint8Array(copy).set(input.body);
    return { contentType: "application/octet-stream", body: new Blob([copy]) };
  }
  if (input.bodyKind === "form") {
    if (input.body === null || typeof input.body !== "object" || Array.isArray(input.body)) {
      throw new CliError({ code: "USAGE", message: "Form commands require --body as a JSON object.", retryable: false });
    }
    const form = new URLSearchParams();
    for (const [key, value] of Object.entries(input.body)) form.set(key, encode(value));
    return { contentType: "application/x-www-form-urlencoded", body: form };
  }
  return { contentType: "application/json", body: JSON.stringify(input.body) };
};

export const buildUrl = (input: Pick<CallInput, "baseUrl" | "operation" | "path" | "query">): string => {
  let path = input.operation.path;
  for (const parameter of input.operation.parameters) {
    if (parameter.location !== "path") continue;
    const value = input.path[parameter.name];
    if (value === undefined) throw new CliError({ code: "USAGE", message: `Missing path parameter ${parameter.name}.`, retryable: false });
    path = path.replaceAll(`{${parameter.name}}`, encodeURIComponent(value));
  }
  if (path.includes("{")) throw new CliError({ code: "USAGE", message: `Unresolved path parameter in ${input.operation.path}.`, retryable: false });
  const url = new URL(apiRoot(input.baseUrl) + path);
  for (const [key, value] of Object.entries(input.query)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const item of value) url.searchParams.append(key, encode(item));
    } else {
      url.searchParams.set(key, encode(value));
    }
  }
  return url.toString();
};

export const callOperation = (input: CallInput): Effect.Effect<{ readonly status: number; readonly body: unknown }, CliError> =>
  Effect.tryPromise({
    try: async (signal) => {
      const url = buildUrl(input);
      const encoded = encodeBody(input);
      const headers: Record<string, string> = { accept: "application/json", ...input.headers };
      if (input.apiKey && !headers.authorization && !headers.Authorization) headers.authorization = `Bearer ${input.apiKey}`;
      if (encoded) headers["content-type"] = encoded.contentType;
      const response = await fetch(url, {
        method: input.operation.method,
        headers,
        body: encoded?.body,
        signal: AbortSignal.any([signal, AbortSignal.timeout(input.timeoutMs)]),
      });
      const text = await response.text();
      let body: unknown = text;
      if (text) {
        try {
          body = JSON.parse(text);
        } catch {
          body = text;
        }
      } else {
        body = null;
      }
      const secrets = [input.apiKey, input.headers.authorization?.replace(/^Bearer /, ""), input.headers["x-dagu-signature"]]
        .filter((value): value is string => Boolean(value));
      const redact = (value: unknown): unknown => {
        if (typeof value === "string") return secrets.reduce((text, secret) => text.replaceAll(secret, "[redacted]"), value);
        if (Array.isArray(value)) return value.map(redact);
        if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [redact(key), redact(item)]));
        return value;
      };
      return { status: response.status, body: redact(body) };
    },
    catch: (cause) => transportFailure(cause),
  });
