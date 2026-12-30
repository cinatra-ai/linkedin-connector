// A save of one LinkedIn setting or account keeps the settings and accounts
// beside it as they are stored at that moment, also when they change while the
// save waits for LinkedIn or Nango.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createLinkedInApiClient, type LinkedInConnectorConfigSurface, type LinkedInNangoSurface } from "../linkedin-api";

type Settings = Record<string, unknown>;

const account = (id: string, memberId: string, createdAt = "2026-01-01T00:00:00.000Z") => ({
  id,
  memberId,
  name: `Member ${memberId}`,
  destinations: [{ id: memberId, type: "member", name: `Member ${memberId}` }],
  createdAt,
  updatedAt: "2026-01-02T00:00:00.000Z",
});

/** An account that is not complete: it is not listed, and it stays on the row as it is. */
const UNFINISHED = { id: "conn-unfinished", name: " " };

let stored: Settings;
/** What this process read earlier; reads answer it, a change works on what is stored. */
let read: Settings;
let meanwhile: (() => void) | undefined;
let pagesAnswer: boolean;

const config = {
  read: <T,>(): T => structuredClone(read) as T,
  write: (_key: string, value: Settings) => {
    stored = JSON.parse(JSON.stringify(value)) as Settings;
  },
  update: (_key: string, change: (now: Settings) => Settings) => {
    if (vi.isFakeTimers()) vi.advanceTimersByTime(1000);
    // The host may run a change again when the row changed meanwhile.
    const first = change(structuredClone(read));
    const asAnswered = structuredClone(first);
    stored = JSON.parse(JSON.stringify(change(structuredClone(stored)))) as Settings;
    expect(first).toEqual(asAnswered);
  },
};

const deleteNangoConnection = vi.fn(async () => meanwhile?.());
const removeNangoConnectionRecord = vi.fn(async () => undefined);
const getNangoConnection = vi.fn(async () => ({ credentials: { type: "OAUTH2", access_token: "made-up-token" } }));
const askLinkedIn = vi.fn(async (url: string) => {
  meanwhile?.();
  const body = url.endsWith("/userinfo") ? { sub: "m-new", name: "Member m-new" } : { elements: [] };
  return { ok: pagesAnswer || url.endsWith("/userinfo"), status: 200, json: async () => body };
});

function client(settings: LinkedInConnectorConfigSurface = config) {
  const nango = {
    providerConfigKeys: { linkedin: "cinatra-linkedin" },
    getNangoConnection,
    deleteNangoConnection,
    removeNangoConnectionRecord,
  };
  return createLinkedInApiClient({
    config: () => settings,
    nango: () => nango as unknown as LinkedInNangoSurface,
    gate: vi.fn(),
    capture: vi.fn(async () => undefined),
    captureDirectory: () => "",
  });
}

const accountIdOf = (place: number) => (stored.accounts as Array<{ id: string }>)[place].id;
const accountIds = () => (stored.accounts as Array<{ id: string }>).map(({ id }) => id);
const CONNECT = { providerConfigKey: "cinatra-linkedin", connectionId: "conn-new" };

