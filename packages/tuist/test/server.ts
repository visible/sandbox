import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * local stand-in for Tuist's sandbox REST API, following
 * server/lib/tuist_web/controllers/api/sandboxes_controller.ex
 *
 * the guest is a temporary directory on this machine and commands run with
 * `/bin/bash -lc`, so the adapter's shell scripts run for real
 */

interface Command {
  id: string;
  child: ChildProcess;
  stdout: string;
  stderr: string;
  status: "cancelled" | "exited" | "running" | "timed_out";
  exitCode: number | null;
  cancelled: boolean;
  done: Promise<void>;
}

interface Guest {
  id: string;
  home: string;
  commands: Map<string, Command>;
}

type Body = Record<string, unknown>;

export type FakeTuist = Readonly<{
  url: string;
  account: string;
  token: string;
  /** every request the adapter sent, as `METHOD /path` */
  requests: string[];
  /** sandboxes that were created and not deleted */
  live(): readonly string[];
  close(): Promise<void>;
}>;

const json = (value: unknown, status = 200): Response =>
  Response.json(value, { status });

const error = (status: number, code: string, message: string): Response =>
  json({ code, message }, status);

const sandbox = (guest: Guest, platform = "linux") => ({
  id: guest.id,
  inserted_at: new Date().toISOString(),
  memory_mb: 4096,
  platform,
  state: "running",
  status: "idle",
  template: "default",
  updated_at: new Date().toISOString(),
  vcpus: 2,
  workspace_gb: 20,
});

const run = (
  home: string,
  argv: readonly string[],
  env: Readonly<Record<string, string>> = {},
  cwd = home
): ChildProcess =>
  spawn(argv[0] ?? "/bin/bash", argv.slice(1), {
    cwd,
    detached: true,
    env: { HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });

const closed = async (child: ChildProcess): Promise<number | null> => {
  const [code] = (await once(child, "close")) as [number | null];
  return code;
};

const exec = async (guest: Guest, script: string, timeout = 60_000) => {
  const child = run(guest.home, ["/bin/bash", "-lc", script]);
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), timeout);
  const code = await closed(child);
  clearTimeout(timer);
  return { exit_code: code ?? 137, stderr, stdout };
};

const finish = async (command: Command, timeout: number): Promise<void> => {
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    process.kill(-(command.child.pid ?? 0), "SIGKILL");
  }, timeout);
  const code = await closed(command.child);
  clearTimeout(timer);
  command.exitCode = code ?? (command.cancelled ? 143 : 137);
  if (command.cancelled) {
    command.status = "cancelled";
  } else if (timedOut) {
    command.status = "timed_out";
  } else {
    command.status = "exited";
  }
};

const start = (guest: Guest, body: Body): Command => {
  const id = typeof body.id === "string" ? body.id : randomUUID();
  const existing = guest.commands.get(id);
  if (existing !== undefined) {
    return existing;
  }
  const args = Array.isArray(body.args) ? (body.args as string[]) : undefined;
  const argv =
    args === undefined
      ? ["/bin/bash", "-l", "-c", String(body.command)]
      : [String(body.command), ...args];
  const command: Command = {
    cancelled: false,
    child: run(
      guest.home,
      argv,
      (body.env ?? {}) as Record<string, string>,
      typeof body.cwd === "string" ? body.cwd : guest.home
    ),
    done: Promise.resolve(),
    exitCode: null,
    id,
    status: "running",
    stderr: "",
    stdout: "",
  };
  command.child.stdout?.on("data", (chunk: Buffer) => {
    command.stdout += chunk.toString();
  });
  command.child.stderr?.on("data", (chunk: Buffer) => {
    command.stderr += chunk.toString();
  });
  command.done = finish(
    command,
    typeof body.timeout_ms === "number" ? body.timeout_ms : 3_600_000
  );
  guest.commands.set(id, command);
  return command;
};

const serialize = (command: Command) => ({
  command: "redacted",
  deadline_at: new Date().toISOString(),
  exit_code: command.exitCode,
  id: command.id,
  started_at: new Date().toISOString(),
  status: command.status,
  stdin: false,
});

/** new output since the offsets as ND-JSON lines, with `exit` once finished */
const delta = (
  command: Command,
  offsets: { stdout: number; stderr: number }
): unknown[] => {
  const lines: unknown[] = [];
  for (const type of ["stdout", "stderr"] as const) {
    const output = Buffer.from(command[type]);
    if (output.length > offsets[type]) {
      lines.push({
        data: output.subarray(offsets[type]).toString(),
        offset: output.length,
        type,
      });
      offsets[type] = output.length;
    }
  }
  return lines;
};

