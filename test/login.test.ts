import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setUp } from "../src/login.ts";
import { createProvider } from "../src/provider.ts";
import { AgyRuntime } from "../src/runtime.ts";

const fake = fileURLToPath(new URL("./fake-agy.mjs", import.meta.url));
chmodSync(fake, 0o755);

const OLD = { account: "old@example.com", kind: "login" };
let file: string;

beforeEach(() => {
  const home = mkdtempSync(join(tmpdir(), "pi-agy-login-"));
  file = join(home, "sign-in.json");
  vi.stubEnv("HOME", home);
  vi.stubEnv("FAKE_AGY_SIGN_IN", file);
});
afterEach(() => vi.unstubAllEnvs());

const signedInAs = (state: object) => writeFileSync(file, JSON.stringify(state));
const stored = () => JSON.parse(readFileSync(file, "utf8")) as { account: string; kind: string; plan?: string };

/**
 * A person at pi's sign-in who gives these answers in turn; "cancel" cancels the sign-in at that question. Gives what
 * the person was asked and told, the account at the time of each restart, and the error.
 */
async function signIn(...answers: string[]) {
  const asked: string[] = [];
  const told: string[] = [];
  const restartedAs: string[] = [];
  const cancel = new AbortController();
  const error = await setUp(
    {
      signal: cancel.signal,
      prompt: async (prompt) => {
        asked.push(prompt.type === "select" ? `${prompt.message} [${prompt.options.map((option) => option.label).join(" | ")}]` : prompt.type);
        const answer = answers.shift();
        if (answer === undefined) throw new Error(`Unexpected question: ${prompt.message}`);
        if (answer !== "cancel") return answer;
        cancel.abort();
        throw new Error("aborted");
      },
      notify: (event) => {
        if (event.type === "info") told.push(event.message);
      },
    },
    fake,
    async () => {
      restartedAs.push(stored().account);
    },
  ).then(
    () => undefined,
    (thrown: Error) => thrown.message,
  );
  return { asked, told, restartedAs, error };
}

describe("AGY is signed in already", () => {
  it("keeps the account when the person keeps it", async () => {
    signedInAs(OLD);
    const { asked, told, restartedAs, error } = await signIn("keep");
    expect(error).toBeUndefined();
    expect(asked).toEqual(["AGY is signed in as old@example.com. Keep this sign-in, or sign in with a different Google account? [Keep old@example.com | Sign in with a different Google account]"]);
    expect(told[0]).toBe("AGY is signed in as old@example.com.");
    expect(restartedAs).toEqual([]);
    expect(stored()).toEqual(OLD);
  });

  it.each(["login", "acp"])("switches from a sign-in made with agy %s, asks for the plan, and names the new account", async (kind) => {
    signedInAs({ ...OLD, kind });
    const { asked, told, restartedAs, error } = await signIn("switch", "4/new", "2");
    expect(error).toBeUndefined();
    expect(asked.slice(1)).toEqual(["manual_code", "Select a plan for new@example.com [g1-pro-tier | g1-ultra-tier]"]);
    expect(told[0]).toBe("AGY is signed in as new@example.com.");
    expect(restartedAs).toEqual(["new@example.com"]);
    expect(stored()).toEqual({ account: "new@example.com", kind: "login", plan: "g1-ultra-tier" });
  });

  it.each([
    ["cancelled at the code", ["switch", "cancel"], "Sign-in cancelled"],
    ["cancelled at the plan", ["switch", "4/new", "cancel"], "Sign-in cancelled"],
    ["given a wrong code", ["switch", "wrong"], `AGY's sign-in failed: token exchange failed: oauth2: "invalid_grant" "Malformed auth code."`],
    ["refused by agy", ["switch", "4/new", "q"], "AGY's sign-in failed: login cancelled"],
  ])("keeps the old account and says why when the new sign-in is %s", async (_, answers, reason) => {
    signedInAs(OLD);
    const { restartedAs, error } = await signIn(...answers);
    expect(error).toBe(reason);
    expect(restartedAs).toEqual([]);
    expect(stored()).toEqual(OLD);
  });
});

it("signs in without the question when AGY is not signed in", async () => {
  const { asked, told, error } = await signIn("4/new", "1");
  expect(error).toBeUndefined();
  expect(asked[0]).toBe("manual_code");
  expect(told[0]).toBe("AGY is signed in as new@example.com.");
});

it("says why it could not check the sign-in", async () => {
  signedInAs(OLD);
  vi.stubEnv("FAKE_AGY_OFFLINE", "1");
  expect((await signIn()).error).toBe('Could not check whether AGY is signed in: could not verify saved credentials: Post "https://oauth2.googleapis.com/token": connection refused');
});

describe("an agy without the login command", () => {
  beforeEach(() => vi.stubEnv("FAKE_AGY_OLD", "1"));

  it("signs in with agy acp --login", async () => {
    const { asked, told, error } = await signIn("4/new");
    expect(error).toBeUndefined();
    expect(asked).toEqual(["manual_code"]);
    expect(told[0]).toBe("AGY is signed in as new@example.com.");
  });

  it("offers to switch, and switches", async () => {
    signedInAs({ ...OLD, kind: "acp" });
    const { asked, restartedAs, error } = await signIn("switch", "4/new");
    expect(error).toBeUndefined();
    expect(asked[0]).toMatch(/^AGY is signed in on this computer\. Keep/);
    expect(restartedAs).toEqual(["new@example.com"]);
  });
});

it("stores a different credential after each sign-in, so a host that watches its logins sees an account switch", async () => {
  const home = mkdtempSync(join(tmpdir(), "pi-agy-login-"));
  vi.stubEnv("PI_AGY_HOME", home);
  writeFileSync(join(home, "settings.json"), JSON.stringify({ command: fake }));
  const { login } = createProvider(new AgyRuntime(() => {})).auth.oauth!;
  const signInAs = (...answers: string[]) => login({ signal: new AbortController().signal, prompt: async () => answers.shift()!, notify: () => {} });
  const first = await signInAs("4/old", "1");
  const second = await signInAs("switch", "4/new", "1");
  expect(stored().account).toBe("new@example.com");
  expect(second).not.toEqual(first);
});
