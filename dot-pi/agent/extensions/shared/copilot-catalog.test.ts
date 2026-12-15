import { expect, mock, test } from "bun:test";
import { COPILOT_IDE_HEADERS } from "./copilot-long-context";

mock.module("@earendil-works/pi-ai", () => ({
  getModelType: (model: { api: string }) => model.api,
}));
const { catalogModels } = await import("./copilot-catalog");

const baseUrl = "https://api.individual.githubcopilot.com";

function row(id: string, endpoint = "/responses") {
  return {
    id,
    name: `Live ${id}`,
    model_picker_enabled: true,
    supported_endpoints: [endpoint],
    capabilities: {
      type: "chat",
      supports: { tool_calls: true, vision: true, reasoning_effort: true },
      limits: { max_prompt_tokens: 272_000, max_context_window_tokens: 400_000, max_output_tokens: 128_000 },
    },
  };
}

function baseModel(overrides: Record<string, unknown> = {}) {
  return {
    id: "gpt-6.2-astra",
    name: "GPT-6.2 Astra",
    provider: "github-copilot",
    api: "openai-responses",
    baseUrl,
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
    contextWindow: 272_000,
    maxTokens: 128_000,
    headers: {
      "User-Agent": "GitHubCopilotChat/0.99.0",
      "Editor-Version": "vscode/1.999.0",
      "Editor-Plugin-Version": "copilot-chat/0.99.0",
      "Copilot-Integration-Id": "vscode-chat",
    },
    ...overrides,
  };
}

test("newly discovered models inherit Copilot IDE headers from base models", () => {
  const known = baseModel();
  const models = catalogModels({ data: [row("gpt-6.3-astra")] }, undefined, [known as never], baseUrl);
  const discovered = models.get("gpt-6.3-astra");
  expect(discovered?.headers).toEqual(known.headers);
  expect(discovered?.headers).not.toBe(known.headers);
});

test("newly discovered models fall back to COPILOT_IDE_HEADERS when base has none", () => {
  const models = catalogModels({ data: [row("gpt-6.3-astra")] }, undefined, [], baseUrl);
  expect(models.get("gpt-6.3-astra")?.headers).toEqual(COPILOT_IDE_HEADERS);
});

test("known models that switch API still keep IDE headers", () => {
  const known = baseModel({ id: "migrated-model", api: "openai-completions" });
  const models = catalogModels({ data: [row("migrated-model", "/responses")] }, undefined, [known as never], baseUrl);
  const migrated = models.get("migrated-model");
  expect(migrated?.api).toBe("openai-responses");
  expect(migrated?.headers).toEqual(known.headers);
});

test("preserves custom headers while filling missing IDE headers case-insensitively", () => {
  const custom = baseModel({
    id: "custom-model",
    headers: { "X-Custom": "kept", "editor-version": "vscode/custom" },
  });
  const models = catalogModels({ data: [row("custom-model")] }, undefined, [custom as never], baseUrl);
  expect(models.get("custom-model")?.headers).toEqual({
    "X-Custom": "kept",
    "editor-version": "vscode/custom",
    "User-Agent": COPILOT_IDE_HEADERS["User-Agent"],
    "Editor-Plugin-Version": COPILOT_IDE_HEADERS["Editor-Plugin-Version"],
    "Copilot-Integration-Id": COPILOT_IDE_HEADERS["Copilot-Integration-Id"],
  });
});
