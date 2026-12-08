import {
  SandboxError,
  bytes,
  command as argv,
  duration,
  fromSandboxRuntime,
  quote,
  result,
  sandboxPath,
} from "@sandbox-sdk/core";
import type {
  Adapter,
  Capabilities,
  Code,
  Entry,
  Exec,
  Options,
  Result,
  Running,
  Sandbox,
  Spawn,
} from "@sandbox-sdk/core";

import { TuistClient, TuistError } from "./client.js";
import type {
  TuistCreateSandbox,
  TuistExecResult,
  TuistLogLine,
  TuistPlatform,
  TuistSandboxData,
  TuistStartCommand,
} from "./client.js";

export * from "./client.js";

/**
 * native Tuist objects exposed as `sandbox.raw`
 *
 * use `client` for lifecycle (pause, resume, extend, archive), detached command
 * stdin, presigned uploads, and members-only HTTPS ports on macOS sandboxes
 *
 * @example
 * await sandbox.raw.client.extend(sandbox.id, 3600)
 */
export type TuistRaw = Readonly<{
  /** REST client bound to the adapter's account and token */
  client: TuistClient;
  /** sandbox as Tuist answered when the adapter created or attached to it */
  sandbox: TuistSandboxData;
}>;

/** Tuist adapter configuration */
export type Tuist = Readonly<{
  /** account token with `account:sandboxes:write`; defaults to `TUIST_TOKEN` */
  token?: string;
  /** account handle that owns the sandboxes; defaults to `TUIST_ACCOUNT` */
  account?: string;
  /** Tuist server URL; defaults to `TUIST_URL`, then `https://tuist.dev` */
  url?: string;
  /** existing client, which takes precedence over token, account, url, and fetch */
  client?: TuistClient;
  /** fetch implementation used by the created client */
  fetch?: typeof fetch;
  /** `linux` (default) or `darwin`; `xcodeVersion`, `osVersion`, and `repository` imply `darwin` */
  platform?: TuistPlatform;
  /** sandbox template name; create input `template` wins */
  template?: string;
  /** macOS only: exact Xcode version such as `26.1.1` */
  xcodeVersion?: string;
  /** macOS only: macOS release such as `macos-27` */
  osVersion?: string;
  /** macOS only: `owner/name` GitHub repository whose ready snapshot the sandbox boots from */
  repository?: string;
  /** vCPUs of the shape: Linux 2, 4, or 8 (memory follows); macOS 8 */
  vcpus?: 2 | 4 | 8;
  /** memory of the shape: Linux 4096, 8192, or 16384; macOS 8192, 16384, or 24576 */
  memoryMb?: 4096 | 8192 | 16_384 | 24_576;
  /** workspace disk in GB, 1 to 100 */
  workspaceGb?: number;
  /** Linux only: vCPUs guaranteed while running */
  guaranteedVcpus?: number;
  /** default working directory, created on start; defaults to the guest's working directory */
  cwd?: string;
  /** environment applied to every normalized command; rejects `TUIST_TOKEN` */
  env?: Readonly<Record<string, string>>;
  /** what `stop()` does: delete (default), pause (resumable, kept 14 days), or detach (leave running) */
  stop?: "delete" | "detach" | "pause";
}>;

const provider = "tuist";

/** largest file chunk read through one buffered exec, well below its 1 MiB stdout cap after base64 */
const readChunk = 512 * 1024;

/** largest write sent inline in an exec command; larger writes go through a presigned upload */
const inlineWrite = 64 * 1024;

const missingExit = 44;

const name = /^[A-Za-z_][A-Za-z0-9_]*$/u;

const env = (key: string): string | undefined => {
  const value = (
    globalThis as { process?: { env?: Record<string, string | undefined> } }
  ).process?.env?.[key];
  return value === undefined || value.length === 0 ? undefined : value;
};

const darwin = (options: Tuist): boolean =>
  options.platform === "darwin" ||
  (options.platform === undefined &&
    (options.xcodeVersion !== undefined ||
      options.osVersion !== undefined ||
      options.repository !== undefined));

