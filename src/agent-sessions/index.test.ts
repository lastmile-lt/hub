import { randomUUID } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, test } from "vitest";
import { AgentSessions } from "./index.js";
import { createMemoryDatabase } from "../db/memory.js";
import { OutputExecutorRegistry, replyOutputTool } from "../execution-capabilities/outputs.js";
import { createExecutionCapabilityServer } from "../execution-capabilities/server.js";
import {
  DaemonAgentError,
  type AgentConnection,
  type AgentSnapshot,
} from "../daemons/agents/index.js";
import { DaemonResponseLostError } from "../daemons/protocol.js";
import type { LaunchMachineIntent } from "../dispatcher/launch-machine-intent.js";
import type { DaemonCreateAgentOptions } from "../daemons/protocol.js";
import { readMcpMessage } from "../test-utils/mcp-response.js";
import type { ImageCandidate, ImageDownloader } from "../attachments/images.js";

class TestAgents implements AgentConnection {
  readonly agents = new Map<string, AgentSnapshot>();
  readonly deliveries: { agentId: string; text: string }[] = [];
  readonly creates: DaemonCreateAgentOptions[] = [];
  readonly messages = new Set<string>();
  loseNextGet = false;
  archives = 0;
  restorations = 0;
  async create(_key: string, options: DaemonCreateAgentOptions) {
    this.creates.push(options);
    const agent = { id: randomUUID(), workspaceId: randomUUID(), status: "idle" as const };
    this.agents.set(agent.id, agent);
    return agent;
  }
  async get(id: string) {
    if (this.loseNextGet) {
      this.loseNextGet = false;
      throw new Error("response lost");
    }
    const agent = this.agents.get(id);
    if (!agent) throw new Error("missing");
    return agent;
  }
  /** The arguments after the timeout: none unless the message carries images. */
  readonly imageArguments: unknown[][] = [];
  readonly messageIds: string[] = [];
  /** The daemon or provider rejects every message that carries images. */
  refuseImages = false;
  /** The next send times out before the daemon receives it. */
  loseNextSend = false;
  async send(agentId: string, messageId: string, text: string, ...rest: unknown[]) {
    if (this.loseNextSend) {
      this.loseNextSend = false;
      throw new DaemonResponseLostError();
    }
    if (this.refuseImages && rest[1] !== undefined)
      throw new DaemonAgentError("Provider does not support image input");
    if (this.messages.has(messageId)) return;
    this.messageIds.push(messageId);
    this.messages.add(messageId);
    this.deliveries.push({ agentId, text });
    this.imageArguments.push(rest.slice(1));
    // The daemon resumes a stored agent from persistence when it receives a message.
    this.agents.set(agentId, { ...(await this.get(agentId)), status: "running" });
  }
  /** Idle runtime cleanup and daemon shutdown keep the agent in storage as closed, not archived. */
  async closeAgent(agentId: string) {
    this.agents.set(agentId, { ...(await this.get(agentId)), status: "closed" });
  }
  async watch() {
    return () => {};
  }
  async restore(workspaceId: string) {
    this.restorations++;
    for (const [id, agent] of this.agents)
      if (agent.workspaceId === workspaceId) this.agents.set(id, { ...agent, archivedAt: null });
    return true;
  }
  async control(agentId: string, _workspaceId: string, action: "interrupt" | "archive") {
    if (action === "archive") {
      this.archives++;
      this.agents.set(agentId, {
        ...(await this.get(agentId)),
        archivedAt: new Date().toISOString(),
      });
    }
  }
}

