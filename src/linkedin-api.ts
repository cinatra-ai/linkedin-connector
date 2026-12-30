// The LinkedIn API client — RELOCATED from cinatra core `src/lib/linkedin-api.ts`
// (cinatra#975 Wave 3, epic #978: connector-registered instance capabilities
// replace core vendor API clients). This connector now OWNS the client; core's
// copy is evicted by the follow-up core PR once every connector slice merges.
//
// Behavior is byte-equivalent to the core client it replaces, with the two
// sanctioned boundary substitutions of the contracts lane:
//   - persistence/credentials/authz reach the host ONLY through published
//     capabilities (`@cinatra-ai/host:connector-config`, the connector-authored
//     `nango-system` surface, and the `@cinatra-ai/host:instance-connection-gate`
//     seam of cinatra#1077 — authz itself stays core, #975). Every host surface
//     is resolved LAZILY at call time and FAILS LOUD when unresolved.
//   - the request/response file log (pre-#981: a direct `node:fs` write under
//     `data/logs/linkedin-api/`) routes through the host-owned
//     `ctx.logger.capture` channel (cinatra#981; `node:fs` is banned in
//     extension source by the cinatra#979 conformance gate). The
//     enabled/redaction policy stays extension-owned and unchanged: the same
//     `loggingEnabled` settings gate, the same entry labels/kinds/bodies —
//     secret values (bearer tokens, client secrets) are never logged, exactly
//     as before.
//
// Audit-source parity: the per-connection use-gate calls keep the EXACT
// `source: "linkedin-api"` labels the core client emits, so audit rows are
// indistinguishable across the relocation.
//
// `fetchWithTimeout` is a pure relocated copy (`./lib/fetch-with-timeout`) —
// a neutral helper, not a host surface.

import { checkPublishInput } from "./publish-input";
import { beforePublish, PublishRefusal } from "./publish-refusal";
import { fetchWithTimeout } from "./lib/fetch-with-timeout";

const LINKEDIN_API_VERSION = "202603";

/** The connector-config row key shared with the admin half
 * (`@cinatra-ai/linkedin-oauth-connector` writes the same "linkedin" row). */
const LINKEDIN_CONFIG_KEY = "linkedin";

/** The open nango connector vendor key this client's connections live under. */
const LINKEDIN_CONNECTOR_KEY = "linkedin";

// ---------------------------------------------------------------------------
// Host surfaces (local STRUCTURAL shapes — the serverEntry graph keeps SDK
// imports type-only, so the shapes are declared here and the impls arrive as
// DATA through `ctx.capabilities` / `ctx.logger`, adapted by ./register.ts).
// ---------------------------------------------------------------------------

/** The generic host connector-config KV service
 * (`@cinatra-ai/host:connector-config`) — sync. `update` applies a change to
 * the row as it is stored at that moment and may run it more than once, so a
 * change only computes. Without `update` a save fails. */
export type LinkedInConnectorConfigSurface = {
  read<T>(connectorId: string, fallback: T): T;
  update?(connectorId: string, change: (stored: Record<string, unknown>) => Record<string, unknown>): void;
};

/** The subset of the connector-authored `nango-system` capability surface this
 * client uses (structural mirror of `NangoSystemSurface` — import-era
 * signatures preserved; sync stays sync). */
export type LinkedInNangoSurface = {
  isNangoConfigured(): boolean;
  getNangoOAuthCallbackUrl(): string;
  listSavedNangoConnections(
    connectorKey: string,
    options?: { scope?: "app" | "user"; userId?: string },
  ): Array<{
    connectorKey: string;
    connectionId: string;
    providerConfigKey: string;
    connectedAt: string;
    scope?: "app" | "user";
    userId?: string;
    displayName?: string;
    email?: string;
  }>;
  removeNangoConnectionRecord(
    connectorKey: string,
    connectionId: string,
    options?: { scope?: "app" | "user"; userId?: string },
  ): Promise<void>;
  ensureNangoIntegration(input: {
    provider: string;
    providerConfigKey: string;
    displayName: string;
    credentials?: {
      type: "OAUTH2";
      client_id: string;
      client_secret: string;
      scopes?: string;
    };
  }): Promise<unknown>;
  getNangoConnection(
    providerConfigKey: string,
    connectionId: string,
    options?: { forceRefresh?: boolean; refreshToken?: boolean },
  ): Promise<{
    credentials?: { type?: string; [k: string]: unknown };
    end_user?: { display_name?: string | null; email?: string | null } | null;
    [k: string]: unknown;
  } | null>;
  deleteNangoConnection(providerConfigKey: string, connectionId: string): Promise<void>;
  getNangoOAuth2IntegrationCredentials(
    providerConfigKey: string,
  ): Promise<{ clientId?: string; clientSecret?: string; scopes?: string } | null>;
  /** Const provider-config key map (single author: the nango connector). */
  providerConfigKeys: Readonly<Record<string, string>>;
};

