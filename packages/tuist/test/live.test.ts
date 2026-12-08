import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { create } from "@sandbox-sdk/core";

import { record, workflowFixture } from "../../../test/fixture";
import { workflow } from "../../../test/workflow";
import { tuist } from "../src/index";

const enabled = Boolean(process.env.TUIST_TOKEN && process.env.TUIST_ACCOUNT);
const live = enabled ? test : test.skip;
const darwinLive =
  enabled && process.env.TUIST_SKIP_DARWIN !== "1" ? test : test.skip;

const uncovered = [
  "ports.expose",
  "snapshots.create",
  "snapshots.delete",
  "snapshots.restore",
  "snapshotSource",
];

live("tuist runs a live linux sandbox workflow", async () => {
  const sandbox = await create({
    adapter: tuist({ platform: "linux" }),
    cwd: `/tmp/sandbox-sdk-${randomUUID()}`,
    env: { SANDBOX_SDK_CREATE: "create-env" },
    timeout: 900_000,
  });

  try {
    const payload = await workflow(sandbox, {
      content: "hello from tuist",
      cwd: sandbox.cwd,
    });
    await record(
      new URL("__fixtures__/workflow.json", import.meta.url),
      workflowFixture("tuist", payload, uncovered)
    );

    const large = new Uint8Array(1_200_000);
    for (let index = 0; index < large.length; index += 1) {
      large[index] = (index * 31 + 7) % 256;
    }
    await sandbox.files.write("large.bin", large);
    expect(await sandbox.files.read("large.bin")).toEqual(large);

    const running = await sandbox.process.spawnShell("echo started; sleep 120");
    await running.kill();
    expect(await running.result).toMatchObject({
      ok: false,
      signal: "SIGTERM",
    });

    await expect(sandbox.ports.expose(3000)).rejects.toMatchObject({
      code: "unsupported",
    });
    const native = await sandbox.raw.client.getSandbox(sandbox.id);
    expect(native.platform).toBe("linux");
  } finally {
    await sandbox.stop();
  }
});

darwinLive("tuist runs a live macOS sandbox workflow", async () => {
  const sandbox = await create({
    adapter: tuist({ platform: "darwin" }),
    cwd: `/tmp/sandbox-sdk-${randomUUID()}`,
    env: { SANDBOX_SDK_CREATE: "create-env" },
    timeout: 900_000,
  });

  try {
    const payload = await workflow(sandbox, {
      content: "hello from tuist on macos",
      cwd: sandbox.cwd,
    });
    await record(
      new URL("__fixtures__/darwin.json", import.meta.url),
      workflowFixture("tuist", payload, uncovered)
    );

    const xcode = await sandbox.process.exec("xcodebuild", ["-version"]);
    expect(xcode).toMatchObject({ code: 0, ok: true });
    expect(xcode.stdout).toContain("Xcode");

    // members-only HTTPS URL that viewers open after signing in to Tuist
    const exposed = await sandbox.raw.client.exposePort(sandbox.id, 3000);
    expect(exposed.url).toMatch(/^https:\/\//u);
    expect(exposed.visibility).toBe("members");
    await sandbox.raw.client.unexposePort(sandbox.id, 3000);
  } finally {
    await sandbox.stop();
  }
});
