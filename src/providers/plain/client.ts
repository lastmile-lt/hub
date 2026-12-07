import { createHash } from "node:crypto";
import { readBoundedRequestBody } from "../../http/request-body.js";
import { z } from "zod";
import { normalizeDraftMarker } from "./events.js";

export function noteDigest(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

const id = z.string().min(1);
const pageInfoSchema = z.object({ hasPreviousPage: z.boolean() });
const identitySchema = z.object({
  myMachineUser: z.object({ id }).nullable(),
  myWorkspace: z.object({ id }).nullable(),
});
const discussionSchema = z.object({
  id,
  threadId: id.nullable(),
  type: z.string(),
  status: z.string(),
  agent: z.object({ id }).nullable(),
  messages: z.object({
    edges: z.array(
      z.object({
        node: z.object({
          id,
          text: z.string(),
          type: z.string(),
          createdAt: z.object({ iso8601: z.string() }),
        }),
      }),
    ),
    pageInfo: pageInfoSchema,
  }),
});
const accountFieldSchema = z.object({
  externalFieldId: z.string(),
  value: z.object({ __typename: z.string(), stringValue: z.string().optional() }),
});
type AccountProject =
  | { status: "valid"; projectId: string }
  | { status: "missing" | "invalid" | "ambiguous" };
const accountSchema = z
  .object({ id, name: z.string(), accountFields: z.array(accountFieldSchema) })
  .transform(({ accountFields, ...account }) => ({
    ...account,
    gcpProject: accountProject(accountFields),
  }));
const membershipCustomerSchema = z.object({
  customer: z
    .object({
      id,
      accountMemberships: z.object({
        edges: z.array(z.object({ node: z.object({ account: accountSchema }) })),
        pageInfo: z.object({ hasNextPage: z.boolean() }),
      }),
    })
    .nullable(),
});
const accountSelection = `id name accountFields {
  externalFieldId value { __typename ... on AccountFieldStringValue { stringValue } }
}`;
export type PlainMembership =
  | { status: "sole"; account: z.infer<typeof accountSchema> }
  | { status: "none" | "multiple" | "unavailable" };
const threadSchema = z.object({
  id,
  title: z.string(),
  account: accountSchema.nullable(),
  customer: z.object({
    id,
    fullName: z.string(),
    company: z.object({ id, name: z.string() }).nullable(),
  }),
  timelineEntries: z.object({
    edges: z.array(
      z.object({
        node: z.object({
          id,
          actor: z.object({ __typename: z.string() }).optional(),
          entry: z.object({ __typename: z.string() }).optional(),
          llmText: z.string().nullable(),
          timestamp: z.object({ iso8601: z.string() }),
        }),
      }),
    ),
    pageInfo: pageInfoSchema,
  }),
});
export type PlainDiscussion = z.infer<typeof discussionSchema>;
export type PlainThread = z.infer<typeof threadSchema>;
const draftStateSchema = z.object({
  thread: z
    .object({
      id,
      status: z.string(),
      customer: z.object({ id }),
      timelineEntries: z.object({
        edges: z.array(
          z.object({
            node: z.object({
              id,
              timestamp: z.object({ iso8601: z.iso.datetime({ offset: true }) }),
              actor: z.object({ __typename: z.string() }),
            }),
          }),
        ),
      }),
    })
    .nullable(),
});
const generatedReplySchema = z.object({
  timelineEntryId: id.nullable(),
  createdBy: z.object({ machineUserId: id.optional() }),
});
const workflowDefinition = z.object({
  trigger: z.string(),
  startStepId: id.nullable(),
  steps: z.array(
    z.object({ id, type: z.string(), payload: z.string(), transitions: z.array(id.nullable()) }),
  ),
});
const workflowFields = "trigger startStepId steps { id type payload transitions }";
const publishedWorkflow = z.object({
  workflow: workflowDefinition
    .extend({
      publishedAt: z.object({ iso8601: z.string() }).nullable(),
      publishedRevision: z.object({ id }).nullable(),
    })
    .nullable(),
});
const workflowNotePage = z.object({
  thread: z
    .object({
      id,
      customer: z.object({ id }),
      timelineEntries: z.object({
        edges: z.array(
          z.object({
            node: z.object({
              entry: z.object({ noteId: id, isEdited: z.boolean() }),
              actor: z.object({ workflow: z.object({ id }).nullable().optional() }),
            }),
          }),
        ),
        pageInfo: z.object({ hasPreviousPage: z.boolean(), startCursor: id.nullable() }),
      }),
    })
    .nullable(),
});
const executionPage = z.object({
  workflowExecutionsByEntity: z.object({
    edges: z.array(
      z.object({
        node: z.object({
          executionStatus: z.string(),
          startedAt: z.object({ iso8601: z.iso.datetime({ offset: true }) }).nullable(),
        }),
      }),
    ),
    pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: id.nullable() }),
  }),
});

