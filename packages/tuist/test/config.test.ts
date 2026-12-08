import { afterAll, beforeAll, expect, test } from "bun:test";

import { create } from "@sandbox-sdk/core";

import { workflow } from "../../../test/workflow";
import { TuistClient, tuist } from "../src/index";
import { fakeTuist } from "./server";
import type { FakeTuist } from "./server";

let server: FakeTuist;

beforeAll(() => {
  server = fakeTuist();
});

afterAll(async () => {
  await server.close();
});

const adapter = (options: Parameters<typeof tuist>[0] = {}) =>
  tuist({
    account: server.account,
    token: server.token,
    url: server.url,
    ...options,
  });

const restore = (name: string, value: string | undefined): void => {
  if (value === undefined) {
    Reflect.deleteProperty(process.env, name);
    return;
  }
  process.env[name] = value;
};

test("tuist reports missing credentials before provider calls", async () => {
  const token = process.env.TUIST_TOKEN;
  const account = process.env.TUIST_ACCOUNT;
  process.env.TUIST_TOKEN = "";
  process.env.TUIST_ACCOUNT = "";
  let calls = 0;
  const counting = (() => {
    calls += 1;
    return Promise.resolve(new Response(null, { status: 500 }));
  }) as unknown as typeof fetch;

  try {
    await expect(
      create({ adapter: tuist({ fetch: counting }) })
    ).rejects.toMatchObject({ code: "configuration", provider: "tuist" });
    await expect(
      create({ adapter: tuist({ fetch: counting, token: "token" }) })
    ).rejects.toMatchObject({ code: "configuration", provider: "tuist" });
    expect(calls).toBe(0);
  } finally {
    restore("TUIST_TOKEN", token);
    restore("TUIST_ACCOUNT", account);
  }
});

test("tuist rejects options it cannot honor before creating a sandbox", async () => {
  const before = server.requests.length;
  for (const input of [
    { adapter: adapter({ env: { TUIST_TOKEN: "leak" } }) },
    { adapter: adapter(), env: { TUIST_TOKEN: "leak" } },
    { adapter: adapter(), env: { "bad name": "x" } },
    { adapter: adapter({ platform: "linux", xcodeVersion: "26.1.1" }) },
    { adapter: adapter({ guaranteedVcpus: 2, xcodeVersion: "26.1.1" }) },
    { adapter: adapter(), timeout: 60_000 },
    { adapter: adapter(), id: "existing", timeout: 600_000 },
  ]) {
    await expect(create(input)).rejects.toMatchObject({
      code: "configuration",
      provider: "tuist",
    });
  }
  for (const input of [
    { adapter: adapter(), snapshot: "snapshot" },
    { adapter: adapter(), ports: [3000] },
    { adapter: adapter(), metadata: { team: "a" } },
  ]) {
    await expect(create(input)).rejects.toMatchObject({
      code: "unsupported",
      provider: "tuist",
    });
  }
  expect(server.requests.length).toBe(before);
});

test("tuist sends macOS shape options as a darwin create", async () => {
  const bodies: unknown[] = [];
  const recording = ((url: string, init?: RequestInit) => {
    if (init?.method === "POST" && String(url).endsWith("/sandboxes")) {
      bodies.push(JSON.parse(String(init.body)));
    }
    return fetch(url, init);
  }) as unknown as typeof fetch;

  const sandbox = await create({
    adapter: adapter({
      fetch: recording,
      memoryMb: 16_384,
      repository: "tuist/tuist",
      vcpus: 8,
      xcodeVersion: "26.1.1",
    }),
    template: "macos",
    timeout: 1_800_000,
  });
  await sandbox.stop();

  expect(bodies).toEqual([
    {
      lifetime_seconds: 1800,
      memory_mb: 16_384,
      platform: "darwin",
      repository: "tuist/tuist",
      template: "macos",
      vcpus: 8,
      xcode_version: "26.1.1",
    },
  ]);
  expect(sandbox.capabilities.raw).toEqual({
    lifecycle: "dynamic",
    previews: "dynamic",
  });
});

test("tuist runs the shared workflow against the REST contract", async () => {
  const sandbox = await create({
    adapter: adapter(),
    cwd: "work",
    env: { SANDBOX_SDK_CREATE: "create-env" },
  });
  try {
    expect(sandbox.cwd.endsWith("/work")).toBe(true);
    const payload = await workflow(sandbox, {
      content: "hello from tuist",
      cwd: sandbox.cwd,
    });
    expect(payload.spawn?.stdoutStream).toBe("hello from tuist");
    expect(payload.spawn?.stderrStream).toBe("");
  } finally {
    await sandbox.stop();
  }
  expect(server.live()).not.toContain(sandbox.id);
});

