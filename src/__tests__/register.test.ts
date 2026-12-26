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
    write: vi.fn((key: string, value: unknown) => {
      store[key] = value;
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
    expect(config.write).not.toHaveBeenCalled();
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
    expect(config.write).not.toHaveBeenCalled();
  });

  it("propagates a missing Nango access token error without writing config", async () => {
    const nango = buildNango({
      getNangoConnection: vi.fn(async () => ({ credentials: { type: "OAUTH2" } })),
    });
    const { materializer, config } = activateMaterializer(nango);
    await expect(materializer.materialize(linkedInInput)).rejects.toThrow(
      "Unable to load the LinkedIn access token from Nango.",
    );
    expect(config.write).not.toHaveBeenCalled();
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

    const three = { id: "3", type: "organization", name: "Org Three", urn: "urn:li:organization:3" };
    const firstEntry = { organization: one.urn };
    const secondEntry = { organization: two.urn };
    const thirdEntry = { organization: three.urn };
    const personEntry = { organization: "urn:li:person:abCdEf" };

    const unknownEntry = { organization: "urn:li:foo:1" };

    // https://learn.microsoft.com/en-us/linkedin/marketing/community-management/organizations/organization-access-control-by-role
    // https://learn.microsoft.com/en-us/linkedin/shared/api-guide/concepts/pagination
    const page = { count: 10, start: 0, links: [] };
    const nextPage = {
      count: 10,
      start: 0,
      links: [{ type: "application/json", rel: "next", href: "/rest/organizationAcls?count=10&q=roleAssignee&start=10" }],
    };
    // https://learn.microsoft.com/en-us/linkedin/marketing/community-management/organizations/organization-authorizations/organization-authorizations
    const approved = { "com.linkedin.organization.Approved": {} };
    const denied = {
      "com.linkedin.organization.Denied": {
        reasons: ["ORGANIZATION_INACTIVE", "MEMBER_HAS_INSUFFICIENT_PERMISSIONS_IN_ACCESS_CONTROL"],
      },
    };

    function stubOrganizations(options: {
      firstAuthorization?: () => Response;
      firstDetails?: Record<string, unknown>;
      paging?: unknown;
      extraFields?: Record<string, unknown>;
      list?: "timeout" | "empty" | unknown[];
      detailFailure?: string;
      authorizationFailure?: string;
      denied?: string;
    } = {}) {
      const listRequest = vi.fn();
      vi.stubGlobal("fetch", async (url: string) => {
        const path = decodeURIComponent(new URL(url).pathname);
        if (path === "/v2/userinfo") return Response.json({ sub: member.id, name: member.name });
        if (path.endsWith("/organizationAcls")) listRequest();
        if (path === "/v2/organizationAcls") {
          if (options.list === "timeout") throw new DOMException("Timed out", "TimeoutError");
          const elements = options.list === "empty" ? [] : options.list ?? [firstEntry, secondEntry];
          const paging = Object.hasOwn(options, "paging") ? options.paging : page;
          return Response.json({ elements, paging, ...options.extraFields });
        }
        for (const org of [one, two, three]) {
          if (path === `/v2/organizations/${org.id}`) {
            if (options.detailFailure === org.id) return new Response(null, { status: 503 });
            if (org === one && options.firstDetails) return Response.json(options.firstDetails);
            return Response.json({ localizedName: org.name });
          }
          if (path.startsWith("/rest/organizationAuthorizations/") && path.includes(`organization:${org.urn},`)) {
            if (options.authorizationFailure === org.id) return new Response(null, { status: 503 });
            if (org === one && options.firstAuthorization) return options.firstAuthorization();
            return Response.json({ status: options.denied === org.id ? denied : approved });
          }
        }
        throw new Error(`Unexpected request ${url}`);
      });
      return listRequest;
    }

    async function saveWithBothOrganizations() {
      const harness = activateMaterializer();
      stubOrganizations();
      await harness.materializer.materialize(linkedInInput);
      expect(harness.store.linkedin.accounts[0].destinations).toEqual([member, one, two]);
      return harness;
    }

    const renamed = { ...one, name: "Renamed Org One" };
    const stored = [member, one, two];
    const refreshed = [member, renamed, two];
    const removed = [member, two];
    const answer = (status: unknown) => () => Response.json({ status });
    const nullApproval = { "com.linkedin.organization.Approved": null };
    const nullDenial = { "com.linkedin.organization.Denied": null };
    const unexpected = answer({ unexpected: {} });
    const forbidden = () => Response.json({ status: denied }, { status: 403 });

    it.each([
      { title: "approval", reply: answer(approved), expected: refreshed },
      {
        title: "approval with reasons",
        reply: answer({ "com.linkedin.organization.Approved": { reasons: ["EXAMPLE_REASON"] } }),
        expected: refreshed,
      },
      { title: "approval with an unexpected member", reply: answer({ ...approved, unexpected: {} }), expected: refreshed },
      { title: "denial", reply: answer(denied), expected: removed },
      { title: "denial with an unexpected member", reply: answer({ ...denied, unexpected: {} }), expected: removed },
      { title: "denial without reasons", reply: answer({ "com.linkedin.organization.Denied": {} }), expected: removed },
      {
        title: "denial with a new reason",
        reply: answer({ "com.linkedin.organization.Denied": { reasons: ["EXAMPLE_NEW_REASON"] } }),
        expected: removed,
      },
      { title: "null approval", reply: answer(nullApproval), expected: stored },
      { title: "null denial", reply: answer(nullDenial), expected: stored },
      ...[[], "example", 1, true].flatMap((value) => [
        {
          title: `approval set to ${JSON.stringify(value)}`,
          reply: answer({ "com.linkedin.organization.Approved": value }),
          expected: stored,
        },
        {
          title: `denial set to ${JSON.stringify(value)}`,
          reply: answer({ "com.linkedin.organization.Denied": value }),
          expected: stored,
        },
      ]),
      { title: "no answer", reply: () => Response.json(null), expected: stored },
      { title: "a non-object answer", reply: () => Response.json("example"), expected: stored },
      { title: "missing status", reply: () => Response.json({}), expected: stored },
      { title: "null status", reply: answer(null), expected: stored },
      { title: "empty status", reply: answer({}), expected: stored },
      { title: "array status", reply: answer([]), expected: stored },
      { title: "string status", reply: answer("com.linkedin.organization.Denied"), expected: stored },
      { title: "an unexpected status member", reply: unexpected, expected: stored },
      { title: "both approval and denial", reply: answer({ ...approved, ...denied }), expected: stored },
      { title: "approval and null denial", reply: answer({ ...approved, ...nullDenial }), expected: stored },
      { title: "null approval and denial", reply: answer({ ...nullApproval, ...denied }), expected: stored },
      { title: "HTTP 403", reply: forbidden, expected: stored },
      { title: "HTTP 503", reply: () => Response.json({ status: approved }, { status: 503 }), expected: stored },
      {
        title: "a failed request",
        reply: () => {
          throw new DOMException("Timed out", "TimeoutError");
        },
        expected: stored,
      },
    ])("saves the expected destinations after $title", async ({ reply, expected }) => {
      const { materializer, store } = await saveWithBothOrganizations();
      stubOrganizations({ firstAuthorization: reply, firstDetails: { localizedName: renamed.name } });
      await materializer.materialize(linkedInInput);
      expect(store.linkedin.accounts[0].destinations).toEqual(expected);
    });

    it.each([
      { title: "null approval", reply: answer(nullApproval) },
      { title: "an unexpected status member", reply: unexpected },
      { title: "HTTP 403", reply: forbidden },
    ])("adds no organization on the first save after $title", async ({ reply }) => {
      const { materializer, store } = activateMaterializer();
      stubOrganizations({ list: [{ organization: one.urn }], firstAuthorization: reply });
      await materializer.materialize(linkedInInput);
      expect(store.linkedin.accounts[0].destinations).toEqual([member]);
    });

    it.each([
      { title: "an unknown kind", entry: unknownEntry },
      { title: "null", entry: null },
      { title: "a string", entry: one.urn },
      { title: "an invalid kind", entry: { organization: "urn:li:<invalid>:1" } },
      { title: "a missing id", entry: { organization: "urn:li:organization:" } },
      { title: "a nonnumeric suffix", entry: { organization: "urn:li:organization:3x" } },
      { title: "a leading zero", entry: { organization: "urn:li:organization:01" } },
      { title: "leading text", entry: { organization: `before ${three.urn}` } },
      { title: "trailing text", entry: { organization: `${three.urn} after` } },
      { title: "a missing person id", entry: { organization: "urn:li:person:" } },
      { title: "a null address", entry: { organization: null } },
      { title: "a number", entry: { organization: 1 } },
      { title: "a bad second address", entry: { ...firstEntry, organizationTarget: "invalid" } },
    ])("keeps the unlisted organization when another entry has $title", async ({ entry }) => {
      const { materializer, store } = await saveWithBothOrganizations();
      stubOrganizations({ list: [firstEntry, entry] });
      await materializer.materialize(linkedInInput);
      expect(store.linkedin.accounts[0].destinations).toEqual(stored);
    });

    it("keeps both organizations when the only address has an invalid kind", async () => {
      const { materializer, store } = await saveWithBothOrganizations();
      stubOrganizations({ list: [{ organization: "urn:li:<invalid>:1" }] });
      await materializer.materialize(linkedInInput);
      expect(store.linkedin.accounts[0].destinations).toEqual(stored);
    });

    it("removes the second organization only for the four complete paging combinations", async () => {
      const { materializer, store } = await saveWithBothOrganizations();
      const baseline = { ...store.linkedin, loggingEnabled: false };
      const starts = [0, undefined, 1, -1, "0", null];
      const counts = [10, undefined, 1, 0, -1, 1.5, "10", null];
      const totals = [undefined, 1, 0, 2, 1.5, "1", null];
      const links = [undefined, [], nextPage.links, [{ rel: "prev" }], [{ rel: "self" }], [null], {}, null];
      const removals: Record<string, unknown>[] = [];

      // Response.json omits fields set to undefined.
      for (const start of starts) {
        for (const count of counts) {
          for (const total of totals) {
            for (const linkList of links) {
              store.linkedin = structuredClone(baseline);
              const paging = { start, count, total, links: linkList };
              stubOrganizations({ list: [firstEntry], paging });
              await materializer.materialize(linkedInInput);
              const destinations = store.linkedin.accounts[0].destinations;
              const kept = destinations.some((entry) => entry.id === two.id);
              if (!kept) removals.push(paging);
              expect(destinations, JSON.stringify(paging)).toEqual(kept ? stored : [member, one]);
            }
          }
        }
      }

      expect(removals).toStrictEqual([
        { start: 0, count: 10, total: undefined, links: undefined },
        { start: 0, count: 10, total: undefined, links: [] },
        { start: 0, count: 10, total: 1, links: undefined },
        { start: 0, count: 10, total: 1, links: [] },
      ]);
    });

    it.each([
      { title: "missing paging", paging: undefined },
      { title: "null paging", paging: null },
      { title: "string paging", paging: "example" },
      { title: "a full page of two", paging: { count: 2, start: 0 } },
      { title: "an unsafe count", paging: { ...page, count: Number.MAX_SAFE_INTEGER + 1 } },
      { title: "an unknown paging field", paging: { ...page, nextPageToken: "example" } },
      { title: "a total smaller than the page", paging: { ...page, total: 1 } },
    ])("keeps the unlisted organization with $title", async ({ paging }) => {
      const { materializer, store } = await saveWithBothOrganizations();
      stubOrganizations({ list: [firstEntry, personEntry], paging });
      await materializer.materialize(linkedInInput);
      expect(store.linkedin.accounts[0].destinations).toEqual(stored);
    });

    it("keeps the unlisted organization when the list includes metadata", async () => {
      const { materializer, store } = await saveWithBothOrganizations();
      stubOrganizations({ list: [firstEntry], extraFields: { metadata: { nextPageToken: "example" } } });
      await materializer.materialize(linkedInInput);
      expect(store.linkedin.accounts[0].destinations).toEqual(stored);
    });

    it("reads both conflicting addresses and keeps the unlisted organization", async () => {
      const { materializer, store } = await saveWithBothOrganizations();
      stubOrganizations({ list: [{ ...firstEntry, organizationTarget: three.urn }] });
      await materializer.materialize(linkedInInput);
      expect(store.linkedin.accounts[0].destinations).toEqual([member, one, three, two]);
    });

    it.each([
      { title: "a missing address", list: [firstEntry, {}], paging: { ...page, total: 2 } },
      { title: "an unknown kind", list: [unknownEntry], paging: { ...page, total: 1 } },
      {
        title: "person ids that differ in case",
        list: [{ ...personEntry, organizationTarget: "urn:li:person:abcdef" }],
        paging: { ...page, total: 1 },
      },
      { title: "an empty list without paging", list: [], paging: undefined },
      { title: "an empty list with total 1", list: [], paging: { ...page, total: 1 } },
      { title: "an empty list with a next link", list: [], paging: { ...nextPage, total: 0 } },
      { title: "one entry with a next link", list: [personEntry], paging: { ...nextPage, total: 1 } },
    ])("keeps every stored organization when a page looks complete but is not ($title)", async ({ list, paging }) => {
      const { materializer, store } = await saveWithBothOrganizations();
      const listRequest = stubOrganizations({ list, paging });
      await materializer.materialize(linkedInInput);
      expect(store.linkedin.accounts[0].destinations).toEqual(stored);
      expect(listRequest).toHaveBeenCalledTimes(1);
    });

    // red-first-pin: removes both organizations when person addresses differ only in prefix and kind case
    it("removes both organizations when person addresses differ only in prefix and kind case", async () => {
      const { materializer, store } = await saveWithBothOrganizations();
      stubOrganizations({ list: [{ ...personEntry, organizationTarget: "URN:LI:PERSON:abCdEf" }] });
      await materializer.materialize(linkedInInput);
      expect(store.linkedin.accounts[0].destinations).toEqual([member]);
    });

    // red-first-pin: removes the second organization with $title
    it.each([
      { title: "only the first organization", list: [firstEntry], paging: page },
      { title: "the first organization and a person", list: [firstEntry, personEntry], paging: page },
      { title: "no links field", list: [firstEntry], paging: { start: 0, count: 10 } },
      {
        title: "the first organization and a brand",
        list: [firstEntry, { organizationTarget: "urn:li:organizationBrand:2" }],
        paging: page,
      },
      { title: "a total including the person", list: [firstEntry, personEntry], paging: { ...page, total: 2 } },
      {
        title: "matching addresses in different cases",
        list: [{ ...firstEntry, organizationTarget: one.urn.toUpperCase() }],
        paging: page,
      },
      { title: "an explicit denial", list: [firstEntry, secondEntry], paging: page, denied: two.id },
    ])("removes the second organization with $title", async (options) => {
      const { materializer, store } = await saveWithBothOrganizations();
      stubOrganizations(options);
      await materializer.materialize(linkedInInput);
      expect(store.linkedin.accounts[0].destinations).toEqual([member, one]);
    });

    it("keeps a denied organization and adds an approved one in list order on a partial page", async () => {
      const { materializer, store } = await saveWithBothOrganizations();
      stubOrganizations({ list: [thirdEntry, secondEntry], paging: nextPage, denied: two.id });
      await materializer.materialize(linkedInInput);
      expect(store.linkedin.accounts[0].destinations).toEqual([member, three, two, one]);
    });

    it("adds no new denied organization on a partial page", async () => {
      const { materializer, store } = await saveWithBothOrganizations();
      stubOrganizations({ list: [thirdEntry], paging: nextPage, denied: three.id });
      await materializer.materialize(linkedInInput);
      expect(store.linkedin.accounts[0].destinations).toEqual(stored);
    });

    it("reads every valid address even beside an invalid one", async () => {
      const { materializer, store } = await saveWithBothOrganizations();
      stubOrganizations({
        list: [{ organization: null, organizationalTarget: three.urn.toUpperCase(), organizationTarget: two.urn }],
      });
      await materializer.materialize(linkedInInput);
      expect(store.linkedin.accounts[0].destinations).toEqual([member, three, two, one]);
    });

    it.each([
      { title: "empty details", firstDetails: {}, expected: stored },
      { title: "blank localizedName", firstDetails: { localizedName: "  " }, expected: stored },
      { title: "numeric localizedName", firstDetails: { localizedName: 1 }, expected: stored },
      { title: "an object name", firstDetails: { name: {} }, expected: stored },
      { title: "null names", firstDetails: { localizedName: null, name: null }, expected: stored },
      { title: "a fallback after blanks", firstDetails: { localizedName: " ", name: " Renamed Org One " }, expected: refreshed },
      { title: "a fallback after a number", firstDetails: { localizedName: 1, name: renamed.name }, expected: refreshed },
    ])("saves the expected organization name with $title", async ({ firstDetails, expected }) => {
      const { materializer, store } = await saveWithBothOrganizations();
      stubOrganizations({ firstDetails });
      await materializer.materialize(linkedInInput);
      expect(store.linkedin.accounts[0].destinations).toEqual(expected);
    });

    // red-first-pin: gives a new organization a placeholder name when details are empty
    it("gives a new organization a placeholder name when details are empty", async () => {
      const { materializer, store } = activateMaterializer();
      stubOrganizations({ list: [firstEntry], firstDetails: {} });
      await materializer.materialize(linkedInInput);
      expect(store.linkedin.accounts[0].destinations).toEqual([member, { ...one, name: "Organization 1" }]);
    });

    it("keeps both organizations when the list request times out", async () => {
      const { materializer, store } = await saveWithBothOrganizations();
      stubOrganizations({ list: "timeout" });
      await expect(materializer.materialize(linkedInInput)).resolves.toEqual({ handled: true });
      expect(store.linkedin.accounts[0].destinations).toEqual([member, one, two]);
    });

    // red-first-pin: removes both organizations when the list contains only a person
    it("removes both organizations when the list contains only a person", async () => {
      const { materializer, store } = await saveWithBothOrganizations();
      stubOrganizations({ list: [personEntry] });
      await materializer.materialize(linkedInInput);
      expect(store.linkedin.accounts[0].destinations).toEqual([member]);
    });

    // red-first-pin: removes both organizations when an empty page reports zero entries
    it("removes both organizations when an empty page reports zero entries", async () => {
      const { materializer, store } = await saveWithBothOrganizations();
      stubOrganizations({ list: [], paging: { ...page, total: 0 } });
      await materializer.materialize(linkedInInput);
      expect(store.linkedin.accounts[0].destinations).toEqual([member]);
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
      const firstAuthorization = vi.fn(answer(denied));
      stubOrganizations({ detailFailure: one.id, firstAuthorization });
      await materializer.materialize(linkedInInput);
      expect(firstAuthorization).not.toHaveBeenCalled();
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
