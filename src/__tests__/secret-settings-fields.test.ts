// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import { createLinkedInApiClient } from "../linkedin-api";

describe("LinkedIn secret settings fields", () => {
  // red-first-expect: The manifest declares only clientSecret in the linkedin settings row
  it("declares the exact secret settings fields", () => {
    const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
    expect(
      manifest.cinatra.secretSettingsFields,
      "The manifest declares only clientSecret in the linkedin settings row",
    ).toStrictEqual({ linkedin: ["clientSecret"] });
  });

  it("writes clientSecret at the top level of the linkedin row when saving logging settings", async () => {
    const store: Record<string, Record<string, unknown>> = {
      linkedin: { clientId: "dummy-id", clientSecret: "dummy-secret", accounts: [] },
    };
    const config = {
      read: <T,>(key: string, fallback: T): T => (store[key] as T | undefined) ?? fallback,
      update: (key: string, change: (stored: Record<string, unknown>) => Record<string, unknown>) => {
        store[key] = change({ ...store[key] });
      },
    };
    const client = createLinkedInApiClient({
      config: () => config,
      nango: vi.fn(),
      gate: vi.fn(),
      capture: vi.fn(),
      captureDirectory: vi.fn(),
    });

    await client.saveLoggingSettings(false);

    expect(store.linkedin).toMatchObject({ clientSecret: "dummy-secret", loggingEnabled: false });
  });
});