beforeEach(() => {
  meanwhile = undefined;
  pagesAnswer = true;
  deleteNangoConnection.mockClear();
  removeNangoConnectionRecord.mockClear();
  getNangoConnection.mockClear();
  askLinkedIn.mockClear();
  read = { clientId: "made-up-id", loggingEnabled: true, accounts: [account("conn-1", "m-1")] };
  stored = structuredClone(read);
  vi.stubGlobal("fetch", askLinkedIn);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("saving one LinkedIn setting or account", () => {
  it("switching the log keeps the accounts and settings beside it", async () => {
    stored = { ...stored, another: "setting", accounts: [account("conn-1", "m-1"), account("conn-2", "m-2")] };
    const before = structuredClone(stored);
    await client().saveLoggingSettings(false);
    expect(stored).toEqual({ ...before, loggingEnabled: false });
  });

  it("adding an account keeps an account and a log switch that are stored during the save", async () => {
    meanwhile = () => {
      stored = { ...stored, loggingEnabled: false, accounts: [account("conn-2", "m-2"), account("conn-1", "m-1"), UNFINISHED] };
    };
    await client().saveAccountFromNangoConnection(CONNECT);
    expect(accountIds()[0]).toBe("conn-new");
    expect((stored.accounts as unknown[]).slice(1)).toEqual([account("conn-2", "m-2"), account("conn-1", "m-1"), UNFINISHED]);
    expect(stored).toMatchObject({ clientId: "made-up-id", loggingEnabled: false });
  });

  it("adding an account leaves out one that is removed during the save", async () => {
    meanwhile = () => {
      stored = { ...stored, accounts: [] };
    };
    await client().saveAccountFromNangoConnection(CONNECT);
    expect(accountIds()).toEqual(["conn-new"]);
  });

  it("connecting a member again takes the place and the first date of the account stored at that moment", async () => {
    stored = { ...stored, accounts: [account("conn-1", "m-1"), account("conn-old", "m-new", "2025-06-01T00:00:00.000Z")] };
    const saved = await client().saveAccountFromNangoConnection(CONNECT);
    expect(accountIds()).toEqual(["conn-new", "conn-1"]);
    expect(saved.createdAt).toBe("2025-06-01T00:00:00.000Z");
    expect((stored.accounts as unknown[])[0]).toMatchObject({ memberId: "m-new", createdAt: saved.createdAt });
  });

  it("connecting a member again takes the first date of that member, not of another member with the same connection", async () => {
    stored = {
      ...stored,
      accounts: [account("conn-new", "m-1", "2024-01-01T00:00:00.000Z"), account("conn-old", "m-new", "2025-06-01T00:00:00.000Z")],
    };
    const saved = await client().saveAccountFromNangoConnection(CONNECT);
    expect(saved.createdAt).toBe("2025-06-01T00:00:00.000Z");
    expect(stored.accounts).toEqual([JSON.parse(JSON.stringify(saved))]);
  });

  it("connecting another member with a stored connection takes the place of that account, and not its date", async () => {
    stored = { ...stored, accounts: [account("conn-new", "m-1", "2024-01-01T00:00:00.000Z")] };
    const saved = await client().saveAccountFromNangoConnection(CONNECT);
    expect(saved.createdAt).toBe(saved.updatedAt);
    expect(stored.accounts).toEqual([JSON.parse(JSON.stringify(saved))]);
  });

  it("connecting a member keeps an account of the same member that is not complete, and does not take its date", async () => {
    const half = { id: "conn-half", memberId: "m-new", name: " ", createdAt: "2025-06-01T00:00:00.000Z" };
    stored = { ...stored, accounts: [half, account("conn-1", "m-1")] };
    const saved = await client().saveAccountFromNangoConnection(CONNECT);
    expect((stored.accounts as unknown[]).slice(1)).toEqual([half, account("conn-1", "m-1")]);
    expect(saved.createdAt).toBe(saved.updatedAt);
  });

  it("connecting again takes the place of an account that is not complete and has the same connection", async () => {
    stored = { ...stored, accounts: [{ id: "conn-new", name: " " }, account("conn-1", "m-1")] };
    await client().saveAccountFromNangoConnection(CONNECT);
    expect(accountIds()).toEqual(["conn-new", "conn-1"]);
    expect((stored.accounts as unknown[])[0]).toMatchObject({ memberId: "m-new" });
  });

  it("connecting a member again without an answer about company pages keeps the pages stored at that moment", async () => {
    pagesAnswer = false;
    const page = { id: "42", type: "organization", name: "Example Company", urn: "urn:li:organization:42" };
    const member = account("conn-old", "m-new");
    meanwhile = () => {
      stored = { ...stored, accounts: [{ ...member, destinations: [...member.destinations, null, page] }] };
    };
    const saved = await client().saveAccountFromNangoConnection(CONNECT);
    expect(saved.destinations).toEqual([...member.destinations, page]);
    expect(stored.accounts).toEqual([JSON.parse(JSON.stringify(saved))]);
  });

  it("removing an account keeps an account that is stored during the removal", async () => {
    meanwhile = () => {
      stored = { ...stored, accounts: [account("conn-1", "m-1"), account("conn-2", "m-2"), UNFINISHED] };
    };
    await client().deleteAccount("conn-1");
    expect(stored.accounts).toEqual([account("conn-2", "m-2"), UNFINISHED]);
    expect(deleteNangoConnection.mock.calls).toEqual([["cinatra-linkedin", "conn-1"]]);
    expect(removeNangoConnectionRecord.mock.calls).toEqual([["linkedin", "conn-1"]]);
  });

  it.each([undefined, " "])("connecting a member again takes the time of the save when the first date is %j", async (createdAt) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    stored = { ...stored, accounts: [{ ...account("conn-old", "m-new"), createdAt }] };
    const saved = await client().saveAccountFromNangoConnection(CONNECT);
    expect(saved.createdAt).toBe(saved.updatedAt);
  });

  it("adding and removing an account work beside empty entries, and keep them", async () => {
    const others = [{ ...account("conn-2", "m-2"), destinations: [null] }, null];
    read = { ...read, accounts: [...others, account("conn-1", "m-1")] };
    stored = structuredClone(read);
    await client().saveAccountFromNangoConnection(CONNECT);
    expect((stored.accounts as unknown[]).slice(1)).toEqual(read.accounts);
    await client().deleteAccount("conn-1");
    expect((stored.accounts as unknown[]).slice(1)).toEqual(others);
    expect(accountIdOf(0)).toBe("conn-new");
  });

  it("a host that cannot change one setting gets an error before anything is changed", async () => {
    const older = client({ read: config.read, write: config.write } as LinkedInConnectorConfigSurface);
    const before = stored;
    await expect(older.saveLoggingSettings(false)).rejects.toThrow("not saved");
    await expect(older.saveAccountFromNangoConnection(CONNECT)).rejects.toThrow("not saved");
    await expect(older.deleteAccount("conn-1")).rejects.toThrow("not saved");
    expect(getNangoConnection).not.toHaveBeenCalled();
    expect(askLinkedIn).not.toHaveBeenCalled();
    expect(deleteNangoConnection).not.toHaveBeenCalled();
    expect(removeNangoConnectionRecord).not.toHaveBeenCalled();
    expect(stored).toBe(before);
  });
});
