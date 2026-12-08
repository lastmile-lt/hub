import { z } from "zod";
import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { createPlainClient, noteDigest } from "./client.js";
describe("Plain internal API client", () => {
  it("sends internal-only mutations with credentials outside the model", async () => {
    const operations: unknown[] = [];
    const client = createPlainClient({
      apiKey: "test-only-key",
      fetch: async (_url, init) => {
        assert.equal(new Headers(init?.headers).get("authorization"), "Bearer test-only-key");
        assert.ok(typeof init?.body === "string");
        const body = z
          .object({ query: z.string(), variables: z.unknown() })
          .parse(JSON.parse(init.body));
        operations.push(body.variables);
        assert.equal(/replyToThread|sendEmail|impersonation/u.test(body.query), false);
        const field = [
          "createNote",
          "sendDiscussionMessage",
          "addGeneratedReply",
          "triggerWorkflow",
        ].find((name) => body.query.includes(name));
        assert.ok(field);
        return Response.json({ data: { [field]: { error: null } } });
      },
    });
    await client.createNote("t_one", "c_one", "Internal");
    await client.sendDiscussionMessage("d_one", "Internal");
    await client.addGeneratedReply("t_one", "entry_one", "Draft");
    assert.deepEqual(operations, [
      { input: { threadId: "t_one", customerId: "c_one", text: "Internal", markdown: "Internal" } },
      { input: { discussionId: "d_one", markdownContent: "Internal" } },
      { input: { threadId: "t_one", timelineEntryId: "entry_one", markdown: "Draft" } },
    ]);
  });
  it("treats GraphQL and mutation errors as failures without leaking their bodies", async () => {
    for (const response of [
      { errors: [{ message: "sensitive customer content" }] },
      { data: { createNote: { error: { code: "FORBIDDEN", message: "sensitive" } } } },
    ]) {
      const client = createPlainClient({
        apiKey: "secret",
        fetch: async () => Response.json(response),
      });
      await assert.rejects(
        client.createNote("t", "c", "body"),
        (error: Error) =>
          error.message.startsWith("plain_") && !error.message.includes("sensitive"),
      );
    }
  });
  it("reports an allowlisted GraphQL code without an upstream error message", async () => {
    const client = createPlainClient({
      apiKey: "test",
      fetch: async () =>
        Response.json({ errors: [{ message: "private", extensions: { code: "FORBIDDEN" } }] }),
    });
    await assert.rejects(client.generatedReplies("t"), { message: "plain_graphql_forbidden" });
  });
  it("does not retry ambiguous mutation failures", async () => {
    let attempts = 0;
    const client = createPlainClient({
      apiKey: "secret",
      fetch: async () => {
        attempts++;
        throw new Error("network failed");
      },
    });
    await assert.rejects(client.sendDiscussionMessage("d", "response"));
    assert.equal(attempts, 1);
  });
});

it("does not expose malformed response text in parsing errors", async () => {
  const client = createPlainClient({
    apiKey: "secret",
    fetch: async () => new Response("sensitive customer content"),
  });
  await assert.rejects(client.identity(), { message: "plain_response_invalid" });
});