async function fixture(now = Date.now, imageDownloader?: ImageDownloader) {
  const database = createMemoryDatabase();
  const connection = new TestAgents();
  const outputs = new OutputExecutorRegistry();
  const replies: { executionId: string; context: unknown }[] = [];
  outputs.register({
    type: "test.reply",
    tool: replyOutputTool,
    execute: async (input) => {
      replies.push({ executionId: input.agentExecutionId, context: input.outputContext });
    },
  });
  const sessions = new AgentSessions(
    database,
    "secret",
    "https://hub.test",
    outputs,
    now,
    imageDownloader === undefined ? undefined : () => imageDownloader,
  );
  const capabilities = createExecutionCapabilityServer({
    database,
    outputs,
    completionTokenSecret: "secret",
    completeExecution: async ({ executionId }) =>
      (await database.transitionAgentExecution(executionId, "succeeded")).execution,
  });
  async function arrival(
    key: string | null | false = "conversation",
    target = "daemon",
    env: Record<string, string> = {},
    prompt = "hello",
    overrides: Partial<LaunchMachineIntent> = {},
  ) {
    const executionId = randomUUID();
    const intent: LaunchMachineIntent = {
      kind: "launch_machine",
      organizationId: "org",
      projectId: "project",
      triggerRunId: randomUUID(),
      triggerName: "answer",
      environmentName: "target",
      environment: { kind: "daemon", daemonId: target, authoredSlug: target, cwd: "/repo" },
      agent: { provider: "codex" },
      prompt,
      env,
      allowOutputs: [{ type: "test.reply", max: 1 }],
      autoArchive: true,
      background: false,
      triggerContext: {},
      outputContext: { arrival: executionId },
      configurationRevisionId: randomUUID(),
      hubConfig: {},
      ...(key === false ? {} : { continuation: { key, compatibility: { target } } }),
      ...overrides,
    };
    await database.insertAgentExecution({
      id: executionId,
      organizationId: "org",
      projectId: "project",
      machineId: null,
      triggerContext: {},
      outputContext: intent.outputContext,
      configurationRevisionId: intent.configurationRevisionId,
      launchIntent: intent,
      ...(intent.deadlineAt === undefined ? {} : { deadlineAt: intent.deadlineAt }),
    });
    return {
      executionId,
      dispatch: () =>
        sessions.dispatch({
          executionId,
          intent,
          connection,
          onEvent: () => {},
          createOptions: async () => ({
            provider: "codex",
            cwd: "/repo",
            env: intent.github === undefined ? {} : { GH_TOKEN: "scoped-github-token" },
          }),
        }),
    };
  }
  async function execution(id: string) {
    const item = await database.findAgentExecutionById(id);
    if (!item) throw new Error("missing execution");
    return item;
  }
  async function call(
    executionId: string,
    name: string,
    args: Record<string, unknown>,
    ownerId = executionId,
  ) {
    const owner = await execution(ownerId);
    const session = await database.findAgentSession(owner.agentSessionId!);
    const mcp = session!.creationOptions.mcpServers!["hub"]!;
    const response = await capabilities.handleSession(
      new Request(mcp.url, {
        method: "POST",
        headers: {
          ...mcp.headers,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: { ...args, executionId } },
        }),
      }),
      session!.id,
    );
    return readMcpMessage(response);
  }
  async function sessionMcp(executionId: string) {
    const owner = await execution(executionId);
    const session = await database.findAgentSession(owner.agentSessionId!);
    return {
      sessionId: session!.id,
      mcp: session!.creationOptions.mcpServers!["hub"]!,
      handle: (request: Request) => capabilities.handleSession(request, session!.id),
    };
  }
  return { database, connection, sessions, replies, arrival, execution, call, sessionMcp };
}

test("continuations reuse matching integration grants and reject a different scope", async () => {
  const f = await fixture();
  const arrival = (channel: string) =>
    f.arrival("conversation", "daemon", {}, "reply", {
      tools: { slack: { connection: "workspace-slack", actions: ["post"], channels: [channel] } },
    });
  const first = await arrival("CALLOWED");
  const followUp = await arrival("CALLOWED");
  const differentChannel = await arrival("COTHER");

  const agent = await first.dispatch();
  expect((await followUp.dispatch()).agentId).toBe(agent.agentId);
  await expect(differentChannel.dispatch()).rejects.toThrow("Continuation settings differ");
  expect(f.connection.deliveries).toHaveLength(2);
  expect(f.connection.deliveries.map(({ text }) => text)).toEqual([
    expect.stringContaining(`https://hub.test/open/executions/${first.executionId}`),
    expect.stringContaining(`https://hub.test/open/executions/${followUp.executionId}`),
  ]);
});

