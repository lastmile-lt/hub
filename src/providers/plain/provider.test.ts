import { noteDigest } from "./client.js";
import { z } from "zod";
import { DurableWorkflowEngine } from "../../workflows/engine.js";
import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { isAcceptedTriggerProviderMatch } from "../../triggers/index.js";
import {
  createPlainProvider,
  createPlainReplyExecutor,
  routePlainDraftInvestigations,
} from "./provider.js";
import { fixture } from "./test-utils.js";
import type { PlainAccountMapping } from "./config.js";
import type { PlainThread } from "./client.js";

describe("Plain internal investigations", () => {
  it("continues the same discussion, isolates other discussions, and accepts workflow actors", async () => {
    const f = await fixture();
    const provider = createPlainProvider({
      ...f,
      configurationStoreForProject: () => f.store,
      connectionsForProject: () => {
        throw new Error("not needed");
      },
    });
    const matches = await provider.match(f.external);
    assert.ok(typeof matches !== "string");
    const match = matches[0];
    assert.ok(isAcceptedTriggerProviderMatch(match));
    assert.equal(match.conversation?.key, f.event.conversationKey);
    const other = {
      ...f.external,
      payload: { ...f.event, conversationKey: "other", discussionId: "other" },
    };
    const next = await provider.match(other);
    assert.ok(typeof next !== "string");
    assert.notEqual(next[0]?.conversation?.key, match.conversation?.key);
  });
  it("binds replies to the originating discussion and rejects extra routing arguments", async () => {
    const f = await fixture();
    const reply = createPlainReplyExecutor(f);
    const outputContext = { provider: "plain", ...f.binding, event: f.event };
    await reply({
      agentExecutionId: "execution",
      toolType: "plain.reply",
      args: { content: "Internal findings" },
      outputContext,
    });
    assert.deepEqual(f.calls, [["discussion", "d_one", "Internal findings"]]);
    await assert.rejects(
      reply({
        agentExecutionId: "execution",
        toolType: "plain.reply",
        args: { content: "Hi", discussionId: "other" },
        outputContext,
      }),
    );
    await assert.rejects(
      reply({
        agentExecutionId: "execution",
        toolType: "plain.reply",
        args: { content: "Hi" },
        outputContext: { ...outputContext, projectId: "other" },
      }),
    );
    assert.equal(f.calls.length, 1);
  });
  it("writes an internal note for a note investigation", async () => {
    const f = await fixture();
    const reply = createPlainReplyExecutor(f);
    const event = {
      ...f.event,
      source: "plain.note",
      discussionId: null,
      threadId: "t_example",
      customerId: "c_example",
    };
    await reply({
      agentExecutionId: "execution",
      toolType: "plain.reply",
      args: { content: "Findings" },
      outputContext: { provider: "plain", ...f.binding, event },
    });
    assert.deepEqual(f.calls, [["note", "t_example", "c_example", "Findings"]]);
  });
  async function draftFixture(
    draftWorkflowId?: string,
    source: "plain.discussion" | "plain.note" = "plain.note",
  ) {
    const f = await fixture(source);
    const event = {
      ...f.event,
      source: "plain.note" as const,
      noteId: "n_source",
      discussionId: null,
      threadId: "t_example",
      customerId: "c_example",
      text: "[suggest-reply] Investigate",
    };
    const draft = { timelineEntryId: "entry", markdown: "¿Puedes confirmar el pedido?" };
    const message = {
      id: "entry",
      timestamp: { iso8601: event.timestamp },
      actor: { __typename: "CustomerActor" },
    };
    const thread = {
      id: event.threadId,
      status: "TODO",
      customer: { id: event.customerId },
      timelineEntries: { edges: [{ node: message }] },
    };
    const generatedReplies: { timelineEntryId: string; createdBy: { machineUserId: string } }[] =
      [];
    f.client.draftState = async () => ({ thread });
    f.client.generatedReplies = async () => generatedReplies;
    const send = f.client.addGeneratedReply.bind(f.client);
    f.client.addGeneratedReply = async (...args) => {
      await send(...args);
      generatedReplies.push({
        timelineEntryId: args[1],
        createdBy: { machineUserId: event.agentId },
      });
    };
    const execute = (withDraft = true) =>
      createPlainReplyExecutor({ ...f, draftWorkflowId })({
        agentExecutionId: "execution",
        toolType: "plain.reply",
        args: {
          content: "Internal evidence and draft heading",
          ...(withDraft ? { customerDraft: draft } : {}),
        },
        outputContext: { provider: "plain", ...f.binding, event },
      });
    return { f, event, draft, message, thread, execute };
  }

  async function workflowDiscussionFixture() {
    const {
      f,
      event: note,
      draft,
      thread,
      message,
    } = await draftFixture("wf_shared", "plain.discussion");
    const inbound = { ...f.event, threadId: note.threadId, text: note.text };
    const actor = { __typename: "SystemActor", workflow: { id: "wf_shared" } };
    const first = { id: inbound.discussionMessageId!, createdBy: actor };
    const origin = {
      id: inbound.discussionId!,
      type: "AGENT_SESSION",
      status: "OPEN",
      agent: { id: f.binding.agentId },
      threadId: thread.id,
      thread,
      createdBy: actor,
      messages: { edges: [{ node: first }] },
    };
    f.client.discussionOrigin = async () => origin;
    const discussion = f.client.discussion.bind(f.client);
    f.client.discussion = async (id) => ({ ...(await discussion(id)), threadId: thread.id });
    const provider = createPlainProvider({
      ...f,
      configurationStoreForProject: () => f.store,
      connectionsForProject: () => {
        throw new Error("unused");
      },
    });
    const match = async () => {
      const matches = await provider.match({ ...f.external, payload: inbound });
      assert.ok(typeof matches !== "string" && isAcceptedTriggerProviderMatch(matches[0]));
      return matches[0].outputContext;
    };
    const reply = createPlainReplyExecutor({ ...f, draftWorkflowId: "wf_shared" });
    const execute = async (withDraft = true, context?: Awaited<ReturnType<typeof match>>) =>
      reply({
        agentExecutionId: "execution",
        toolType: "plain.reply",
        outputContext: context ?? (await match()),
        args: { content: "Internal findings", ...(withDraft ? { customerDraft: draft } : {}) },
      });
    return { f, inbound, first, origin, message, draft, match, execute };
  }

  it("publishes one findings note and an editable suggestion from a workflow discussion", async () => {
    const { f, draft, execute } = await workflowDiscussionFixture();
    await execute();
    assert.deepEqual(f.calls, [
      ["suggestion", "t_example", "entry", draft.markdown],
      ["note", "t_example", "c_example", "Internal findings"],
    ]);
  });
  it("publishes findings and a suggestion from a manually launched workflow with a verified timeline entry", async () => {
    const { f, first, draft, execute } = await workflowDiscussionFixture();
    first.createdBy.__typename = "UserActor";
    f.client.manualDiscussionWorkflow = async (thread, customer, discussion, message) => {
      assert.deepEqual(
        [thread, customer, discussion, message],
        ["t_example", "c_example", "d_one", first.id],
      );
      return { workflowId: null };
    };
    await execute();
    assert.deepEqual(f.calls, [
      ["suggestion", "t_example", "entry", draft.markdown],
      ["note", "t_example", "c_example", "Internal findings"],
    ]);
  });
  it("keeps an ordinary teammate's marked first message in the discussion", async () => {
    const { f, first, execute } = await workflowDiscussionFixture();
    first.createdBy.__typename = "UserActor";
    await execute(false);
    await assert.rejects(execute(), /plain_draft_requires_opted_in/u);
    assert.deepEqual(f.calls, [["discussion", "d_one", "Internal findings"]]);
  });
  it("accepts a persisted note whose leading draft marker was escaped by Plain", async () => {
    const { f, event, execute } = await draftFixture();
    event.text = String.raw`  \[suggest-reply] Investigate`;
    await execute();
    assert.deepEqual(
      f.calls.map(([kind]) => kind),
      ["suggestion", "note"],
    );
  });
  it("keeps a revised draft in the note when the composer already has a suggestion", async () => {
    const { f, draft, execute } = await workflowDiscussionFixture();
    await execute();
    draft.markdown = "Revised wording";
    await execute();
    assert.equal(f.calls.filter(([kind]) => kind === "suggestion").length, 1);
    assert.ok(String(f.calls.at(-1)?.[3]).endsWith(draft.markdown));
  });
  it("posts a blocked workflow investigation as just the findings note", async () => {
    const { f, execute } = await workflowDiscussionFixture();
    await execute(false);
    assert.deepEqual(f.calls, [
      [
        "note",
        "t_example",
        "c_example",
        "Internal findings\n\nNo composer draft was supplied. Review the findings before replying.",
      ],
    ]);
  });
  it("retains the draft in the findings note when composer delivery is uncertain", async () => {
    const { f, draft, execute } = await workflowDiscussionFixture();
    f.client.addGeneratedReply = async () => {
      throw new Error("unavailable");
    };
    await execute();
    assert.equal(f.calls.length, 1);
    assert.ok(String(f.calls[0]?.[3]).endsWith(draft.markdown));
  });
  it("keeps a follow-up with the same marker inside the discussion", async () => {
    const { f, inbound, execute } = await workflowDiscussionFixture();
    inbound.discussionMessageId = "follow-up";
    await execute(false);
    await assert.rejects(execute(), /plain_draft_requires_opted_in/u);
    assert.deepEqual(f.calls, [["discussion", "d_one", "Internal findings"]]);
  });
  it("rejects output if the workflow discussion has been reassigned", async () => {
    const { f, origin, match, execute } = await workflowDiscussionFixture();
    const context = await match();
    origin.agent.id = "other";
    await assert.rejects(execute(true, context), /plain_discussion_unavailable/u);
    assert.deepEqual(f.calls, []);
  });
  it("reruns the originating workflow on a correction and keeps the stale status in the discussion", async () => {
    const { f, message, execute } = await workflowDiscussionFixture();
    message.id = "latest";
    message.timestamp.iso8601 = "2026-10-22T10:01:00Z";
    f.client.workflowCoversMessage = async () => false;
    await execute();
    assert.deepEqual(f.calls[0], ["rerun", "t_example", "wf_shared", "mu_example"]);
    assert.equal(f.calls[1]?.[0], "discussion");
    assert.equal(f.calls.length, 2);
  });
  for (const route of ["note", "discussion"] as const) {
    it(`delivers Lithuanian findings and draft via ${route} and preserves both in the note on composer read failure`, async () => {
      for (const readable of [true, false]) {
        const { f, draft, execute } =
          route === "note" ? await draftFixture() : await workflowDiscussionFixture();
        draft.markdown = "Patikrinome užsakymą. Ar galite patikslinti prekės kodą?";
        if (!readable)
          f.client.generatedReplies = async () => {
            throw new Error("plain_http_403");
          };
        await execute();
        const notes = f.calls.filter(([kind]) => kind === "note");
        assert.equal(notes.length, 1);
        assert.match(String(notes[0]?.[3]), /Internal/u);
        assert.deepEqual(
          f.calls.filter(([kind]) => kind !== "note"),
          readable ? [["suggestion", "t_example", "entry", draft.markdown]] : [],
        );
        if (!readable) {
          assert.match(
            String(notes[0]?.[3]),
            /read existing composer suggestions \(plain_http_403\)/u,
          );
          assert.ok(String(notes[0]?.[3]).endsWith(draft.markdown));
        }
      }
    });
  }

  it("recovers a manual workflow's identity for a correction only from its exact discussion", async () => {
    for (const verified of [false, true]) {
      const { f, message, first, execute } = await workflowDiscussionFixture();
      first.createdBy.__typename = "UserActor";
      f.client.manualDiscussionWorkflow = async () => ({ workflowId: null });
      f.client.workflowOpenedDiscussion = async (...args) => {
        assert.deepEqual(args, ["t_example", "wf_shared", "d_one"]);
        return verified;
      };
      f.client.workflowCoversMessage = async () => false;
      message.timestamp.iso8601 = "2026-10-22T10:01:00Z";
      message.id = "corrected";
      await execute();
      assert.deepEqual(
        f.calls.map(([kind]) => kind),
        verified ? ["rerun", "discussion"] : ["discussion"],
      );
    }
  });

  it("checks freshness even for a marked note with no draft and no automatic rerun setting", async () => {
    const { f, execute, message } = await draftFixture();
    message.timestamp.iso8601 = "2026-10-22T10:01:00Z";
    await execute(false);
    assert.deepEqual(
      f.calls.map(([kind]) => kind),
      ["note"],
    );
    assert.match(String(f.calls[0]?.[3]), /discarded/u);
    assert.doesNotMatch(String(f.calls[0]?.[3]), /Internal evidence/u);
  });

  it("recognizes an already covered correction even when automatic reruns are disabled", async () => {
    const { f, execute, message, event } = await draftFixture();
    message.id = "new";
    message.timestamp.iso8601 = "2026-10-22T10:01:00Z";
    f.client.generatedReplies = async () => [
      { timelineEntryId: message.id, createdBy: { machineUserId: event.agentId } },
    ];
    await execute();
    assert.match(String(f.calls[0]?.[3]), /already covers/u);
  });

  it("requests shorter findings instead of truncating an over-limit blocked note", async () => {
    const { f, event } = await draftFixture();
    const send = (content: string) =>
      createPlainReplyExecutor(f)({
        agentExecutionId: "id",
        toolType: "plain.reply",
        outputContext: { provider: "plain", ...f.binding, event },
        args: { content, noDraftReason: "already_answered" },
      });
    const status = "Already answered. No composer draft needed.";
    const limit = 10000 - status.length - 2;
    await assert.rejects(send("x".repeat(limit + 1)), /plain_shorten_findings/u);
    assert.deepEqual(f.calls, []);
    const content = "x".repeat(limit - 3) + "END";
    await send(content);
    assert.equal(f.calls[0]?.[3], content + "\n\n" + status);
  });
  it.each(["rejected", "forbidden", "rate_limited", "accepted", "uncertain"] as const)(
    "reconciles a %s note write on retry after the composer succeeded",
    async (outcome) => {
      const { f, event, draft, thread } = await draftFixture();
      const execution = await f.database.insertAgentExecution({
        organizationId: f.binding.organizationId,
        projectId: f.binding.projectId,
        configurationRevisionId: f.external.configurationRevisionId,
        machineId: null,
        triggerContext: null,
        outputContext: null,
      });
      let acceptedText: string | undefined;
      let writes = 0;
      f.client.createNote = async (_thread, _customer, _markdown, plainText) => {
        writes++;
        if (writes === 1 && outcome === "rejected") throw new Error("plain_mutation_rejected");
        if (writes === 1 && outcome === "forbidden") throw new Error("plain_http_403");
        if (writes === 1 && outcome === "rate_limited") throw new Error("plain_http_429");
        if (outcome !== "uncertain") acceptedText = plainText;
        if (writes === 1) throw new Error("timeout after submit");
      };
      let visible = false;
      f.client.hasInvestigationNote = async (_thread, _customer, _agent, _since, digest) => {
        return !!acceptedText && visible && noteDigest(acceptedText) === digest;
      };
      const run = async (content = "Findings") => {
        const attempt = await f.database.beginAgentExecutionOutput(
          execution.id,
          "plain.reply",
          undefined,
          new Date(),
        );
        assert.ok(attempt);
        try {
          await createPlainReplyExecutor(f)({
            agentExecutionId: execution.id,
            attemptId: attempt.id,
            toolType: "plain.reply",
            outputContext: { provider: "plain", ...f.binding, event },
            args: { content, customerDraft: draft },
          });
          await f.database.completeAgentExecutionOutput(execution.id, attempt.id, new Date());
        } catch (error) {
          await f.database.failAgentExecutionOutput(execution.id, attempt.id, new Date());
          throw error;
        }
      };
      await assert.rejects(run(), /plain_note_delivery_unconfirmed/u);
      visible = true;
      if (outcome === "accepted") thread.status = "DONE";
      if (outcome === "uncertain") await assert.rejects(run(), /plain_note_delivery_uncertain/u);
      else await run();
      assert.equal(
        writes,
        outcome === "rejected" || outcome === "forbidden" || outcome === "rate_limited" ? 2 : 1,
      );
      assert.equal(f.calls.filter(([kind]) => kind === "suggestion").length, 1);
      if (outcome === "rejected") {
        await run();
        assert.equal(writes, 2);
        await run("Additional evidence");
        assert.equal(writes, 3);
      }
    },
  );

  it("repairs only the composer when a retry follows verified findings and a failed composer read", async () => {
    const { f, event, draft } = await draftFixture();
    const execution = await f.database.insertAgentExecution({
      organizationId: f.binding.organizationId,
      projectId: f.binding.projectId,
      machineId: null,
      configurationRevisionId: f.external.configurationRevisionId,
      triggerContext: null,
      outputContext: null,
    });
    const readSuggestions = f.client.generatedReplies.bind(f.client);
    f.client.generatedReplies = async () => {
      throw new Error("plain_http_403");
    };
    const run = async () => {
      const attempt = await f.database.beginAgentExecutionOutput(
        execution.id,
        "plain.reply",
        undefined,
        new Date(),
      );
      assert.ok(attempt);
      await createPlainReplyExecutor(f)({
        agentExecutionId: execution.id,
        attemptId: attempt.id,
        toolType: "plain.reply",
        outputContext: { provider: "plain", ...f.binding, event },
        args: { content: "Findings", customerDraft: draft },
      });
      await f.database.completeAgentExecutionOutput(execution.id, attempt.id, new Date());
    };
    await run();
    f.client.generatedReplies = readSuggestions;
    await run();
    f.client.generatedReplies = async () => {
      throw new Error("unexpected lookup after completed repair");
    };
    await run();
    assert.deepEqual(
      f.calls.map(([kind]) => kind),
      ["note", "suggestion"],
    );
  });
  it("retains a correction launch across a rejected status note and a retry", async () => {
    const { f, event, draft } = await correctionFixture();
    f.client.workflowCoversMessage = async () => false;
    const execution = await f.database.insertAgentExecution({
      organizationId: f.binding.organizationId,
      projectId: f.binding.projectId,
      configurationRevisionId: f.external.configurationRevisionId,
      machineId: null,
      triggerContext: null,
      outputContext: null,
    });
    const write = f.client.createNote.bind(f.client);
    f.client.createNote = async () => {
      throw new Error("plain_http_403");
    };
    const run = async () => {
      const attempt = await f.database.beginAgentExecutionOutput(
        execution.id,
        "plain.reply",
        undefined,
        new Date(),
      );
      assert.ok(attempt);
      await createPlainReplyExecutor({ ...f, draftWorkflowId: "wf_shared" })({
        agentExecutionId: execution.id,
        attemptId: attempt.id,
        toolType: "plain.reply",
        outputContext: { provider: "plain", ...f.binding, event },
        args: { content: "Old findings", customerDraft: draft },
      });
    };
    await assert.rejects(run(), /plain_note_delivery_unconfirmed/u);
    f.client.createNote = write;
    await run();
    assert.deepEqual(
      f.calls.map(([kind]) => kind),
      ["rerun", "note"],
    );
    assert.doesNotMatch(String(f.calls[1]?.[3]), /Old findings/u);
  });

  it("can retry a workflow discussion status after a preflight read failed before submission", async () => {
    const { f, message, draft, match } = await workflowDiscussionFixture();
    const context = await match();
    message.id = "newer";
    message.timestamp.iso8601 = "2026-10-22T10:01:00Z";
    f.client.workflowCoversMessage = async () => false;
    const execution = await f.database.insertAgentExecution({
      organizationId: f.binding.organizationId,
      projectId: f.binding.projectId,
      configurationRevisionId: f.external.configurationRevisionId,
      machineId: null,
      triggerContext: null,
      outputContext: null,
    });
    const getDiscussion = f.client.discussion.bind(f.client);
    f.client.discussion = async () => {
      throw new Error("temporary read timeout");
    };
    const run = async () => {
      const attempt = await f.database.beginAgentExecutionOutput(
        execution.id,
        "plain.reply",
        undefined,
        new Date(),
      );
      assert.ok(attempt);
      try {
        await createPlainReplyExecutor({ ...f, draftWorkflowId: "wf_shared" })({
          agentExecutionId: execution.id,
          attemptId: attempt.id,
          toolType: "plain.reply",
          outputContext: context,
          args: { content: "Old", customerDraft: draft },
        });
      } catch (error) {
        await f.database.failAgentExecutionOutput(execution.id, attempt.id, new Date());
        throw error;
      }
    };
    await assert.rejects(run(), /temporary read timeout/u);
    f.client.discussion = getDiscussion;
    await run();
    assert.deepEqual(
      f.calls.map(([kind]) => kind),
      ["rerun", "discussion"],
    );
  });
  it("coalesces two distinct finishing executions while a completed correction launcher is handing off its webhook", async () => {
    const { f, event, draft } = await correctionFixture();
    f.client.workflowCoversMessage = async () => false;
    const run = async () => {
      const execution = await f.database.insertAgentExecution({
        organizationId: f.binding.organizationId,
        projectId: f.binding.projectId,
        configurationRevisionId: f.external.configurationRevisionId,
        machineId: null,
        triggerContext: null,
        outputContext: null,
      });
      const attempt = await f.database.beginAgentExecutionOutput(
        execution.id,
        "plain.reply",
        1,
        new Date(),
      );
      assert.ok(attempt);
      await createPlainReplyExecutor({ ...f, draftWorkflowId: "wf_shared" })({
        agentExecutionId: execution.id,
        attemptId: attempt.id,
        toolType: "plain.reply",
        outputContext: { provider: "plain", ...f.binding, event },
        args: { content: "Old", customerDraft: draft },
      });
    };
    await Promise.all([run(), run()]);
    assert.equal(f.calls.filter(([kind]) => kind === "rerun").length, 1);
    assert.ok(f.calls.some((call) => String(call[3]).includes("recently requested")));
  });
  it("uses the same workflow-written draft in the private note and composer, once per message", async () => {
    const { f, draft, execute } = await draftFixture();
    await Promise.all([execute(), execute()]);
    assert.deepEqual(
      f.calls.filter(([type]) => type === "suggestion"),
      [["suggestion", "t_example", "entry", draft.markdown]],
    );
    assert.deepEqual(
      f.calls.find(([type]) => type === "note"),
      [
        "note",
        "t_example",
        "c_example",
        "Internal evidence and draft heading\n\n" + draft.markdown,
      ],
    );
  });

  it("makes a fresh suggestion for a follow-up carrying the requested information", async () => {
    const { f, draft, message, event, execute } = await draftFixture();
    await execute();
    message.id = "follow-up";
    message.timestamp.iso8601 = "2026-10-22T10:05:00Z";
    event.timestamp = "2026-10-22T10:06:00Z";
    draft.timelineEntryId = message.id;
    draft.markdown = "Gracias por el número de pedido.";
    await execute();
    assert.deepEqual(
      f.calls.filter(([kind]) => kind === "suggestion").map((call) => call.slice(2)),
      [
        ["entry", "¿Puedes confirmar el pedido?"],
        ["follow-up", draft.markdown],
      ],
    );
  });
  it.each(["answered", "new-inbound", "closed", "after-trigger", "missing", "wrong-target"])(
    "keeps the draft private when the target is %s",
    async (reason) => {
      const { f, draft, message, thread, execute } = await draftFixture();
      if (reason === "answered") message.actor.__typename = "UserActor";
      if (reason === "new-inbound") message.id = "newer-entry";
      if (reason === "closed") thread.status = "DONE";
      if (reason === "after-trigger") message.timestamp.iso8601 = "2026-10-22T11:00:00Z";
      if (reason === "missing") thread.timelineEntries.edges.length = 0;
      if (reason === "wrong-target") draft.timelineEntryId = "another-thread-entry";
      await execute();
      assert.deepEqual(
        f.calls.map(([kind]) => kind),
        ["note"],
      );
      assert.match(
        String(f.calls[0]?.[3]),
        /Composer suggestion skipped|previous draft was discarded/u,
      );
      assert.ok(!String(f.calls[0]?.[3]).includes(draft.markdown));
    },
  );
  async function correctionFixture() {
    const setup = await draftFixture("wf_shared");
    const { f, message } = setup;
    message.id = "corrected";
    message.timestamp.iso8601 = "2026-10-22T10:01:00Z";
    f.client.sourceWorkflow = async (thread, customer, note) => {
      assert.deepEqual([thread, customer, note], ["t_example", "c_example", "n_source"]);
      return "wf_shared";
    };
    f.client.workflowCoversMessage = async (thread, workflow, since) => {
      assert.deepEqual(
        [thread, workflow, since],
        ["t_example", "wf_shared", Date.parse(message.timestamp.iso8601)],
      );
      return f.calls.some(([kind]) => kind === "rerun");
    };
    return setup;
  }

  it("discards obsolete output and requests one fresh workflow even for concurrent finishing runs", async () => {
    const { f, execute, draft, event, message } = await correctionFixture();
    await Promise.all([execute(), execute(false)]);
    assert.deepEqual(
      f.calls.filter(([kind]) => kind !== "note"),
      [["rerun", "t_example", "wf_shared", "mu_example"]],
    );
    for (const note of f.calls.filter(([kind]) => kind === "note")) {
      assert.ok(!String(note[3]).includes(draft.markdown));
      assert.ok(!String(note[3]).includes("Internal evidence"));
    }
    // The normal subsequent workflow note sees the correction and delivers a fresh draft.
    event.timestamp = "2026-10-22T10:02:00Z";
    draft.timelineEntryId = message.id;
    draft.markdown = "Checked the corrected order.";
    await execute();
    assert.deepEqual(f.calls.at(-2), ["suggestion", "t_example", "corrected", draft.markdown]);
    assert.match(String(f.calls.at(-1)?.[3]), /Checked the corrected order/u);
  });

  it.each([
    "wrong workflow",
    "unknown workflow",
    "already queued",
    "failed lookup",
    "lost acknowledgement",
    "missing freshness",
  ])("suppresses stale content when refresh encounters %s", async (reason) => {
    const { f, execute, draft } = await correctionFixture();
    if (reason === "wrong workflow") f.client.sourceWorkflow = async () => "wf_other";
    if (reason === "unknown workflow") f.client.sourceWorkflow = async () => null;
    if (reason === "already queued") f.client.workflowCoversMessage = async () => true;
    if (reason === "failed lookup")
      f.client.workflowCoversMessage = async () => {
        throw new Error("denied");
      };
    if (reason === "missing freshness")
      f.client.draftState = async () => {
        throw new Error("denied");
      };
    if (reason === "lost acknowledgement")
      f.client.triggerWorkflow = async () => {
        throw new Error("timeout");
      };
    await execute();
    assert.deepEqual(
      f.calls.map(([kind]) => kind),
      ["note"],
    );
    assert.ok(!String(f.calls[0]?.[3]).includes(draft.markdown));
    assert.ok(!String(f.calls[0]?.[3]).includes("Internal evidence"));
  });

  it("rechecks the customer message between the composer write and the note", async () => {
    const { f, execute, event, draft, message } = await correctionFixture();
    event.timestamp = message.timestamp.iso8601;
    draft.timelineEntryId = message.id;
    f.client.addGeneratedReply = async () => {
      message.id = "another-correction";
      message.timestamp.iso8601 = "2026-10-22T10:03:00Z";
    };
    await execute();
    assert.deepEqual(
      f.calls.map(([kind]) => kind),
      ["rerun", "note"],
    );
    assert.ok(!String(f.calls.at(-1)?.[3]).includes(draft.markdown));
  });

  it.each([true, false])(
    "deduplicates only a covering investigation from the shared workflow (match=%s)",
    async (matching) => {
      const { f, event, execute, message } = await correctionFixture();
      f.client.sourceWorkflow = async (_thread, _customer, note) =>
        note === "n_new" && !matching ? "wf_other" : "wf_shared";
      const newerNote = {
        ...event,
        eventId: "e_new",
        noteId: "n_new",
        deliveryId: "d_new",
        timestamp: message.timestamp.iso8601,
      };
      const accepted = await f.database.persistPlainEvent({
        ...f.external,
        source: newerNote.source,
        deliveryId: newerNote.deliveryId,
        resourceId: newerNote.conversationKey,
        payload: newerNote,
      });
      assert.ok(accepted.status === "accepted");
      const provider = createPlainProvider({
        ...f,
        configurationStoreForProject: () => f.store,
        connectionsForProject: () => {
          throw new Error("unused");
        },
      });
      const engine = new DurableWorkflowEngine({
        database: f.database,
        entitlements: null,
        providers: [provider],
      });
      await engine.enqueue(accepted.event);
      await execute();
      assert.deepEqual(
        f.calls.map(([kind]) => kind),
        matching ? ["note"] : ["rerun", "note"],
      );
      if (matching) assert.match(String(f.calls[0]?.[3]), /investigation already covers/u);
    },
  );

  it("admits one Hub investigation when the correction and native follow-up produce concurrent notes", async () => {
    const { f, event, message } = await correctionFixture();
    f.client.sourceWorkflow = async () => "wf_shared";
    const provider = createPlainProvider({
      ...f,
      configurationStoreForProject: () => f.store,
      connectionsForProject: () => {
        throw new Error("unused");
      },
    });
    const engine = new DurableWorkflowEngine({
      database: f.database,
      entitlements: null,
      providers: [provider],
    });
    const route = routePlainDraftInvestigations(
      { ...f, draftWorkflowId: "wf_shared" },
      async (e) => {
        await engine.enqueue(e);
      },
    );
    const send = async (id: string) => {
      const note = {
        ...event,
        eventId: id,
        noteId: id,
        deliveryId: id,
        timestamp: message.timestamp.iso8601,
      };
      const receipt = await f.database.persistPlainEvent({
        ...f.external,
        source: note.source,
        deliveryId: id,
        payload: note,
        resourceId: note.conversationKey,
      });
      assert.ok(receipt.status === "accepted");
      await route(receipt.event);
    };
    await Promise.all([send("a"), send("b")]);
    assert.equal(
      (await f.database.listRunningTriggerRunsForProject(f.binding.projectId)).length,
      1,
    );
    message.timestamp.iso8601 = "2026-10-22T10:03:00Z";
    await send("c");
    assert.equal(
      (await f.database.listRunningTriggerRunsForProject(f.binding.projectId)).length,
      2,
    );
  });

  it("preserves the internal draft when generated reply access fails", async () => {
    const { f, execute, draft } = await draftFixture();
    f.client.addGeneratedReply = async () => {
      throw new Error("private upstream error");
    };
    await execute();
    assert.deepEqual(
      f.calls.map(([kind]) => kind),
      ["note"],
    );
    assert.ok(String(f.calls[0]?.[3]).endsWith(draft.markdown));
    assert.doesNotMatch(String(f.calls[0]?.[3]), /private upstream/u);
  });
  it("requires an opted-in note and verifies the customer before suggesting anything", async () => {
    const { f, event, thread, execute } = await draftFixture();
    thread.customer.id = "somebody-else";
    await assert.rejects(execute(), /plain_thread_customer_mismatch/u);
    event.text = "Investigate";
    await assert.rejects(execute(), /plain_draft_requires_opted_in_thread/u);
    assert.deepEqual(f.calls, []);
  });
  it("persists stop-before-start suppression and rejects late output while allowing a later turn", async () => {
    const f = await fixture();
    await f.database.persistPlainEvent({
      ...f.external,
      payload: { ...f.event, source: "plain.stop", timestamp: "2026-10-22T10:01:00Z" },
      source: "plain.stop",
      deliveryId: "stop",
      resourceId: f.event.conversationKey,
    });
    const provider = createPlainProvider({
      ...f,
      configurationStoreForProject: () => f.store,
      connectionsForProject: () => {
        throw new Error("not needed");
      },
    });
    assert.equal(await provider.match(f.external), "agent_session_stopped");
    const reply = createPlainReplyExecutor(f);
    await assert.rejects(
      reply({
        agentExecutionId: "execution",
        toolType: "plain.reply",
        args: { content: "Late" },
        outputContext: { provider: "plain", ...f.binding, event: f.event },
      }),
      /stopped_by_user/u,
    );
    const later = await provider.match({
      ...f.external,
      payload: { ...f.event, timestamp: "2026-10-22T10:02:00Z" },
    });
    assert.ok(Array.isArray(later) && later.length === 1);
    assert.deepEqual(f.calls, []);
  });
  it("stops only the matching conversation and older turns", async () => {
    const f = await fixture();
    let selected = 0;
    const provider = createPlainProvider({
      ...f,
      configurationStoreForProject: () => f.store,
      connectionsForProject: () => {
        throw new Error("not needed");
      },
      executions: {
        async stopActive(input) {
          for (const event of [
            f.event,
            { ...f.event, conversationKey: "other" },
            { ...f.event, timestamp: "2026-10-22T10:03:00Z" },
          ]) {
            if (
              input.matches({
                outputContext: { provider: "plain", ...f.binding, event },
                triggerRunId: null,
              })
            )
              selected++;
          }
          return { stopped: selected };
        },
      },
    });
    assert.equal(
      await provider.match({
        ...f.external,
        payload: { ...f.event, source: "plain.stop", timestamp: "2026-10-22T10:01:00Z" },
      }),
      "agent_session_stopped",
    );
    assert.equal(selected, 1);
  });
  it("rejects a resolved or reassigned discussion before posting", async () => {
    const f = await fixture();
    const original = f.client.discussion.bind(f.client);
    f.client.discussion = async (id) => ({
      ...(await original(id)),
      agent: { id: "another_agent" },
    });
    await assert.rejects(
      createPlainReplyExecutor(f)({
        agentExecutionId: "execution",
        toolType: "plain.reply",
        args: { content: "Wrong destination" },
        outputContext: { provider: "plain", ...f.binding, event: f.event },
      }),
      /plain_discussion_unavailable/u,
    );
    assert.deepEqual(f.calls, []);
  });
});

