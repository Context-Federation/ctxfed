import { describe, expect, it } from "vitest";
import { findSecret } from "../src/secrets.js";
import { repoKey } from "../src/resolve.js";

describe("secrets guard (§8.3)", () => {
  it.each([
    "-----BEGIN RSA PRIVATE KEY-----",
    "key AKIAIOSFODNN7EXAMPLE",
    "ghp_0123456789abcdefghijABCDEFGHIJ012345",
    "use sk-proj-abcdefghijklmnopqrstuvwxyz123456",
    "token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
    "the password is Xk9#mQ2vLp8zRt4wNy7bHc3j",
  ])("flags %s", (s) => expect(findSecret(s)).not.toBeNull());

  it.each([
    "Config lives in /Users/sarah/repos/github_com_novapay_platform_infrastructure/deploy_pipeline_configuration",
    "The key is to keep PRs small",
    "rotate_the_staging_database_credentials_monthly is the job name for the token refresh",
  ])("does not flag %s", (s) => expect(findSecret(s)).toBeNull());
});

describe("repo keys (§4.6)", () => {
  it.each([
    ["git@github.com:Acme/Payments-API.git", "github.com/acme/payments-api"],
    ["https://github.com/acme/payments-api/pull/9", "github.com/acme/payments-api"],
    ["acme/payments-api", "github.com/acme/payments-api"],
    ["https://gitlab.com/group/sub/repo/-/tree/main", "gitlab.com/group/sub/repo"],
  ])("%s → %s", (a, b) => expect(repoKey(a)).toBe(b));
  it("is undefined for plain words", () => expect(repoKey("payments")).toBeUndefined());
});