test("a fresh agent with read-only integration tools gets the authored prompt verbatim", async () => {
  const f = await fixture();
  const prompt = "Read the latest update.";
  const run = await f.arrival(false, "daemon", {}, prompt, {
    tools: { slack: { connection: "workspace-slack", actions: ["read"], channels: ["CALLOWED"] } },
  });
  await run.dispatch();
  expect(f.connection.deliveries.map(({ text }) => text)).toEqual([prompt]);
});

test("same-key arrivals share an agent; an earlier completion cannot archive newer work", async () => {
  const f = await fixture();
  const first = await f.arrival();
  const second = await f.arrival();
  const [a, b] = await Promise.all([first.dispatch(), second.dispatch()]);
  expect(a.agentId).toBe(b.agentId);
  expect(f.connection.creates).toHaveLength(1);
  expect(f.connection.deliveries).toHaveLength(2);
  await f.database.transitionAgentExecution(first.executionId, "succeeded");
  await f.sessions.control(await f.execution(first.executionId), f.connection, "archive");
  expect(f.connection.archives).toBe(0);
  await f.database.transitionAgentExecution(second.executionId, "succeeded");
  await f.sessions.control(await f.execution(second.executionId), f.connection, "archive");
  expect(f.connection.archives).toBe(1);
  const third = await f.arrival();
  expect(await third.dispatch()).toMatchObject({ agentId: a.agentId, action: "restored" });
  expect(f.connection.restorations).toBe(1);
});

test("a follow-up resumes a continuation agent the daemon closed while idle", async () => {
  const f = await fixture();
  const first = await f.arrival();
  const original = await first.dispatch();
  await f.database.transitionAgentExecution(first.executionId, "succeeded");
  await f.connection.closeAgent(original.agentId);

  const followUp = await f.arrival("conversation", "daemon", {}, "follow-up");
  expect(await followUp.dispatch()).toMatchObject({
    agentId: original.agentId,
    action: "continued",
  });
  expect(f.connection.creates).toHaveLength(1);
  expect(f.connection.deliveries.map(({ text }) => text)).toEqual([
    expect.stringContaining("hello"),
    expect.stringContaining("follow-up"),
  ]);
});

test("a follow-up recovered before its message was sent still resumes the closed agent", async () => {
  const f = await fixture();
  const first = await f.arrival();
  const original = await first.dispatch();
  await f.database.transitionAgentExecution(first.executionId, "succeeded");
  await f.connection.closeAgent(original.agentId);

  const followUp = await f.arrival("conversation", "daemon", {}, "follow-up");
  f.connection.loseNextGet = true;
  await expect(followUp.dispatch()).rejects.toThrow("response lost");
  expect(await followUp.dispatch()).toMatchObject({ agentId: original.agentId });
  expect(f.connection.deliveries.map(({ text }) => text)).toEqual([
    expect.stringContaining("hello"),
    expect.stringContaining("follow-up"),
  ]);
});

test("a recovered execution whose new agent closed before its first status is interrupted", async () => {
  const f = await fixture();
  const first = await f.arrival();
  f.connection.loseNextGet = true;
  await expect(first.dispatch()).rejects.toThrow("response lost");
  const [agentId] = f.connection.agents.keys();
  await f.connection.closeAgent(agentId!);

  await expect(first.dispatch()).rejects.toThrow("agent_interrupted");
  expect(f.connection.deliveries).toHaveLength(0);
});

test("a recovered execution whose own agent closed is interrupted instead of resent", async () => {
  const f = await fixture();
  const first = await f.arrival();
  const original = await first.dispatch();
  await f.database.transitionAgentExecution(first.executionId, "running");
  await f.connection.closeAgent(original.agentId);

  await expect(first.dispatch()).rejects.toThrow("agent_interrupted");
  expect(f.connection.deliveries).toHaveLength(1);
});

