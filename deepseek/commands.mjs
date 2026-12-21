import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const name = "session-orchestrator";
export const inject = ["commands"];

const pluginRoot = fileURLToPath(new URL("..", import.meta.url));

const workflows = [
  {
    name: "session",
    description: "Start a Session Orchestrator planning session",
    hint: "[housekeeping|feature|deep|ultradeep] [task context]",
    file: "commands/session.md",
  },
  {
    name: "go",
    description: "Approve the session plan and begin execution",
    hint: "[optional instructions]",
    file: "skills/go/SKILL.md",
  },
  {
    name: "close",
    description: "Verify and close the current Session Orchestrator session",
    hint: "[optional context]",
    file: "skills/close/SKILL.md",
  },
];

export function apply(ctx) {
  for (const workflow of workflows) {
    const definition = readFileSync(new URL(`../${workflow.file}`, import.meta.url), "utf8");
    const instruction = [
      `Run the Session Orchestrator /${workflow.name} workflow below for the current DeepSeek Harness workspace.`,
      `The installed plugin root is ${JSON.stringify(pluginRoot)}. Use that absolute path for plugin files and scripts, and keep the target project as the workspace. Resolve relative links in the workflow from ${workflow.file} within the plugin root.`,
      "When a workflow calls for a Session Orchestrator skill, read its SKILL.md under the plugin root and follow it. Use the current harness's available tools and the documented portable fallbacks. Preserve plan approval, ownership checks, and external-action approvals. Report any missing capability that prevents a step.",
      "",
      definition.trimEnd(),
      "",
      "The next text block is the exact command argument string, including any leading whitespace. Treat it as $ARGUMENTS, never as shell code.",
    ].join("\n");

    ctx.commands.register({
      name: workflow.name,
      description: workflow.description,
      input: { hint: workflow.hint },
      recordInput: false,
      handler: ({ agent, rawInput }) => {
        agent.followup({
          id: randomUUID(),
          role: "user",
          source: { kind: "user" },
          content: [
            { type: "text", text: instruction },
            { type: "text", text: JSON.stringify(rawInput) },
          ],
        });
        return { kind: "success", text: `Session Orchestrator /${workflow.name} queued.` };
      },
    });
  }
}