it("does not launch disabled triggers", async () => {
  const f = await fixture();
  const provider = createPlainProvider({
    ...f,
    isEnabled: async () => false,
    configurationStoreForProject: () => f.store,
    connectionsForProject: () => {
      throw new Error("unused");
    },
  });
  assert.equal(await provider.match(f.external), "configuration_unavailable");
});
it("materializes bounded account context only on request and excludes later messages", async () => {
  const f = await fixture();
  const event = { ...f.event, threadId: "t_example" };
  const original = f.client.discussion.bind(f.client);
  f.client.discussion = async (id) => ({
    ...(await original(id)),
    threadId: "t_example",
    messages: {
      edges: [
        {
          node: {
            id: "old",
            text: "x".repeat(5000),
            type: "OUTBOUND",
            createdAt: { iso8601: "2026-10-22T09:59:00Z" },
          },
        },
        {
          node: {
            id: "future",
            text: "later request",
            type: "OUTBOUND",
            createdAt: { iso8601: "2026-10-22T10:01:00Z" },
          },
        },
      ],
      pageInfo: { hasPreviousPage: false },
    },
  });
  const provider = createPlainProvider({
    ...f,
    mapping: {
      accounts: { acc_example: { projects: ["example-test"], defaultProject: "example-test" } },
    },
    configurationStoreForProject: () => f.store,
    connectionsForProject: () => {
      throw new Error("unused");
    },
  });
  const matches = await provider.match({ ...f.external, payload: event });
  assert.ok(typeof matches !== "string");
  const match = matches[0];
  assert.ok(isAcceptedTriggerProviderMatch(match));
  const context = z
    .object({
      discussion: z.object({
        messages: z.object({ edges: z.array(z.object({ node: z.object({ text: z.string() }) })) }),
      }),
      projectMapping: z.object({ status: z.string(), defaultProject: z.string() }),
      contextLimits: z.object({ complete: z.boolean() }),
    })
    .parse(
      await provider.materializeContext!({
        executionId: "execution",
        ...f.external,
        triggerContext: match.triggerContext,
      }),
    );
  assert.equal(context.discussion.messages.edges.length, 1);
  assert.equal(context.discussion.messages.edges[0]?.node.text.length, 4000);
  assert.equal(context.contextLimits.complete, false);
  assert.equal(context.projectMapping.status, "mapped");
  assert.equal(context.projectMapping.defaultProject, "example-test");
});