test("session tools keep each arrival's destination and reject stale or foreign execution IDs", async () => {
  const f = await fixture();
  const first = await f.arrival();
  const second = await f.arrival();
  await first.dispatch();
  await second.dispatch();
  expect(await f.call(first.executionId, "reply", { content: "first" })).toMatchObject({
    result: { content: [{ type: "text", text: "Output sent" }] },
  });
  expect(await f.call(first.executionId, "finish_execution", {})).toMatchObject({
    result: { content: [{ type: "text", text: "Execution finished" }] },
  });
  expect(await f.call(first.executionId, "reply", { content: "stale" })).toMatchObject({
    result: { isError: true },
  });
  expect(await f.call(second.executionId, "reply", { content: "second" })).toMatchObject({
    result: { content: [{ type: "text", text: "Output sent" }] },
  });
  expect(f.replies).toEqual([
    { executionId: first.executionId, context: { arrival: first.executionId } },
    { executionId: second.executionId, context: { arrival: second.executionId } },
  ]);
  const foreign = await f.arrival("another");
  await foreign.dispatch();
  expect(
    await f.call(foreign.executionId, "finish_execution", {}, second.executionId),
  ).toMatchObject({ result: { isError: true } });
});

// The session MCP endpoint is what Claude Code reaches for every Slack-triggered
// run. Claude Code speaks 2026-07-28 first, and a rejected request there cost
// 6 to 22 seconds of fallback before the prompt reached the agent (#176).
test("session tools serve a client pinned to protocol 2026-07-28", async () => {
  const f = await fixture();
  const run = await f.arrival();
  await run.dispatch();
  const { mcp, handle } = await f.sessionMcp(run.executionId);
  const client = new Client(
    { name: "claude-code", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(mcp.url), {
        requestInit: { headers: mcp.headers ?? {} },
        fetch: (input, init) => handle(new Request(input, init)),
      }),
    );
    expect(client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
    expect(
      await client.callTool({
        name: "reply",
        arguments: { content: "hello", executionId: run.executionId },
      }),
    ).toMatchObject({ content: [{ type: "text", text: "Output sent" }] });
  } finally {
    await client.close();
  }
  expect(f.replies).toEqual([
    { executionId: run.executionId, context: { arrival: run.executionId } },
  ]);
});

test("new-agent policy isolates arrivals and incompatible targets fail without replacement", async () => {
  const f = await fixture();
  const a = await f.arrival(null);
  const b = await f.arrival(null);
  expect((await a.dispatch()).agentId).not.toBe((await b.dispatch()).agentId);
  const first = await f.arrival();
  await first.dispatch();
  const changed = await f.arrival("conversation", "different-daemon");
  await expect(changed.dispatch()).rejects.toThrow("Continuation settings differ");
  expect(f.connection.creates).toHaveLength(3);
});

test("ordinary launches use agent sessions and preserve long prompts without enabling continuation", async () => {
  const f = await fixture();
  const prompt = "Investigate this request.\n" + "Full request context. ".repeat(1_000);
  const first = await f.arrival(false, "daemon", {}, prompt);
  const second = await f.arrival(false, "daemon", {}, prompt);
  const a = await first.dispatch();
  const replay = await first.dispatch();
  const b = await second.dispatch();
  expect(replay.agentId).toBe(a.agentId);
  expect(b.agentId).not.toBe(a.agentId);
  expect(f.connection.creates).toHaveLength(2);
  expect(f.connection.deliveries).toEqual([
    { agentId: a.agentId, text: prompt },
    { agentId: b.agentId, text: prompt },
  ]);
});

test("steering keeps the active agent's scoped credentials instead of requiring a new agent", async () => {
  const f = await fixture();
  const env = { TOKEN: "${{ paseo.connections.support.token }}" };
  const github = {
    connection: "getpaseo-github",
    repositories: ["getpaseo/paseo"],
    permissions: { contents: "write" as const },
    durationMs: 60 * 60 * 1000,
  };
  const first = await f.arrival("conversation", "daemon", env, "first request", { github });
  const original = await first.dispatch();
  const next = await f.arrival("conversation", "daemon", env, "follow-up", { github });
  expect(await next.dispatch()).toMatchObject({ agentId: original.agentId, action: "continued" });
  expect(f.connection.creates).toHaveLength(1);
  expect(f.connection.creates[0]?.env).toEqual({ GH_TOKEN: "scoped-github-token" });
  expect(f.connection.deliveries).toHaveLength(2);
});

