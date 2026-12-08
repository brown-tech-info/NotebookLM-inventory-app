import assert from "node:assert/strict";
import test from "node:test";
import { CopilotClient } from "@microsoft/copilot-sdk";
import { CopilotService } from "../src/copilot.js";

test("device sign-in keeps its authenticated session for model discovery until app shutdown", async (t) => {
  let authenticated = false;
  const session = {
    disconnect: t.mock.fn(async () => {}),
    rpc: {
      gitHubAuth: {
        getStatus: async () => ({ isAuthenticated: authenticated }),
      },
      accounts: {
        login: {
          begin: async () => ({
            flowId: "test-flow",
            step: {
              kind: "device-code",
              userCode: "TEST-CODE",
              verificationUri: "https://github.com/login/device",
              expiresIn: 900,
            },
          }),
          advance: async () => {
            authenticated = true;
            return { kind: "completed", result: { status: "completed" } };
          },
          cancel: t.mock.fn(async () => {}),
        },
      },
      model: {
        list: t.mock.fn(async () => ({
          list: [{ id: "test-model", name: "Test model" }],
        })),
      },
    },
  };
  t.mock.method(CopilotClient.prototype, "start", async () => {});
  const stop = t.mock.method(CopilotClient.prototype, "stop", async () => []);
  const create = t.mock.method(
    CopilotClient.prototype,
    "createSession",
    async () => session,
  );
  t.mock.method(CopilotClient.prototype, "getAuthStatus", async () => {
    throw new Error("Do not use process-level auth for a session login.");
  });
  const service = new CopilotService(process.cwd());
  try {
    const login = await service.beginLogin();
    await login.complete();
    assert.equal(stop.mock.callCount(), 0);
    assert.equal(session.disconnect.mock.callCount(), 0);
    assert.deepEqual(await service.models(), [
      { id: "test-model", name: "Test model" },
    ]);
    assert.equal(create.mock.callCount(), 1);
    const config = create.mock.calls[0]!.arguments[0];
    assert.ok(config);
    assert.deepEqual(config.tools?.availableTools, []);
    assert.equal(config.enableConfigDiscovery, false);
    assert.equal(config.hooks?.enableHostHooks, false);
    assert.equal(config.hooks?.enableRepositoryHooks, false);
    assert.equal(config.instructions?.skipCustomInstructions, true);
    assert.equal(session.rpc.model.list.mock.callCount(), 1);
    await login.cancel();
    assert.equal(session.rpc.accounts.login.cancel.mock.callCount(), 0);
  } finally {
    await service.close();
  }
  assert.equal(stop.mock.callCount(), 1);
  assert.equal(session.disconnect.mock.callCount(), 1);
});

test("unreadable saved credentials produce an actionable error instead of an empty picker", async (t) => {
  const session = {
    disconnect: async () => {},
    rpc: {
      gitHubAuth: { getStatus: async () => ({ isAuthenticated: false }) },
      accounts: {
        list: async () => [
          {
            kind: "gitHub",
            supportsInference: true,
            switchable: false,
            health: "error",
          },
        ],
      },
    },
  };
  t.mock.method(CopilotClient.prototype, "start", async () => {});
  t.mock.method(CopilotClient.prototype, "stop", async () => []);
  t.mock.method(CopilotClient.prototype, "createSession", async () => session);
  const service = new CopilotService(process.cwd());
  try {
    await assert.rejects(
      service.models(),
      /credentials are unavailable.*Sign in again/,
    );
  } finally {
    await service.close();
  }
});

test("an authenticated empty catalog and insecure storage requests are not reported as success", async (t) => {
  const cancel = t.mock.fn(async () => {});
  const session = {
    disconnect: async () => {},
    rpc: {
      gitHubAuth: { getStatus: async () => ({ isAuthenticated: true }) },
      model: { list: async () => ({ list: [] }) },
      accounts: {
        login: {
          begin: async () => ({
            flowId: "test-flow",
            step: {
              kind: "device-code",
              userCode: "TEST-CODE",
              verificationUri: "https://github.com/login/device",
              expiresIn: 900,
            },
          }),
          advance: async () => ({
            kind: "completed",
            result: { status: "needs-plaintext-consent" },
          }),
          cancel,
        },
      },
    },
  };
  t.mock.method(CopilotClient.prototype, "start", async () => {});
  t.mock.method(CopilotClient.prototype, "stop", async () => []);
  t.mock.method(CopilotClient.prototype, "createSession", async () => session);
  const service = new CopilotService(process.cwd());
  try {
    await assert.rejects(service.models(), /no Copilot models are available/);
    const login = await service.beginLogin();
    await assert.rejects(login.complete(), /cannot store credentials securely/);
    assert.equal(cancel.mock.callCount(), 1);
  } finally {
    await service.close();
  }
});
