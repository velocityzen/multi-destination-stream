import { defineConfig } from "vitest/config";

const nightly = process.env.PROPERTY_TESTS === "nightly";

export default defineConfig({
  test: {
    coverage: {
      include: ["lib/**/*.ts"],
      thresholds: {
        statements: 100,
        functions: 100,
        lines: 100,
        branches: 95,
      },
    },
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: ["tests/*.test.ts"],
        },
      },
      {
        extends: true,
        test: {
          name: "properties",
          include: ["tests/properties/**/*.test.ts"],
          setupFiles: ["tests/properties/setup.ts"],
          // Hegel runs every case of a property inside one test, and a hang
          // costs one deadline per shrink attempt.
          testTimeout: nightly ? 1_800_000 : 120_000,
        },
      },
    ],
  },
});
