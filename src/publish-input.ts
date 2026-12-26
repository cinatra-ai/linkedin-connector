import { z } from "zod";

export const publishInputSchema = z.object({
  linkedinAccountId: z.string().min(1),
  destinationType: z.enum(["member", "organization"]),
  destinationId: z.string().regex(/\S/),
  content: z.string().min(1),
});

export function checkPublishInput(input: unknown) {
  const result = publishInputSchema.safeParse(input);
  if (result.success) return result.data;

  const names = Object.keys(publishInputSchema.shape)
    .filter((key) => result.error.issues.some(({ path }) => !path.length || path[0] === key))
    .map((key) => key === "linkedinAccountId" ? "accountId" : key);
  throw new Error(`Nothing was posted: the post has no valid ${names.join(", ")}.`);
}