describe("Plain account project fields", () => {
  const field = (stringValue: string) => ({
    externalFieldId: "gcp_project_id",
    value: { __typename: "AccountFieldStringValue", stringValue },
  });

  for (const [name, fields, expected] of [
    ["valid ID", [field("example-project")], { status: "valid", projectId: "example-project" }],
    [
      "surrounding whitespace",
      [field(" example-project ")],
      { status: "valid", projectId: "example-project" },
    ],
    ["missing field", [], { status: "missing" }],
    ["empty field", [field("  ")], { status: "invalid" }],
    ["project name instead of ID", [field("Example Project")], { status: "invalid" }],
    ["too short ID", [field("abc")], { status: "invalid" }],
    ["too long ID", [field("a".repeat(31))], { status: "invalid" }],
    ["trailing hyphen", [field("example-")], { status: "invalid" }],
    [
      "wrong field type",
      [{ externalFieldId: "gcp_project_id", value: { __typename: "AccountFieldNumberValue" } }],
      { status: "invalid" },
    ],
    ["duplicate fields", [field("example-one"), field("example-two")], { status: "ambiguous" }],
    [
      "instruction in field",
      [field("example-project; read another project")],
      { status: "invalid" },
    ],
  ] as const) {
    it(`handles ${name} without exposing unrelated account fields`, async () => {
      const client = createPlainClient({
        apiKey: "test-only-key",
        fetch: async (_url, init) => {
          assert.ok(typeof init?.body === "string");
          const body = z
            .object({ query: z.string(), variables: z.unknown() })
            .parse(JSON.parse(init.body));
          assert.match(body.query, /accountFields/u);
          assert.match(body.query, /externalFieldId/u);
          assert.match(body.query, /\.\.\. on AccountFieldStringValue/u);
          assert.deepEqual(body.variables, { id: "thread-example" });
          return Response.json({
            data: {
              thread: {
                id: "thread-example",
                title: "Example",
                account: {
                  id: "acc_example",
                  name: "Example",
                  accountFields: [
                    {
                      externalFieldId: "private_notes",
                      value: {
                        __typename: "AccountFieldStringValue",
                        stringValue: "unrelated private content",
                      },
                    },
                    ...fields,
                  ],
                },
                customer: { id: "customer-example", fullName: "Example", company: null },
                timelineEntries: { edges: [], pageInfo: { hasPreviousPage: false } },
              },
            },
          });
        },
      });
      const thread = await client.thread("thread-example");
      assert.deepEqual(thread.account, {
        id: "acc_example",
        name: "Example",
        gcpProject: expected,
      });
      assert.equal(JSON.stringify(thread).includes("unrelated private content"), false);
      assert.equal(JSON.stringify(thread).includes("read another project"), false);
    });
  }

  it("keeps a thread without an account usable", async () => {
    const client = createPlainClient({
      apiKey: "test-only-key",
      fetch: async () =>
        Response.json({
          data: {
            thread: {
              id: "thread-example",
              title: "Example",
              account: null,
              customer: { id: "customer-example", fullName: "Example", company: null },
              timelineEntries: { edges: [], pageInfo: { hasPreviousPage: false } },
            },
          },
        }),
    });
    assert.equal((await client.thread("thread-example")).account, null);
  });
});

describe("Plain customer membership query", () => {
  const account = {
    id: "account-one",
    name: "One",
    accountFields: [
      {
        externalFieldId: "gcp_project_id",
        value: { __typename: "AccountFieldStringValue", stringValue: "example-project" },
      },
      {
        externalFieldId: "private_notes",
        value: { __typename: "AccountFieldStringValue", stringValue: "internal-only" },
      },
    ],
  };
  for (const [count, hasNextPage, status] of [
    [0, false, "none"],
    [1, false, "sole"],
    [2, false, "multiple"],
    [1, true, "multiple"],
  ] as const) {
    it(`checks ${count} memberships with hasNextPage=${hasNextPage}`, async () => {
      const client = createPlainClient({
        apiKey: "test-key",
        fetch: async (_url, init) => {
          assert.ok(typeof init?.body === "string");
          const request = z
            .object({ query: z.string(), variables: z.object({ id: z.string() }) })
            .parse(JSON.parse(init.body));
          assert.match(request.query, /accountMemberships\(first: 2\)/u);
          assert.equal(request.variables.id, "customer-one");
          return Response.json({
            data: {
              customer: {
                id: "customer-one",
                accountMemberships: {
                  edges: Array.from({ length: count }, (_, i) => ({
                    node: { account: { ...account, id: `account-${i}` } },
                  })),
                  pageInfo: { hasNextPage },
                },
              },
            },
          });
        },
      });
      const membership = await client.customerMembership("customer-one");
      assert.equal(membership.status, status);
      if (membership.status === "sole")
        assert.deepEqual(membership.account.gcpProject, {
          status: "valid",
          projectId: "example-project",
        });
      assert.ok(!JSON.stringify(membership).includes("internal-only"));
    });
  }
});

