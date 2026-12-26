import { afterEach, describe, expect, it, vi } from "vitest";
import { linkedInSocialMediaConnector } from "../connector";
import { _resetLinkedInDepsForTests, getLinkedInDeps } from "../deps";
import { registerLinkedInPrimitives } from "../mcp/registry";
import { register } from "../register";

const post = {
  accountId: "account-1",
  destinationType: "member" as const,
  destinationId: "member-1",
  content: "Example post",
};
const postUrn = "urn:li:share:7";
const postUrl = "https://www.linkedin.com/feed/update/urn%3Ali%3Ashare%3A7/";
const endpoint = "https://api.linkedin.com/v2/ugcPosts";
const roads = ["tool", "social", "service"] as const;
type Road = typeof roads[number];
type Connection = Pick<ReturnType<typeof getLinkedInDeps>, "publishPost">;
type Tool = (input: unknown) => Promise<unknown>;

function activate(road: Road, options: {
  userId?: string;
  missingAccount?: boolean;
  userConnection?: boolean;
  missingToken?: boolean;
  unconfigured?: boolean;
  denied?: boolean;
  actorFailure?: boolean;
  failLog?: "request" | "response";
} = {}) {
  const account = { id: post.accountId, memberId: post.destinationId, name: "Example Member" };
  const services: Record<string, unknown> = {
    "@cinatra-ai/host:connector-config": {
      read: () => ({ accounts: options.missingAccount ? [] : [account], loggingEnabled: true }),
    },
    "nango-system": {
      providerConfigKeys: { linkedin: "example-linkedin" },
      isNangoConfigured: () => !options.unconfigured,
      listSavedNangoConnections: () => options.userConnection
        ? [{ connectionId: post.accountId, providerConfigKey: "example-linkedin" }]
        : [],
      getNangoConnection: async () => ({
        credentials: { type: "OAUTH2", access_token: options.missingToken ? "" : "example-token" },
      }),
    },
    "@cinatra-ai/host:instance-connection-gate": {
      enforceInstanceConnectionUse: async () => {
        if (options.denied) {
          throw Object.assign(new Error("Connection denied."), { status: 503, cause: new Error() });
        }
      },
      enforcePerUserInstanceConnectionUse: async () => ({ gated: true }),
    },
  };
  const capture = vi.fn(async (_channel: string, entry: { kind: string; label: string; body: unknown }) => {
    if (entry.label === "linkedin-publish-post" && entry.kind === options.failLog) {
      throw new Error("Capture failed.");
    }
  });
  const providers = new Map<string, unknown>();
  register({
    capabilities: {
      registerProvider: (key: string, provider: { impl: unknown }) => {
        providers.set(key, provider.impl);
      },
      resolveProviders: (key: string) => [{ impl: services[key] }],
    },
    logger: { capture },
  } as never);

  const tools = new Map<string, Tool>();
  registerLinkedInPrimitives({
    registerTool: (name: string, _config: unknown, handler: Tool) => tools.set(name, handler),
  } as never, async () => {
    if (options.actorFailure) throw new Error("Actor unavailable.");
    return { userId: options.userId };
  });

  const answer = vi.fn(async () => Response.json({ id: postUrn }, { status: 201 }));
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "https://api.linkedin.com/v2/userinfo") return Response.json({});
    if (url === endpoint && init?.method === "POST") return answer();
    throw new Error("Unexpected request.");
  });
  vi.stubGlobal("fetch", fetchMock);
  const publish = (input: unknown = post) => {
    if (road === "tool") return tools.get("linkedin_post_publish")!(input);
    const value = input as Parameters<typeof linkedInSocialMediaConnector.publish>[0];
    if (road === "social") {
      return linkedInSocialMediaConnector.publish(value, { userId: options.userId });
    }
    const service = providers.get("@cinatra-ai/host:linkedin-connection") as Connection;
    const { accountId, ...fields } = value;
    return service.publishPost({ ...fields, linkedinAccountId: accountId, userId: options.userId });
  };
  return { publish, answer, capture, fetchMock };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  _resetLinkedInDepsForTests();
});

async function refused(call: Promise<unknown>, message: string) {
  await expect(call).rejects.toMatchObject({ name: "PublishRefusal", code: "tool_error", message });
  for (const key of ["cause", "status", "statusCode", "httpStatus"]) {
    await expect(call).rejects.not.toHaveProperty(key);
  }
}