const capabilities = (options: Tuist): Capabilities => ({
  environment: "separate",
  fileStreaming: "buffered",
  files: true,
  ports: false,
  processExec: true,
  processSpawn: "separate",
  raw: darwin(options)
    ? { lifecycle: "dynamic", previews: "dynamic" }
    : { lifecycle: "dynamic" },
  snapshotCreate: false,
  snapshotDelete: false,
  snapshotRestore: false,
  snapshotSource: false,
  streaming: "separate",
});

const fail = (message: string, code: Code = "configuration"): never => {
  throw new SandboxError(message, { code, provider });
};

const codes: Readonly<Record<string, Code>> = {
  account_limit: "policy",
  allowance_exhausted: "policy",
  devices_unsupported: "unsupported",
  forbidden: "policy",
  guest_grant_exceeded: "policy",
  invalid_cwd: "configuration",
  invalid_parameters: "configuration",
  member_limit: "policy",
  node_timeout: "timeout",
  not_found: "not_found",
  platform_not_enabled: "policy",
  ports_unsupported: "unsupported",
  rate_limited: "policy",
};

const statusCode = (status: number): Code => {
  if (status === 401 || status === 403) {
    return "policy";
  }
  return status === 404 ? "not_found" : "provider";
};

/** swallow a best-effort cleanup failure */
const quietly = async (promise: Promise<unknown>): Promise<void> => {
  try {
    await promise;
  } catch {
    // best effort
  }
};

/** normalize a Tuist, abort, or network failure into a SandboxError */
const normalize = (error: unknown, feature: string): SandboxError => {
  if (error instanceof SandboxError) {
    return error;
  }
  if (error instanceof Error && error.name === "AbortError") {
    return new SandboxError("Operation aborted", {
      cause: error,
      code: "aborted",
      provider,
    });
  }
  if (error instanceof TuistError) {
    const code =
      (error.code === undefined ? undefined : codes[error.code]) ??
      statusCode(error.status);
    return new SandboxError(`${feature} failed: ${error.message}`, {
      cause: error,
      code,
      provider,
    });
  }
  return new SandboxError(`${feature} failed`, {
    cause: error,
    code: "provider",
    provider,
  });
};

const guard = async <Value>(
  feature: string,
  operation: () => Promise<Value>
): Promise<Value> => {
  try {
    return await operation();
  } catch (error) {
    throw normalize(error, feature);
  }
};

const checkEnv = (value: Readonly<Record<string, string>>): void => {
  for (const key of Object.keys(value)) {
    if (!name.test(key)) {
      fail(`Invalid environment variable name: ${key}`);
    }
    if (key === "TUIST_TOKEN") {
      fail(
        "Tuist credentials cannot be forwarded into sandbox env: TUIST_TOKEN"
      );
    }
  }
};

const credentials = (options: Tuist): void => {
  if (options.client === undefined) {
    if ((options.token ?? env("TUIST_TOKEN")) === undefined) {
      fail("Tuist token missing. Set TUIST_TOKEN or pass token.");
    }
    if ((options.account ?? env("TUIST_ACCOUNT")) === undefined) {
      fail("Tuist account missing. Set TUIST_ACCOUNT or pass account.");
    }
  }
};

const validate = (options: Tuist, input: Options): void => {
  credentials(options);
  if (
    options.platform === "linux" &&
    (options.xcodeVersion !== undefined ||
      options.osVersion !== undefined ||
      options.repository !== undefined)
  ) {
    fail("xcodeVersion, osVersion, and repository require platform darwin");
  }
  if (darwin(options) && options.guaranteedVcpus !== undefined) {
    fail("guaranteedVcpus is Linux only");
  }
  checkEnv(options.env ?? {});
  checkEnv(input.env ?? {});
  if (input.snapshot !== undefined) {
    fail("tuist does not support snapshot sources", "unsupported");
  }
  if (input.ports !== undefined && input.ports.length > 0) {
    fail("tuist does not support create-time ports", "unsupported");
  }
  if (input.metadata !== undefined && Object.keys(input.metadata).length > 0) {
    fail("tuist does not support sandbox metadata", "unsupported");
  }
  if (input.id !== undefined && input.timeout !== undefined) {
    fail(
      "timeout applies to new sandboxes; use raw.client.extend for an existing one"
    );
  }
};

