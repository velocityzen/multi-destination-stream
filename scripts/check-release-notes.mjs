// Run by release-it before a release. The GitHub release takes its notes from
// RELEASE.md, so stop if they're missing, empty, or unchanged since the last
// tag, which would mean they're still the previous release's.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

function fail(problem) {
  console.error(
    `RELEASE.md ${problem}. Write the notes for this release there and commit them.`,
  );
  process.exit(1);
}

function git(...args) {
  return execFileSync("git", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}

let notes;
try {
  notes = readFileSync("RELEASE.md", "utf8");
} catch {
  fail("is missing");
}
if (notes.trim() === "") {
  fail("is empty");
}

let latestTag;
try {
  latestTag = git("describe", "--tags", "--abbrev=0");
} catch {
  // no release yet
}
if (
  latestTag &&
  git("diff", "--name-only", latestTag, "HEAD", "--", "RELEASE.md") === ""
) {
  fail(`hasn't changed since ${latestTag}`);
}
