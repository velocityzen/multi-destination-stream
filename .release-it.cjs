const { readFileSync } = require("node:fs");

/** @type {import("release-it").Config} */
module.exports = {
  hooks: {
    // stops the release before anything changes if RELEASE.md isn't written
    // for it
    "before:init": "node scripts/check-release-notes.mjs",
  },
  git: {
    requireBranch: "main",
  },
  github: {
    release: true,
    // read in a dry run too, so `release-it --dry-run` previews the notes
    releaseNotes: () => readFileSync("RELEASE.md", "utf8"),
  },
};