const lifetime = (timeout: number | undefined): number | undefined => {
  const value = duration(timeout, provider);
  if (value === undefined) {
    return undefined;
  }
  const seconds = Math.ceil(value / 1000);
  if (seconds < 300 || seconds > 86_400) {
    fail("timeout must be between 5 minutes and 24 hours");
  }
  return seconds;
};

const body = (options: Tuist, input: Options): TuistCreateSandbox => {
  const template = input.template ?? options.template;
  const lifetimeSeconds = lifetime(input.timeout);
  return {
    platform: darwin(options) ? "darwin" : "linux",
    ...(template === undefined ? {} : { template }),
    ...(options.xcodeVersion === undefined
      ? {}
      : { xcode_version: options.xcodeVersion }),
    ...(options.osVersion === undefined
      ? {}
      : { os_version: options.osVersion }),
    ...(options.repository === undefined
      ? {}
      : { repository: options.repository }),
    ...(options.vcpus === undefined ? {} : { vcpus: options.vcpus }),
    ...(options.memoryMb === undefined ? {} : { memory_mb: options.memoryMb }),
    ...(options.workspaceGb === undefined
      ? {}
      : { workspace_gb: options.workspaceGb }),
    ...(options.guaranteedVcpus === undefined
      ? {}
      : { guaranteed_vcpus: options.guaranteedVcpus }),
    ...(lifetimeSeconds === undefined
      ? {}
      : { lifetime_seconds: lifetimeSeconds }),
  };
};

const decode = (value: string): Uint8Array => {
  const binary = atob(value.replaceAll(/\s/gu, ""));
  const output = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    output[index] = binary.codePointAt(index) ?? 0;
  }
  return output;
};

const encode = (value: Uint8Array): string => {
  let binary = "";
  for (let index = 0; index < value.length; index += 0x80_00) {
    binary += String.fromCodePoint(...value.subarray(index, index + 0x80_00));
  }
  return btoa(binary);
};

const parent = (path: string): string => {
  const index = path.lastIndexOf("/");
  return index <= 0 ? "/" : path.slice(0, index);
};

type Channel = "stderr" | "stdout";

/** replaying output streams, so callers may attach after output arrived */
const streams = () => {
  const chunks: { channel: Channel; value: Uint8Array }[] = [];
  const listeners = new Map<
    ReadableStreamDefaultController<Uint8Array>,
    Channel | "output"
  >();
  let closed = false;
  const create = (channel: Channel | "output") => {
    let active: ReadableStreamDefaultController<Uint8Array> | undefined;
    return new ReadableStream<Uint8Array>({
      cancel() {
        if (active !== undefined) {
          listeners.delete(active);
        }
      },
      start(controller) {
        active = controller;
        for (const chunk of chunks) {
          if (channel === "output" || channel === chunk.channel) {
            controller.enqueue(chunk.value);
          }
        }
        if (closed) {
          controller.close();
        } else {
          listeners.set(controller, channel);
        }
      },
    });
  };
  return {
    append(channel: Channel, value: Uint8Array) {
      chunks.push({ channel, value });
      for (const [controller, wanted] of listeners) {
        if (wanted === "output" || wanted === channel) {
          controller.enqueue(value);
        }
      }
    },
    close() {
      closed = true;
      for (const controller of listeners.keys()) {
        controller.close();
      }
      listeners.clear();
    },
    output: create("output"),
    stderr: create("stderr"),
    stdout: create("stdout"),
  };
};

const lines = async function* lines(
  response: Response
): AsyncGenerator<TuistLogLine> {
  if (response.body === null) {
    return;
  }
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    pending += decoder.decode(chunk, { stream: true });
    let index = pending.indexOf("\n");
    while (index !== -1) {
      const line = pending.slice(0, index).trim();
      pending = pending.slice(index + 1);
      if (line.length > 0) {
        yield JSON.parse(line) as TuistLogLine;
      }
      index = pending.indexOf("\n");
    }
  }
  const rest = (pending + decoder.decode()).trim();
  if (rest.length > 0) {
    yield JSON.parse(rest) as TuistLogLine;
  }
};

const retriable = (error: unknown): boolean =>
  error instanceof TypeError ||
  (error instanceof TuistError &&
    (error.status === 502 || error.status === 504));

