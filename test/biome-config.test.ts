/**
 * Biome config drift guard.
 *
 * Dependabot bumps @biomejs/biome in package.json and the lockfile but
 * never touches the $schema URL in biome.json. Biome prints a migrate
 * warning on every check while the two versions differ, and `biome ci`
 * stays green through the mismatch, so nothing else catches it. This
 * test pins the schema version to the installed CLI version.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..");

describe("biome.json", () => {
  it("uses the $schema version of the installed @biomejs/biome", () => {
    const config = JSON.parse(readFileSync(join(ROOT, "biome.json"), "utf8"));
    const schema: unknown = config.$schema;
    expect(typeof schema).toBe("string");

    const match = /\/schemas\/([^/]+)\/schema\.json$/.exec(String(schema));
    const schemaVersion = match?.[1];
    expect(
      schemaVersion,
      `biome.json $schema URL does not name a schema version: ${String(schema)}`,
    ).toBeDefined();

    const installed = JSON.parse(
      readFileSync(join(ROOT, "node_modules", "@biomejs", "biome", "package.json"), "utf8"),
    );
    const cliVersion: unknown = installed.version;
    expect(typeof cliVersion).toBe("string");

    expect(
      schemaVersion,
      `biome.json $schema version ${schemaVersion} does not match the installed ` +
        `@biomejs/biome ${String(cliVersion)}. Update the $schema URL in biome.json.`,
    ).toBe(cliVersion);
  });
});