describe("Plain correction workflow provenance and coverage", () => {
  it.each([false, true])(
    "locates the signed note across pages and rejects edits (edited=%s)",
    async (isEdited) => {
      const cursors: unknown[] = [];
      const client = createPlainClient({
        apiKey: "test",
        fetch: async (_url, init) => {
          assert.ok(typeof init?.body === "string");
          const { variables } = z
            .object({ variables: z.object({ id: z.string(), before: z.string().nullable() }) })
            .parse(JSON.parse(init.body));
          cursors.push(variables.before);
          const older = variables.before !== null;
          return Response.json({
            data: {
              thread: {
                id: "t",
                customer: { id: "c" },
                timelineEntries: {
                  edges: [
                    {
                      node: {
                        entry: { noteId: older ? "source" : "unrelated", isEdited },
                        actor: { workflow: { id: "wf_shared" } },
                      },
                    },
                  ],
                  pageInfo: { hasPreviousPage: !older, startCursor: older ? null : "older" },
                },
              },
            },
          });
        },
      });
      assert.equal(await client.sourceWorkflow("t", "c", "source"), isEdited ? null : "wf_shared");
      assert.deepEqual(cursors, [null, "older"]);
      assert.equal(await client.sourceWorkflow("t", "different", "source"), null);
    },
  );

  it.each(["RUNNING", "QUEUED", "FAILED", "SUCCESS"])(
    "checks executions of this workflow across pages (%s)",
    async (status) => {
      const since = "2026-10-22T10:01:00Z";
      const seen: unknown[] = [];
      const client = createPlainClient({
        apiKey: "test",
        fetch: async (_url, init) => {
          assert.ok(typeof init?.body === "string");
          const { variables } = z
            .object({
              variables: z.object({
                thread: z.string(),
                workflow: z.string(),
                after: z.string().nullable(),
              }),
            })
            .parse(JSON.parse(init.body));
          seen.push(variables);
          const next = variables.after !== null;
          const executionStatus = next ? status : "SUCCESS";
          const startedAt =
            executionStatus === "QUEUED"
              ? null
              : { iso8601: next ? since : "2026-10-22T10:00:00Z" };
          return Response.json({
            data: {
              workflowExecutionsByEntity: {
                edges: [{ node: { executionStatus, startedAt } }],
                pageInfo: { hasNextPage: !next, endCursor: next ? null : "more" },
              },
            },
          });
        },
      });
      assert.equal(
        await client.workflowCoversMessage("t", "wf", Date.parse(since)),
        ["RUNNING", "QUEUED"].includes(status),
      );
      assert.deepEqual(seen, [
        { thread: "t", workflow: "wf", after: null },
        { thread: "t", workflow: "wf", after: "more" },
      ]);
    },
  );
});

it.each(["add_note", "start_sidekick_discussion", "wrong_agent", "unmarked", "send_message"])(
  "uses the published %s action to decide whether to rerun",
  async (kind) => {
    const ops: unknown[] = [];
    const definition = (type: string) => ({
      trigger: '{"type":"manual"}',
      startStepId: "step",
      steps: [
        {
          id: "step",
          type: "ACTION",
          payload: JSON.stringify({
            type: ["wrong_agent", "unmarked"].includes(type) ? "start_sidekick_discussion" : type,
            agentMachineUserId: type === "wrong_agent" ? "other" : "agent",
            markdownContent: type === "unmarked" ? "chat" : "[suggest-reply] investigate",
          }),
          transitions: [null],
        },
      ],
    });
    const client = createPlainClient({
      apiKey: "test",
      fetch: async (_url, init) => {
        assert.ok(typeof init?.body === "string");
        const { query, variables } = z
          .object({ query: z.string(), variables: z.unknown() })
          .parse(JSON.parse(init.body));
        ops.push(variables);
        if (query.includes("publishedAt"))
          return Response.json({
            data: {
              workflow: {
                ...definition("add_note"),
                publishedAt: { iso8601: "2026-10-22T10:00:00Z" },
                publishedRevision: { id: "live" },
              },
            },
          });
        if (query.includes("workflowRevision"))
          return Response.json({ data: { workflowRevision: { definition: definition(kind) } } });
        assert.match(query, /triggerWorkflow/u);
        return Response.json({ data: { triggerWorkflow: { error: null } } });
      },
    });
    if (["add_note", "start_sidekick_discussion"].includes(kind))
      await client.triggerWorkflow("t", "wf", "agent");
    else await assert.rejects(client.triggerWorkflow("t", "wf", "agent"), /not_internal_draft/u);
    const expected: unknown[] = [{ id: "wf" }, { id: "wf", revision: "live" }];
    if (["add_note", "start_sidekick_discussion"].includes(kind))
      expected.push({ input: { threadId: "t", workflowId: "wf" } });
    assert.deepEqual(ops, expected);
  },
);