test("steering cannot extend the active agent's original max-runtime deadline", async () => {
  const f = await fixture();
  const deadlineAt = new Date("2030-01-01T01:00:00Z");
  const first = await f.arrival("conversation", "daemon", {}, "first request", { deadlineAt });
  await first.dispatch();
  const next = await f.arrival("conversation", "daemon", {}, "follow-up", {
    deadlineAt: new Date("2030-01-01T01:30:00Z"),
  });
  await next.dispatch();
  expect((await f.execution(first.executionId)).deadlineAt).toEqual(deadlineAt);
  expect((await f.execution(next.executionId)).deadlineAt).toEqual(deadlineAt);
});

test("a completed credentialed task gets a fresh agent and isolates the previous agent's tools", async () => {
  const f = await fixture();
  const github = {
    connection: "getpaseo-github",
    repositories: ["getpaseo/paseo"],
    permissions: { contents: "write" as const },
    durationMs: 60 * 60 * 1000,
  };
  const first = await f.arrival("conversation", "daemon", {}, "first", { github });
  const original = await first.dispatch();
  await f.database.transitionAgentExecution(first.executionId, "succeeded");
  await f.sessions.releaseAuthority(await f.execution(first.executionId), async () => {});
  const next = await f.arrival("conversation", "daemon", {}, "next task", { github });
  const fresh = await next.dispatch();
  expect(fresh.agentId).not.toBe(original.agentId);
  expect(f.connection.creates).toHaveLength(2);
  expect(await f.call(next.executionId, "finish_execution", {}, first.executionId)).toMatchObject({
    result: { isError: true },
  });
});

test("a ping cannot send more work after the inherited deadline while timeout cleanup is pending", async () => {
  let now = Date.parse("2030-01-01T00:00:00Z");
  const f = await fixture(() => now);
  const first = await f.arrival("conversation", "daemon", {}, "first", {
    deadlineAt: new Date(now + 1000),
  });
  await first.dispatch();
  now += 1000;
  const next = await f.arrival("conversation", "daemon", {}, "too late", {
    deadlineAt: new Date(now + 1000),
  });
  await expect(next.dispatch()).rejects.toThrow("execution_deadline_exceeded");
  expect(f.connection.deliveries).toHaveLength(1);
});

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const image = (id: string, origin: ImageCandidate["origin"], size = PNG.byteLength) => ({
  id,
  filename: `${id}.png`,
  contentType: "image/png",
  size,
  message: origin === "trigger" ? "1700000002.000" : "1700000001.000",
  origin,
  locator: { teamId: "T1", fileId: id },
});

test("without the image opt-in the message is sent exactly as before", async () => {
  const downloads: string[] = [];
  const f = await fixture(Date.now, async ({ id }) => {
    downloads.push(id);
    return new Response(PNG);
  });
  const run = await f.arrival(false, "daemon", {}, "Look at this");
  await run.dispatch();
  expect(f.connection.deliveries.map(({ text }) => text)).toEqual(["Look at this"]);
  expect(f.connection.imageArguments).toEqual([[]]);
  expect(downloads).toEqual([]);
});

test("a new agent gets the conversation's images; a continuation gets only its own message's", async () => {
  const downloads: string[] = [];
  const f = await fixture(Date.now, async ({ id }) => {
    downloads.push(id);
    if (id === "broken") throw new Error("Slack file broken is unavailable");
    return new Response(PNG);
  });
  const images = {
    candidates: [image("F_now", "trigger"), image("broken", "history"), image("F_old", "history")],
    complete: true,
  };
  const first = await f.arrival("thread", "daemon", {}, "What is wrong here?", { images });
  await first.dispatch();
  const followUp = await f.arrival("thread", "daemon", {}, "And now?", {
    images: { candidates: [image("F_next", "trigger"), image("F_now", "history")], complete: true },
  });
  await followUp.dispatch();

  expect(downloads).toEqual(["F_now", "broken", "F_old", "F_next"]);
  const sent = { data: Buffer.from(PNG).toString("base64"), mimeType: "image/png" };
  expect(f.connection.imageArguments).toEqual([[[sent, sent]], [[sent]]]);
  const [firstText, followUpText] = f.connection.deliveries.map(({ text }) => text);
  expect(firstText).toContain(
    JSON.stringify([
      { id: "F_now", filename: "F_now.png", message: "1700000002.000", status: "loaded" },
      {
        id: "broken",
        filename: "broken.png",
        message: "1700000001.000",
        status: "failed",
        reason: "download_failed",
      },
      { id: "F_old", filename: "F_old.png", message: "1700000001.000", status: "loaded" },
    ]),
  );
  expect(firstText?.endsWith("What is wrong here?")).toBe(true);
  expect(followUpText).toContain('"id":"F_next"');
  expect(followUpText).not.toContain('"id":"F_now"');
});