const discussionTimelinePage = z.object({
  thread: z
    .object({
      id,
      customer: z.object({ id }),
      timelineEntries: z.object({
        edges: z.array(
          z.object({
            node: z.object({
              entry: z.object({ threadDiscussionId: id, threadDiscussionMessageId: id }),
              actor: z.object({
                __typename: z.string(),
                systemId: id.optional(),
                workflow: z.object({ id }).nullable().optional(),
              }),
            }),
          }),
        ),
        pageInfo: z.object({ hasPreviousPage: z.boolean(), startCursor: id.nullable() }),
      }),
    })
    .nullable(),
});
const workflowActor = z.object({
  __typename: z.string(),
  workflow: z.object({ id }).nullable().optional(),
});
const discussionOriginSchema = discussionSchema
  .pick({ id: true, threadId: true, agent: true, status: true, type: true })
  .extend({
    thread: z.object({ id, customer: z.object({ id }) }).nullable(),
    createdBy: workflowActor,
    messages: z.object({
      edges: z.array(z.object({ node: z.object({ id, createdBy: workflowActor }) })),
    }),
  });
const fileFields = "id fileName fileMimeType fileSize { bytes }";
const fileSchema = z.object({
  id,
  fileName: z.string(),
  fileMimeType: z.string(),
  fileSize: z.object({ bytes: z.number().nonnegative() }),
});
const filesSchema = z.array(fileSchema).optional();
const fileMessagesSchema = z.object({
  edges: z.array(
    z.object({
      node: z.object({
        id,
        createdAt: z.object({ iso8601: z.string() }),
        attachments: filesSchema,
        workspaceFiles: filesSchema,
      }),
    }),
  ),
  pageInfo: pageInfoSchema,
});
const fileTimelineSchema = z.object({
  edges: z.array(
    z.object({
      node: z.object({
        id,
        timestamp: z.object({ iso8601: z.string() }),
        entry: z
          .object({
            noteId: id.optional(),
            attachments: filesSchema,
            // Images pasted into an email body; downloaded like any other attachment.
            inlineAttachments: filesSchema,
          })
          .nullable()
          .optional(),
      }),
    }),
  ),
  pageInfo: pageInfoSchema,
});
// Every timeline entry type that carries customer-scoped attachments.
const timelineFileEntries = [
  "ChatEntry",
  "EmailEntry",
  "NoteEntry",
  "SlackMessageEntry",
  "SlackReplyEntry",
  "MSTeamsMessageEntry",
  "DiscordMessageEntry",
];
/** Plain has two file stores, each with its own download mutation. */
export type PlainFileKind = "attachment" | "workspaceFile";
const downloadUrlSchema = z.object({ downloadUrl: z.string().min(1) }).nullable();
const attachmentDownloadSchema = z.object({
  createAttachmentDownloadUrl: z.object({
    attachmentDownloadUrl: downloadUrlSchema,
    attachmentVirusScanResult: z.string().nullable().optional(),
    error: z.unknown().nullable().optional(),
  }),
});
const workspaceFileDownloadSchema = z.object({
  createWorkspaceFileDownloadUrl: z.object({
    workspaceFileDownloadUrl: downloadUrlSchema,
    error: z.unknown().nullable().optional(),
  }),
});
export interface PlainFile {
  kind: PlainFileKind;
  id: string;
  fileName: string;
  mimeType: string;
  bytes: number;
}
export interface PlainFileMessage {
  /** Discussion message ID or thread timeline entry ID, as in the investigation context. */
  id: string;
  noteId: string | null;
  at: string;
  files: PlainFile[];
}
export type PlainDownloadUrl =
  | { status: "available"; url: string }
  | { status: "refused" }
  | { status: "virus_scan"; result: string };
