import * as hegel from "@hegeldev/hegel";

// Hegel picks its settings profile from the environment: `development`
// locally (100 cases, random seed, failures saved in .hegel/) and `ci` on a CI
// server (100 cases, derandomized, no example database).
//
// PROPERTY_TESTS=nightly asks for a deeper, randomized search. Hegel's own
// HEGEL_DEFAULT_PROFILE can't name a profile registered here, because
// registering one already resolves that variable.
//
// PROPERTY_TESTS=stats prints how often each property reaches the states it
// records with tc.event, to check that the generators get there.
if (process.env.PROPERTY_TESTS === "nightly") {
  hegel.registerProfile("nightly", { testCases: 2000, derandomize: false });
  hegel.setDefaultProfile("nightly");
} else if (process.env.PROPERTY_TESTS === "stats") {
  hegel.registerProfile("stats", { showStatistics: true });
  hegel.setDefaultProfile("stats");
}
