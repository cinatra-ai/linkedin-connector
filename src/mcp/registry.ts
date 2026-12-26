import { z } from "zod";
import type { ExtensionMcpToolServer, ExtensionMcpToolResult } from "@cinatra-ai/sdk-extensions";
import { beforePublish, isPublishRefusal } from "../publish-refusal";
import { createLinkedInPrimitiveHandlers, destinationsSchema, publishPostSchema } from "./handlers";

// `linkedin_post_publish` binds the acted-on account to the TRUSTED actor of
// the current request, resolved SERVER-SIDE. The MCP SDK transport carries no
// actor on `registerTool`'s handler args, so the host provides a resolver that
// reads the request/run context; the registry stamps the resolved identity
// onto the actor the handler sees. When no resolver is wired the userId is
// absent → a shared app-scope account (the existing behavior), never a
// model-supplied id. This keeps the connector off `@cinatra-ai/mcp-server`
// while still binding identity server-side.
export type ConnectorActorResolver = () => Promise<{ userId?: string; orgId?: string }>;

const TOOL_META: Record<string, { description: string; inputSchema: z.ZodTypeAny }> = {
  "linkedin_status": {
    description: "Get the current LinkedIn connector connection status.",
    inputSchema: z.object({}),
  },
  "linkedin_accounts_list": {
    description: "List all connected LinkedIn accounts.",
    inputSchema: z.object({}),
  },
  "linkedin_destinations_list": {
    description: "List available LinkedIn publishing destinations (member profile or organization pages), optionally filtered by account.",
    inputSchema: destinationsSchema,
  },
  "linkedin_post_publish": {
    description: "Publish a post to a LinkedIn member profile or organization page.",
    inputSchema: publishPostSchema,
  },
};

// cinatra#3745: `linkedin_post_publish` publishes on a person's behalf, so its
// registration declares `outward`: the host holds each call of it during an
// agent run for the person's recorded decision. It takes free text and no
// stored item, so it names no subject. No other tool here acts outward. A
// declaration only adds a hold; it never authorizes a call. A host that does
// not read the field ignores it. Spread from a constant so an SDK config type
// without the field still accepts it.
const OUTWARD_TOOL_NAMES = new Set(["linkedin_post_publish"]);
const OUTWARD = { outward: {} };

// cinatra#4515: the other three tools state the opposite, `outward: "none"`.
// `linkedin_status` reports the connection status, `linkedin_accounts_list`
// returns the account rows this instance has stored (without their tokens) and
// `linkedin_destinations_list` returns the publishing destinations of those
// rows or of the saved connections; none of them calls LinkedIn or changes
// anything there. The statement lets the host tell "does not act outward" from
// "nothing stated". It is a statement, not a permission: the host still decides
// the tool by its own rules. A host older than SDK ABI 2.9.0 cannot read the
// value and holds the tool during an agent run. Spread from a constant like
// `outward` above.
const NO_OUTWARD_TOOL_NAMES = new Set([
  "linkedin_status",
  "linkedin_accounts_list",
  "linkedin_destinations_list",
]);
const NO_OUTWARD = { outward: "none" as const };

// cinatra#5102: a registration states how the chat shows a call of the tool as
// a step. `linkedin_post_publish` declares the label the chat shows when a call
// completes. It is presentation only: the model sees and calls the tool as
// before, and the field grants and refuses nothing. Spread from a constant so
// an SDK config type without the field still accepts it.
const CHAT_STEPS: Record<string, { chatStep: { label?: string; hidden?: boolean } }> = {
  "linkedin_post_publish": { chatStep: { label: "LinkedIn post published" } },
};

export function registerLinkedInPrimitives(
  server: ExtensionMcpToolServer,
  resolveActor?: ConnectorActorResolver,
) {
  const handlers = createLinkedInPrimitiveHandlers();

  for (const [name, handler] of Object.entries(handlers)) {
    const meta = TOOL_META[name] ?? { description: name, inputSchema: z.object({}).passthrough() };
    server.registerTool(
      name,
      {
        title: name,
        description: meta.description,
        inputSchema: meta.inputSchema,
        ...(OUTWARD_TOOL_NAMES.has(name) ? OUTWARD : {}),
        ...(NO_OUTWARD_TOOL_NAMES.has(name) ? NO_OUTWARD : {}),
        ...(CHAT_STEPS[name] ?? {}),
      },
      async (input: unknown): Promise<ExtensionMcpToolResult> => {
        const publishing = name === "linkedin_post_publish";
        try {
          // Build the actor SERVER-SIDE from the host-provided resolver; never
          // trust an inbound/model-supplied actor.
          const resolved = resolveActor
            ? await (publishing ? beforePublish(resolveActor) : resolveActor())
            : {};
          const result = await handler({
            primitiveName: name,
            input,
            actor: {
              actorType: "model",
              source: "agent",
              userId: resolved.userId,
              orgId: resolved.orgId,
            },
            mode: "agentic",
          });
          return {
            content: [{ type: "text", text: JSON.stringify(result) }],
            structuredContent: Array.isArray(result) ? { items: result } : typeof result === "object" && result !== null ? (result as Record<string, unknown>) : { result },
          };
        } catch (error) {
          if (!publishing || !isPublishRefusal(error)) throw error;
          return {
            isError: true,
            content: [{ type: "text", text: error.message }],
            structuredContent: { ok: false, error: error.message },
          };
        }
      },
    );
  }
}