/** stream ND-JSON the way the server does: chunks of new output, then `exit` */
const logs = (command: Command, offsets: { stdout: number; stderr: number }) =>
  new ReadableStream<Uint8Array>({
    async pull(controller) {
      const encoder = new TextEncoder();
      // a pull that enqueues nothing is not called again, so wait for output here
      for (;;) {
        const finished = command.status !== "running";
        const lines = delta(command, offsets);
        if (finished) {
          lines.push({
            exit_code: command.exitCode,
            status: command.status,
            type: "exit",
          });
        }
        for (const line of lines) {
          controller.enqueue(encoder.encode(`${JSON.stringify(line)}\n`));
        }
        if (finished) {
          controller.close();
          return;
        }
        if (lines.length > 0) {
          return;
        }
        await Promise.race([command.done, Bun.sleep(50)]);
      }
    },
  });

const commands = (guest: Guest, body: Body, url: URL, path: string[]) => {
  const [commandId, action] = path;
  if (commandId === undefined) {
    return json(serialize(start(guest, body)), 202);
  }
  const command = guest.commands.get(commandId);
  if (command === undefined) {
    return error(404, "not_found", "Command not found.");
  }
  if (action === "logs") {
    return new Response(
      logs(command, {
        stderr: Number(url.searchParams.get("stderr_offset") ?? 0),
        stdout: Number(url.searchParams.get("stdout_offset") ?? 0),
      }),
      { headers: { "content-type": "application/x-ndjson" } }
    );
  }
  if (action === "cancel" && command.status === "running") {
    command.cancelled = true;
    process.kill(-(command.child.pid ?? 0), "SIGTERM");
  }
  return json(serialize(command));
};

const kill = async (guest: Guest): Promise<void> => {
  for (const command of guest.commands.values()) {
    command.child.kill("SIGKILL");
  }
  await rm(guest.home, { force: true, recursive: true });
};

export const fakeTuist = (): FakeTuist => {
  const account = "acme";
  const token = `tuist_${randomUUID()}`;
  const prefix = `/api/accounts/${account}/sandboxes`;
  const guests = new Map<string, Guest>();
  const blobs = new Map<string, ArrayBuffer>();
  const requests: string[] = [];

  const blob = async (request: Request, key: string): Promise<Response> => {
    if (request.method === "PUT") {
      blobs.set(key, await request.arrayBuffer());
      return new Response(null, { status: 200 });
    }
    const value = blobs.get(key);
    return value === undefined
      ? new Response(null, { status: 404 })
      : new Response(value);
  };

  const guestRoute = async (
    guest: Guest,
    request: Request,
    body: Body,
    url: URL,
    [action, ...rest]: string[]
  ): Promise<Response> => {
    switch (action) {
      case undefined: {
        if (request.method !== "DELETE") {
          return json(sandbox(guest));
        }
        guests.delete(guest.id);
        await kill(guest);
        return new Response(null, { status: 204 });
      }
      case "exec": {
        const timeout =
          typeof body.timeout_ms === "number" ? body.timeout_ms : undefined;
        return json(await exec(guest, String(body.command), timeout));
      }
      case "uploads": {
        const key = `${url.origin}/blobs/${randomUUID()}`;
        return json({
          download_url: key,
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          upload_url: key,
        });
      }
      case "pause": {
        return json({ ...sandbox(guest), state: "paused" });
      }
      case "commands": {
        return commands(guest, body, url, rest);
      }
      default: {
        return error(404, "not_found", "Not found.");
      }
    }
  };

  const route = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    requests.push(`${request.method} ${url.pathname}`);
    if (url.pathname.startsWith("/blobs/")) {
      return blob(request, url.pathname.slice(7));
    }
    if (!url.pathname.startsWith(prefix)) {
      return error(404, "not_found", "Not found.");
    }
    if (request.headers.get("authorization") !== `Bearer ${token}`) {
      return error(401, "unauthorized", "Unauthorized.");
    }
    const rest = url.pathname
      .slice(prefix.length)
      .replaceAll(/^\/+|\/+$/gu, "");
    const [id, ...path] = rest === "" ? [] : rest.split("/");
    const body =
      request.method === "POST" || request.method === "PUT"
        ? ((await request.json().catch(() => ({}))) as Body)
        : {};
    if (id === undefined && request.method === "POST") {
      const guest: Guest = {
        commands: new Map(),
        home: await mkdtemp(join(tmpdir(), "fake-tuist-")),
        id: randomUUID(),
      };
      guests.set(guest.id, guest);
      return json(sandbox(guest, String(body.platform ?? "linux")), 201);
    }
    const guest = guests.get(id ?? "");
    if (guest === undefined) {
      return error(404, "not_found", "The sandbox was not found.");
    }
    return guestRoute(guest, request, body, url, path);
  };

  const server = Bun.serve({ fetch: route, hostname: "127.0.0.1", port: 0 });

  return {
    account,
    close: async () => {
      await Promise.all([...guests.values()].map(kill));
      await server.stop(true);
    },
    live: () => [...guests.keys()],
    requests,
    token,
    url: server.url.origin,
  };
};
