// `register(ctx)` shape — cinatra#975 Wave 3 (vendor-publish-direction
// inversion, epic #978): the connector keeps its `social-post` provider
// registration, REGISTERS the connector-owned LinkedIn API client under the
// SAME `@cinatra-ai/host:linkedin-connection` capability id the host published
// (provider flip), and binds its host deps slot to that client (always-bind,
// lazy per-call host-surface resolution over `@cinatra-ai/host:connector-config`,
// the connector-authored `nango-system` surface, and the
// `@cinatra-ai/host:instance-connection-gate` seam of cinatra#1077).
// Slot-timing coverage (cinatra#172 finding 8) is preserved: the slot is
// populated AT ACTIVATION — before the settings page / transport adapter /
// MCP handlers resolve it — and an unbound slot fails LOUD naming the package
// and the registration step.

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

import { register } from "../register";
import type { LinkedInAccountConnection } from "../linkedin-api";
import {
  getLinkedInDeps,
  registerLinkedInConnector,
  _resetLinkedInDepsForTests,
} from "../deps";

type CapturedEntry = { channel: string; label: string; kind: string; body: unknown };

function buildGate() {
  return {
    enforceInstanceConnectionUse: vi.fn(async () => ({ gated: true })),
    enforcePerUserInstanceConnectionUse: vi.fn(async () => ({ gated: true })),
  };
}

function buildNango(overrides: Record<string, unknown> = {}) {
  return {
    isNangoConfigured: vi.fn(() => true),
    getNangoOAuthCallbackUrl: vi.fn(() => "https://app.example.com/api/nango/callback"),
    listSavedNangoConnections: vi.fn(() => []),
    removeNangoConnectionRecord: vi.fn(async () => undefined),
    ensureNangoIntegration: vi.fn(async () => null),
    getNangoConnection: vi.fn(async () => ({
      credentials: { type: "OAUTH2", access_token: "token-abc" },
    })),
    deleteNangoConnection: vi.fn(async () => undefined),
    getNangoOAuth2IntegrationCredentials: vi.fn(async () => null),
    providerConfigKeys: { linkedin: "cinatra-linkedin" },
    ...overrides,
  };
}

function buildConfig(store: Record<string, unknown>) {
  return {
    read: vi.fn(<T,>(key: string, fallback: T): T => (store[key] as T) ?? fallback),
    update: vi.fn((key: string, change: (stored: Record<string, unknown>) => Record<string, unknown>) => {
      store[key] = change({ ...(store[key] as Record<string, unknown>) });
    }),
  };
}

function activateWithServices(
  impls: Record<string, unknown>,
  options: { captureAvailable?: boolean } = {},
) {
  const registerProvider = vi.fn();
  const resolveProviders = vi.fn((capability: string) =>
    impls[capability] !== undefined
      ? [{ packageName: "@cinatra-ai/host", impl: impls[capability] }]
      : [],
  );
  const captured: CapturedEntry[] = [];
  const warn = vi.fn();
  const logger: Record<string, unknown> = { warn };
  if (options.captureAvailable !== false) {
    logger.capture = vi.fn(async (channel: string, entry: Omit<CapturedEntry, "channel">) => {
      captured.push({ channel, ...entry });
    });
    logger.captureDirectory = vi.fn(
      (channel: string) => `/data/extensions/logs/linkedin-connector/${channel}`,
    );
  }
  const ctx = {
    capabilities: { registerProvider, resolveProviders },
    logger,
  } as never;
  register(ctx);
  return { registerProvider, resolveProviders, captured, warn };
}

function stubLinkedInProfile(name = "Ada Lovelace") {
  const fetchMock = vi
    .fn()
    // userinfo
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({ sub: "m-1", name }),
      text: async () => "",
    })
    // organizationAcls — no managed organizations
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({ elements: [] }),
      text: async () => "",
    });
  vi.stubGlobal("fetch", fetchMock);
}

const linkedInInput = {
  connectorKey: "linkedin",
  providerConfigKey: "cinatra-linkedin",
  connectionId: "conn-1",
};