test("image problems never stop the prompt: caps and an unavailable downloader are reported", async () => {
  const f = await fixture();
  const images = {
    candidates: [image("huge", "trigger", 6 * 1024 * 1024), image("F1", "history")],
    complete: false,
  };
  const run = await f.arrival(false, "daemon", {}, "Check", { images });
  await run.dispatch();
  const [text] = f.connection.deliveries.map((delivery) => delivery.text);
  expect(text).toContain(
    '"id":"huge","filename":"huge.png","message":"1700000002.000","status":"skipped_too_large"',
  );
  expect(text).toContain(
    '"id":"F1","filename":"F1.png","message":"1700000001.000","status":"failed","reason":"provider_unavailable"',
  );
  expect(text).toContain("could not list every image");
  expect(f.connection.imageArguments).toEqual([[]]);
});

test("a message whose images are refused is sent again without them and the run continues", async () => {
  const f = await fixture(Date.now, async () => new Response(PNG));
  f.connection.refuseImages = true;
  const images = {
    candidates: [image("F_now", "trigger"), image("huge", "history", 6 * 1024 * 1024)],
    complete: true,
  };
  const run = await f.arrival(false, "daemon", {}, "Check", { images });
  await run.dispatch();

  expect(f.connection.messageIds).toEqual([`${run.executionId}:without-images`]);
  expect(f.connection.imageArguments).toEqual([[]]);
  const [text] = f.connection.deliveries.map((delivery) => delivery.text);
  expect(text).toContain(
    '"id":"F_now","filename":"F_now.png","message":"1700000002.000","status":"failed","reason":"delivery_refused"',
  );
  expect(text).toContain(
    '"id":"huge","filename":"huge.png","message":"1700000001.000","status":"skipped_too_large"',
  );
  expect(text).toContain("refused the images, so Hub sent this message without them");
  expect(text?.endsWith("Check")).toBe(true);
});

test("a retried dispatch of the execution that created the agent still sends the conversation's images", async () => {
  const downloads: string[] = [];
  const f = await fixture(Date.now, async ({ id }) => {
    downloads.push(id);
    return new Response(PNG);
  });
  const images = {
    candidates: [image("F_now", "trigger"), image("F_old", "history")],
    complete: true,
  };
  const run = await f.arrival("thread", "daemon", {}, "What is wrong here?", { images });
  f.connection.loseNextSend = true;
  await expect(run.dispatch()).rejects.toBeInstanceOf(DaemonResponseLostError);
  await run.dispatch();

  // The retry downloads again; it sends the first message, so it keeps the earlier images.
  expect(downloads).toEqual(["F_now", "F_old", "F_now", "F_old"]);
  const sent = { data: Buffer.from(PNG).toString("base64"), mimeType: "image/png" };
  expect(f.connection.imageArguments).toEqual([[[sent, sent]]]);
  expect(f.connection.deliveries[0]?.text).toContain('"id":"F_old"');
});

test("image downloads end within half the time left to the execution deadline", async () => {
  const f = await fixture(
    Date.now,
    (_candidate, signal) =>
      new Promise<Response>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason));
      }),
  );
  const run = await f.arrival(false, "daemon", {}, "Check", {
    images: { candidates: [image("slow", "trigger")], complete: true },
    deadlineAt: new Date(Date.now() + 1_000),
  });
  const started = Date.now();
  await run.dispatch();

  expect(Date.now() - started).toBeLessThan(900);
  expect(f.connection.deliveries[0]?.text).toContain(
    '"status":"failed","reason":"download_timeout"',
  );
});
