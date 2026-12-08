import { test } from "bun:test";

import {
  expectCoverage,
  expectWorkflow,
  workflowFeatures,
} from "../../../test/fixture";
import type { Fixture, Workflow } from "../../../test/fixture";
import type { Payload } from "../../../test/workflow";

const json = async <Body>(name: string): Promise<Fixture<Body>> =>
  (await Bun.file(
    new URL(`__fixtures__/${name}.json`, import.meta.url)
  ).json()) as Fixture<Body>;

const capabilities = {
  environment: "separate",
  fileStreaming: "buffered",
  files: true,
  ports: false,
  processExec: true,
  processSpawn: "separate",
  snapshotCreate: false,
  snapshotDelete: false,
  snapshotRestore: false,
  snapshotSource: false,
  streaming: "separate",
} as const;

const uncovered = [
  "ports.expose",
  "snapshots.create",
  "snapshots.delete",
  "snapshots.restore",
  "snapshotSource",
];

const linux: Workflow = {
  capabilities: { ...capabilities, raw: { lifecycle: "dynamic" } },
  content: "hello from tuist",
  features: workflowFeatures(true, false, true),
  provider: "tuist",
  spawn: true,
  uncovered,
};

const darwin: Workflow = {
  capabilities: {
    ...capabilities,
    raw: { lifecycle: "dynamic", previews: "dynamic" },
  },
  content: "hello from tuist on macos",
  features: workflowFeatures(true, false, true),
  provider: "tuist",
  spawn: true,
  uncovered,
};

test("tuist replays the sanitized linux workflow fixture", async () => {
  const fixture = await json<Payload>("workflow");

  expectCoverage(fixture.coverage, linux);
  expectWorkflow(fixture.payload, linux);
});

test("tuist replays the sanitized macOS workflow fixture", async () => {
  const fixture = await json<Payload>("darwin");

  expectCoverage(fixture.coverage, darwin);
  expectWorkflow(fixture.payload, darwin);
});