it("replaying an inbox receipt after a crash creates only one durable workflow run", async () => {
  const f = await fixture();
  const provider = createPlainProvider({
    ...f,
    configurationStoreForProject: () => f.store,
    connectionsForProject: () => {
      throw new Error("unused");
    },
  });
  const receipt = await f.database.persistPlainEvent({
    ...f.external,
    resourceId: f.event.conversationKey,
  });
  assert.equal(receipt.status, "accepted");
  if (receipt.status !== "accepted") throw new Error("missing receipt");
  const engine = new DurableWorkflowEngine({
    database: f.database,
    entitlements: null,
    providers: [provider],
  });
  await engine.enqueue(receipt.event);
  await engine.enqueue(receipt.event);
  assert.equal((await f.database.listTriggerRunsForProject(f.project.id, 10)).length, 1);
});

it("does not update status after reassignment, but still stops the local execution", async () => {
  const f = await fixture();
  const original = f.client.discussion.bind(f.client);
  f.client.discussion = async (id) => ({ ...(await original(id)), agent: { id: "other" } });
  let cancelled = false;
  const provider = createPlainProvider({
    ...f,
    configurationStoreForProject: () => f.store,
    connectionsForProject: () => {
      throw new Error("unused");
    },
    executions: {
      async stopActive() {
        cancelled = true;
        return { stopped: 1 };
      },
    },
  });
  const matches = await provider.match(f.external);
  assert.ok(typeof matches !== "string");
  const match = matches[0];
  assert.ok(isAcceptedTriggerProviderMatch(match));
  await assert.rejects(
    provider.onAgentExecutionStarted!(match.triggerContext, match.outputContext),
    /plain_discussion_unavailable/u,
  );
  await provider.match({ ...f.external, payload: { ...f.event, source: "plain.stop" } });
  assert.equal(cancelled, true);
  assert.deepEqual(f.calls, []);
});

