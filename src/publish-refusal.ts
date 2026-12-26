/** A publish refusal means nothing was posted. */
export class PublishRefusal extends Error {
  readonly code = "tool_error";
  override name = "PublishRefusal";
}

// Activation and MCP bundles have separate class copies, so instanceof can fail.
export function isPublishRefusal(error: unknown): error is PublishRefusal {
  return typeof error === "object" && error !== null
    && "name" in error && error.name === "PublishRefusal"
    && "code" in error && error.code === "tool_error"
    && "message" in error && typeof error.message === "string";
}

export async function beforePublish<T>(step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (error) {
    if (isPublishRefusal(error)) throw error;
    throw new PublishRefusal(error instanceof Error ? error.message : String(error));
  }
}