const runtime = (
  client: TuistClient,
  data: TuistSandboxData,
  cwd: string,
  options: Tuist,
  createEnv: Readonly<Record<string, string>>
): Sandbox<TuistRaw> => {
  const { id } = data;
  const resolve = (path?: string): string => {
    const value = sandboxPath(cwd, path);
    return value.length > 1 && value.endsWith("/") ? value.slice(0, -1) : value;
  };

  const exec = async (
    script: string,
    run: Exec = {}
  ): Promise<TuistExecResult> => {
    const timeout = duration(run.timeout, provider);
    if (timeout !== undefined && (timeout < 1 || timeout > 600_000)) {
      fail(
        "Tuist exec timeout must be between 1 ms and 10 minutes; use spawn for longer commands"
      );
    }
    if (run.signal?.aborted) {
      throw normalize(
        Object.assign(new Error("aborted"), { name: "AbortError" }),
        "exec"
      );
    }
    return await guard("exec", () =>
      client.exec(
        id,
        {
          command: script,
          ...(timeout === undefined ? {} : { timeout_ms: timeout }),
        },
        run.signal
      )
    );
  };

  /** prefix a command with the sandbox env, the command env, and its working directory */
  const prelude = (run: Exec): string => {
    checkEnv(run.env ?? {});
    const exports = Object.entries({ ...createEnv, ...run.env }).map(
      ([key, value]) => `export ${key}=${quote(value)}`
    );
    return [...exports, `cd -- ${quote(resolve(run.cwd))} || exit`].join("\n");
  };

  const shell = async (command: string, run: Exec = {}): Promise<Result> => {
    const output = await exec(`${prelude(run)}\n${command}`, run);
    return result(output.exit_code, output.stdout, output.stderr);
  };

  const start = async (
    input: TuistStartCommand,
    run: Spawn = {}
  ): Promise<Running> => {
    checkEnv(run.env ?? {});
    const timeout = duration(run.timeout, provider);
    if (timeout !== undefined && (timeout < 1 || timeout > 21_600_000)) {
      fail("Tuist command timeout must be between 1 ms and 6 hours");
    }
    if (run.signal?.aborted) {
      throw normalize(
        Object.assign(new Error("aborted"), { name: "AbortError" }),
        "spawn"
      );
    }
    const request: TuistStartCommand = {
      ...input,
      cwd: resolve(run.cwd),
      env: { ...createEnv, ...run.env },
      id: crypto.randomUUID(),
      ...(timeout === undefined ? {} : { timeout_ms: timeout }),
    };
    const command = await guard("spawn", async () => {
      try {
        return await client.startCommand(id, request);
      } catch (error) {
        // the same id makes a replay answer the command the first request started
        if (retriable(error)) {
          return client.startCommand(id, request);
        }
        throw error;
      }
    });

    const pipe = streams();
    const encoder = new TextEncoder();
    let aborted = false;
    const cancel = () => {
      aborted = true;
      void quietly(client.cancelCommand(id, command.id));
    };
    run.signal?.addEventListener("abort", cancel, { once: true });

    const follow = async (): Promise<Result> => {
      const offsets = { stderr: 0, stdout: 0 };
      const text = { stderr: "", stdout: "" };
      try {
        // the server ends a stream after about 50 minutes; reconnect from the offsets
        for (;;) {
          const response = await client.commandLogs(id, command.id, {
            ...offsets,
          });
          for await (const line of lines(response)) {
            if (line.type === "stdout" || line.type === "stderr") {
              const value = line.data ?? "";
              text[line.type] += value;
              offsets[line.type] = line.offset ?? offsets[line.type];
              pipe.append(line.type, encoder.encode(value));
            } else if (line.type === "error") {
              throw new TuistError(
                line.message ?? "command log stream failed",
                500,
                line.code
              );
            } else {
              const code = line.exit_code ?? -1;
              if (line.status === "timed_out") {
                throw new SandboxError("Command timed out", {
                  cause: result(code, text.stdout, text.stderr),
                  code: "timeout",
                  provider,
                });
              }
              if (line.status === "cancelled") {
                if (aborted) {
                  throw new SandboxError("Operation aborted", {
                    cause: result(code, text.stdout, text.stderr),
                    code: "aborted",
                    provider,
                  });
                }
                return result(
                  line.exit_code ?? 143,
                  text.stdout,
                  text.stderr,
                  "SIGTERM"
                );
              }
              if (line.status === "lost") {
                throw new SandboxError(
                  "Command was lost without an exit code",
                  { code: "process", provider }
                );
              }
              return result(code, text.stdout, text.stderr);
            }
          }
        }
      } catch (error) {
        throw normalize(error, "spawn");
      } finally {
        run.signal?.removeEventListener("abort", cancel);
        pipe.close();
      }
    };

    const settled = follow();
    void quietly(settled);
    return {
      id: command.id,
      kill: async (signal?: string) => {
        if (signal !== undefined && signal !== "SIGTERM") {
          fail(
            `tuist does not support ${signal}; commands are cancelled with SIGTERM, then SIGKILL`,
            "unsupported"
          );
        }
        await guard("kill", () => client.cancelCommand(id, command.id));
      },
      output: pipe.output,
      result: settled,
      stderr: pipe.stderr,
      stdout: pipe.stdout,
    };
  };

  /** run a file script, mapping the missing-path exit code to `not_found` */
  const fileScript = async (
    feature: string,
    path: string,
    script: string
  ): Promise<string> => {
    const output = await exec(script);
    if (output.exit_code === missingExit) {
      fail(`${feature}: ${path} does not exist`, "not_found");
    }
    if (output.exit_code !== 0) {
      fail(
        `${feature} failed for ${path}: ${output.stderr.trim()}`,
        "provider"
      );
    }
    return output.stdout;
  };

  const chunk = async (path: string, index: number): Promise<Uint8Array> =>
    decode(
      await fileScript(
        "files.read",
        path,
        `[ -f ${quote(path)} ] || exit ${missingExit}\ndd if=${quote(path)} bs=${readChunk} skip=${index} count=1 2>/dev/null | base64`
      )
    );

  return fromSandboxRuntime<TuistRaw>({
    capabilities: capabilities(options),
    cwd,
    files: {
      exists: async (path) => {
        const target = resolve(path);
        const output = await exec(
          `[ -e ${quote(target)} ] || [ -L ${quote(target)} ]`
        );
        return output.exit_code === 0;
      },
      list: async (path) => {
        const target = resolve(path);
        const base = target === "/" ? "" : target;
        const stdout = await fileScript(
          "files.list",
          target,
          [
            `d=${quote(target)}`,
            `[ -d "$d" ] || exit ${missingExit}`,
            // GNU stat on Linux, BSD stat on macOS
            `if stat -c %s / >/dev/null 2>&1; then st() { stat -c '%s %Y' -- "$1"; }; else st() { stat -f '%z %m' -- "$1"; }; fi`,
            `cd -- "$d" || exit 1`,
            `for f in * .[!.]* ..?*; do [ -e "$f" ] || [ -L "$f" ] || continue; if [ -d "$f" ]; then k=d; else k=f; fi; set -- $(st "$f"); printf '%s\\0%s\\0%s\\0%s\\0' "$k" "$1" "$2" "$f"; done`,
          ].join("\n")
        );
        const fields = stdout.split("\0");
        const entries: Entry[] = [];
        for (let index = 0; index + 3 < fields.length; index += 4) {
          const [kind, size, modified, file] = fields.slice(index, index + 4);
          entries.push({
            kind: kind === "d" ? "directory" : "file",
            ...(Number.isNaN(Number(modified))
              ? {}
              : { modified: new Date(Number(modified) * 1000) }),
            path: `${base}/${file}`,
            ...(kind === "d" || Number.isNaN(Number(size))
              ? {}
              : { size: Number(size) }),
          });
        }
        return entries.toSorted((left, right) =>
          left.path.localeCompare(right.path)
        );
      },
      mkdir: async (path) => {
        const target = resolve(path);
        await fileScript("files.mkdir", target, `mkdir -p -- ${quote(target)}`);
      },
      read: async (path) => {
        const target = resolve(path);
        const first = await chunk(target, 0);
        let index = 1;
        return new ReadableStream<Uint8Array>({
          async pull(controller) {
            const next = await chunk(target, index);
            index += 1;
            if (next.length > 0) {
              controller.enqueue(next);
            }
            if (next.length < readChunk) {
              controller.close();
            }
          },
          start(controller) {
            if (first.length > 0) {
              controller.enqueue(first);
            }
            if (first.length < readChunk) {
              controller.close();
            }
          },
        });
      },
      remove: async (path) => {
        const target = resolve(path);
        await fileScript("files.remove", target, `rm -rf -- ${quote(target)}`);
      },
      write: async (path, input) => {
        const target = resolve(path);
        const value = await bytes(input);
        const payload =
          typeof value === "string" ? new TextEncoder().encode(value) : value;
        const directory = `mkdir -p -- ${quote(parent(target))}`;
        if (payload.byteLength <= inlineWrite) {
          await fileScript(
            "files.write",
            target,
            `${directory}\nprintf %s '${encode(payload)}' | base64 -d > ${quote(target)}`
          );
          return;
        }
        const upload = await guard("files.write", () =>
          client.createUpload(id)
        );
        const put = await guard("files.write", () =>
          (options.fetch ?? fetch)(upload.upload_url, {
            body: new Uint8Array(payload),
            method: "PUT",
          })
        );
        if (!put.ok) {
          fail(`files.write upload failed with ${put.status}`, "provider");
        }
        await fileScript(
          "files.write",
          target,
          `${directory}\ncurl -fsS --retry 3 -o ${quote(target)} ${quote(upload.download_url)}`
        );
      },
    },
    id,
    ports: {
      expose: () => fail("tuist does not support ports", "unsupported"),
    },
    process: {
      exec: (command, args, run) => shell(argv(command, args), run),
      shell,
      spawn: (command, args, run) => start({ args: args ?? [], command }, run),
      spawnShell: (command, run) => start({ command }, run),
    },
    provider,
    raw: { client, sandbox: data },
    snapshots: {
      create: () => fail("tuist does not support snapshots", "unsupported"),
      delete: () => fail("tuist does not support snapshots", "unsupported"),
      restore: () => fail("tuist does not support snapshots", "unsupported"),
    },
    stop: async () => {
      const mode = options.stop ?? "delete";
      if (mode === "detach") {
        return;
      }
      try {
        await (mode === "pause" ? client.pause(id) : client.deleteSandbox(id));
      } catch (error) {
        // a second stop finds the sandbox already gone
        if (!(error instanceof TuistError && error.status === 404)) {
          throw normalize(error, "stop");
        }
      }
    },
  });
};