type SavedLinkedInConnection = ReturnType<LinkedInNangoSurface["listSavedNangoConnections"]>[number];

/** The per-instance connection use-gate seam
 * (`@cinatra-ai/host:instance-connection-gate`, cinatra#1077 — #975 Wave 3
 * prerequisite). Gate decision/audit/actor construction stay HOST-SIDE; a
 * deny THROWS fail-closed out of the enforce members; `{ gated: false }`
 * preserves the pre-#967 ungated fallback the core client carried. */
export type LinkedInConnectionGateSurface = {
  enforceInstanceConnectionUse(input: {
    connectorKey: string;
    connectionId: string;
    binding?: { orgId?: string; runBy?: string };
    source: string;
    runId?: string;
  }): Promise<{ gated: boolean }>;
  enforcePerUserInstanceConnectionUse(input: {
    connectorKey: string;
    connectionId: string;
    userId: string;
    source: string;
    runId?: string;
  }): Promise<{ gated: boolean }>;
  /** May the current call use this connection? The host knows the person, the
   * organization and the run; it returns when the call may, and throws in every
   * other case. A host without the member has no answer, so nothing is used. */
  enforceConnectionUseForCall?(input: {
    connectorKey: string;
    connectionId: string;
    source: string;
  }): Promise<void>;
};

/** The lazily-resolving host bindings ./register.ts constructs from `ctx`.
 * Each accessor resolves its capability AT CALL TIME (probe-safe) and FAILS
 * LOUD when the surface is unresolved. `capture`/`captureDirectory` adapt the
 * ambient `ctx.logger` #981 members (see ./register.ts for the skew posture:
 * a pre-2.3.0 host without `logger.capture` degrades to a warn-once skip —
 * telemetry only, never the API behavior). */
export type LinkedInApiHost = {
  config(): LinkedInConnectorConfigSurface;
  nango(): LinkedInNangoSurface;
  gate(): LinkedInConnectionGateSurface;
  capture(entry: { label: string; kind: string; body: unknown }): Promise<void>;
  captureDirectory(): string;
};

// ---------------------------------------------------------------------------
// Domain shapes (unchanged from the core client).
// ---------------------------------------------------------------------------

type LinkedInDestination = {
  id: string;
  type: "member" | "organization";
  name: string;
  urn?: string;
};

export type LinkedInAccountConnection = {
  id: string;
  memberId: string;
  name: string;
  email?: string;
  accessToken?: string;
  tokenExpiresAt?: string;
  profileUrl?: string;
  destinations: LinkedInDestination[];
  createdAt: string;
  updatedAt: string;
};

type LinkedInAPISettings = {
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
  accounts: LinkedInAccountConnection[];
  loggingEnabled?: boolean;
  /** Set by the LinkedIn OAuth connector's admin form for an app whose one
   * product is the Community Management API: such an app has no OpenID
   * scopes, so the member is read through v2/me, and only the client pair
   * saved with the flag belongs to it. Only a stored boolean `true` is on. */
  organizationPosting?: boolean;
};

type LinkedInUserInfoResponse = {
  sub?: string;
  name?: string;
  given_name?: string;
  family_name?: string;
  email?: string;
  picture?: string;
};

type LinkedInMeResponse = {
  id?: string;
  localizedFirstName?: string;
  localizedLastName?: string;
};

type LinkedInMemberIdentity = {
  memberId: string;
  name: string;
  email?: string;
};

type LinkedInOrganizationAclResponse = {
  elements?: Array<Record<string, unknown>>;
};

type LinkedInOrganizationResponse = {
  localizedName?: string;
  vanityName?: string;
  name?: string;
};

type LinkedInPublishResponse = {
  id?: string;
};

type LinkedInDestinationOption = {
  linkedinAccountId: string;
  linkedinAccountName: string;
  destinationType: "member" | "organization";
  destinationId: string;
  destinationName: string;
  authorUrn: string;
};

type LinkedInOrganizationAuthorizationResponse = {
  status?: Record<string, unknown>;
};

export type LinkedInApiClient = ReturnType<typeof createLinkedInApiClient>;

function nowIso() {
  return new Date().toISOString();
}

function normalizeLinkedInRedirectUri(value?: string) {
  const trimmed = String(value ?? "").trim();
  if (!trimmed) {
    return "";
  }

  const withProtocol = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;

  try {
    const url = new URL(withProtocol);
    url.hash = "";
    return url.toString();
  } catch {
    throw new Error("Enter a valid absolute LinkedIn redirect URI, for example http://localhost:3000/api/apps/linkedin/oauth/callback.");
  }
}

function readStoredLinkedInRedirectUri(value?: string) {
  const trimmed = String(value ?? "").trim();
  return trimmed;
}

function buildLinkedInHeaders(accessToken: string) {
  return {
    Authorization: `Bearer ${accessToken}`,
    "X-Restli-Protocol-Version": "2.0.0",
    "Linkedin-Version": LINKEDIN_API_VERSION,
  };
}