describe("manual discussion provenance", () => {
  const author = {
    __typename: "SystemActor",
    systemId: "workflow_sidekick_discussion_handler",
    workflow: null,
  };
  function clientFor(actor: object, recordedCustomer = "customer") {
    return createPlainClient({
      apiKey: "test",
      fetch: async (_url, init) => {
        assert.ok(typeof init?.body === "string");
        const { query, variables } = z
          .object({
            query: z.string(),
            variables: z.object({ id: z.string(), before: z.string().nullable() }),
          })
          .parse(JSON.parse(init.body));
        assert.match(query, /entryTypes: \[THREAD_DISCUSSION_MESSAGE\]/u);
        assert.equal(variables.id, "thread");
        const earlier = variables.before === "older";
        const entry = {
          threadDiscussionId: earlier ? "discussion" : "another",
          threadDiscussionMessageId: "opening",
        };
        return Response.json({
          data: {
            thread: {
              id: "thread",
              customer: { id: recordedCustomer },
              timelineEntries: {
                edges: [{ node: { entry, actor } }],
                pageInfo: { hasPreviousPage: !earlier, startCursor: earlier ? null : "older" },
              },
            },
          },
        });
      },
    });
  }
  it("finds the exact opening message across pages and allows a verified launch without a workflow ID", async () => {
    assert.deepEqual(
      await clientFor(author).manualDiscussionWorkflow(
        "thread",
        "customer",
        "discussion",
        "opening",
      ),
      { workflowId: null },
    );
    assert.deepEqual(
      await clientFor({ ...author, workflow: { id: "wf" } }).manualDiscussionWorkflow(
        "thread",
        "customer",
        "discussion",
        "opening",
      ),
      { workflowId: "wf" },
    );
  });
  it("rejects a wrong customer, different message, or an author without workflow provenance", async () => {
    const lookup = (actor: object, customer = "customer", message = "opening") =>
      clientFor(actor).manualDiscussionWorkflow("thread", customer, "discussion", message);
    assert.equal(await lookup(author, "different"), null);
    assert.equal(await lookup(author, "customer", "later"), null);
    assert.equal(await lookup({ __typename: "UserActor" }), null);
    assert.equal(await lookup({ ...author, systemId: "unrelated" }), null);
  });
});

