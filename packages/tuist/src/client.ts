import { TuistError } from "./error.js";

export { TuistError } from "./error.js";

/** sandbox platform Tuist boots */
export type TuistPlatform = "darwin" | "linux";

/** sandbox returned by the Tuist sandbox API */
export type TuistSandboxData = Readonly<{
  id: string;
  state: string;
  status?: string;
  platform?: TuistPlatform;
  template: string;
  template_tag?: string | null;
  vcpus: number;
  memory_mb: number;
  workspace_gb: number;
  guaranteed_vcpus?: number;
  hostname?: string | null;
  lifetime_seconds?: number | null;
  expires_at?: string | null;
  paused_at?: string | null;
  archived_at?: string | null;
  error_message?: string | null;
  inserted_at: string;
  updated_at: string;
}>;

/** body of `POST /api/accounts/:account/sandboxes` */
export type TuistCreateSandbox = Readonly<{
  platform?: TuistPlatform;
  template?: string;
  xcode_version?: string;
  os_version?: string;
  repository?: string;
  vcpus?: 2 | 4 | 8;
  memory_mb?: 4096 | 8192 | 16_384 | 24_576;
  workspace_gb?: number;
  guaranteed_vcpus?: number;
  lifetime_seconds?: number;
}>;

/** buffered result of `POST .../exec` */
export type TuistExecResult = Readonly<{
  exit_code: number;
  stdout: string;
  stderr: string;
}>;

/** body of `POST .../commands` */
export type TuistStartCommand = Readonly<{
  command: string;
  args?: readonly string[];
  env?: Readonly<Record<string, string>>;
  cwd?: string;
  stdin?: boolean;
  timeout_ms?: number;
  /** client-chosen id that makes a replayed start idempotent */
  id?: string;
}>;

/** detached command returned by the commands API */
export type TuistCommand = Readonly<{
  id: string;
  command: string;
  cwd?: string | null;
  stdin: boolean;
  status: "cancelled" | "exited" | "lost" | "running" | "timed_out";
  exit_code?: number | null;
  started_at: string;
  deadline_at: string;
  finished_at?: string | null;
}>;

/** one line of the ND-JSON command log stream */
export type TuistLogLine = Readonly<{
  type: "error" | "exit" | "stderr" | "stdout";
  data?: string;
  offset?: number;
  status?: TuistCommand["status"];
  exit_code?: number | null;
  message?: string;
  code?: string;
}>;

/** presigned upload returned by `POST .../uploads` */
export type TuistUpload = Readonly<{
  upload_url: string;
  download_url: string;
  expires_at: string;
}>;

/** members-only HTTPS exposure of a macOS sandbox port */
export type TuistExposedPort = Readonly<{
  id: string;
  port: number;
  url: string;
  visibility: string;
}>;

/** Tuist API connection settings */
export type TuistClientOptions = Readonly<{
  /** account token with the `account:sandboxes:write` scope */
  token: string;
  /** account handle that owns the sandboxes */
  account: string;
  /** Tuist server URL, `https://tuist.dev` by default */
  url?: string;
  /** fetch implementation, for proxies and tests */
  fetch?: typeof fetch;
}>;

type Method = "DELETE" | "GET" | "POST" | "PUT";

const errorBody = async (
  response: Response
): Promise<{ code?: string; message?: string }> => {
  try {
    const body = (await response.json()) as unknown;
    if (typeof body !== "object" || body === null) {
      return {};
    }
    const { code, message } = body as Record<string, unknown>;
    return {
      ...(typeof code === "string" ? { code } : {}),
      ...(typeof message === "string" ? { message } : {}),
    };
  } catch {
    return {};
  }
};

/**
 * REST client for Tuist's sandbox API under `/api/accounts/:account/sandboxes`
 *
 * every method maps to one endpoint; the adapter exposes it as `sandbox.raw.client`
 */
export class TuistClient {
  /** account handle that owns the sandboxes */
  readonly account: string;
  /** Tuist server URL without a trailing slash */
  readonly url: string;
  readonly #token: string;
  readonly #fetch: typeof fetch;

