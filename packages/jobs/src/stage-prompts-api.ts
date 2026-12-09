import type { FastifyInstance } from "fastify";
import type { Services } from "./services.js";
import { listStagePrompts } from "./stage-prompts.js";
import { TOOLS } from "./tools.js";

/** The stage prompts this app runs its agent stages with, and the tools they can be given. Read-only. */
export function stagePromptsRoutes(app: FastifyInstance, { stagePromptsDir }: Services): void {
  app.get("/api/stage-prompts", async () => {
    const { prompts, errors } = listStagePrompts(stagePromptsDir);
    return {
      directory: stagePromptsDir,
      prompts: prompts.map(prompt => ({ id: prompt.id, name: prompt.name, description: prompt.description,
        harness: prompt.harness, model: prompt.model, tools: prompt.tools, skills: prompt.skills, permissions: prompt.permissions })),
      errors,
      tools: Object.values(TOOLS).map(tool => ({ id: tool.id, version: tool.version, description: tool.description })).sort((a, b) => a.id.localeCompare(b.id)),
    };
  });
}