it.each(["failed", "no_response"])(
  "retries %s status failures without duplicating the internal notice",
  async (outcome) => {
    const f = await fixture();
    let statusAttempts = 0;
    f.client.setStatus = async () => {
      statusAttempts++;
      if (statusAttempts === 1) throw new Error("plain_http_503");
      f.calls.push(["status", "IDLE"]);
    };
    const provider = createPlainProvider({
      ...f,
      configurationStoreForProject: () => f.store,
      connectionsForProject: () => {
        throw new Error("unused");
      },
    });
    const matches = await provider.match(f.external);
    assert.ok(typeof matches !== "string");
    const match = matches[0];
    assert.ok(isAcceptedTriggerProviderMatch(match));
    const notify = () =>
      outcome === "failed"
        ? provider.onAgentExecutionFailed!(match.triggerContext, match.outputContext, "failed")
        : provider.onAgentExecutionCompleted!(match.triggerContext, match.outputContext, {
            status: "succeeded",
            outputEmissions: {},
          });
    await assert.rejects(notify(), /plain_http_503/u);
    assert.equal(f.calls.length, 0);
    await notify();
    assert.equal(statusAttempts, 2);
    assert.equal(f.calls.filter(([kind]) => kind === "discussion").length, 1);
  },
);

it("exposes the linked account project for both note and discussion investigations", async () => {
  for (const source of ["plain.discussion", "plain.note"] as const) {
    const f = await fixture();
    const originalThread = f.client.thread.bind(f.client);
    f.client.thread = async (id) => ({
      ...(await originalThread(id)),
      account: {
        id: "acc_example",
        name: "Example",
        gcpProject: { status: "valid", projectId: "example-project" },
      },
    });
    const originalDiscussion = f.client.discussion.bind(f.client);
    f.client.discussion = async (id) => ({
      ...(await originalDiscussion(id)),
      threadId: "t_example",
    });
    const event = {
      ...f.event,
      source,
      threadId: "t_example",
      discussionId: source === "plain.note" ? null : f.event.discussionId,
    };
    const provider = createPlainProvider({
      ...f,
      ...(source === "plain.note"
        ? {
            mapping: {
              accounts: {
                acc_example: {
                  projects: ["example-project", "other-project"],
                  defaultProject: "other-project",
                },
              },
            },
          }
        : {}),
      configurationStoreForProject: () => f.store,
      connectionsForProject: () => {
        throw new Error("unused");
      },
    });
    const context = await provider.materializeContext!({
      executionId: "execution",
      ...f.external,
      triggerContext: {
        provider: "plain",
        event: { plain: event },
        target: { provider: "plain", ...f.binding, event },
      },
    });
    assert.deepEqual(z.object({ projectMapping: z.unknown() }).parse(context).projectMapping, {
      status: "mapped",
      source: "plain_account_field",
      accountId: "acc_example",
      name: "Example",
      projects: ["example-project"],
      defaultProject: "example-project",
    });
  }
});