  constructor(options: TuistClientOptions) {
    this.account = options.account;
    this.url = (options.url ?? "https://tuist.dev").replace(/\/+$/u, "");
    this.#token = options.token;
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  /** send an authenticated request below the account's sandboxes path and fail on non-2xx answers */
  async request(
    method: Method,
    path: string,
    body?: unknown,
    signal?: AbortSignal
  ): Promise<Response> {
    const headers: Record<string, string> = {
      accept: "application/json",
      authorization: `Bearer ${this.#token}`,
    };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
    }
    const response = await this.#fetch(
      `${this.url}/api/accounts/${encodeURIComponent(this.account)}/sandboxes${path}`,
      {
        headers,
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        ...(signal === undefined ? {} : { signal }),
      }
    );
    if (response.ok) {
      return response;
    }
    const { code, message } = await errorBody(response);
    const retry = Number(response.headers.get("retry-after"));
    throw new TuistError(
      message ?? `Tuist answered ${response.status}`,
      response.status,
      code,
      Number.isFinite(retry) && retry > 0 ? retry : undefined
    );
  }

  async #json<Value>(
    method: Method,
    path: string,
    body?: unknown,
    signal?: AbortSignal
  ): Promise<Value> {
    const response = await this.request(method, path, body, signal);
    return (await response.json()) as Value;
  }

  /** boot a sandbox and answer once it runs */
  createSandbox(input: TuistCreateSandbox = {}): Promise<TuistSandboxData> {
    return this.#json("POST", "", input);
  }

  /** read one sandbox */
  getSandbox(id: string): Promise<TuistSandboxData> {
    return this.#json("GET", `/${id}`);
  }

  /** list the account's sandboxes, newest first */
  listSandboxes(): Promise<{ sandboxes: readonly TuistSandboxData[] }> {
    return this.#json("GET", "");
  }

  /** run a buffered `/bin/bash -lc` command; output is capped at 1 MiB per stream */
  exec(
    id: string,
    input: Readonly<{ command: string; timeout_ms?: number }>,
    signal?: AbortSignal
  ): Promise<TuistExecResult> {
    return this.#json("POST", `/${id}/exec`, input, signal);
  }

  /** start a detached command */
  startCommand(id: string, input: TuistStartCommand): Promise<TuistCommand> {
    return this.#json("POST", `/${id}/commands`, input);
  }

  /** list the sandbox's 100 most recent commands */
  listCommands(id: string): Promise<{ commands: readonly TuistCommand[] }> {
    return this.#json("GET", `/${id}/commands`);
  }

  /** read a command, optionally waiting up to 50 seconds for it to end */
  getCommand(
    id: string,
    command: string,
    waitSeconds?: number
  ): Promise<TuistCommand> {
    const query =
      waitSeconds === undefined ? "" : `?wait_seconds=${waitSeconds}`;
    return this.#json("GET", `/${id}/commands/${command}${query}`);
  }

  /** open the ND-JSON log stream of a command from byte offsets */
  commandLogs(
    id: string,
    command: string,
    offsets: Readonly<{ stdout: number; stderr: number }>,
    signal?: AbortSignal
  ): Promise<Response> {
    return this.request(
      "GET",
      `/${id}/commands/${command}/logs?stdout_offset=${offsets.stdout}&stderr_offset=${offsets.stderr}`,
      undefined,
      signal
    );
  }

  /** append base64 data to a command started with `stdin: true` */
  writeStdin(
    id: string,
    command: string,
    input: Readonly<{ data?: string; close?: boolean; offset?: number }>
  ): Promise<TuistCommand> {
    return this.#json("POST", `/${id}/commands/${command}/stdin`, input);
  }

  /** SIGTERM the command's process group, then SIGKILL after five seconds */
  cancelCommand(id: string, command: string): Promise<TuistCommand> {
    return this.#json("POST", `/${id}/commands/${command}/cancel`);
  }

  /** presign an upload: PUT to `upload_url`, then GET `download_url` from inside the sandbox */
  createUpload(id: string): Promise<TuistUpload> {
    return this.#json("POST", `/${id}/uploads`);
  }

  /** pause the sandbox to its node's disk */
  pause(id: string): Promise<TuistSandboxData> {
    return this.#json("POST", `/${id}/pause`);
  }

  /** resume a paused or archived sandbox */
  resume(id: string): Promise<TuistSandboxData> {
    return this.#json("POST", `/${id}/resume`);
  }

  /** restart the sandbox's lifetime from now */
  extend(id: string, lifetimeSeconds?: number): Promise<TuistSandboxData> {
    return this.#json(
      "POST",
      `/${id}/extend`,
      lifetimeSeconds === undefined ? {} : { lifetime_seconds: lifetimeSeconds }
    );
  }

  /** queue the paused sandbox's disks for object storage */
  archive(id: string): Promise<TuistSandboxData> {
    return this.#json("POST", `/${id}/archive`);
  }

  /** delete the sandbox */
  async deleteSandbox(id: string): Promise<void> {
    await this.request("DELETE", `/${id}`);
  }

  /** expose a macOS sandbox port at a members-only HTTPS URL that viewers open after signing in to Tuist */
  exposePort(id: string, port: number): Promise<TuistExposedPort> {
    return this.#json("PUT", `/${id}/ports/${port}`);
  }

  /** list a sandbox's exposed ports */
  listPorts(id: string): Promise<{ ports: readonly TuistExposedPort[] }> {
    return this.#json("GET", `/${id}/ports`);
  }

  /** revoke a port's HTTPS URL and browser sessions */
  async unexposePort(id: string, port: number): Promise<void> {
    await this.request("DELETE", `/${id}/ports/${port}`);
  }
}