function activateMaterializer(nango = buildNango()) {
  const store = { linkedin: { accounts: [] as LinkedInAccountConnection[] } };
  const config = buildConfig(store);
  const gate = buildGate();
  const { registerProvider, resolveProviders } = activateWithServices({
    "@cinatra-ai/host:connector-config": config,
    "nango-system": nango,
    "@cinatra-ai/host:instance-connection-gate": gate,
  });
  const provider = registerProvider.mock.calls.find(
    ([capability]) => capability === "nango-connection-materializer",
  )?.[1];
  expect(provider?.packageName).toBe("@cinatra-ai/linkedin-connector");
  const materializer = provider.impl as {
    materialize(
      input: typeof linkedInInput & { scope?: "app" | "user"; userId?: string },
    ): Promise<{ handled: boolean }>;
  };
  return { materializer, store, config, gate, nango, resolveProviders };
}

/** A stored legacy account row CARRYING token material — the published rows
 * must strip it. */
const STORED_ACCOUNT = {
  id: "acc-1",
  memberId: "m-1",
  name: "Ada",
  accessToken: "legacy-bearer-SECRET",
  tokenExpiresAt: "2027-01-01T00:00:00Z",
  destinations: [{ id: "d-1", type: "member" as const, name: "Ada", urn: "urn:li:person:m-1" }],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
};