function extractOrganizationId(value: unknown) {
  if (typeof value !== "string") {
    return "";
  }
  const match = value.match(/urn:li:organization:(\d+)/i);
  return match?.[1] ?? "";
}

function buildMemberUrn(memberId: string) {
  return `urn:li:person:${memberId}`;
}

function buildOrganizationUrn(organizationId: string) {
  return `urn:li:organization:${organizationId}`;
}

function isLinkedInAuthorizationApproved(payload: LinkedInOrganizationAuthorizationResponse | null) {
  if (!payload?.status || typeof payload.status !== "object" || Array.isArray(payload.status)) {
    return null;
  }
  return Object.keys(payload.status).some((key) => key === "com.linkedin.organization.Approved");
}

function isLinkedInConfigured(settings: LinkedInAPISettings) {
  return Boolean(settings.clientId && settings.clientSecret && settings.redirectUri);
}

function inferLinkedInPostUrl(postUrn: string) {
  return `https://www.linkedin.com/feed/update/${encodeURIComponent(postUrn)}/`;
}

/**
 * Build the connector-owned LinkedIn API client over the lazily-resolving host
 * bindings. Construction does NO host-surface resolution and no I/O
 * (probe-safe) — every member resolves its surfaces at call time.
 */
export function createLinkedInApiClient(host: LinkedInApiHost) {
  /** The Nango provider-config key for LinkedIn, from the nango-system
   * surface's const key map (single author: the nango connector — the core
   * client read the same map via `CINATRA_NANGO_PROVIDER_CONFIG_KEYS`).
   * Fail-loud when the surface publishes no LinkedIn key. */
  function linkedinProviderConfigKey(): string {
    const key = host.nango().providerConfigKeys?.[LINKEDIN_CONNECTOR_KEY];
    if (!key) {
      throw new Error(
        "@cinatra-ai/linkedin-connector: the nango-system surface publishes no " +
          `"${LINKEDIN_CONNECTOR_KEY}" provider-config key — refusing to guess one.`,
      );
    }
    return key;
  }

  function isLinkedInLoggingEnabled() {
    return readSettings().loggingEnabled !== false;
  }

  /** Request/response capture — pre-#981 this was a direct `node:fs` write
   * under `data/logs/linkedin-api/`; it now routes through the host-owned
   * `ctx.logger.capture` channel (storage/rotation host-side). The
   * enabled-gate and the entry shape (label/kind/body, string bodies wrapped
   * as `{ raw }`) are unchanged. Secret material (bearer tokens, client
   * secrets) is never part of an entry — identical to the core client. */
  async function writeLinkedInLogFile(input: {
    label: string;
    kind: "request" | "response";
    body: unknown;
  }) {
    if (!isLinkedInLoggingEnabled()) {
      return;
    }

    const content = typeof input.body === "string" ? { raw: input.body } : input.body;
    await host.capture({ label: input.label, kind: input.kind, body: content });
  }

  /** The admin-owned part of the stored row: the client pair and the
   * organization-posting flag. Only the LinkedIn OAuth connector's form writes
   * them, always together (a Community Management flag over an OpenID pair is
   * an "Invalid scope" Connect). */
  function readAdminOwnedSettings(stored: Partial<LinkedInAPISettings>) {
    return {
      clientId: typeof stored.clientId === "string" && stored.clientId.trim() ? stored.clientId.trim() : undefined,
      clientSecret: typeof stored.clientSecret === "string" && stored.clientSecret.trim() ? stored.clientSecret.trim() : undefined,
      organizationPosting: stored.organizationPosting === true,
    };
  }

  function readSettings(): LinkedInAPISettings {
    return parseSettings(host.config().read<Partial<LinkedInAPISettings>>(LINKEDIN_CONFIG_KEY, { accounts: [] }));
  }

  /** Reads any stored entry, also an empty one. `now` stands for a date that is not stored. */
  function parseAccount(entry: LinkedInAccountConnection | null, now = nowIso()): LinkedInAccountConnection {
    const account: Partial<LinkedInAccountConnection> = entry ?? {};
    return {
      id: String(account.id ?? ""),
      memberId: String(account.memberId ?? ""),
      name: String(account.name ?? "").trim(),
      email: typeof account.email === "string" && account.email.trim() ? account.email.trim() : undefined,
      accessToken: String(account.accessToken ?? "").trim(),
      tokenExpiresAt:
        typeof account.tokenExpiresAt === "string" && account.tokenExpiresAt.trim() ? account.tokenExpiresAt : undefined,
      profileUrl:
        typeof account.profileUrl === "string" && account.profileUrl.trim() ? account.profileUrl.trim() : undefined,
      destinations: Array.isArray(account.destinations)
        ? account.destinations
            .filter(Boolean)
            .map(
              (destination): LinkedInDestination => ({
                id: String(destination.id ?? ""),
                type: destination.type === "organization" ? "organization" : "member",
                name: String(destination.name ?? "").trim(),
                urn: typeof destination.urn === "string" && destination.urn.trim() ? destination.urn.trim() : undefined,
              }),
            )
            .filter((destination) => destination.id && destination.name)
        : [],
      createdAt: typeof account.createdAt === "string" && account.createdAt.trim() ? account.createdAt : now,
      updatedAt: typeof account.updatedAt === "string" && account.updatedAt.trim() ? account.updatedAt : now,
    };
  }

  /** An account that is not complete is not listed. */
  function isComplete(account: LinkedInAccountConnection) {
    return Boolean(account.id && account.memberId && account.name);
  }

  function parseSettings(stored: Partial<LinkedInAPISettings>): LinkedInAPISettings {
    return {
      ...readAdminOwnedSettings(stored),
      redirectUri: readStoredLinkedInRedirectUri(stored.redirectUri),
      accounts: Array.isArray(stored.accounts)
        ? stored.accounts
            .map((account) => parseAccount(account))
            .filter(isComplete)
        : [],
      loggingEnabled: stored.loggingEnabled ?? true,
    };
  }

  /** Answers how to change settings on the row as it is stored at that moment;
   * the settings beside the changed ones stay. A save that calls LinkedIn or
   * Nango takes this first, so a host without `update` refuses it at once. */
  function settingsChanger() {
    const config = host.config();
    if (typeof config.update !== "function") {
      throw new Error(
        "The LinkedIn settings were not saved: this version of Cinatra cannot change one setting. Update Cinatra.",
      );
    }
    return (
      change: (
        accounts: LinkedInAccountConnection[],
        stored: Partial<LinkedInAPISettings>,
      ) => Partial<LinkedInAPISettings>,
    ) =>
      config.update?.(LINKEDIN_CONFIG_KEY, (stored) => ({
        ...stored,
        ...change(Array.isArray(stored.accounts) ? (stored.accounts as LinkedInAccountConnection[]) : [], stored),
      }));
  }

  async function fetchLinkedInJson<T>(url: string, accessToken: string) {
    await writeLinkedInLogFile({
      label: "linkedin-api",
      kind: "request",
      body: {
        endpoint: url,
        method: "GET",
      },
    });
    const response = await fetchWithTimeout(url, {
      headers: buildLinkedInHeaders(accessToken),
      cache: "no-store",
    });
    const payload = (await response.json().catch(() => null)) as (T & { message?: string; error_description?: string }) | null;
    await writeLinkedInLogFile({
      label: "linkedin-api",
      kind: "response",
      body: {
        endpoint: url,
        status: response.status,
        body: payload,
      },
    });
    if (!response.ok) {
      throw new Error(payload?.message || payload?.error_description || "LinkedIn API request failed.");
    }
    return payload;
  }

  /** The member behind an access token. A Community Management app has no
   * OpenID scopes, so it reads v2/me (r_basicprofile); every other app reads
   * v2/userinfo exactly as before. */
  async function readLinkedInMemberIdentity(accessToken: string, organizationPosting: boolean): Promise<LinkedInMemberIdentity> {
    if (organizationPosting) {
      const me = await fetchLinkedInJson<LinkedInMeResponse>("https://api.linkedin.com/v2/me", accessToken);
      return {
        memberId: String(me?.id ?? "").trim(),
        name: [me?.localizedFirstName, me?.localizedLastName].map((value) => String(value ?? "").trim()).filter(Boolean).join(" "),
        email: undefined,
      };
    }

    const userinfo = await fetchLinkedInJson<LinkedInUserInfoResponse>("https://api.linkedin.com/v2/userinfo", accessToken);
    return {
      memberId: String(userinfo?.sub ?? "").trim(),
      name:
        String(userinfo?.name ?? "").trim() ||
        [userinfo?.given_name, userinfo?.family_name].map((value) => String(value ?? "").trim()).filter(Boolean).join(" "),
      email: typeof userinfo?.email === "string" && userinfo.email.trim() ? userinfo.email.trim() : undefined,
    };
  }

  async function resolveLinkedInAccessToken(account: LinkedInAccountConnection) {
    if (!host.nango().isNangoConfigured()) {
      throw new Error("Configure Nango first so LinkedIn API requests can authenticate through Nango.");
    }

    // Owner-aware resolver routing (cinatra#967, W3 residue of #952/#953):
    // resolve (self-heal seeding when absent) the account connection's
    // identity row and gate + audit this credential use through the W2
    // use-gate — via the `instance-connection-gate` seam (cinatra#1077): the
    // decision/audit/actor stay host-side; a DENY throws fail-closed here;
    // `{ gated: false }` keeps the pre-#967 ungated fallback. LinkedIn
    // accounts carry no {orgId, runBy} multi-tenant binding (unlike
    // wordpress/drupal), so an unseeded identity falls back to the
    // single-tenant default owner/org.
    await host.gate().enforceInstanceConnectionUse({
      connectorKey: LINKEDIN_CONNECTOR_KEY,
      connectionId: account.id,
      source: "linkedin-api",
    });

    const connection = await host.nango().getNangoConnection(
      linkedinProviderConfigKey(),
      account.id,
      { forceRefresh: true, refreshToken: true },
    );
    const credentials = (connection as {
      credentials?: {
        type?: string;
        access_token?: string;
      };
    } | null)?.credentials;

    if (credentials?.type === "OAUTH2" && typeof credentials.access_token === "string" && credentials.access_token.trim()) {
      return credentials.access_token;
    }

    throw new Error("Unable to load the LinkedIn access token from Nango.");
  }

  async function readLinkedInUserConnection(input: {
    connectionId: string;
    userId: string;
  }) {
    const savedConnection = host
      .nango()
      .listSavedNangoConnections(LINKEDIN_CONNECTOR_KEY, {
        scope: "user",
        userId: input.userId,
      })
      .find((entry) => entry.connectionId === input.connectionId);
    if (!savedConnection) {
      return null;
    }

    // Owner-aware resolver routing (cinatra#967, W3 residue): this is a
    // strictly per-user (`scope:"user"`) LinkedIn connection with a REAL
    // actor already in hand (`input.userId`) — seed (self-heal) a null-org
    // identity row owned by that exact user, then gate + audit the read as
    // that HumanUser (never a fabricated worker actor; the actor IS the
    // connection owner by construction).
    await host.gate().enforcePerUserInstanceConnectionUse({
      connectorKey: LINKEDIN_CONNECTOR_KEY,
      connectionId: savedConnection.connectionId,
      userId: input.userId,
      source: "linkedin-api",
    });

    return readSavedConnectionToken(savedConnection);
  }

  /** A connection that is not the person's own, such as one its owner shared.
   * Its credential is read only after the host has allowed this call to use it.
   * The host is asked before the connection is looked up: a refused caller gets
   * the same text whether or not the id exists. */
  async function readLinkedInConnectionOfTheCall(connectionId: string) {
    const gate = host.gate();
    if (typeof gate.enforceConnectionUseForCall !== "function") {
      return null;
    }
    await gate.enforceConnectionUseForCall({
      connectorKey: LINKEDIN_CONNECTOR_KEY,
      connectionId,
      source: "linkedin-api",
    });
    const savedConnection = host
      .nango()
      .listSavedNangoConnections(LINKEDIN_CONNECTOR_KEY)
      .find((entry) => entry.connectionId === connectionId);
    return savedConnection ? readSavedConnectionToken(savedConnection) : null;
  }

  async function readSavedConnectionToken(savedConnection: SavedLinkedInConnection) {
    const connection = await host.nango().getNangoConnection(savedConnection.providerConfigKey, savedConnection.connectionId, {
      forceRefresh: true,
      refreshToken: true,
    });
    const credentials = (connection as
      | {
          credentials?: {
            type?: string;
            access_token?: string;
          };
        }
      | null)?.credentials;

    if (credentials?.type !== "OAUTH2" || typeof credentials.access_token !== "string" || !credentials.access_token.trim()) {
      throw new Error("Unable to load the LinkedIn access token from Nango.");
    }

    return {
      accessToken: credentials.access_token,
      savedConnection,
    };
  }

  async function listManagedOrganizationDestinations(accessToken: string) {
    try {
      const aclPayload = await fetchLinkedInJson<LinkedInOrganizationAclResponse>(
        "https://api.linkedin.com/v2/organizationAcls?q=roleAssignee",
        accessToken,
      );
      if (!Array.isArray(aclPayload?.elements)) {
        return null;
      }
      const organizationIds = Array.from(
        new Set(
          aclPayload.elements
            .map((entry) =>
              extractOrganizationId(
                entry?.organization ?? entry?.organizationalTarget ?? entry?.organizationTarget,
              ),
            )
            .filter(Boolean),
        ),
      );

      return await Promise.all(
        organizationIds.map(async (organizationId) => {
          try {
            const organization = await fetchLinkedInJson<LinkedInOrganizationResponse>(
              `https://api.linkedin.com/v2/organizations/${encodeURIComponent(organizationId)}`,
              accessToken,
            );
            if (!organization || typeof organization !== "object" || Array.isArray(organization)) {
              return { id: organizationId, type: null };
            }
            const name = organization.localizedName?.trim() || organization.name?.trim() || `Organization ${organizationId}`;
            return {
              id: organizationId,
              type: "organization" as const,
              name,
              urn: buildOrganizationUrn(organizationId),
            };
          } catch {
            return { id: organizationId, type: null };
          }
        }),
      );
    } catch {
      return null;
    }
  }

  async function memberCanCreateOrganicOrganizationPost(input: {
    accessToken: string;
    memberUrn: string;
    organizationUrn: string;
  }) {
    const encodedImpersonator = encodeURIComponent(input.memberUrn);
    const encodedOrganization = encodeURIComponent(input.organizationUrn);
    const url =
      `https://api.linkedin.com/rest/organizationAuthorizations/` +
      `(impersonator:${encodedImpersonator},organization:${encodedOrganization},action:(organizationContentAuthorizationAction:(actionType:ORGANIC_SHARE_CREATE)))`;

    try {
      const payload = await fetchLinkedInJson<LinkedInOrganizationAuthorizationResponse>(url, input.accessToken);
      return isLinkedInAuthorizationApproved(payload);
    } catch {
      return null;
    }
  }

  /** Asks LinkedIn for the member's company pages and answers how to merge them
   * with the stored ones: a page LinkedIn gave no answer for stays as stored. */
  async function listAuthorizedOrganizationDestinations(input: {
    accessToken: string;
    memberId: string;
  }): Promise<(storedOrganizations: LinkedInDestination[]) => LinkedInDestination[]> {
    const administeredOrganizations = await listManagedOrganizationDestinations(input.accessToken);
    if (administeredOrganizations === null) {
      return (storedOrganizations) => storedOrganizations;
    }

    const memberUrn = buildMemberUrn(input.memberId);
    const answers = await Promise.all(
      administeredOrganizations.map(async (organization) => ({
        organization,
        approved:
          organization.type === null
            ? null
            : await memberCanCreateOrganicOrganizationPost({
                accessToken: input.accessToken,
                memberUrn,
                organizationUrn: organization.urn,
              }),
      })),
    );

    return (storedOrganizations) =>
      answers
        .map(({ organization, approved }) => {
          if (organization.type === null || approved === null) {
            return storedOrganizations.find((entry) => entry.id === organization.id);
          }
          return approved ? organization : undefined;
        })
        .filter((entry): entry is LinkedInDestination => entry !== undefined);
  }

  async function getLinkedInAPISettings() {
    const stored = readSettings();
    const nangoCredentials = await host
      .nango()
      .getNangoOAuth2IntegrationCredentials(linkedinProviderConfigKey());

    // The same precedence as the nango connector's Connect: a Community
    // Management app is always a different LinkedIn app from an OpenID one, so
    // with the flag on only the row's own pair counts, and an incomplete row
    // pair gives no pair. With the flag off, the integration's pair wins.
    const rowPairComplete = Boolean(stored.clientId && stored.clientSecret);
    const clientPair = stored.organizationPosting
      ? {
          clientId: rowPairComplete ? stored.clientId : undefined,
          clientSecret: rowPairComplete ? stored.clientSecret : undefined,
        }
      : {
          clientId: nangoCredentials?.clientId || stored.clientId,
          clientSecret: nangoCredentials?.clientSecret || stored.clientSecret,
        };

    return {
      ...stored,
      ...clientPair,
      redirectUri: stored.redirectUri || normalizeLinkedInRedirectUri(host.nango().getNangoOAuthCallbackUrl()),
    };
  }

  function getLinkedInLoggingSettings() {
    const settings = readSettings();
    return {
      enabled: settings.loggingEnabled !== false,
      // The host-owned #981 capture directory replaces the pre-relocation
      // `data/logs/linkedin-api` path (read-only display value).
      directory: host.captureDirectory(),
    };
  }

  async function listLinkedInAccounts() {
    return readSettings().accounts.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  async function readLinkedInAccountById(accountId: string) {
    return (await listLinkedInAccounts()).find((account) => account.id === accountId) ?? null;
  }

  async function listLinkedInDestinations(options?: {
    scope?: "app" | "user";
    userId?: string;
  }): Promise<LinkedInDestinationOption[]> {
    if (options?.scope === "user") {
      const connections = options.userId
        ? host.nango().listSavedNangoConnections(LINKEDIN_CONNECTOR_KEY, {
            scope: "user",
            userId: options.userId,
          })
        : host
            .nango()
            .listSavedNangoConnections(LINKEDIN_CONNECTOR_KEY)
            .filter((connection) => (connection.scope ?? "app") === "user");

      return connections.map((connection) => {
        const profileName =
          String(connection.displayName ?? "").trim() ||
          String(connection.email ?? "").trim() ||
          "LinkedIn profile";

        return {
          linkedinAccountId: connection.connectionId,
          linkedinAccountName: profileName,
          destinationType: "member" as const,
          destinationId: connection.connectionId,
          destinationName: profileName,
          authorUrn: "",
        };
      });
    }

    const accounts = await listLinkedInAccounts();
    return accounts.flatMap((account) =>
      account.destinations.map((destination) => ({
        linkedinAccountId: account.id,
        linkedinAccountName: account.name,
        destinationType: destination.type,
        destinationId: destination.id,
        destinationName: destination.name,
        authorUrn:
          destination.type === "organization"
            ? destination.urn ?? buildOrganizationUrn(destination.id)
            : destination.urn ?? buildMemberUrn(account.memberId),
      })),
    );
  }

  async function getLinkedInAPIStatus() {
    const settings = await getLinkedInAPISettings();
    const nangoConnections = host.nango().listSavedNangoConnections(LINKEDIN_CONNECTOR_KEY);
    if (nangoConnections.length > 0) {
      return {
        status: "connected" as const,
        detail:
          nangoConnections.length === 1
            ? "1 LinkedIn connection is available."
            : `${nangoConnections.length} LinkedIn connections are available.`,
      };
    }
    if (settings.accounts.length > 0) {
      return {
        status: "connected" as const,
        detail:
          settings.accounts.length === 1
            ? "1 LinkedIn account is connected."
            : `${settings.accounts.length} LinkedIn accounts are connected.`,
      };
    }

    if (isLinkedInConfigured(settings)) {
      return {
        status: "connected" as const,
        detail: "LinkedIn OAuth is configured for Cinatra.",
      };
    }

    return {
      status: "not_connected" as const,
      detail: "Configure LinkedIn OAuth to connect profiles and managed company pages.",
    };
  }

  async function saveLinkedInLoggingSettings(enabled: boolean) {
    settingsChanger()(() => ({ loggingEnabled: enabled }));
  }

  async function saveLinkedInAccountFromNangoConnection(input: {
    providerConfigKey: string;
    connectionId: string;
  }) {
    const changeSettings = settingsChanger();
    const settings = readSettings();

    // NOT gated here (codex round-1 finding, reverting an earlier round-0
    // over-fix). This function is the materializer the generic
    // `/api/nango/connections/save` route invokes DURING
    // `handleNangoConnectionSaveRequest`, BEFORE that route's own POST-save
    // `registerSavedConnectionIdentity` call registers the REAL session
    // {userId, activeOrganizationId} (its PRE-save foreign-identity guard
    // already rejects a request targeting a connection registered to a
    // DIFFERENT owner/org). This function carries NO {orgId, runBy} binding at
    // all, so gating here would ALWAYS self-heal-seed from the single-tenant
    // FALLBACK owner — racing, and potentially conflicting with, the route's
    // real-session registration that runs right after (a spurious 409 on a
    // legitimate first save). This call path is ALREADY fully authorized by
    // that surrounding route machinery — it is not part of the w3-residue this
    // module exists to close. `resolveLinkedInAccessToken` and
    // `readLinkedInUserConnection` (the genuinely bypassing publish-time reads)
    // gate in this file.
    const connection = await host.nango().getNangoConnection(input.providerConfigKey, input.connectionId, {
      forceRefresh: true,
      refreshToken: true,
    });
    const credentials = (connection as
      | {
          credentials?: {
            type?: string;
            access_token?: string;
            expires_at?: string | Date;
          };
          end_user?: {
            email?: string;
          };
        }
      | null)?.credentials;

    if (credentials?.type !== "OAUTH2" || typeof credentials.access_token !== "string" || !credentials.access_token.trim()) {
      throw new Error("Unable to load the LinkedIn access token from Nango.");
    }

    const identity = await readLinkedInMemberIdentity(credentials.access_token, settings.organizationPosting === true);
    const memberId = identity.memberId;
    const memberName = identity.name;
    if (!memberId || !memberName) {
      throw new Error("Unable to load the LinkedIn member profile.");
    }

    const organizationsWith = await listAuthorizedOrganizationDestinations({
      accessToken: credentials.access_token,
      memberId,
    });

    const updatedAt = nowIso();
    const accountRecord: LinkedInAccountConnection = {
      id: input.connectionId,
      memberId,
      name: memberName,
      email:
        identity.email
          ? identity.email
          : typeof connection?.end_user?.email === "string" && connection.end_user.email.trim()
            ? connection.end_user.email.trim()
            : undefined,
      accessToken: undefined,
      tokenExpiresAt:
        typeof credentials.expires_at === "string"
          ? credentials.expires_at
          : credentials.expires_at instanceof Date
            ? credentials.expires_at.toISOString()
            : undefined,
      profileUrl: undefined,
      destinations: [],
      createdAt: updatedAt,
      updatedAt,
    };

    let saved = accountRecord;
    changeSettings((accounts, stored) => {
      const parsed = accounts.map((account) => parseAccount(account, updatedAt));
      const isThisAccount = (account: LinkedInAccountConnection) =>
        account.id === input.connectionId || (isComplete(account) && account.memberId === memberId);
      const storedMember = parsed.find((account) => isComplete(account) && account.memberId === memberId);
      saved = {
        ...accountRecord,
        destinations: [
          { id: memberId, type: "member", name: memberName },
          ...organizationsWith(storedMember?.destinations.filter((entry) => entry.type === "organization") ?? []),
        ],
        createdAt: storedMember?.createdAt ?? updatedAt,
      };
      return {
        // A flag that is no boolean does not stay on the row.
        organizationPosting: stored.organizationPosting === true,
        accounts: [saved, ...accounts.filter((_, index) => !isThisAccount(parsed[index]))],
      };
    });

    return saved;
  }

  async function deleteLinkedInAccount(accountId: string) {
    const changeSettings = settingsChanger();
    await host.nango().deleteNangoConnection(linkedinProviderConfigKey(), accountId);
    await host.nango().removeNangoConnectionRecord(LINKEDIN_CONNECTOR_KEY, accountId);
    // The connection is gone by now, so the entry goes too, whatever the other entries hold.
    changeSettings((accounts) => ({ accounts: accounts.filter((account) => String(account?.id ?? "") !== accountId) }));
  }

  async function publishLinkedInPost(input: {
    linkedinAccountId: string;
    destinationType: "member" | "organization";
    destinationId: string;
    content: string;
    userId?: string;
  }) {
    const endpoint = "https://api.linkedin.com/v2/ugcPosts";
    const request = await beforePublish(async (): Promise<RequestInit> => {
      const post = checkPublishInput(input);
      const account = await readLinkedInAccountById(post.linkedinAccountId);
      let accessToken = "";
      let memberId = "";

      if (account) {
        accessToken = await resolveLinkedInAccessToken(account);
        memberId = account.memberId;
      } else {
        const connectionId = post.linkedinAccountId;
        const userConnection =
          (input.userId ? await readLinkedInUserConnection({ connectionId, userId: input.userId }) : null) ??
          (await readLinkedInConnectionOfTheCall(connectionId));
        if (!userConnection) {
          throw new Error("LinkedIn account not found.");
        }

        accessToken = userConnection.accessToken;
        memberId = (await readLinkedInMemberIdentity(accessToken, readSettings().organizationPosting === true)).memberId;
        if (!memberId) {
          throw new Error("Unable to load the LinkedIn member profile.");
        }
      }

      const author =
        post.destinationType === "organization"
          ? buildOrganizationUrn(post.destinationId)
          : buildMemberUrn(memberId);

      const body = {
        author,
        lifecycleState: "PUBLISHED",
        specificContent: {
          "com.linkedin.ugc.ShareContent": {
            shareCommentary: {
              text: post.content,
            },
            shareMediaCategory: "NONE",
          },
        },
        visibility: {
          "com.linkedin.ugc.MemberNetworkVisibility": "PUBLIC",
        },
      };

      await writeLinkedInLogFile({
        label: "linkedin-publish-post",
        kind: "request",
        body: {
          endpoint,
          method: "POST",
          body,
        },
      });

      return {
        method: "POST",
        headers: {
          ...buildLinkedInHeaders(accessToken),
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        cache: "no-store",
        redirect: "manual",
      };
    });

    let response: Response;
    try {
      response = await fetchWithTimeout(endpoint, request);
    } catch {
      throw new Error("LinkedIn did not answer the publish request, so the post may be out. Check LinkedIn before you publish it again.");
    }

    const { status } = response;
    const headerId = response.headers.get("x-restli-id");
    const text = await response.text().catch(() => null);
    let payload: LinkedInPublishResponse | null = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      // Keep the raw text for the log.
    }

    try {
      await writeLinkedInLogFile({
        label: "linkedin-publish-post",
        kind: "response",
        body: {
          status,
          headers: { "x-restli-id": headerId },
          body: payload ?? text,
        },
      });
    } catch {
      console.warn("[linkedin-connector] the answer to a publish could not be logged");
    }

    if (!response.ok) {
      if (status >= 400 && status < 500 && ![408, 409, 425, 429].includes(status)) {
        throw new PublishRefusal(`LinkedIn refused the post (HTTP ${status}).`);
      }
      throw new Error(`LinkedIn did not confirm the post (HTTP ${status}), so it may be out. Check LinkedIn before you publish it again.`);
    }

    const bodyId = typeof payload?.id === "string" ? payload.id.trim() : "";
    const postUrn = bodyId || (typeof headerId === "string" ? headerId.trim() : "");
    if (!postUrn) {
      throw new Error("LinkedIn accepted the post but named no id, so it is not known whether it is out. Check LinkedIn before you publish it again.");
    }

    return {
      postUrn,
      postUrl: inferLinkedInPostUrl(postUrn),
    };
  }

  return {
    getSettings: getLinkedInAPISettings,
    getStatus: getLinkedInAPIStatus,
    getLoggingSettings: getLinkedInLoggingSettings,
    listAccounts: listLinkedInAccounts,
    readAccountById: readLinkedInAccountById,
    listDestinations: listLinkedInDestinations,
    saveLoggingSettings: saveLinkedInLoggingSettings,
    saveAccountFromNangoConnection: saveLinkedInAccountFromNangoConnection,
    deleteAccount: deleteLinkedInAccount,
    publishPost: publishLinkedInPost,
  };
}