/**
 * create a Tuist sandbox adapter for Linux or macOS sandboxes
 *
 * files go through buffered exec (base64, 512 KiB per read) and presigned
 * uploads for writes over 64 KiB; background commands stream stdout and stderr
 * separately; create input `id` attaches to an existing sandbox and `timeout`
 * sets its lifetime
 *
 * @example
 * import { withSandbox } from "@sandbox-sdk/core"
 * import { tuist } from "@sandbox-sdk/tuist"
 *
 * await withSandbox({ adapter: tuist({ platform: "darwin" }) }, (sandbox) =>
 *   sandbox.process.shell("xcodebuild -version")
 * )
 */
export const tuist = (options: Tuist = {}): Adapter<TuistRaw> => ({
  capabilities: capabilities(options),
  create: async (input = {}) => {
    validate(options, input);
    const createEnv = { ...options.env, ...input.env };
    const request = input.id === undefined ? body(options, input) : undefined;
    const client =
      options.client ??
      new TuistClient({
        account: options.account ?? env("TUIST_ACCOUNT") ?? "",
        token: options.token ?? env("TUIST_TOKEN") ?? "",
        ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
        url: options.url ?? env("TUIST_URL") ?? "https://tuist.dev",
      });
    const data = await guard("create", () =>
      input.id === undefined
        ? client.createSandbox(request)
        : client.getSandbox(input.id)
    );
    const target = input.cwd ?? options.cwd;
    try {
      const output = await guard("create", () =>
        client.exec(data.id, {
          command:
            target === undefined
              ? "pwd"
              : `mkdir -p -- ${quote(target)} && cd -- ${quote(target)} && pwd`,
        })
      );
      if (output.exit_code !== 0) {
        fail(`Could not prepare cwd: ${output.stderr.trim()}`, "provider");
      }
      return runtime(client, data, output.stdout.trim(), options, createEnv);
    } catch (error) {
      if (input.id === undefined) {
        await quietly(client.deleteSandbox(data.id));
      }
      throw error;
    }
  },
  provider,
});
