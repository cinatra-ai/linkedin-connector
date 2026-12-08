import { describe, it, expect } from "vitest";

import { registerLinkedInPrimitives } from "../mcp/registry";

// cinatra#5102: a registration declares how the chat shows a call of the tool
// as a step. `linkedin_post_publish` declares the label the chat shows when a call
// completes, and no other tool of this connector declares a chat step.
describe("linkedin_post_publish declares its chat step (cinatra#5102)", () => {
  function registeredConfigs(): Map<string, Record<string, unknown>> {
    const configs = new Map<string, Record<string, unknown>>();
    const server = {
      registerTool: (name: string, config: Record<string, unknown>) => {
        configs.set(name, config);
      },
    } as unknown as Parameters<typeof registerLinkedInPrimitives>[0];
    registerLinkedInPrimitives(server);
    return configs;
  }

  it("registers linkedin_post_publish with chatStep { label: \"LinkedIn post published\" }", () => {
    const config = registeredConfigs().get("linkedin_post_publish");
    expect(config).toBeDefined();
    expect(config!.chatStep).toEqual({ label: "LinkedIn post published" });
  });

  it("declares a chat step on linkedin_post_publish only", () => {
    const declared = [...registeredConfigs()]
      .filter(([, config]) => "chatStep" in config)
      .map(([name]) => name);
    expect(declared).toEqual(["linkedin_post_publish"]);
  });
});
