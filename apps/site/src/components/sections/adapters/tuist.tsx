import { CodeBlock } from "@/components/code-block";
import { Heading } from "@/components/heading";
import { PropAccordionItem } from "@/components/prop-accordion-item";
import { Accordion } from "@/components/ui/accordion";

const TUIST_EXAMPLE = `import { create } from "@sandbox-sdk/core";
import { tuist } from "@sandbox-sdk/tuist";

const sandbox = await create({
  adapter: tuist({ platform: "darwin", xcodeVersion: "26.1.1" }),
  cwd: "app",
  timeout: 1_800_000,
});`;

export const Tuist = () => (
  <section>
    <Heading as="h3" id="adapter-tuist">
      Tuist
    </Heading>
    <p>
      Linux and macOS sandbox VMs through Tuist's sandbox REST API. Set{" "}
      <code>platform: "darwin"</code> for a Mac with Xcode;{" "}
      <code>xcodeVersion</code>, <code>osVersion</code>, and{" "}
      <code>repository</code> imply it. With <code>repository</code>, the Mac
      boots from that repository's ready snapshot with the default branch cloned
      and built.
    </p>
    <p>
      Files go through Tuist's buffered exec: reads move 512 KiB per call, so
      file streaming is buffered, and writes over 64 KiB go through a presigned
      upload. <code>exec()</code> and <code>shell()</code> run bounded commands
      up to 10 minutes; <code>spawn()</code> starts detached commands and
      streams stdout and stderr separately. Create-time <code>env</code> is
      applied to every command, and <code>timeout</code> sets the sandbox
      lifetime.
    </p>
    <CodeBlock code={TUIST_EXAMPLE} lang="ts" />
    <p>
      Ports and snapshots are not normalized. macOS ports are exposed through{" "}
      <code>raw.client.exposePort()</code> at members-only HTTPS URLs that
      viewers open after signing in to Tuist in a browser. Pause, resume,
      extend, archive, command stdin, and uploads are on <code>raw.client</code>
      .
    </p>
    <div className="flex flex-col gap-2">
      <Heading as="h4" id="adapter-tuist-options">
        Options
      </Heading>
      <Accordion className="rounded-md border-dotted" type="multiple">
        <PropAccordionItem name="token" status="optional" value="token">
          <p>
            Account token with the <code>account:sandboxes:write</code> scope.
            Defaults to <code>TUIST_TOKEN</code>. Set <code>account</code> or{" "}
            <code>TUIST_ACCOUNT</code> to the handle that owns the sandboxes.
          </p>
        </PropAccordionItem>
        <PropAccordionItem name="platform" status="optional" value="platform">
          <p>
            <code>linux</code> (default) or <code>darwin</code>. Shape options
            are <code>vcpus</code>, <code>memoryMb</code>,{" "}
            <code>workspaceGb</code>, and on Linux <code>guaranteedVcpus</code>.
          </p>
        </PropAccordionItem>
        <PropAccordionItem name="stop" status="optional" value="stop">
          <p>
            <code>delete</code> (default), <code>pause</code> to keep a
            resumable sandbox, or <code>detach</code> to leave it running.
          </p>
        </PropAccordionItem>
      </Accordion>
    </div>
  </section>
);