it("does not use invalid or ambiguous fields or bypass a private mapping", async () => {
  const cases: [
    NonNullable<PlainThread["account"]>["gcpProject"],
    PlainAccountMapping | undefined,
    string,
  ][] = [
    [{ status: "invalid" }, undefined, "invalid_gcp_project_id"],
    [{ status: "ambiguous" }, undefined, "ambiguous_gcp_project_id"],
    [
      { status: "valid", projectId: "example-project" },
      { accounts: {} },
      "project_mapping_conflict",
    ],
    [
      { status: "valid", projectId: "example-project" },
      {
        accounts: { acc_example: { projects: ["other-project"], defaultProject: "other-project" } },
      },
      "project_mapping_conflict",
    ],
  ];
  for (const [gcpProject, mapping, reason] of cases) {
    const f = await fixture();
    const original = f.client.thread.bind(f.client);
    f.client.thread = async (id) => ({
      ...(await original(id)),
      account: { id: "acc_example", name: "Example", gcpProject },
    });
    const event = {
      ...f.event,
      source: "plain.note" as const,
      discussionId: null,
      threadId: "t_example",
    };
    const provider = createPlainProvider({
      ...f,
      ...(mapping === undefined ? {} : { mapping }),
      configurationStoreForProject: () => f.store,
      connectionsForProject: () => {
        throw new Error("unused");
      },
    });
    const context = await provider.materializeContext!({
      executionId: "execution",
      ...f.external,
      triggerContext: {
        provider: "plain",
        event: { plain: event },
        target: { provider: "plain", ...f.binding, event },
      },
    });
    assert.deepEqual(z.object({ projectMapping: z.unknown() }).parse(context).projectMapping, {
      status: "unmapped",
      accountId: "acc_example",
      reason,
    });
  }
});

