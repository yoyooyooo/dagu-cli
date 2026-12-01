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

/** Bun 1.3 fetch uses Zig error names. Keep the public class on the POSIX token. */
const TRANSPORT_ALIAS: Readonly<Record<string, string>> = {
  ConnectionRefused: "ECONNREFUSED",
};

const canonicalTransport = (code: string): string => TRANSPORT_ALIAS[code] ?? code;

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
  if ("code" in cause && typeof cause.code === "string") {
    const code = canonicalTransport(cause.code);
    if (UNREACHABLE_TRANSPORT.has(code) || UNCERTAIN_TRANSPORT.has(code)) return code;
  }
  if ("name" in cause && cause.name === "TimeoutError") return "TIMEOUT";
  if ("name" in cause && cause.name === "AbortError") return "ABORT";
  return undefined;
};

const responseAlreadySeen = (cause: unknown): boolean =>
  typeof cause === "object" && cause !== null && "sawHttpResponse" in cause && cause.sawHttpResponse === true;

/** A later hop failed after at least one HTTP response, such as a redirect, was received. */
const laterHopFailure = (cause: unknown): Error =>
  Object.assign(new Error("A later request failed after an HTTP response."), { sawHttpResponse: true, cause });

/** Classify a fetch failure without echoing the raw exception or mentioning credentials. */
export const transportFailure = (cause: unknown): CliError => {
  if (cause instanceof CliError) return cause;
  const transport = transportToken(cause);
  if (responseAlreadySeen(cause)) {
    return new CliError({
      code: "TRANSPORT",
      message: "An HTTP response was received before a later failure. The final result is not confirmed; do not replay the original request.",
      retryable: false,
      transport,
    });
  }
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

const REDIRECT_LIMIT = 20;

const isRedirectStatus = (status: number): boolean => status === 301 || status === 302 || status === 303 || status === 307 || status === 308;

const deleteHeader = (headers: Record<string, string>, name: string): void => {
  for (const key of Object.keys(headers)) if (key.toLowerCase() === name) delete headers[key];
};

/** Match fetch: 303 becomes GET, and 301/302 rewrite only POST. */
const rewrittenMethod = (status: number, method: string): string => {
  if (status === 303 && method !== "GET" && method !== "HEAD") return "GET";
  if ((status === 301 || status === 302) && method === "POST") return "GET";
  return method;
};

const stripCrossOriginHeaders = (headers: Record<string, string>): void => {
  deleteHeader(headers, "authorization");
  deleteHeader(headers, "proxy-authorization");
  deleteHeader(headers, "cookie");
};

/**
 * Follow redirects in-process. Default fetch following hides the first response, so a refused
 * redirect target looks like the original request never received an HTTP response.
 */
const fetchFollowing = async (
  url: string,
  init: { readonly method: string; readonly headers: Record<string, string>; readonly body?: BodyInit; readonly signal: AbortSignal },
): Promise<Response> => {
  let current = url;
  let method = init.method;
  const headers = { ...init.headers };
  let body = init.body;
  let redirects = 0;
  for (;;) {
    let response: Response;
    try {
      response = await fetch(current, { method, headers, body, redirect: "manual", signal: init.signal });
    } catch (cause) {
      if (redirects > 0) throw laterHopFailure(cause);
      throw cause;
    }
    const location = response.headers.get("location");
    if (!isRedirectStatus(response.status) || !location) return response;
    if (redirects >= REDIRECT_LIMIT) throw laterHopFailure(new Error("The response redirected too many times."));
    let next: string;
    try {
      next = new URL(location, current).toString();
    } catch (cause) {
      throw laterHopFailure(cause);
    }
    await response.body?.cancel().catch(() => undefined);
    if (new URL(current).origin !== new URL(next).origin) stripCrossOriginHeaders(headers);
    const rewritten = rewrittenMethod(response.status, method);
    if (rewritten !== method) {
      method = rewritten;
      body = undefined;
      deleteHeader(headers, "content-type");
      deleteHeader(headers, "content-length");
    }
    current = next;
    redirects += 1;
  }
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
      const response = await fetchFollowing(url, {
        method: input.operation.method,
        headers,
        body: encoded?.body,
        signal: AbortSignal.any([signal, AbortSignal.timeout(input.timeoutMs)]),
      });
      let text: string;
      try {
        text = await response.text();
      } catch (cause) {
        // A definite HTTP error status is already known; a later body failure must not replace it.
        if (response.status >= 400) return { status: response.status, body: null };
        // 2xx/3xx was already seen. An incomplete body is not success and must not be replayed.
        throw laterHopFailure(cause);
      }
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
