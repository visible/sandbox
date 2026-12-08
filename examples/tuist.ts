import { withSandbox } from "@sandbox-sdk/core";
import { tuist } from "@sandbox-sdk/tuist";

export const run = (): Promise<string> =>
  withSandbox(
    {
      adapter: tuist({ platform: "darwin" }),
      cwd: "app",
      timeout: 1_800_000,
    },
    async (sandbox) => {
      await sandbox.files.write("message.txt", "hello from tuist");
      await sandbox.raw.client.extend(sandbox.id, 3600);

      const result = await sandbox.process.shell(
        "cat message.txt && xcodebuild -version"
      );
      return result.stdout;
    }
  );