async function unclear(harness: ReturnType<typeof activate>, message: string) {
  const call = harness.publish();
  await expect(call).rejects.toBeInstanceOf(Error);
  await expect(call).rejects.toHaveProperty("message", message);
  for (const key of ["code", "status", "statusCode", "httpStatus", "cause"]) {
    await expect(call).rejects.not.toHaveProperty(key);
  }
  expect(harness.fetchMock).toHaveBeenCalledTimes(1);
  expect(harness.answer).toHaveBeenCalledTimes(1);
}

const missing = "LinkedIn account not found.";
const noId = "LinkedIn accepted the post but named no id, so it is not known whether it is out. Check LinkedIn before you publish it again.";
const preparationFailures = [
  { title: "missing account", options: { missingAccount: true }, message: missing },
  { title: "missing user account", options: { missingAccount: true, userId: "user-1" }, message: missing },
  { title: "missing token", options: { missingToken: true }, message: "Unable to load the LinkedIn access token from Nango." },
  { title: "unconfigured Nango", options: { unconfigured: true }, message: "Configure Nango first so LinkedIn API requests can authenticate through Nango." },
  { title: "unreadable member profile", options: { missingAccount: true, userId: "user-1", userConnection: true }, message: "Unable to load the LinkedIn member profile." },
  { title: "gate denial", options: { denied: true }, message: "Connection denied." },
  { title: "request log failure", options: { failLog: "request" as const }, message: "Capture failed." },
];

function without(field: keyof typeof post) {
  const input: Partial<typeof post> = { ...post };
  delete input[field];
  return input;
}

const invalidInputs = [
  { title: "empty account", input: { ...post, accountId: "" }, names: "accountId" },
  { title: "empty type", input: { ...post, destinationType: "" }, names: "destinationType" },
  { title: "empty organization destination", input: { ...post, destinationType: "organization", destinationId: "" }, names: "destinationId" },
  { title: "empty member destination", input: { ...post, destinationId: "" }, names: "destinationId" },
  { title: "spaces-only destination", input: { ...post, destinationId: "   " }, names: "destinationId" },
  { title: "empty content", input: { ...post, content: "" }, names: "content" },
  { title: "missing account", input: without("accountId"), names: "accountId" },
  { title: "missing type", input: without("destinationType"), names: "destinationType" },
  { title: "missing destination", input: without("destinationId"), names: "destinationId" },
  { title: "missing content", input: without("content"), names: "content" },
  { title: "unknown type", input: { ...post, destinationType: "group" }, names: "destinationType" },
  { title: "two invalid fields", input: { ...post, content: "", accountId: "" }, names: "accountId, content" },
];

