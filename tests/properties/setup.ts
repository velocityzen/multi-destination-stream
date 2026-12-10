import * as hegel from "@hegeldev/hegel";

// Hegel picks its settings profile from the environment: `development`
// locally (100 cases, random seed, failures saved in .hegel/) and `ci` on a CI
// server (100 cases, derandomized, no example database).
//
// PROPERTY_TESTS=nightly asks for a deeper, randomized search. Hegel's own
// HEGEL_DEFAULT_PROFILE can't name a profile registered here, because
// registering one already resolves that variable.
if (process.env.PROPERTY_TESTS === "nightly") {
  hegel.registerProfile("nightly", { testCases: 2000, derandomize: false });
  hegel.setDefaultProfile("nightly");
}