describe("Plain draft API contract", () => {
  it("selects the most recent message independently of unavailable suggestions", async () => {
    const client = createPlainClient({
      apiKey: "test",
      fetch: async (_url, init) => {
        assert.ok(typeof init?.body === "string");
        const { query } = z.object({ query: z.string() }).parse(JSON.parse(init.body));
        if (query.includes("generatedReplies")) {
          assert.doesNotMatch(query, /timelineEntries/u);
          return Response.json({ data: { generatedReplies: null } });
        }
        assert.match(
          query,
          /timelineEntries\(first: 1, sortBy: \{field: TIMESTAMP, direction: DESC\}, filters: \{ isMessage: true \}/u,
        );
        return Response.json({
          data: {
            thread: {
              id: "t",
              customer: { id: "c" },
              status: "TODO",
              timelineEntries: {
                edges: [
                  {
                    node: {
                      id: "latest",
                      timestamp: { iso8601: "2026-10-22T10:00:00Z" },
                      actor: { __typename: "CustomerActor" },
                    },
                  },
                ],
              },
            },
          },
        });
      },
    });
    assert.equal(
      (await client.draftState("t")).thread?.timelineEntries.edges[0]?.node.id,
      "latest",
    );
    await assert.rejects(client.generatedReplies("t"), /plain_generated_replies_unavailable/u);
  });
  it("takes the latest 50 text and attachment entries in chronological order", async () => {
    const client = createPlainClient({
      apiKey: "test",
      fetch: async (_url, init) => {
        assert.ok(typeof init?.body === "string");
        const { query } = z.object({ query: z.string() }).parse(JSON.parse(init.body));
        assert.match(
          query,
          /timelineEntries\(sortBy: \{field: TIMESTAMP, direction: ASC\}, last: 50\)/u,
        );
        return Response.json({
          data: {
            thread: {
              id: "t",
              title: "t",
              customer: { id: "c", company: null, fullName: "customer" },
              account: null,
              timelineEntries: { edges: [], pageInfo: { hasPreviousPage: true } },
            },
          },
        });
      },
    });
    assert.equal((await client.thread("t")).timelineEntries.pageInfo.hasPreviousPage, true);
    assert.equal(
      (await client.messageFiles({ threadId: "t", discussionId: null })).complete,
      false,
    );
  });
  it("reconciles an accepted note using the thread, customer, agent and exact run reference", async () => {
    const posted = "Findings\n\nInvestigation reference: run";
    const since = "2026-10-22T10:00:00Z";
    const client = createPlainClient({
      apiKey: "test",
      fetch: async (_url, init) => {
        assert.ok(typeof init?.body === "string");
        const { query, variables } = z
          .object({
            query: z.string(),
            variables: z.object({ id: z.string(), after: z.string().nullable() }),
          })
          .parse(JSON.parse(init.body));
        assert.match(query, /entryTypes: \[NOTE\]/u);
        assert.equal(variables.id, "thread");
        const first = variables.after === null;
        return Response.json({
          data: {
            thread: {
              id: "thread",
              customer: { id: "customer" },
              timelineEntries: {
                edges: [
                  {
                    node: {
                      timestamp: { iso8601: since },
                      actor: { machineUserId: first ? "another" : "agent" },
                      entry: { text: posted },
                    },
                  },
                ],
                pageInfo: { hasNextPage: first, endCursor: first ? "next" : null },
              },
            },
          },
        });
      },
    });
    assert.equal(
      await client.hasInvestigationNote("thread", "customer", "agent", since, noteDigest(posted)),
      true,
    );
    assert.equal(
      await client.hasInvestigationNote(
        "thread",
        "customer",
        "agent",
        since,
        noteDigest("same findings, different run"),
      ),
      false,
    );
    await assert.rejects(
      client.hasInvestigationNote("thread", "other", "agent", since, noteDigest(posted)),
      /mismatch/u,
    );
  });
  it("only accepts the exact discussion entity on the configured workflow's thread history", async () => {
    const client = createPlainClient({
      apiKey: "test",
      fetch: async (_url, init) => {
        assert.ok(typeof init?.body === "string");
        const { variables } = z
          .object({
            variables: z.object({
              thread: z.string(),
              workflow: z.string(),
              after: z.string().nullable(),
            }),
          })
          .parse(JSON.parse(init.body));
        assert.equal(variables.thread, "t");
        assert.equal(variables.workflow, "wf");
        const more = !variables.after;
        return Response.json({
          data: {
            workflowExecutionsByEntity: {
              edges: [
                {
                  node: {
                    stepExecutions: [
                      {
                        entities: [
                          { entityType: "SIDEKICK_DISCUSSION", entityId: more ? "other" : "ours" },
                        ],
                      },
                    ],
                  },
                },
              ],
              pageInfo: { hasNextPage: more, endCursor: more ? "page2" : null },
            },
          },
        });
      },
    });
    assert.equal(await client.workflowOpenedDiscussion("t", "wf", "ours"), true);
    assert.equal(await client.workflowOpenedDiscussion("t", "wf", "absent"), false);
  });
});