beforeEach(() => {
  vi.clearAllMocks();
  _resetLinkedInDepsForTests();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("register(ctx) — provider registrations + deps binding (cinatra#975 W3)", () => {
  it("registers social-post AND the connector-owned @cinatra-ai/host:linkedin-connection provider, resolving NOTHING at activation (probe-safe)", () => {
    const { registerProvider, resolveProviders } = activateWithServices({});
    expect(registerProvider).toHaveBeenCalledWith(
      "social-post",
      expect.objectContaining({ packageName: "@cinatra-ai/linkedin-connector" }),
    );
    // The provider FLIP: the same host capability id, this package's impl.
    expect(registerProvider).toHaveBeenCalledWith(
      "@cinatra-ai/host:linkedin-connection",
      expect.objectContaining({
        packageName: "@cinatra-ai/linkedin-connector",
        impl: expect.objectContaining({
          getStatus: expect.any(Function),
          getSettings: expect.any(Function),
          listAccounts: expect.any(Function),
          listDestinations: expect.any(Function),
          publishPost: expect.any(Function),
          // Additive members for the core-eviction flip.
          saveAccountFromNangoConnection: expect.any(Function),
          getLoggingSettings: expect.any(Function),
        }),
      }),
    );
    expect(resolveProviders).not.toHaveBeenCalled();
  });

  it("registers its connection, materializer and publish provider without a post draft writer (cinatra-ai/cinatra#4529)", () => {
    const { registerProvider } = activateWithServices({});
    expect(registerProvider.mock.calls.map(([capability]) => capability)).toEqual([
      "social-post",
      "@cinatra-ai/host:linkedin-connection",
      "llm-provider-surface",
      "nango-connection-materializer",
    ]);
  });

  it("materializes a LinkedIn account without invoking the use gate", async () => {
    const { materializer, store, gate, nango } = activateMaterializer();
    stubLinkedInProfile();

    await expect(materializer.materialize(linkedInInput)).resolves.toEqual({ handled: true });
    expect(nango.getNangoConnection).toHaveBeenCalledWith(
      "cinatra-linkedin",
      "conn-1",
      expect.any(Object),
    );
    expect(store.linkedin.accounts).toMatchObject([
      { id: "conn-1", memberId: "m-1", name: "Ada Lovelace" },
    ]);
    expect(gate.enforceInstanceConnectionUse).not.toHaveBeenCalled();
    expect(gate.enforcePerUserInstanceConnectionUse).not.toHaveBeenCalled();
  });

  it("handles user scope without saving a shared account or reading a token", async () => {
    const { materializer, store, config, nango } = activateMaterializer();
    stubLinkedInProfile("Test profile");

    await expect(
      materializer.materialize({ ...linkedInInput, scope: "user", userId: "user-1" }),
    ).resolves.toEqual({ handled: true });
    expect(nango.getNangoConnection).not.toHaveBeenCalled();
    expect(config.update).not.toHaveBeenCalled();
    expect(store.linkedin.accounts).toEqual([]);
  });

  // red-first-pin: saves a shared LinkedIn account for app scope
  it("saves a shared LinkedIn account for app scope", async () => {
    const { materializer, store } = activateMaterializer();
    stubLinkedInProfile("Test profile");

    await expect(
      materializer.materialize({ ...linkedInInput, scope: "app" }),
    ).resolves.toEqual({ handled: true });
    expect(store.linkedin.accounts).toMatchObject([{ id: "conn-1", memberId: "m-1" }]);
  });

  // red-first-pin: saves a shared LinkedIn account when scope is omitted
  it("saves a shared LinkedIn account when scope is omitted", async () => {
    const { materializer, store } = activateMaterializer();
    stubLinkedInProfile("Test profile");

    await expect(materializer.materialize(linkedInInput)).resolves.toEqual({ handled: true });
    expect(store.linkedin.accounts).toMatchObject([{ id: "conn-1", memberId: "m-1" }]);
  });

  it("declines other connectors without resolving host services or writing config", async () => {
    const { materializer, resolveProviders, config } = activateMaterializer();
    await expect(
      materializer.materialize({ ...linkedInInput, connectorKey: "github" }),
    ).resolves.toEqual({ handled: false });
    expect(resolveProviders).not.toHaveBeenCalled();
    expect(config.update).not.toHaveBeenCalled();
  });

  it("propagates a missing Nango access token error without writing config", async () => {
    const nango = buildNango({
      getNangoConnection: vi.fn(async () => ({ credentials: { type: "OAUTH2" } })),
    });
    const { materializer, config } = activateMaterializer(nango);
    await expect(materializer.materialize(linkedInInput)).rejects.toThrow(
      "Unable to load the LinkedIn access token from Nango.",
    );
    expect(config.update).not.toHaveBeenCalled();
  });

  it("updates the same account and preserves its creation time on a second save", async () => {
    const { materializer, store } = activateMaterializer();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
      stubLinkedInProfile();
      await materializer.materialize(linkedInInput);
      const { id, createdAt } = store.linkedin.accounts[0];
      expect(createdAt).toBe("2026-01-01T00:00:00.000Z");

      vi.setSystemTime(new Date("2026-01-02T00:00:00Z"));
      stubLinkedInProfile();
      await materializer.materialize(linkedInInput);
      expect(store.linkedin.accounts).toMatchObject([
        { id, createdAt, updatedAt: "2026-01-02T00:00:00.000Z" },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  describe("organization destinations", () => {
    const member = { id: "m-1", type: "member", name: "Member" };
    const one = { id: "1", type: "organization", name: "Org One", urn: "urn:li:organization:1" };
    const two = { id: "2", type: "organization", name: "Org Two", urn: "urn:li:organization:2" };

    function stubOrganizations(options: {
      list?: "timeout" | "empty";
      detailFailure?: string;
      authorizationFailure?: string;
      denied?: string;
    } = {}) {
      vi.stubGlobal("fetch", async (url: string) => {
        const path = decodeURIComponent(new URL(url).pathname);
        if (path === "/v2/userinfo") return Response.json({ sub: member.id, name: member.name });
        if (path === "/v2/organizationAcls") {
          if (options.list === "timeout") throw new DOMException("Timed out", "TimeoutError");
          const organizations = options.list === "empty" ? [] : [one, two];
          return Response.json({ elements: organizations.map(({ urn }) => ({ organization: urn })) });
        }
        for (const org of [one, two]) {
          if (path === `/v2/organizations/${org.id}`) {
            if (options.detailFailure === org.id) return new Response(null, { status: 503 });
            return Response.json({ localizedName: org.name });
          }
          if (path.startsWith("/rest/organizationAuthorizations/") && path.includes(`organization:${org.urn},`)) {
            if (options.authorizationFailure === org.id) return new Response(null, { status: 503 });
            const status = options.denied === org.id ? {} : { "com.linkedin.organization.Approved": {} };
            return Response.json({ status });
          }
        }
        throw new Error(`Unexpected request ${url}`);
      });
    }

    async function saveWithBothOrganizations() {
      const harness = activateMaterializer();
      stubOrganizations();
      await harness.materializer.materialize(linkedInInput);
      expect(harness.store.linkedin.accounts[0].destinations).toEqual([member, one, two]);
      return harness;
    }

    it("keeps both organizations when the list request times out", async () => {
      const { materializer, store } = await saveWithBothOrganizations();
      stubOrganizations({ list: "timeout" });
      await expect(materializer.materialize(linkedInInput)).resolves.toEqual({ handled: true });
      expect(store.linkedin.accounts[0].destinations).toEqual([member, one, two]);
    });

    // red-first-pin: removes both organizations when the list is empty
    it("removes both organizations when the list is empty", async () => {
      const { materializer, store } = await saveWithBothOrganizations();
      stubOrganizations({ list: "empty" });
      await materializer.materialize(linkedInInput);
      expect(store.linkedin.accounts[0].destinations).toEqual([member]);
    });

    // red-first-pin: saves only the member when the first list request fails
    it("saves only the member when the first list request fails", async () => {
      const { materializer, store } = activateMaterializer();
      stubOrganizations({ list: "timeout" });
      await expect(materializer.materialize(linkedInInput)).resolves.toEqual({ handled: true });
      expect(store.linkedin.accounts[0].destinations).toEqual([member]);
    });

    it("keeps an organization with unknown authorization and removes a denied one", async () => {
      const { materializer, store } = await saveWithBothOrganizations();
      stubOrganizations({ authorizationFailure: one.id, denied: two.id });
      await materializer.materialize(linkedInInput);
      expect(store.linkedin.accounts[0].destinations).toEqual([member, one]);
    });

    it("keeps an organization when its detail request fails", async () => {
      const { materializer, store } = await saveWithBothOrganizations();
      stubOrganizations({ detailFailure: one.id });
      await materializer.materialize(linkedInInput);
      expect(store.linkedin.accounts[0].destinations).toEqual([member, one, two]);
    });
  });

  it("deps route through the connector-owned client: config-backed rows, token-STRIPPED", async () => {
    const store: Record<string, unknown> = { linkedin: { accounts: [STORED_ACCOUNT] } };
    activateWithServices({
      "@cinatra-ai/host:connector-config": buildConfig(store),
      "nango-system": buildNango(),
      "@cinatra-ai/host:instance-connection-gate": buildGate(),
    });

    const accounts = await getLinkedInDeps().listAccounts();
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({ id: "acc-1", memberId: "m-1", name: "Ada" });
    expect(accounts[0]).not.toHaveProperty("accessToken");
    expect(accounts[0]).not.toHaveProperty("tokenExpiresAt");

    const settings = await getLinkedInDeps().getSettings();
    expect(settings.accounts[0]).not.toHaveProperty("accessToken");
    expect(settings.accounts[0]).not.toHaveProperty("tokenExpiresAt");

    // App-scope destination mapping (urn fallback semantics unchanged).
    await expect(getLinkedInDeps().listDestinations()).resolves.toEqual([
      {
        linkedinAccountId: "acc-1",
        linkedinAccountName: "Ada",
        destinationType: "member",
        destinationId: "d-1",
        destinationName: "Ada",
        authorUrn: "urn:li:person:m-1",
      },
    ]);

    await expect(getLinkedInDeps().getStatus()).resolves.toEqual({
      status: "connected",
      detail: "1 LinkedIn account is connected.",
    });
  });

  it("publishPost (app-scope account) gates through the instance-connection-gate seam with the EXACT audit-source label, resolves the token via nango, and captures request/response on the linkedin-api channel", async () => {
    const store: Record<string, unknown> = { linkedin: { accounts: [STORED_ACCOUNT] } };
    const gate = buildGate();
    const nango = buildNango();
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 201,
      headers: { get: (name: string) => (name === "x-restli-id" ? "urn:li:share:9" : null) },
      text: async () => "",
      json: async () => null,
    }));
    vi.stubGlobal("fetch", fetchMock);

    const { captured } = activateWithServices({
      "@cinatra-ai/host:connector-config": buildConfig(store),
      "nango-system": nango,
      "@cinatra-ai/host:instance-connection-gate": gate,
    });

    await expect(
      getLinkedInDeps().publishPost({
        linkedinAccountId: "acc-1",
        destinationType: "member",
        destinationId: "d-1",
        content: "hello",
      }),
    ).resolves.toEqual({
      postUrn: "urn:li:share:9",
      postUrl: `https://www.linkedin.com/feed/update/${encodeURIComponent("urn:li:share:9")}/`,
    });

    // Audit-source parity: the exact labels the core client emitted.
    expect(gate.enforceInstanceConnectionUse).toHaveBeenCalledExactlyOnceWith({
      connectorKey: "linkedin",
      connectionId: "acc-1",
      source: "linkedin-api",
    });
    // Token resolution rides the nango-system surface under the connector's
    // provider-config key from the surface's own key map.
    expect(nango.getNangoConnection).toHaveBeenCalledWith("cinatra-linkedin", "acc-1", {
      forceRefresh: true,
      refreshToken: true,
    });

    // #981 capture: request+response on the linkedin-api channel, labels
    // unchanged — and NO secret material in any captured body.
    expect(captured.map((entry) => [entry.channel, entry.label, entry.kind])).toEqual([
      ["linkedin-api", "linkedin-publish-post", "request"],
      ["linkedin-api", "linkedin-publish-post", "response"],
    ]);
    expect(JSON.stringify(captured)).not.toContain("token-abc");
    expect(JSON.stringify(captured)).not.toContain("legacy-bearer-SECRET");
  });

  it("publishPost fails CLOSED (no outbound call) when the use-gate denies", async () => {
    const store: Record<string, unknown> = { linkedin: { accounts: [STORED_ACCOUNT] } };
    const gate = buildGate();
    gate.enforceInstanceConnectionUse.mockRejectedValueOnce(
      Object.assign(new Error("connection use denied"), { name: "ConnectionUseDeniedError" }),
    );
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    activateWithServices({
      "@cinatra-ai/host:connector-config": buildConfig(store),
      "nango-system": buildNango(),
      "@cinatra-ai/host:instance-connection-gate": gate,
    });

    await expect(
      getLinkedInDeps().publishPost({
        linkedinAccountId: "acc-1",
        destinationType: "member",
        destinationId: "d-1",
        content: "hello",
      }),
    ).rejects.toThrow("connection use denied");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("publishPost (per-user scope:\"user\" connection) gates through the PER-USER seam member with the exact source label", async () => {
    const store: Record<string, unknown> = { linkedin: { accounts: [] } };
    const gate = buildGate();
    const nango = buildNango({
      listSavedNangoConnections: vi.fn(() => [
        {
          connectorKey: "linkedin",
          connectionId: "user-conn-1",
          providerConfigKey: "cinatra-linkedin",
          connectedAt: "2026-01-01T00:00:00Z",
          scope: "user" as const,
          userId: "u-1",
        },
      ]),
    });
    const fetchMock = vi
      .fn()
      // userinfo (member id resolution)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({ sub: "m-9", name: "Grace" }),
        text: async () => "",
      })
      // ugcPosts publish
      .mockResolvedValueOnce({
        ok: true,
        status: 201,
        headers: { get: (name: string) => (name === "x-restli-id" ? "urn:li:share:77" : null) },
        text: async () => "",
        json: async () => null,
      });
    vi.stubGlobal("fetch", fetchMock);

    activateWithServices({
      "@cinatra-ai/host:connector-config": buildConfig(store),
      "nango-system": nango,
      "@cinatra-ai/host:instance-connection-gate": gate,
    });

    await expect(
      getLinkedInDeps().publishPost({
        linkedinAccountId: "user-conn-1",
        destinationType: "member",
        destinationId: "user-conn-1",
        content: "hi",
        userId: "u-1",
      }),
    ).resolves.toMatchObject({ postUrn: "urn:li:share:77" });

    expect(gate.enforcePerUserInstanceConnectionUse).toHaveBeenCalledExactlyOnceWith({
      connectorKey: "linkedin",
      connectionId: "user-conn-1",
      userId: "u-1",
      source: "linkedin-api",
    });
    expect(gate.enforceInstanceConnectionUse).not.toHaveBeenCalled();
  });

  describe("publishPost with a personal account of somebody else", () => {
    const SHARED = {
      connectorKey: "linkedin", connectionId: "shared-1", providerConfigKey: "cinatra-linkedin",
      connectedAt: "2026-01-01T00:00:00Z", scope: "user" as const, userId: "u-owner",
    };
    const answer = (status: number, body: unknown, id: string | null = null) => ({
      ok: true, status, headers: { get: (name: string) => (name === "x-restli-id" ? id : null) },
      json: async () => body, text: async () => "",
    });

    /** Publishes as `u-1`; `use` is the answer of the host about the connection. */
    function publish(
      use?: () => Promise<void>,
      records = [SHARED],
      over: { userId?: string; destinationType?: "member" | "organization"; destinationId?: string; accounts?: unknown[] } = {},
    ) {
      const { accounts = [], ...input } = over;
      const enforceConnectionUseForCall = vi.fn(use ?? (async () => undefined));
      const gate = { ...buildGate(), ...(use ? { enforceConnectionUseForCall } : {}) };
      const nango = buildNango({
        listSavedNangoConnections: vi.fn((_key: string, options?: { scope?: string; userId?: string }) =>
          records.filter((entry) => !options?.userId || entry.userId === options.userId)),
      });
      const fetchMock = vi.fn(async (_url: unknown, init?: { method?: string; body?: string }) =>
        init?.method === "POST"
          ? answer(201, null, "urn:li:share:78")
          : answer(200, { sub: "m-owner", name: "Grace" }));
      const author = () =>
        JSON.parse(fetchMock.mock.calls.find(([, init]) => init?.method === "POST")?.[1]?.body ?? "{}").author;
      vi.stubGlobal("fetch", fetchMock);
      activateWithServices({
        "@cinatra-ai/host:connector-config": buildConfig({ linkedin: { accounts } }),
        "nango-system": nango,
        "@cinatra-ai/host:instance-connection-gate": gate,
      });
      const result = getLinkedInDeps().publishPost({
        linkedinAccountId: "shared-1", destinationType: "member", destinationId: "shared-1", content: "hi", userId: "u-1", ...input,
      });
      return { result, gate, nango, fetchMock, author, enforceConnectionUseForCall };
    }

    it("publishes as its member when the host allows the call to use it", async () => {
      const { result, gate, nango, author, enforceConnectionUseForCall } = publish(async () => undefined);
      await expect(result).resolves.toMatchObject({ postUrn: "urn:li:share:78" });
      // The host knows the person: the connector names the connection only.
      expect(enforceConnectionUseForCall).toHaveBeenCalledExactlyOnceWith({
        connectorKey: "linkedin", connectionId: "shared-1", source: "linkedin-api",
      });
      expect(enforceConnectionUseForCall.mock.invocationCallOrder[0])
        .toBeLessThan(nango.getNangoConnection.mock.invocationCallOrder[0]);
      expect(nango.getNangoConnection).toHaveBeenCalledExactlyOnceWith("cinatra-linkedin", "shared-1", {
        forceRefresh: true, refreshToken: true,
      });
      expect(author()).toBe("urn:li:person:m-owner");
      expect(gate.enforceInstanceConnectionUse).not.toHaveBeenCalled();
      expect(gate.enforcePerUserInstanceConnectionUse).not.toHaveBeenCalled();
    });

    it.each([
      ["the host refuses it", async () => { throw new Error("not open to this call"); }, [SHARED], "not open to this call"],
      ["no saved connection has the id", async () => undefined, [], "LinkedIn account not found."],
      ["the host cannot answer yet", undefined, [SHARED], "LinkedIn account not found."],
    ])("reads no credential and posts nothing when %s", async (_case, use, records, message) => {
      const { result, nango, fetchMock } = publish(use, records);
      await expect(result).rejects.toMatchObject({ name: "PublishRefusal", message });
      expect(nango.getNangoConnection).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("asks the host also when the call names no person", async () => {
      const allowed = publish(async () => undefined, [SHARED], { userId: undefined });
      await expect(allowed.result).resolves.toMatchObject({ postUrn: "urn:li:share:78" });
      expect(allowed.enforceConnectionUseForCall).toHaveBeenCalledOnce();

      const refused = publish(async () => { throw new Error("not open to this call"); }, [SHARED], { userId: undefined });
      await expect(refused.result).rejects.toThrow("not open to this call");
      expect(refused.nango.getNangoConnection).not.toHaveBeenCalled();
      expect(refused.fetchMock).not.toHaveBeenCalled();
    });

    it("posts for an organization page when the post names one", async () => {
      const { result, author } = publish(async () => undefined, [SHARED], { destinationType: "organization", destinationId: "123" });
      await expect(result).resolves.toMatchObject({ postUrn: "urn:li:share:78" });
      expect(author()).toBe("urn:li:organization:123");
    });

    it("does not ask for a workspace account or the own one, also when the use of the own one is refused", async () => {
      const workspace = publish(async () => undefined, [], { accounts: [{ ...STORED_ACCOUNT, id: "shared-1" }] });
      await workspace.result;
      expect(workspace.gate.enforceInstanceConnectionUse).toHaveBeenCalledOnce();
      expect(workspace.enforceConnectionUseForCall).not.toHaveBeenCalled();

      const own = publish(async () => undefined, [{ ...SHARED, userId: "u-1" }]);
      await own.result;
      expect(own.gate.enforcePerUserInstanceConnectionUse).toHaveBeenCalledOnce();
      expect(own.enforceConnectionUseForCall).not.toHaveBeenCalled();

      const refusedOwn = publish(async () => undefined, [{ ...SHARED, userId: "u-1" }]);
      refusedOwn.gate.enforcePerUserInstanceConnectionUse.mockReset().mockRejectedValue(new Error("own use refused"));
      await expect(refusedOwn.result).rejects.toThrow("own use refused");
      expect(refusedOwn.enforceConnectionUseForCall).not.toHaveBeenCalled();
    });

    it("asks the host before it looks for the saved connection", async () => {
      const { result, nango } = publish(async () => { throw new Error("not open to this call"); }, []);
      await expect(result).rejects.toThrow("not open to this call");
      expect(nango.listSavedNangoConnections.mock.calls).toEqual([["linkedin", { scope: "user", userId: "u-1" }]]);
    });
  });

  it("offers only its logging setting to the Telemetry page: a save is read back, decides what is logged and keeps the accounts", async () => {
    const store: Record<string, unknown> = { linkedin: { accounts: [STORED_ACCOUNT] } };
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      status: 201,
      headers: { get: (name: string) => (name === "x-restli-id" ? "urn:li:share:9" : null) },
      text: async () => "",
      json: async () => null,
    })));
    const { registerProvider, captured } = activateWithServices({
      "@cinatra-ai/host:connector-config": buildConfig(store),
      "nango-system": buildNango(),
      "@cinatra-ai/host:instance-connection-gate": buildGate(),
    });
    const provider = registerProvider.mock.calls.find(([capability]) => capability === "llm-provider-surface")?.[1];
    // Nothing of a model provider: no models, no connection, no key.
    expect(provider).toEqual({
      packageName: "@cinatra-ai/linkedin-connector",
      impl: { providerId: "linkedin", getLoggingSettings: expect.any(Function), saveLoggingSettings: expect.any(Function) },
    });

    // On while nothing is stored.
    expect(provider.impl.getLoggingSettings().enabled).toBe(true);
    for (const enabled of [false, true]) {
      await provider.impl.saveLoggingSettings(enabled);
      expect(provider.impl.getLoggingSettings().enabled).toBe(enabled);
      captured.length = 0;
      await getLinkedInDeps().publishPost({ linkedinAccountId: "acc-1", destinationType: "member", destinationId: "d-1", content: "hello" });
      expect(captured.map((entry) => entry.kind)).toEqual(enabled ? ["request", "response"] : []);
    }
    expect((store.linkedin as { accounts: unknown[] }).accounts).toEqual([expect.objectContaining({ id: "acc-1", memberId: "m-1" })]);
  });

  it("the additive saveAccountFromNangoConnection member materializes the account row WITHOUT gating (the save route owns authorization) and returns void", async () => {
    const store: Record<string, unknown> = { linkedin: { accounts: [] } };
    const gate = buildGate();
    const nango = buildNango();
    stubLinkedInProfile();

    const { registerProvider } = activateWithServices({
      "@cinatra-ai/host:connector-config": buildConfig(store),
      "nango-system": nango,
      "@cinatra-ai/host:instance-connection-gate": gate,
    });
    const registration = registerProvider.mock.calls.find(
      (call) => call[0] === "@cinatra-ai/host:linkedin-connection",
    );
    const impl = registration?.[1].impl as {
      saveAccountFromNangoConnection: (input: {
        providerConfigKey: string;
        connectionId: string;
      }) => Promise<void>;
    };

    await expect(
      impl.saveAccountFromNangoConnection({
        providerConfigKey: "cinatra-linkedin",
        connectionId: "conn-1",
      }),
    ).resolves.toBeUndefined();

    const persisted = store.linkedin as { accounts: Array<Record<string, unknown>> };
    expect(persisted.accounts[0]).toMatchObject({ id: "conn-1", memberId: "m-1", name: "Ada Lovelace" });
    // The import-seam readback stays UNGATED (the nango save route machinery
    // authorizes it — the core client's codex round-1 posture, preserved).
    expect(gate.enforceInstanceConnectionUse).not.toHaveBeenCalled();
    expect(gate.enforcePerUserInstanceConnectionUse).not.toHaveBeenCalled();
  });

  it("fails LOUD (descriptive) on a missing host capability at call time", async () => {
    // Nothing published: the first surface the status read touches is the
    // connector-config store — the loud miss names the capability id.
    activateWithServices({});
    await expect(getLinkedInDeps().getStatus()).rejects.toThrow(
      /host service "@cinatra-ai\/host:connector-config" is not registered/,
    );
    // And with config present but the nango-system surface absent, the miss
    // names nango-system (never a silent degradation).
    activateWithServices({
      "@cinatra-ai/host:connector-config": buildConfig({}),
    });
    await expect(getLinkedInDeps().getStatus()).rejects.toThrow(
      /host service "nango-system" is not registered/,
    );
  });

  it("degrades capture to a warn-once SKIP on a pre-2.3.0 host (telemetry only — the publish itself still runs)", async () => {
    const store: Record<string, unknown> = { linkedin: { accounts: [STORED_ACCOUNT] } };
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 201,
      headers: { get: (name: string) => (name === "x-restli-id" ? "urn:li:share:9" : null) },
      text: async () => "",
      json: async () => null,
    }));
    vi.stubGlobal("fetch", fetchMock);
    const { warn } = activateWithServices(
      {
        "@cinatra-ai/host:connector-config": buildConfig(store),
        "nango-system": buildNango(),
        "@cinatra-ai/host:instance-connection-gate": buildGate(),
      },
      { captureAvailable: false },
    );

    await expect(
      getLinkedInDeps().publishPost({
        linkedinAccountId: "acc-1",
        destinationType: "member",
        destinationId: "d-1",
        content: "hello",
      }),
    ).resolves.toMatchObject({ postUrn: "urn:li:share:9" });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("logger.capture is unavailable"));
  });

  it("REPLACES a pre-bound deps slot (always-bind — a hot-update digest swap re-binds fresh resolvers)", async () => {
    const sentinel = vi.fn(async () => ({ status: "connected" as const, detail: "stale" }));
    registerLinkedInConnector({ getStatus: sentinel } as never);
    activateWithServices({
      "@cinatra-ai/host:connector-config": buildConfig({}),
      "nango-system": buildNango(),
      "@cinatra-ai/host:instance-connection-gate": buildGate(),
    });
    await expect(getLinkedInDeps().getStatus()).resolves.toEqual({
      status: "not_connected",
      detail: "Configure LinkedIn OAuth to connect profiles and managed company pages.",
    });
    expect(sentinel).not.toHaveBeenCalled();
  });

  it("fails LOUD with the package name + registration step when the SLOT itself is unbound", () => {
    expect(() => getLinkedInDeps()).toThrow(
      /@cinatra-ai\/linkedin-connector: host runtime deps not registered[\s\S]*registerLinkedInConnector/,
    );
  });
});