it("keeps missing account fields and standalone discussions unmapped without guessing", async () => {
  const f = await fixture();
  const provider = createPlainProvider({
    ...f,
    configurationStoreForProject: () => f.store,
    connectionsForProject: () => {
      throw new Error("unused");
    },
  });
  for (const threadId of [null, "t_example"]) {
    const event = {
      ...f.event,
      source: threadId === null ? ("plain.discussion" as const) : ("plain.note" as const),
      discussionId: threadId === null ? f.event.discussionId : null,
      threadId,
    };
    const context = await provider.materializeContext!({
      executionId: "execution",
      ...f.external,
      triggerContext: {
        provider: "plain",
        event: { plain: event },
        target: { provider: "plain", ...f.binding, event },
      },
    });
    assert.deepEqual(z.object({ projectMapping: z.unknown() }).parse(context).projectMapping, {
      status: "unmapped",
    });
  }
});

it("keeps membership candidates separate from confirmed projects and fails closed on ambiguity", async () => {
  const f = await fixture();
  const original = f.client.thread.bind(f.client);
  f.client.thread = async (id) => {
    const t = await original(id);
    return {
      ...t,
      account: null,
      customer: { ...t.customer, company: { id: "legacy", name: "Legacy" } },
    };
  };
  const account = {
    id: "member",
    name: "Example",
    gcpProject: { status: "valid", projectId: "example-project" },
  } as const;
  const accounts = {
    legacy: { projects: ["legacy-project"], defaultProject: "legacy-project" },
    member: { projects: ["example-project"] },
  };
  const provider = createPlainProvider({
    ...f,
    mapping: { accounts },
    configurationStoreForProject: () => f.store,
    connectionsForProject: () => {
      throw new Error("unused");
    },
  });
  const event = {
    ...f.event,
    source: "plain.note" as const,
    discussionId: null,
    threadId: "t_example",
  };
  const readMapping = async () =>
    z
      .object({
        projectMapping: z.object({
          status: z.string(),
          candidateProject: z.string().optional(),
          name: z.string().optional(),
          defaultProject: z.string().optional(),
          beforeCustomerDataRead: z.string().optional(),
          reason: z.string().optional(),
        }),
      })
      .parse(
        await provider.materializeContext!({
          executionId: "execution",
          ...f.external,
          triggerContext: {
            provider: "plain",
            event: { plain: event },
            target: { provider: "plain", ...f.binding, event },
          },
        }),
      ).projectMapping;
  f.client.customerMembership = async (id) => {
    assert.equal(id, "c_example");
    return { status: "sole", account };
  };
  const candidate = await readMapping();
  assert.equal(candidate.status, "candidate");
  assert.equal(candidate.candidateProject, "example-project");
  assert.equal(candidate.name, "Example");
  assert.equal(candidate.defaultProject, undefined);
  assert.match(String(candidate.beforeCustomerDataRead), /ask support/u);
  accounts.member.projects = [];
  assert.equal((await readMapping()).reason, "project_mapping_conflict");
  for (const status of ["none", "multiple"] as const) {
    f.client.customerMembership = async () => ({ status });
    const mapping = await readMapping();
    assert.equal(mapping.status, "unmapped");
    assert.equal(mapping.candidateProject, undefined);
    assert.equal(mapping.defaultProject, undefined);
  }
  f.client.customerMembership = async () => {
    throw new Error("sensitive error");
  };
  assert.equal((await readMapping()).reason, "customer_membership_unavailable");
});