export interface PlainClient {
  discussionOrigin(id: string): Promise<z.infer<typeof discussionOriginSchema> | null>;
  manualDiscussionWorkflow(
    threadId: string,
    customerId: string,
    discussionId: string,
    messageId: string,
  ): Promise<{ workflowId: string | null } | null>;
  sourceWorkflow(threadId: string, customerId: string, noteId: string): Promise<string | null>;
  workflowCoversMessage(threadId: string, workflowId: string, since: number): Promise<boolean>;
  workflowOpenedDiscussion(
    threadId: string,
    workflowId: string,
    discussionId: string,
  ): Promise<boolean>;
  generatedReplies(threadId: string): Promise<z.infer<typeof generatedReplySchema>[]>;
  hasInvestigationNote(
    threadId: string,
    customerId: string,
    agentId: string,
    since: string,
    digest: string,
  ): Promise<boolean>;
  triggerWorkflow(
    threadId: string,
    workflowId: string,
    agentId: string,
    beforeSubmit?: () => Promise<void>,
  ): Promise<void>;
  draftState(threadId: string): Promise<z.infer<typeof draftStateSchema>>;
  addGeneratedReply(threadId: string, timelineEntryId: string, markdown: string): Promise<void>;
  identity(): Promise<{ workspaceId: string; agentId: string }>;
  discussion(id: string): Promise<PlainDiscussion>;
  thread(id: string): Promise<PlainThread>;
  customerMembership(customerId: string): Promise<PlainMembership>;
  sendDiscussionMessage(id: string, content: string): Promise<void>;
  createNote(
    threadId: string,
    customerId: string,
    content: string,
    plainText?: string,
  ): Promise<void>;
  setStatus(id: string, status: "IN_PROGRESS" | "IDLE"): Promise<void>;
  /** File metadata of the latest 50 discussion messages and thread timeline entries. */
  messageFiles(input: {
    discussionId: string | null;
    threadId: string | null;
  }): Promise<{ messages: PlainFileMessage[]; complete: boolean }>;
  /** A short-lived download URL. Hub fetches it; it never reaches the agent or the logs. */
  fileDownloadUrl(
    kind: PlainFileKind,
    fileId: string,
    signal?: AbortSignal,
  ): Promise<PlainDownloadUrl>;
}