test("tuist moves files larger than one exec through uploads and chunked reads", async () => {
  const sandbox = await create({ adapter: adapter() });
  try {
    // spans three 512 KiB read chunks and exceeds the 64 KiB inline write
    const data = new Uint8Array(1_200_000);
    for (let index = 0; index < data.length; index += 1) {
      data[index] = (index * 31 + 7) % 256;
    }
    const uploads = server.requests.filter((line) =>
      line.endsWith("/uploads")
    ).length;
    await sandbox.files.write("nested/dir/large.bin", data);
    expect(
      server.requests.filter((line) => line.endsWith("/uploads")).length
    ).toBe(uploads + 1);
    expect(await sandbox.files.read("nested/dir/large.bin")).toEqual(data);

    const exact = new Uint8Array(512 * 1024).fill(65);
    await sandbox.files.write("exact.bin", exact);
    const read = await sandbox.files.read("exact.bin");
    expect(read.byteLength).toBe(exact.byteLength);
    await sandbox.files.write("empty.txt", "");
    expect(await sandbox.files.text("empty.txt")).toBe("");
  } finally {
    await sandbox.stop();
  }
});

test("tuist lists hidden and spaced names and reports missing paths", async () => {
  const sandbox = await create({ adapter: adapter(), cwd: "list" });
  try {
    await sandbox.files.write("a file.txt", "12345");
    await sandbox.files.write(".hidden", "x");
    await sandbox.files.mkdir("sub dir");
    const entries = await sandbox.files.list();
    expect(
      entries.map(({ kind, path, size }) => ({ kind, path, size }))
    ).toEqual([
      { kind: "file", path: `${sandbox.cwd}/.hidden`, size: 1 },
      { kind: "file", path: `${sandbox.cwd}/a file.txt`, size: 5 },
      { kind: "directory", path: `${sandbox.cwd}/sub dir`, size: undefined },
    ]);
    expect(await sandbox.files.list("sub dir")).toEqual([]);
    await expect(sandbox.files.text("missing.txt")).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(sandbox.files.list("missing")).rejects.toMatchObject({
      code: "not_found",
    });
    expect(await sandbox.files.exists("missing.txt")).toBe(false);
    await sandbox.files.remove("sub dir");
    expect(await sandbox.files.exists("sub dir")).toBe(false);
  } finally {
    await sandbox.stop();
  }
});

test("tuist cancels background commands on kill and abort", async () => {
  const sandbox = await create({ adapter: adapter() });
  try {
    const killed = await sandbox.process.spawnShell(
      "echo started; sleep 30; echo never"
    );
    const reader = killed.stdout?.getReader();
    const first = await reader?.read();
    expect(new TextDecoder().decode(first?.value)).toBe("started\n");
    reader?.releaseLock();
    await killed.kill();
    const result = await killed.result;
    expect(result).toMatchObject({ ok: false, signal: "SIGTERM" });
    expect(result.stdout).toBe("started\n");
    await expect(killed.kill("SIGKILL")).rejects.toMatchObject({
      code: "unsupported",
    });

    const controller = new AbortController();
    const aborted = await sandbox.process.spawn("sleep", ["30"], {
      signal: controller.signal,
    });
    controller.abort();
    await expect(aborted.result).rejects.toMatchObject({ code: "aborted" });

    const timed = await sandbox.process.spawnShell("sleep 30", {
      timeout: 200,
    });
    await expect(timed.result).rejects.toMatchObject({ code: "timeout" });
  } finally {
    await sandbox.stop();
  }
});

test("tuist keeps ports and snapshots unsupported and stop idempotent", async () => {
  const sandbox = await create({ adapter: adapter({ platform: "linux" }) });
  await expect(sandbox.ports.expose(3000)).rejects.toMatchObject({
    code: "unsupported",
  });
  await expect(sandbox.snapshots.create()).rejects.toMatchObject({
    code: "unsupported",
  });
  await expect(sandbox.snapshots.restore("x")).rejects.toMatchObject({
    code: "unsupported",
  });
  await expect(
    sandbox.process.shell("true", { timeout: 700_000 })
  ).rejects.toMatchObject({ code: "configuration" });
  expect(sandbox.raw.client).toBeInstanceOf(TuistClient);
  expect(sandbox.raw.sandbox.id).toBe(sandbox.id);
  await sandbox.stop();
  await sandbox.stop();
});

test("tuist attaches to an existing sandbox by id and detaches on stop", async () => {
  const first = await create({ adapter: adapter({ stop: "detach" }) });
  await first.files.write("kept.txt", "kept");
  await first.stop();
  expect(server.live()).toContain(first.id);

  const attached = await create({ adapter: adapter(), id: first.id });
  expect(await attached.files.text(`${first.cwd}/kept.txt`)).toBe("kept");
  await attached.stop();
  expect(server.live()).not.toContain(first.id);

  await expect(
    create({ adapter: adapter(), id: "00000000-0000-0000-0000-000000000000" })
  ).rejects.toMatchObject({ code: "not_found", provider: "tuist" });
});