for (const road of roads) {
  describe(road, () => {
    it.each(invalidInputs)("refuses $title without a request", async ({ input, names }) => {
      const h = activate(road);
      await refused(h.publish(input), `Nothing was posted: the post has no valid ${names}.`);
      expect(h.fetchMock).not.toHaveBeenCalled();
    });

    it.each(preparationFailures)("refuses before POST on $title", async ({ options, message }) => {
      const h = activate(road, options);
      await refused(h.publish(), message);
      expect(h.fetchMock.mock.calls.map(([url]) => url)).not.toContain(endpoint);
    });

    it.each([400, 401, 403, 404, 422])("refuses HTTP %i", async (status) => {
      const h = activate(road);
      h.answer.mockResolvedValue(Response.json({ message: "Example details" }, { status }));
      await refused(h.publish(), `LinkedIn refused the post (HTTP ${status}).`);
      expect(h.answer).toHaveBeenCalledTimes(1);
    });

    it("reports a missing answer", async () => {
      const h = activate(road);
      h.answer.mockRejectedValue(Object.assign(new Error("Example failure"), { code: "tool_error", status: 400 }));
      await unclear(h, "LinkedIn did not answer the publish request, so the post may be out. Check LinkedIn before you publish it again.");
    });

    it.each([408, 409, 425, 429, 500, 503, 302])("leaves HTTP %i open", async (status) => {
      const h = activate(road);
      h.answer.mockResolvedValue(Response.json({ id: postUrn }, { status }));
      await unclear(h, `LinkedIn did not confirm the post (HTTP ${status}), so it may be out. Check LinkedIn before you publish it again.`);
    });

    it.each([
      { title: "empty body", body: "", headers: undefined },
      { title: "numeric id", body: '{"id":7}', headers: undefined },
      { title: "blank header", body: "", headers: { "x-restli-id": " " } },
    ])("leaves a success with $title open", async ({ body, headers }) => {
      const h = activate(road);
      h.answer.mockResolvedValue(new Response(body, { status: 201, headers }));
      await unclear(h, noId);
    });

    const receipt = {
      tool: { structuredContent: { postUrn, postUrl } },
      social: { providerId: "linkedin", providerPostId: postUrn, providerPostUrl: postUrl },
      service: { postUrn, postUrl },
    }[road];

    it("posts without following redirects", async () => {
      const h = activate(road);
      await h.publish();
      expect(h.fetchMock).toHaveBeenCalledWith(endpoint, expect.objectContaining({
        method: "POST",
        redirect: "manual",
      }));
    });

    it("prefers the body id", async () => {
      const h = activate(road);
      h.answer.mockResolvedValue(Response.json({ id: ` ${postUrn} ` }, { headers: { "x-restli-id": "other" } }));
      await expect(h.publish()).resolves.toMatchObject(receipt);
    });

    it("falls back to the header when the body id is blank", async () => {
      const h = activate(road);
      h.answer.mockResolvedValue(Response.json({ id: " " }, { headers: { "x-restli-id": postUrn } }));
      await expect(h.publish()).resolves.toMatchObject(receipt);
    });

    it("uses the header when the body cannot be read", async () => {
      const h = activate(road);
      const headers = { "x-restli-id": postUrn };
      const response = new Response("", { status: 201, headers });
      vi.spyOn(response, "text").mockRejectedValue(new Error("Read failed."));
      h.answer.mockResolvedValue(response);
      await expect(h.publish()).resolves.toMatchObject(receipt);
      expect(h.capture).toHaveBeenLastCalledWith("linkedin-api", {
        label: "linkedin-publish-post", kind: "response", body: { status: 201, headers, body: null },
      });
    });

    it.each([201, 403, 503])("warns once and preserves HTTP %i when logging fails", async (status) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const h = activate(road, { failLog: "response" });
      h.answer.mockResolvedValue(Response.json({ id: postUrn }, { status }));
      if (status === 201) {
        await expect(h.publish()).resolves.toMatchObject(receipt);
      } else if (status === 403) {
        await refused(h.publish(), "LinkedIn refused the post (HTTP 403).");
      } else {
        await unclear(h, "LinkedIn did not confirm the post (HTTP 503), so it may be out. Check LinkedIn before you publish it again.");
      }
      expect(warn.mock.calls).toEqual([["[linkedin-connector] the answer to a publish could not be logged"]]);
    });
  });
}

it("passes the original error through the social connector", async () => {
  const h = activate("social", { denied: true });
  const publishPost = vi.spyOn(getLinkedInDeps(), "publishPost");
  const call = h.publish();
  const original = await publishPost.mock.results[0].value.catch((error: unknown) => error);
  await expect(call).rejects.toBe(original);
});

it("throws a publish refusal from another bundle on as the same object", async () => {
  const h = activate("tool");
  const error = Object.assign(new Error(missing), { name: "PublishRefusal", code: "tool_error" });
  vi.spyOn(getLinkedInDeps(), "publishPost").mockRejectedValue(error);
  await expect(h.publish()).rejects.toBe(error);
});

it("rethrows a tool_error with another name unchanged through the tool", async () => {
  const h = activate("tool");
  const error = Object.assign(new Error(missing), { name: "OtherError", code: "tool_error" });
  vi.spyOn(getLinkedInDeps(), "publishPost").mockRejectedValue(error);
  await expect(h.publish()).rejects.toBe(error);
});

it("refuses a supplied linkedinUserId before posting", async () => {
  const h = activate("tool");
  await refused(h.publish({ ...post, linkedinUserId: "user-2" }),
    "linkedin_post_publish: 'linkedinUserId' is not an accepted input. The LinkedIn account is bound to the authenticated session, not tool input.");
  expect(h.fetchMock).not.toHaveBeenCalled();
});

it.each([null, "example"])("refuses non-object tool input %j", async (input) => {
  const h = activate("tool");
  await refused(h.publish(input),
    "Nothing was posted: the post has no valid accountId, destinationType, destinationId, content.");
  expect(h.fetchMock).not.toHaveBeenCalled();
});

it("refuses an actor resolution failure before posting", async () => {
  const h = activate("tool", { actorFailure: true });
  await refused(h.publish(), "Actor unavailable.");
  expect(h.fetchMock).not.toHaveBeenCalled();
});