/** Deliberately exposes no customer reply, impersonation, assignment, or resolution mutations. */
export function createPlainClient(options: {
  apiKey: string;
  endpoint?: string;
  fetch?: typeof fetch;
}): PlainClient {
  const endpoint = options.endpoint ?? "https://core-api.uk.plain.com/graphql/v1";
  const transport = options.fetch ?? fetch;
  async function query(
    document: string,
    variables: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<unknown> {
    const timeout = AbortSignal.timeout(15_000);
    const response = await transport(endpoint, {
      method: "POST",
      redirect: "error",
      signal: signal === undefined ? timeout : AbortSignal.any([timeout, signal]),
      headers: { authorization: `Bearer ${options.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ query: document, variables }),
    });
    // Never expose response bodies (customer data) or credentials in error messages/logs.
    if (!response.ok) throw new Error(`plain_http_${response.status}`);
    const body = await readBoundedRequestBody(response, 2_097_152);
    if (body instanceof Response) throw new Error("plain_response_too_large");
    let payload: unknown;
    try {
      payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    } catch {
      throw new Error("plain_response_invalid");
    }
    const result = z
      .object({ data: z.unknown().optional(), errors: z.array(z.unknown()).optional() })
      .parse(payload);
    if (result.errors?.length) {
      // Only export known error codes. Messages and extension data can contain customer text.
      const error = z
        .object({
          extensions: z.object({
            code: z.enum([
              "FORBIDDEN",
              "UNAUTHENTICATED",
              "BAD_USER_INPUT",
              "GRAPHQL_VALIDATION_FAILED",
              "INTERNAL_SERVER_ERROR",
            ]),
          }),
        })
        .safeParse(result.errors[0]);
      // A nested mutation-field error can follow an accepted write. Keep it uncertain.
      const nested = result.errors.some(
        (item) => z.object({ path: z.array(z.unknown()).min(2) }).safeParse(item).success,
      );
      if (nested && document.startsWith("mutation")) throw new Error("plain_graphql_error");
      throw new Error(
        error.success
          ? `plain_graphql_${error.data.extensions.code.toLowerCase()}`
          : "plain_graphql_error",
      );
    }
    if (result.data === undefined || result.data === null) throw new Error("plain_graphql_error");
    return result.data;
  }
  async function mutate(
    name: string,
    inputType: string,
    input: Record<string, unknown>,
  ): Promise<void> {
    const data = await query(
      `mutation($input: ${inputType}!) { ${name}(input: $input) { error { code } } }`,
      { input },
    );
    const result = z.record(z.string(), z.object({ error: z.unknown().nullable() })).parse(data)[
      name
    ];
    if (result === undefined) throw new Error("plain_mutation_error");
    if (result.error !== null) throw new Error("plain_mutation_rejected");
  }
  return {
    async discussionOrigin(discussionId) {
      const actor = "createdBy { __typename ... on SystemActor { workflow { id } } }";
      const result = await query(
        `query($id: ID!) { discussion(discussionId: $id) {
        id threadId status type agent { id } thread { id customer { id } } ${actor}
        messages(first: 1) { edges { node { id ${actor} } } }
      } }`,
        { id: discussionId },
      );
      return z.object({ discussion: discussionOriginSchema.nullable() }).parse(result).discussion;
    },
    async manualDiscussionWorkflow(threadId, customerId, discussionId, messageId) {
      let before: string | null = null;
      do {
        const { thread } = discussionTimelinePage.parse(
          await query(
            `query($id: ID!, $before: String) {
            thread(threadId: $id) { id customer { id }
              timelineEntries(filters: { entryTypes: [THREAD_DISCUSSION_MESSAGE] }, last: 50, before: $before) {
                edges { node { entry { ... on ThreadDiscussionMessageEntry { threadDiscussionId threadDiscussionMessageId } }
                  actor { __typename ... on SystemActor { systemId workflow { id } } } } }
                pageInfo { hasPreviousPage startCursor }
              }
            }
          }`,
            { id: threadId, before },
          ),
        );
        if (thread?.id !== threadId || thread.customer.id !== customerId) return null;
        const { edges, pageInfo } = thread.timelineEntries;
        const match = edges.find(
          ({ node: { entry } }) =>
            entry.threadDiscussionId === discussionId &&
            entry.threadDiscussionMessageId === messageId,
        );
        if (match) {
          const { actor } = match.node;
          if (
            actor.__typename !== "SystemActor" ||
            (!actor.workflow && actor.systemId !== "workflow_sidekick_discussion_handler")
          )
            return null;
          return { workflowId: actor.workflow?.id ?? null };
        }
        if (!pageInfo.hasPreviousPage) return null;
        if (!pageInfo.startCursor || pageInfo.startCursor === before)
          throw new Error("plain_invalid_cursor");
        before = pageInfo.startCursor;
      } while (before);
      return null;
    },
    async sourceWorkflow(threadId, customerId, noteId) {
      // The signed note ID binds the request to its author. Never take a workflow ID from note text.
      let before: string | null = null;
      do {
        const { thread } = workflowNotePage.parse(
          await query(
            `query($id: ID!, $before: String) {
            thread(threadId: $id) { id customer { id }
              timelineEntries(filters: { entryTypes: [NOTE] }, last: 50, before: $before) {
                edges { node { entry { ... on NoteEntry { noteId isEdited } }
                  actor { ... on SystemActor { workflow { id } } } } }
                pageInfo { hasPreviousPage startCursor }
              }
            }
          }`,
            { id: threadId, before },
          ),
        );
        if (!thread || thread.id !== threadId || thread.customer.id !== customerId) return null;
        const { edges, pageInfo } = thread.timelineEntries;
        const source = edges.find(({ node }) => node.entry.noteId === noteId)?.node;
        if (source) return source.entry.isEdited ? null : (source.actor.workflow?.id ?? null);
        if (!pageInfo.hasPreviousPage) return null;
        if (!pageInfo.startCursor || pageInfo.startCursor === before)
          throw new Error("plain_invalid_cursor");
        before = pageInfo.startCursor;
      } while (before);
      return null;
    },
    async workflowCoversMessage(threadId, workflowId, since) {
      // The manual workflow creates the note that starts Hub. Plain can have accepted it
      // before the signed note webhook reaches us, including after a lost HTTP response.
      let after: string | null = null;
      do {
        const { edges, pageInfo }: z.infer<typeof executionPage>["workflowExecutionsByEntity"] =
          executionPage.parse(
            await query(
              `query($thread: ID!, $workflow: ID!, $after: String) {
            workflowExecutionsByEntity(filters: { entityType: THREAD, entityId: $thread, workflowId: $workflow },
              first: 50, after: $after) {
              edges { node { executionStatus startedAt { iso8601 } } }
              pageInfo { hasNextPage endCursor }
            }
          }`,
              { thread: threadId, workflow: workflowId, after },
            ),
          ).workflowExecutionsByEntity;
        if (
          edges.some(
            ({ node }) =>
              (node.executionStatus === "QUEUED" && !node.startedAt) ||
              (["QUEUED", "RUNNING", "WAITING"].includes(node.executionStatus) &&
                node.startedAt &&
                Date.parse(node.startedAt.iso8601) >= since),
          )
        )
          return true;
        if (!pageInfo.hasNextPage) return false;
        if (!pageInfo.endCursor || pageInfo.endCursor === after)
          throw new Error("plain_invalid_cursor");
        after = pageInfo.endCursor;
      } while (after);
      return false;
    },
    async workflowOpenedDiscussion(threadId, workflowId, discussionId) {
      let after: string | null = null;
      const page = z.object({
        edges: z.array(
          z.object({
            node: z.object({
              stepExecutions: z.array(
                z.object({
                  entities: z.array(z.object({ entityType: z.string(), entityId: id })),
                }),
              ),
            }),
          }),
        ),
        pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: id.nullable() }),
      });
      do {
        const data = await query(
          `query($thread: ID!, $workflow: ID!, $after: String) {
          workflowExecutionsByEntity(filters: {entityType: THREAD, entityId: $thread, workflowId: $workflow}, first: 50, after: $after) {
            edges { node { stepExecutions { entities { entityType entityId } } } }
            pageInfo { hasNextPage endCursor }
          }
        }`,
          { thread: threadId, workflow: workflowId, after },
        );
        const result = z
          .object({ workflowExecutionsByEntity: page })
          .parse(data).workflowExecutionsByEntity;
        if (
          result.edges.some(({ node }) =>
            node.stepExecutions.some((step) =>
              step.entities.some(
                (entity) =>
                  entity.entityType === "SIDEKICK_DISCUSSION" && entity.entityId === discussionId,
              ),
            ),
          )
        )
          return true;
        if (!result.pageInfo.hasNextPage) return false;
        if (!result.pageInfo.endCursor || after === result.pageInfo.endCursor)
          throw new Error("plain_invalid_cursor");
        after = result.pageInfo.endCursor;
      } while (after);
      return false;
    },
    async generatedReplies(threadId) {
      const data = await query(
        `query($id: ID!) { generatedReplies(threadId: $id) {
        timelineEntryId createdBy { ... on MachineUserActor { machineUserId } }
      } }`,
        { id: threadId },
      );
      const { generatedReplies } = z
        .object({ generatedReplies: z.array(generatedReplySchema).nullable() })
        .parse(data);
      if (generatedReplies === null) throw new Error("plain_generated_replies_unavailable");
      return generatedReplies;
    },
    async hasInvestigationNote(threadId, customerId, agentId, since, digest) {
      let after: string | null = null;
      const page = z.object({
        edges: z.array(
          z.object({
            node: z.object({
              timestamp: z.object({ iso8601: z.iso.datetime({ offset: true }) }),
              actor: z.object({ machineUserId: id.optional() }),
              entry: z.object({ text: z.string() }),
            }),
          }),
        ),
        pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: id.nullable() }),
      });
      do {
        const data = await query(
          `query($id: ID!, $after: String) {
          thread(threadId: $id) { id customer {id} timelineEntries(filters: {entryTypes: [NOTE]},
            sortBy: {field: TIMESTAMP, direction: DESC}, first: 20, after: $after) {
            edges { node { timestamp {iso8601} actor {... on MachineUserActor {machineUserId}}
              entry {... on NoteEntry {text}} } } pageInfo {hasNextPage endCursor}
          } }
        }`,
          { id: threadId, after },
        );
        const { thread } = z
          .object({
            thread: z.object({ id, customer: z.object({ id }), timelineEntries: page }).nullable(),
          })
          .parse(data);
        if (!thread || thread.id !== threadId || thread.customer.id !== customerId)
          throw new Error("plain_thread_customer_mismatch");
        for (const { node } of thread.timelineEntries.edges) {
          if (Date.parse(node.timestamp.iso8601) < Date.parse(since)) return false;
          if (node.actor.machineUserId === agentId && noteDigest(node.entry.text) === digest)
            return true;
        }
        const { pageInfo } = thread.timelineEntries;
        if (!pageInfo.hasNextPage) return false;
        if (!pageInfo.endCursor || after === pageInfo.endCursor)
          throw new Error("plain_invalid_cursor");
        after = pageInfo.endCursor;
      } while (after);
      return false;
    },
    async triggerWorkflow(threadId, workflowId, agentId, beforeSubmit) {
      // The workflow is editable in Plain. Verify the published revision, including when
      // an unpublished edit differs from it, before letting it act on the customer thread.
      const { workflow } = publishedWorkflow.parse(
        await query(
          `query($id: ID!) { workflow(workflowId: $id) { publishedAt { iso8601 } publishedRevision { id } ${workflowFields} } }`,
          { id: workflowId },
        ),
      );
      if (!workflow?.publishedAt) throw new Error("plain_draft_workflow_unpublished");
      const definition = workflow.publishedRevision
        ? z
            .object({
              workflowRevision: z.object({ definition: workflowDefinition.nullable() }).nullable(),
            })
            .parse(
              await query(
                `query($id: ID!, $revision: ID!) { workflowRevision(workflowId: $id, revisionId: $revision) { definition { ${workflowFields} } } }`,
                { id: workflowId, revision: workflow.publishedRevision.id },
              ),
            ).workflowRevision?.definition
        : workflow;
      const steps = definition?.steps.filter((step) => step.type !== "NOTE");
      const step = steps?.[0];
      if (
        !definition ||
        !steps ||
        steps.length !== 1 ||
        !step ||
        step.type !== "ACTION" ||
        step.id !== definition.startStepId ||
        step.transitions.some((next) => next !== null) ||
        !z.object({ type: z.literal("manual") }).safeParse(JSON.parse(definition.trigger))
          .success ||
        !z
          .union([
            z.object({ type: z.literal("add_note") }),
            z.object({
              type: z.literal("start_sidekick_discussion"),
              agentMachineUserId: z.literal(agentId),
              markdownContent: z
                .string()
                .refine((value) =>
                  normalizeDraftMarker(value).trimStart().startsWith("[suggest-reply]"),
                ),
            }),
          ])
          .safeParse(JSON.parse(step.payload)).success
      )
        throw new Error("plain_draft_workflow_not_internal_draft");
      await beforeSubmit?.();
      await mutate("triggerWorkflow", "TriggerWorkflowInput", { threadId, workflowId });
    },
    async draftState(threadId) {
      return draftStateSchema.parse(
        await query(
          `query($id: ID!) {
          thread(threadId: $id) { id status customer { id }
            timelineEntries(first: 1, sortBy: {field: TIMESTAMP, direction: DESC}, filters: { isMessage: true }) {
              edges { node { id timestamp { iso8601 } actor { __typename } } }
            }
          }
        }`,
          { id: threadId },
        ),
      );
    },
    addGeneratedReply: (threadId, timelineEntryId, markdown) =>
      mutate("addGeneratedReply", "AddGeneratedReplyInput", {
        threadId,
        timelineEntryId,
        markdown,
      }),
    async identity() {
      const data = identitySchema.parse(
        await query("query { myMachineUser { id } myWorkspace { id } }"),
      );
      if (data.myMachineUser === null || data.myWorkspace === null)
        throw new Error("plain_machine_user_required");
      return { workspaceId: data.myWorkspace.id, agentId: data.myMachineUser.id };
    },
    async discussion(discussionId) {
      const data = await query(
        `query($id: ID!) { discussion(discussionId: $id) { id threadId type status agent { id }
        messages(last: 50) { edges { node { id text type createdAt { iso8601 } } } pageInfo { hasPreviousPage } } } }`,
        { id: discussionId },
      );
      return z.object({ discussion: discussionSchema }).parse(data).discussion;
    },
    async thread(threadId) {
      const data = await query(
        `query($id: ID!) { thread(threadId: $id) { id title account { ${accountSelection} } customer { id fullName company { id name } }
        timelineEntries(sortBy: {field: TIMESTAMP, direction: ASC}, last: 50) { edges { node { id actor { __typename } entry { __typename } llmText timestamp { iso8601 } } } pageInfo { hasPreviousPage } } } }`,
        { id: threadId },
      );
      return z.object({ thread: threadSchema }).parse(data).thread;
    },
    async customerMembership(customerId) {
      const data = await query(
        `query($id: ID!) { customer(customerId: $id) { id accountMemberships(first: 2) {
          edges { node { account { ${accountSelection} } } } pageInfo { hasNextPage }
        } } }`,
        { id: customerId },
      );
      const { customer } = membershipCustomerSchema.parse(data);
      if (customer?.id !== customerId) return { status: "unavailable" };
      const { edges, pageInfo: pagination } = customer.accountMemberships;
      if (pagination.hasNextPage || edges.length > 1) return { status: "multiple" };
      const first = edges[0];
      return first ? { status: "sole", account: first.node.account } : { status: "none" };
    },
    sendDiscussionMessage: (discussionId, markdownContent) =>
      mutate("sendDiscussionMessage", "SendDiscussionMessageInput", {
        discussionId,
        markdownContent,
      }),
    createNote: (threadId, customerId, content, plainText) =>
      mutate("createNote", "CreateNoteInput", {
        threadId,
        customerId,
        text: plainText ?? content,
        markdown: content,
      }),
    setStatus: (discussionId, agentStatus) =>
      mutate("updateDiscussionAgentStatus", "UpdateDiscussionAgentStatusInput", {
        discussionId,
        agentStatus,
      }),
    async messageFiles({ discussionId, threadId }) {
      const messages: PlainFileMessage[] = [];
      let complete = true;
      if (discussionId !== null) {
        const data = await query(
          `query($id: ID!) { discussion(discussionId: $id) { messages(last: 50) {
          edges { node { id createdAt { iso8601 } attachments { ${fileFields} } workspaceFiles { ${fileFields} } } }
          pageInfo { hasPreviousPage } } } }`,
          { id: discussionId },
        );
        const page = z
          .object({ discussion: z.object({ messages: fileMessagesSchema }).nullable() })
          .parse(data).discussion?.messages;
        if (page === undefined) throw new Error("plain_discussion_unavailable");
        complete &&= !page.pageInfo.hasPreviousPage;
        for (const { node } of page.edges)
          messages.push({
            id: node.id,
            noteId: null,
            at: node.createdAt.iso8601,
            files: [
              ...plainFiles("attachment", node.attachments),
              ...plainFiles("workspaceFile", node.workspaceFiles),
            ],
          });
      }
      if (threadId !== null) {
        const fragments = timelineFileEntries
          .map(
            (type) =>
              `... on ${type} { ${type === "NoteEntry" ? "noteId " : ""}attachments { ${fileFields} }${
                type === "EmailEntry" ? ` inlineAttachments { ${fileFields} }` : ""
              } }`,
          )
          .join(" ");
        const data = await query(
          `query($id: ID!) { thread(threadId: $id) { timelineEntries(sortBy: {field: TIMESTAMP, direction: ASC}, last: 50) {
          edges { node { id timestamp { iso8601 } entry { ${fragments} } } }
          pageInfo { hasPreviousPage } } } }`,
          { id: threadId },
        );
        const page = z
          .object({ thread: z.object({ timelineEntries: fileTimelineSchema }).nullable() })
          .parse(data).thread?.timelineEntries;
        if (page === undefined) throw new Error("plain_thread_unavailable");
        complete &&= !page.pageInfo.hasPreviousPage;
        for (const { node } of page.edges)
          messages.push({
            id: node.id,
            noteId: node.entry?.noteId ?? null,
            at: node.timestamp.iso8601,
            files: plainFiles("attachment", [
              ...(node.entry?.attachments ?? []),
              ...(node.entry?.inlineAttachments ?? []).filter(
                (inline) => !node.entry?.attachments?.some((file) => file.id === inline.id),
              ),
            ]),
          });
      }
      return { messages, complete };
    },
    async fileDownloadUrl(kind, fileId, signal) {
      const mutation =
        kind === "attachment"
          ? `mutation($input: CreateAttachmentDownloadUrlInput!) { createAttachmentDownloadUrl(input: $input) {
          attachmentDownloadUrl { downloadUrl } attachmentVirusScanResult error { code } } }`
          : `mutation($input: CreateWorkspaceFileDownloadUrlInput!) { createWorkspaceFileDownloadUrl(input: $input) {
          workspaceFileDownloadUrl { downloadUrl } error { code } } }`;
      let data: unknown;
      try {
        data = await query(
          mutation,
          kind === "attachment"
            ? { input: { attachmentId: fileId } }
            : { input: { workspaceFileId: fileId } },
          signal,
        );
      } catch {
        // A key without attachment:download gets a GraphQL error; it must not end the run.
        return { status: "refused" };
      }
      const output =
        kind === "attachment"
          ? attachmentDownloadSchema
              .transform(({ createAttachmentDownloadUrl: value }) => ({
                url: value.attachmentDownloadUrl?.downloadUrl,
                scan: value.attachmentVirusScanResult ?? null,
                error: value.error ?? null,
              }))
              .parse(data)
          : workspaceFileDownloadSchema
              .transform(({ createWorkspaceFileDownloadUrl: value }) => ({
                url: value.workspaceFileDownloadUrl?.downloadUrl,
                scan: null,
                error: value.error ?? null,
              }))
              .parse(data);
      if (output.error !== null) return { status: "refused" };
      // Null means the workspace has no virus scanning. Only a clean result is downloaded.
      if (output.scan !== null && output.scan !== "CLEAN")
        return { status: "virus_scan", result: output.scan };
      const url = output.url;
      return url === undefined ? { status: "refused" } : { status: "available", url };
    },
  };
}

function plainFiles(kind: PlainFileKind, files: z.infer<typeof filesSchema>): PlainFile[] {
  return (files ?? []).map((file) => ({
    kind,
    id: file.id,
    fileName: file.fileName,
    mimeType: file.fileMimeType,
    bytes: file.fileSize.bytes,
  }));
}

function accountProject(fields: z.infer<typeof accountFieldSchema>[]): AccountProject {
  const matches = fields.filter((field) => field.externalFieldId === "gcp_project_id");
  const [field] = matches;
  if (field === undefined) return { status: "missing" };
  if (matches.length !== 1) return { status: "ambiguous" };
  const value = field.value;
  const projectId = value.stringValue?.trim();
  if (
    value.__typename !== "AccountFieldStringValue" ||
    projectId === undefined ||
    !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/u.test(projectId)
  )
    return { status: "invalid" };
  return { status: "valid", projectId };
}
