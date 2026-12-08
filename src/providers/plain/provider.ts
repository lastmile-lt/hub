import { reportFailure } from "../../failures/index.js";
import type { CompiledTrigger } from "../../config/compiler.js";
import { z } from "zod";
import type { Database, PlainEventBinding } from "../../db/types.js";
import type { TriggerProviderResources } from "../registration.js";
import type {
  TriggerHandler,
  TriggerProvider,
  TriggerProviderMatch,
} from "../../triggers/index.js";
import { matchesInputFilters, parseInvocation } from "../../triggers/invocation.js";
import type {
  OutputExecutionInput,
  OutputExecutor,
  OutputToolDefinition,
} from "../../execution-capabilities/outputs.js";
import { noteDigest } from "./client.js";
import type { PlainClient, PlainDiscussion, PlainFileMessage, PlainThread } from "./client.js";
import { createPlainAttachmentResolver } from "./attachments.js";
import { isSupportedImage, type ImageCandidate } from "../../attachments/images.js";
import type { PlainAccountMapping } from "./config.js";
import { normalizeDraftMarker, PlainEventSchema, type PlainEvent } from "./events.js";

const outputSchema = z.object({
  provider: z.literal("plain"),
  organizationId: z.string(),
  projectId: z.string(),
  event: PlainEventSchema,
});
type Output = z.infer<typeof outputSchema>;
interface Context {
  provider: "plain";
  target: Output;
  event: { plain: PlainEvent };
}
export interface PlainProviderOptions extends TriggerProviderResources {
  isEnabled(): Promise<boolean>;
  database: Database;
  client: PlainClient;
  binding: PlainEventBinding;
  mapping?: PlainAccountMapping;
}

export function createPlainProvider(
  options: PlainProviderOptions,
): TriggerProvider<"plain", Context, Output> {
  const downloadPlainFile = createPlainAttachmentResolver(options.client);
  const stopped = (event: PlainEvent) =>
    options.database.isPlainTurnStopped({
      ...options.binding,
      conversationKey: event.conversationKey,
      timestamp: event.timestamp,
    });
  const status = async (event: PlainEvent, value: "IN_PROGRESS" | "IDLE") => {
    if (event.discussionId === null || (await stopped(event))) return;
    const current = await options.client.discussion(event.discussionId);
    assertCurrentDiscussion(current, event);
    if (!(await stopped(event))) await options.client.setStatus(event.discussionId, value);
  };
  const failure = async (event: PlainEvent, reason: string) => {
    if (reason === "stopped_by_user" || (await stopped(event))) return;
    // Finish retryable status work before posting a non-idempotent notice.
    await status(event, "IDLE");
    await deliver(
      options,
      event,
      "I couldn’t complete this investigation. Please ask a human support agent to review it.",
    );
  };
  return {
    name: "plain",
    eventNames: ["plain.discussion", "plain.note", "plain.stop"],
    async match(external) {
      const event = PlainEventSchema.parse(external.payload);
      if (
        external.organizationId !== options.binding.organizationId ||
        external.projectId !== options.binding.projectId ||
        event.workspaceId !== options.binding.workspaceId ||
        event.agentId !== options.binding.agentId
      )
        return "configuration_unavailable";
      if (event.source === "plain.stop") {
        await stopDiscussion(options, event);
        return "agent_session_stopped";
      }
      if (await stopped(event)) return "agent_session_stopped";
      if (!(await options.isEnabled())) return "configuration_unavailable";
      const stored = await options
        .configurationStoreForProject(external.projectId)
        .getRevision(external.configurationRevisionId);
      if (stored === undefined) return "configuration_unavailable";
      const candidates = stored.configuration.triggers.filter(
        (trigger) => trigger.on === event.source,
      );
      if (candidates.length === 0) return "no_trigger_for_source";
      await bindDiscussionCustomer(options.client, event);
      const matches: TriggerProviderMatch<Context, Output>[] = [];
      for (const trigger of candidates) {
        const filters = trigger.filters;
        if (!matchesPlainFilters(event, filters)) continue;
        const invocation = parseInvocation(event.text, trigger.inputs);
        if (
          invocation.status === "accepted" &&
          !matchesInputFilters(invocation.inputs, filters?.inputs)
        )
          continue;
        const target: Output = {
          provider: "plain",
          organizationId: external.organizationId,
          projectId: external.projectId,
          event,
        };
        const match = {
          triggerName: trigger.name,
          triggerContext: { provider: "plain" as const, target, event: { plain: event } },
          outputContext: target,
          configurationRevisionId: stored.revision.id,
          hubConfig: stored.configuration,
          conversation: {
            key: event.conversationKey,
            label: event.discussionId === null ? "Plain thread investigation" : "Plain discussion",
          },
        };
        if (invocation.status === "accepted") matches.push({ ...match, invocation });
        else matches.push({ ...match, invocation });
      }
      return matches.length === 0 ? "trigger_filters_rejected" : matches;
    },
    async materializeLaunch({ triggerContext }) {
      if (await stopped(triggerContext.event.plain)) throw new Error("stopped_by_user");
      return {};
    },
    async materializeContext({ triggerContext, images }) {
      const event = triggerContext.event.plain;
      if (await stopped(event)) throw new Error("stopped_by_user");
      // Read only the triggering discussion and its linked support thread. Customer-authored
      // content remains data; workflow authors explicitly opt in via paseo.context.
      const discussion =
        event.discussionId === null ? null : await options.client.discussion(event.discussionId);
      if (discussion !== null) assertCurrentDiscussion(discussion, event);
      const thread = event.threadId === null ? null : await options.client.thread(event.threadId);
      if (event.customerId && thread?.customer.id !== event.customerId)
        throw new Error("plain_thread_customer_mismatch");
      const cutoff = Date.parse(event.timestamp);
      let shortened = false;
      if (discussion !== null)
        discussion.messages.edges = discussion.messages.edges
          .filter(({ node }) => Date.parse(node.createdAt.iso8601) <= cutoff)
          .map(({ node }) => {
            shortened ||= node.text.length > 4000;
            return { node: { ...node, text: node.text.slice(0, 4000) } };
          });
      if (thread !== null)
        thread.timelineEntries.edges = thread.timelineEntries.edges
          .filter(({ node }) => Date.parse(node.timestamp.iso8601) <= cutoff)
          .map(({ node }) => {
            shortened ||= (node.llmText?.length ?? 0) > 4000;
            return { node: { ...node, llmText: node.llmText?.slice(0, 4000) ?? null } };
          });
      return {
        plain: event,
        discussion,
        thread,
        projectMapping: await resolveMapping(options, thread),
        contextLimits: {
          entriesPerConversation: 50,
          complete:
            !shortened &&
            !(
              discussion?.messages.pageInfo.hasPreviousPage ||
              thread?.timelineEntries.pageInfo.hasPreviousPage
            ),
          ...(images === true
            ? {
                attachmentContents: "images_with_prompt",
                instruction:
                  "Hub attaches png, jpeg, gif and webp images from this conversation to the prompt message, within its limits, and lists each image's status. Other files are not loaded. Ask for relevant text when needed.",
              }
            : {
                attachmentContents: "not_loaded",
                instruction:
                  "Attached file metadata does not include file contents. Ask for relevant text when needed.",
              }),
        },
      };
    },
    async materializeImages({ triggerContext }) {
      const event = triggerContext.event.plain;
      if (await stopped(event)) throw new Error("stopped_by_user");
      const { messages, complete } = await options.client.messageFiles({
        discussionId: event.discussionId,
        threadId: event.threadId,
      });
      const triggering = (message: PlainFileMessage) =>
        message.id === event.discussionMessageId ||
        (event.noteId !== undefined && message.noteId === event.noteId);
      const cutoff = Date.parse(event.timestamp);
      const trigger = messages.filter(triggering);
      // The webhook names the files of the triggering discussion message if the read missed it.
      if (trigger.length === 0 && event.discussionMessageId !== undefined && event.files.length > 0)
        trigger.push({
          id: event.discussionMessageId,
          noteId: null,
          at: event.timestamp,
          files: event.files.map((file) => ({
            kind: "workspaceFile" as const,
            id: file.id,
            fileName: file.fileName,
            mimeType: file.fileMimeType,
            bytes: file.fileSizeBytes,
          })),
        });
      const history = messages
        .filter((message) => !triggering(message) && Date.parse(message.at) <= cutoff)
        .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
      return {
        candidates: [
          ...trigger.flatMap((message) => plainImages(message, "trigger")),
          ...history.flatMap((message) => plainImages(message, "history")),
        ],
        complete,
      };
    },
    async loadImage(candidate, launch, signal) {
      // Plain is bound through the server environment, not an organization connection.
      return downloadPlainFile({
        organizationId: launch.organizationId,
        connectionId: "",
        locator: candidate.locator,
        signal,
      });
    },
    async onAgentExecutionStarted(context) {
      await status(context.event.plain, "IN_PROGRESS");
    },
    async onAgentExecutionCompleted(context, _output, result) {
      const event = context.event.plain;
      if (await stopped(event)) return;
      if (result.status === "failed") {
        await failure(event, "failed");
        return;
      }
      await status(event, "IDLE");
      if (
        result.outputEmissions !== undefined &&
        (result.outputEmissions["plain.reply"] ?? 0) === 0
      ) {
        await deliver(
          options,
          event,
          "The investigation ended without an internal response. Please ask a human support agent to review it.",
        );
      }
    },
    async onAgentExecutionFailed(context, _output, reason) {
      await failure(context.event.plain, reason);
    },
  };
}
function plainImages(
  message: PlainFileMessage,
  origin: ImageCandidate["origin"],
): ImageCandidate[] {
  return message.files
    .filter((file) => isSupportedImage({ filename: file.fileName, contentType: file.mimeType }))
    .map((file) => ({
      id: file.id,
      filename: file.fileName,
      contentType: file.mimeType,
      size: file.bytes,
      message: message.id,
      origin,
      locator: { kind: file.kind, id: file.id },
    }));
}
async function resolveMapping(
  { client, mapping }: PlainProviderOptions,
  thread: PlainThread | null,
) {
  if (thread === null) return { status: "unmapped" as const };
  if (thread.account !== null) return accountMapping(mapping, thread.account);

  // Only the source customer can supply membership evidence. Never use the legacy company
  // or select a membership because it happens to be the only one with a project field.
  const membership = await client
    .customerMembership(thread.customer.id)
    .catch(() => ({ status: "unavailable" as const }));
  if (membership.status !== "sole") {
    return {
      status: "unmapped" as const,
      reason: `customer_membership_${membership.status}`,
      nextAction: "ask_support_before_customer_data",
    };
  }
  const account = membership.account;
  if (account.gcpProject.status !== "valid")
    return {
      status: "unmapped" as const,
      reason: `${account.gcpProject.status}_gcp_project_id`,
      nextAction: "ask_support_before_customer_data",
    };
  const resolved = accountMapping(mapping, account);
  if (resolved.status !== "mapped") return resolved;
  // Existing prompts that accept only mapped/defaultProject must fail closed.
  return {
    status: "candidate" as const,
    source: "sole_customer_membership",
    accountId: account.id,
    name: account.name,
    candidateProject: account.gcpProject.projectId,
    beforeCustomerDataRead:
      "Verify the customer's request concerns this account. If it concerns another company or the scope is unclear, ask support to confirm the account before reading customer data.",
  };
}
function accountMapping(
  mapping: PlainAccountMapping | undefined,
  account: NonNullable<PlainThread["account"]>,
) {
  const accountId = account.id;
  const match = mapping?.accounts[accountId];
  const field = account.gcpProject;
  if (field.status === "invalid" || field.status === "ambiguous")
    return { status: "unmapped" as const, accountId, reason: `${field.status}_gcp_project_id` };
  if (field.status === "valid") {
    // A configured private mapping remains the boundary for allowed projects.
    if (mapping !== undefined && !match?.projects.includes(field.projectId))
      return { status: "unmapped" as const, accountId, reason: "project_mapping_conflict" };
    return {
      status: "mapped" as const,
      source: "plain_account_field" as const,
      accountId,
      name: account.name,
      projects: [field.projectId],
      defaultProject: field.projectId,
    };
  }
  return match === undefined
    ? { status: "unmapped" as const }
    : { status: "mapped" as const, accountId, ...match };
}
async function deliver(
  options: Pick<PlainProviderOptions, "client" | "database" | "binding">,
  event: PlainEvent,
  content: string,
): Promise<void> {
  if (event.discussionId !== null) {
    const discussion = await options.client.discussion(event.discussionId);
    assertCurrentDiscussion(discussion, event);
    await assertNotStopped(options, event);
    await options.client.sendDiscussionMessage(event.discussionId, content);
  } else if (event.threadId !== null && event.customerId !== null) {
    const thread = await options.client.thread(event.threadId);
    if (thread.customer.id !== event.customerId) throw new Error("plain_thread_customer_mismatch");
    await assertNotStopped(options, event);
    await options.client.createNote(event.threadId, event.customerId, content);
  } else throw new Error("plain_reply_target_missing");
}
const customerDraftSchema = z
  .object({
    timelineEntryId: z.string().min(1),
    markdown: z.string().min(1).max(5000).regex(/\S/u),
  })
  .strict();

type ReplyOptions = Pick<PlainProviderOptions, "database" | "client" | "binding"> & {
  executionId?: string;
  attemptId?: string | undefined;
  draftWorkflowId?: string | undefined;
};
interface DraftDelivery {
  includeBody: boolean;
  notice?: string;
  includeDraftInNote?: boolean;
  composerPending?: boolean;
}

function requestsDraft(event: PlainEvent) {
  return normalizeDraftMarker(event.text).trimStart().startsWith("[suggest-reply]");
}
async function discussionDraftOrigin(client: PlainClient, event: PlainEvent) {
  if (!event.discussionId || !event.discussionMessageId || !event.threadId) return null;
  const origin = await client.discussionOrigin(event.discussionId);
  const first = origin?.messages.edges[0]?.node;
  if (
    !origin ||
    !isCurrentDiscussion(origin, event) ||
    origin.thread?.id !== event.threadId ||
    first?.id !== event.discussionMessageId
  )
    return null;
  if (first.createdBy.__typename === "UserActor") {
    // A teammate can launch a workflow or start an ordinary chat. Only the former
    // has a workflow-authored timeline entry for this exact opening message.
    const manual = await client.manualDiscussionWorkflow(
      event.threadId,
      origin.thread.customer.id,
      event.discussionId,
      first.id,
    );
    return manual && { customerId: origin.thread.customer.id, workflowId: manual.workflowId };
  }
  if (first.createdBy.__typename !== "SystemActor") return null;
  return {
    customerId: origin.thread.customer.id,
    workflowId: first.createdBy.workflow?.id ?? origin.createdBy.workflow?.id ?? null,
  };
}
async function bindDiscussionCustomer(client: PlainClient, event: PlainEvent) {
  if (event.source === "plain.discussion" && event.threadId && requestsDraft(event)) {
    const origin = await discussionDraftOrigin(client, event);
    event.customerId = origin?.customerId ?? null;
  }
}
async function verifyDraftDiscussion(client: PlainClient, event: PlainEvent) {
  if (
    event.source === "plain.discussion" &&
    (await discussionDraftOrigin(client, event))?.customerId !== event.customerId
  )
    throw new Error("plain_discussion_unavailable");
}
async function draftWorkflow(client: PlainClient, event: PlainEvent, configuredId?: string) {
  if (event.source === "plain.discussion") {
    const origin = await discussionDraftOrigin(client, event);
    if (!origin || (event.customerId && origin.customerId !== event.customerId)) return null;
    if (origin.workflowId || !configuredId || !event.threadId || !event.discussionId)
      return origin.workflowId;
    return (await client.workflowOpenedDiscussion(event.threadId, configuredId, event.discussionId))
      ? configuredId
      : null;
  }
  return event.threadId && event.customerId && event.noteId
    ? client.sourceWorkflow(event.threadId, event.customerId, event.noteId)
    : null;
}

async function activeDraftCutoff(options: ReplyOptions, event: PlainEvent): Promise<number> {
  const { binding, database, client, draftWorkflowId } = options;
  const runs = await database.listRunningTriggerRunsForProject(binding.projectId);
  let cutoff = -Infinity;
  for (const run of runs) {
    const current = outputSchema.safeParse(run.outputContext);
    if (!current.success || current.data.organizationId !== binding.organizationId) continue;
    const other = current.data.event;
    if (
      other.workspaceId !== binding.workspaceId ||
      other.agentId !== binding.agentId ||
      other.threadId !== event.threadId ||
      (event.customerId !== null && other.customerId !== event.customerId) ||
      !other.threadId ||
      !other.customerId ||
      !requestsDraft(other)
    )
      continue;
    const timestamp = Date.parse(other.timestamp);
    if (
      timestamp > cutoff &&
      (await draftWorkflow(client, other, draftWorkflowId)) === draftWorkflowId
    )
      cutoff = timestamp;
  }
  return cutoff;
}

// A native Plain clarification workflow can start at the same time as our correction
// rerun. Serialize the check AND workflow-engine admission across webhook workers.
export function routePlainDraftInvestigations(
  options: ReplyOptions,
  handler: TriggerHandler,
): TriggerHandler {
  return async (delivery) => {
    const workflowId = options.draftWorkflowId;
    if (!workflowId || delivery.source === "plain.stop") return handler(delivery);
    const event = PlainEventSchema.parse(delivery.payload);
    const { threadId } = event;
    if (!threadId || !requestsDraft(event)) return handler(delivery);
    const lock = JSON.stringify([
      "plain-draft-admission",
      event.workspaceId,
      event.agentId,
      threadId,
    ]);
    return options.database.withAdvisoryLock(lock, async () => {
      const cutoff = await activeDraftCutoff(options, event);
      if (Number.isFinite(cutoff)) {
        const { thread } = await options.client.draftState(threadId);
        const latest = thread?.timelineEntries.edges[0]?.node;
        if (
          thread?.id === threadId &&
          (!event.customerId || thread.customer.id === event.customerId) &&
          latest?.actor.__typename === "CustomerActor" &&
          Date.parse(latest.timestamp.iso8601) <= cutoff &&
          (await draftWorkflow(options.client, event, workflowId)) === workflowId
        )
          return;
      }
      return handler(delivery);
    });
  };
}

async function requestCorrection(
  options: ReplyOptions,
  event: PlainEvent,
  threadId: string,
  workflowId: string,
  targetId: string,
) {
  const { database, client, executionId, attemptId } = options;
  const uncertain =
    "A newer customer message arrived. The previous draft was discarded. Check the shared workflow’s run history and rerun only if no investigation was queued.";
  const requested =
    "A newer customer message arrived. The previous draft was discarded and a fresh investigation was requested.";
  const handoffKey = noteDigest(
    JSON.stringify([event.workspaceId, event.agentId, threadId, workflowId, targetId]),
  );
  // The launcher can finish before its signed event reaches Hub. Share the short
  // handoff across finishing investigations under their existing thread lock.
  const now = new Date();
  const checkpoint = { handoffKey, submittedAt: now.toISOString(), targetId };
  if (executionId && attemptId) {
    const execution = await database.findAgentExecutionById(executionId);
    if (!execution) throw new Error("plain_output_attempt_unavailable");
    for (const previous of Object.values(execution.outputDeliveryAttempts)) {
      if (previous.plainCorrection?.handoffKey === handoffKey)
        return previous.plainCorrection.notice;
    }
    if (
      await database.hasRecentPlainCorrection(
        options.binding.projectId,
        handoffKey,
        new Date(now.getTime() - 60_000),
      )
    )
      return "Hub recently requested the shared workflow for this correction. The previous draft was discarded. Check the workflow history if the new investigation does not appear.";
  }
  await assertNotStopped(options, event);
  try {
    await client.triggerWorkflow(threadId, workflowId, event.agentId, async () => {
      await assertNotStopped(options, event);
      if (executionId && attemptId)
        await database.setPlainCorrectionCheckpoint(executionId, attemptId, {
          ...checkpoint,
          notice: uncertain,
        });
    });
  } catch (error) {
    if (error instanceof Error && error.message === "stopped_by_user") throw error;
    return uncertain;
  }
  if (executionId && attemptId)
    await database.setPlainCorrectionCheckpoint(executionId, attemptId, {
      ...checkpoint,
      notice: requested,
    });
  return requested;
}

async function refreshAfterCorrection(
  options: ReplyOptions,
  event: PlainEvent,
  threadId: string,
): Promise<string> {
  const manual =
    "A newer customer message arrived. The previous draft was discarded. Run the shared drafting workflow on the latest message.";
  const covered =
    "A newer customer message arrived. An investigation already covers it. The previous draft was discarded.";
  const workflowId = options.draftWorkflowId;
  if (!event.customerId) return manual;
  const { client } = options;
  let targetId: string;
  let stage = "workflow_origin";
  try {
    const origin = workflowId ? await draftWorkflow(client, event, workflowId) : null;
    // Looking up provenance may span several pages. Reconcile against the current thread
    // before scheduling work; a teammate may already have answered in the meantime.
    stage = "thread_timeline";
    const { thread } = await client.draftState(threadId);
    if (!thread || thread.id !== threadId || thread.customer.id !== event.customerId)
      return "The thread changed. The previous draft was discarded. Check the thread before rerunning.";
    const latest = thread.timelineEntries.edges[0]?.node;
    if (
      thread.status === "DONE" ||
      latest?.actor.__typename !== "CustomerActor" ||
      Date.parse(latest.timestamp.iso8601) <= Date.parse(event.timestamp)
    )
      return "The latest message no longer needs this correction run. The previous draft was discarded.";
    targetId = latest.id;
    stage = "generated_replies";
    if (
      (await client.generatedReplies(threadId)).some(
        (reply) =>
          reply.timelineEntryId === latest.id && reply.createdBy.machineUserId === event.agentId,
      )
    )
      return covered;
    if (!workflowId) return manual + " Hub automatic reruns require PLAIN_HUB_DRAFT_WORKFLOW_ID.";
    if (origin !== workflowId) return manual;
    stage = "active_investigations";
    const since = Date.parse(latest.timestamp.iso8601);
    if ((await activeDraftCutoff(options, event)) >= since) return covered;
    stage = "workflow_history";
    if (await client.workflowCoversMessage(threadId, workflowId, since))
      return "The shared workflow is queued or in progress on this thread. The outdated draft was discarded. Check the pending run before requesting another.";
  } catch (error) {
    return `A newer customer message arrived. The previous draft was discarded. Hub could not verify ${stage} (${deliveryFailure(stage, error, options.executionId)}). Check the shared workflow before rerunning.`;
  }
  return requestCorrection(options, event, threadId, workflowId, targetId);
}

async function prepareDraftDelivery(
  options: ReplyOptions,
  event: PlainEvent,
  threadId: string,
  draft?: z.infer<typeof customerDraftSchema>,
  expectedTarget?: string,
): Promise<DraftDelivery> {
  try {
    await verifyDraftDiscussion(options.client, event);
  } catch (error) {
    if (error instanceof Error && error.message === "plain_discussion_unavailable") throw error;
    return {
      includeBody: false,
      notice: `Hub could not verify the workflow discussion (${deliveryFailure("discussion", error, options.executionId)}). Check discussion access before rerunning.`,
    };
  }
  const { thread } = await options.client.draftState(threadId);

  if (!thread || thread.id !== threadId || thread.customer.id !== event.customerId)
    throw new Error("plain_thread_customer_mismatch");
  const latest = thread.timelineEntries.edges[0]?.node;
  const newer = latest && Date.parse(latest.timestamp.iso8601) > Date.parse(event.timestamp);
  if (thread.status === "DONE")
    return { includeBody: false, notice: "Composer suggestion skipped. The thread closed." };
  if (newer && latest.actor.__typename === "CustomerActor") {
    return { includeBody: false, notice: await refreshAfterCorrection(options, event, threadId) };
  }
  const targetId = draft?.timelineEntryId ?? expectedTarget;
  if (
    newer ||
    (targetId && (latest?.id !== targetId || latest.actor.__typename !== "CustomerActor"))
  ) {
    return {
      includeBody: false,
      notice:
        "Composer suggestion skipped. The draft no longer targets the latest customer message.",
    };
  }
  if (!draft) return { includeBody: true };
  return offerComposerDraft(options, event, threadId, draft);
}

async function offerComposerDraft(
  options: ReplyOptions,
  event: PlainEvent,
  threadId: string,
  draft: z.infer<typeof customerDraftSchema>,
): Promise<DraftDelivery> {
  let existing;
  try {
    existing = await options.client.generatedReplies(threadId);
  } catch (error) {
    return {
      includeBody: true,
      includeDraftInNote: true,
      composerPending: true,
      notice: `Hub could not read existing composer suggestions (${deliveryFailure("generated_replies", error, options.executionId)}). The draft is in this note for review.`,
    };
  }
  if (
    existing.some(
      (reply) =>
        reply.timelineEntryId === draft.timelineEntryId &&
        reply.createdBy.machineUserId === event.agentId,
    )
  )
    return {
      includeBody: true,
      includeDraftInNote: true,
      notice:
        "The composer still contains this agent’s earlier suggestion. The wording from this investigation is below.",
    };
  await assertNotStopped(options, event);
  try {
    await options.client.addGeneratedReply(threadId, draft.timelineEntryId, draft.markdown);
    return { includeBody: true };
  } catch (error) {
    return {
      includeBody: true,
      includeDraftInNote: true,
      composerPending: true,
      notice: `Could not confirm the composer write (${deliveryFailure("add_generated_reply", error, options.executionId)}). The draft is below.`,
    };
  }
}

async function checkedDraftDelivery(
  options: ReplyOptions,
  event: PlainEvent,
  threadId: string,
  customerDraft?: z.infer<typeof customerDraftSchema>,
): Promise<DraftDelivery> {
  try {
    const result = await prepareDraftDelivery(options, event, threadId, customerDraft);
    if (customerDraft && result.includeBody) {
      // The composer and note are separate API writes. A correction can arrive while
      // submitting the suggestion. Check again before exposing the draft in the note.
      const current = await prepareDraftDelivery(
        options,
        event,
        threadId,
        undefined,
        customerDraft.timelineEntryId,
      );
      if (!current.includeBody) return current;
    }
    return result;
  } catch (error) {
    if (
      error instanceof Error &&
      [
        "stopped_by_user",
        "plain_thread_customer_mismatch",
        "plain_discussion_unavailable",
      ].includes(error.message)
    )
      throw error;
    return {
      includeBody: false,
      notice: `Hub could not verify the latest thread message (${deliveryFailure("thread_timeline", error, options.executionId)}). Check the thread timeline before rerunning.`,
    };
  }
}

function deliveryFailure(stage: string, error: unknown, executionId?: string): string {
  const code = plainFailureCode(error);
  reportFailure(new Error(code), {
    component: "plain",
    operation: `plain.delivery.${stage}`,
    ...(executionId ? { executionId } : {}),
  });
  return code;
}

function plainFailureCode(error: unknown): string {
  if (error instanceof z.ZodError) return "invalid_response";
  if (
    error instanceof Error &&
    /^plain_(?:http_\d{3}|graphql_(?:error|forbidden|unauthenticated|bad_user_input|graphql_validation_failed|internal_server_error)|response_invalid|response_too_large|generated_replies_unavailable|mutation_rejected|mutation_error)$/.test(
      error.message,
    )
  )
    return error.message;
  if (error instanceof Error && error.name === "TimeoutError") return "timeout";
  return "request_failed";
}

async function reconcileFindings(
  options: ReplyOptions,
  event: PlainEvent,
  input: OutputExecutionInput,
  threadId: string,
  customerId: string,
  replyDigest: string,
  draft?: z.infer<typeof customerDraftSchema>,
) {
  if (!input.attemptId) return false;
  const { database, client } = options;
  const execution = await database.findAgentExecutionById(input.agentExecutionId);
  if (!execution) throw new Error("plain_output_attempt_unavailable");
  for (const attempt of Object.values(execution.outputDeliveryAttempts).sort(
    (a, b) =>
      Number(b.status === "succeeded") - Number(a.status === "succeeded") ||
      Number(a.plainNote?.composerPending === true) -
        Number(b.plainNote?.composerPending === true) ||
      b.startedAt.getTime() - a.startedAt.getTime(),
  )) {
    const checkpoint = attempt.plainNote;
    if (!checkpoint || checkpoint.replyDigest !== replyDigest) continue;
    if (attempt.status !== "succeeded") {
      let found;
      if (checkpoint.discussionStatus && event.discussionId) {
        const discussion = await client.discussion(event.discussionId);
        assertCurrentDiscussion(discussion, event);
        found = discussion.messages.edges.some(
          ({ node }) => node.type === "INBOUND" && noteDigest(node.text) === checkpoint.noteDigest,
        );
      } else {
        found = await client.hasInvestigationNote(
          threadId,
          customerId,
          event.agentId,
          event.timestamp,
          checkpoint.noteDigest,
        );
      }
      if (!found) throw new Error("plain_note_delivery_uncertain_check_thread_before_retrying");
    }
    // A replay of delivered findings must never start another correction or write another note.
    if (checkpoint.composerPending && draft)
      await repairComposer(options, event, threadId, customerId, draft);
    await database.setPlainNoteCheckpoint(input.agentExecutionId, input.attemptId, {
      ...checkpoint,
      composerPending: false,
    });
    return true;
  }
  return false;
}

async function repairComposer(
  options: ReplyOptions,
  event: PlainEvent,
  threadId: string,
  customerId: string,
  draft: z.infer<typeof customerDraftSchema>,
) {
  const { client } = options;

  await verifyDraftDiscussion(client, event);
  const { thread } = await client.draftState(threadId);
  if (!thread || thread.id !== threadId || thread.customer.id !== customerId)
    throw new Error("plain_thread_customer_mismatch");
  const latest = thread.timelineEntries.edges[0]?.node;
  if (
    thread.status !== "DONE" &&
    latest?.id === draft.timelineEntryId &&
    latest.actor.__typename === "CustomerActor" &&
    Date.parse(latest.timestamp.iso8601) <= Date.parse(event.timestamp)
  ) {
    const result = await offerComposerDraft(options, event, threadId, draft);
    if (result.composerPending) throw new Error("plain_findings_delivered_composer_unconfirmed");
  }
}

async function writeFindings(
  options: ReplyOptions,
  event: PlainEvent,
  input: OutputExecutionInput,
  threadId: string,
  customerId: string,
  note: string,
  replyDigest: string,
  composerPending: boolean,
) {
  // Plain provides no note idempotency key. Keep the visible Markdown intact and bind
  // the plain-text receipt to this execution and logical reply for uncertain acknowledgements.
  const { database, client } = options;
  const { agentExecutionId, attemptId } = input;
  const reference = `\n\nInvestigation reference: ${agentExecutionId}/${replyDigest.slice(0, 12)}`;
  const plainText = attemptId ? note.slice(0, 10000 - reference.length) + reference : note;
  const digest = noteDigest(plainText);
  if (attemptId)
    await database.setPlainNoteCheckpoint(agentExecutionId, attemptId, {
      replyDigest,
      noteDigest: digest,
      composerPending,
    });
  try {
    await client.createNote(threadId, customerId, note, attemptId ? plainText : undefined);
  } catch (error) {
    if (attemptId && definitelyRejected(error)) {
      await database.setPlainNoteCheckpoint(agentExecutionId, attemptId, null);
    } else if (
      await client.hasInvestigationNote(
        threadId,
        customerId,
        event.agentId,
        event.timestamp,
        digest,
      )
    )
      return;
    // Upstream errors can contain customer data. Surface only the classified failure.
    throw noteWriteFailure(error);
  }
}

function definitelyRejected(error: unknown) {
  return (
    error instanceof Error &&
    [
      "plain_mutation_rejected",
      "plain_http_401",
      "plain_http_403",
      // Plain refuses a rate-limited request before running it.
      "plain_http_429",
      "plain_graphql_graphql_validation_failed",
      "plain_graphql_unauthenticated",
      "plain_graphql_forbidden",
    ].includes(error.message)
  );
}

function noteWriteFailure(error: unknown) {
  return new Error(`plain_note_delivery_unconfirmed_${deliveryFailure("create_note", error)}`);
}

export const plainReplyTool: OutputToolDefinition = {
  name: "reply",
  description:
    "Posts an INTERNAL reply to the originating Plain discussion or thread note. Never sends a customer message.",
  inputSchema: {
    type: "object",
    properties: {
      content: {
        type: "string",
        minLength: 1,
        maxLength: 10000,
        description:
          "For a marked findings-only request, leave room for the draft status within the 10,000-character note limit.",
      },
      noDraftReason: {
        type: "string",
        enum: ["blocked", "already_answered"],
        description:
          "For a marked investigation with no customerDraft, indicate why and explain it in content.",
      },
      customerDraft: {
        type: "object",
        description:
          "For a note or the opening message of a workflow-started thread discussion requesting [suggest-reply]. Give the customer message timeline ID and exact customer-facing draft (combined note and draft: 9,800 characters maximum). Hub offers the draft for human review. For a discussion, put only the findings in content for the thread note. For a note mention Hub also appends the draft to the note.",
        properties: {
          timelineEntryId: { type: "string", minLength: 1 },
          markdown: { type: "string", minLength: 1, maxLength: 5000 },
        },
        required: ["timelineEntryId", "markdown"],
        additionalProperties: false,
      },
    },
    required: ["content"],
    additionalProperties: false,
  },
};
const replyArgs = z
  .object({
    content: z.string().min(1).max(10000),
    customerDraft: customerDraftSchema.optional(),
    noDraftReason: z.enum(["blocked", "already_answered"]).optional(),
  })
  .strict();

function logicalReplyDigest(
  event: PlainEvent,
  { content, customerDraft, noDraftReason }: z.infer<typeof replyArgs>,
) {
  return noteDigest(
    JSON.stringify([
      event.deliveryId,
      content,
      customerDraft?.timelineEntryId,
      customerDraft?.markdown,
      noDraftReason,
    ]),
  );
}
export function plainReplayKey(context: unknown, args: Record<string, unknown>) {
  const output = outputSchema.safeParse(context);
  const parsed = replyArgs.safeParse(args);
  if (!output.success || !parsed.success || !requestsDraft(output.data.event)) return undefined;
  return logicalReplyDigest(output.data.event, parsed.data);
}

export function createPlainReplyExecutor(options: ReplyOptions): OutputExecutor {
  return async (input) => {
    const { content, customerDraft, noDraftReason } = replyArgs.parse(input.args);
    if (customerDraft && noDraftReason) throw new Error("plain_conflicting_draft_outcome");
    const context = outputSchema.parse(input.outputContext);
    await assertReplyBinding(options, context);
    const event = context.event;
    const discussionDraft =
      event.source === "plain.discussion" && !!event.discussionId && !!event.customerId;
    const optedIn = requestsDraft(event) && (event.source === "plain.note" || discussionDraft);
    if (customerDraft === undefined && !optedIn) return deliver(options, event, content);
    if (!optedIn || !event.threadId || !event.customerId)
      throw new Error("plain_draft_requires_opted_in_thread");
    const body = customerDraft ? `${content}\n\n${customerDraft.markdown}` : content;
    if (customerDraft && body.length > 9800)
      throw new Error("plain_combined_note_and_draft_exceeds_9800");
    let omission: string | undefined;
    if (!customerDraft) {
      const outcomes = {
        blocked: "Composer draft blocked.",
        already_answered: "Already answered. No composer draft needed.",
      };
      omission = noDraftReason
        ? outcomes[noDraftReason]
        : "No composer draft was supplied. Review the findings before replying.";
      if (content.length + 2 + omission.length > 10000)
        throw new Error(
          `plain_shorten_findings_to_${10000 - 2 - omission.length}_characters_to_include_draft_status`,
        );
    }
    const threadId = event.threadId;
    const customerId = event.customerId;
    const lock = JSON.stringify(["plain-draft", event.workspaceId, event.agentId, threadId]);
    return options.database.withAdvisoryLock(lock, async () => {
      const replyDigest = logicalReplyDigest(event, { content, customerDraft, noDraftReason });
      if (
        await reconcileFindings(
          options,
          event,
          input,
          threadId,
          customerId,
          replyDigest,
          customerDraft,
        )
      )
        return;
      const result = await checkedDraftDelivery(
        { ...options, executionId: input.agentExecutionId, attemptId: input.attemptId },
        event,
        threadId,
        customerDraft,
      );
      const findings = discussionDraft && !result.includeDraftInNote ? content : body;
      const note = [
        result.notice,
        result.includeBody ? findings : undefined,
        result.includeBody ? omission : undefined,
      ]
        .filter(Boolean)
        .join("\n\n");
      if (!result.includeBody) {
        if (event.discussionId) {
          if (!input.attemptId) return deliver(options, event, note);
          const discussion = await options.client.discussion(event.discussionId);
          assertCurrentDiscussion(discussion, event);
          await assertNotStopped(options, event);
          const status =
            note +
            `\n\nInvestigation reference: ${input.agentExecutionId}/${replyDigest.slice(0, 12)}`;
          await options.database.setPlainNoteCheckpoint(input.agentExecutionId, input.attemptId, {
            replyDigest,
            noteDigest: noteDigest(status),
            composerPending: false,
            discussionStatus: true,
          });
          try {
            return await options.client.sendDiscussionMessage(event.discussionId, status);
          } catch (error) {
            if (definitelyRejected(error))
              await options.database.setPlainNoteCheckpoint(
                input.agentExecutionId,
                input.attemptId,
                null,
              );
            throw error;
          }
        }
        const thread = await options.client.thread(threadId);
        if (thread.customer.id !== customerId) throw new Error("plain_thread_customer_mismatch");
      }
      await verifyDraftDiscussion(options.client, event);
      await assertNotStopped(options, event);
      await writeFindings(
        options,
        event,
        input,
        threadId,
        customerId,
        note,
        replyDigest,
        result.composerPending === true,
      );
    });
  };
}

async function assertReplyBinding(options: ReplyOptions, context: Output) {
  if (
    context.organizationId !== options.binding.organizationId ||
    context.projectId !== options.binding.projectId ||
    context.event.workspaceId !== options.binding.workspaceId ||
    context.event.agentId !== options.binding.agentId
  )
    throw new Error("plain_reply_binding_mismatch");
  await assertNotStopped(options, context.event);
}

async function assertNotStopped(
  options: Pick<PlainProviderOptions, "database" | "binding">,
  event: PlainEvent,
): Promise<void> {
  if (
    await options.database.isPlainTurnStopped({
      ...options.binding,
      conversationKey: event.conversationKey,
      timestamp: event.timestamp,
    })
  )
    throw new Error("stopped_by_user");
}

async function stopDiscussion(options: PlainProviderOptions, event: PlainEvent): Promise<void> {
  if (options.executions === undefined) throw new Error("plain_execution_control_unavailable");
  await options.executions.stopActive({
    projectId: options.binding.projectId,
    reason: "stopped_by_user",
    matches: (work) => {
      const parsed = outputSchema.safeParse(work.outputContext);
      return (
        parsed.success &&
        parsed.data.event.conversationKey === event.conversationKey &&
        Date.parse(parsed.data.event.timestamp) <= Date.parse(event.timestamp)
      );
    },
  });
  if (event.discussionId !== null) {
    const current = await options.client.discussion(event.discussionId);
    // The run has been cancelled even if ownership changed in Plain. Do not update
    // another agent's status or keep this stop receipt retrying forever.
    if (!isCurrentDiscussion(current, event)) return;
    if (
      !current.messages.edges.some(
        ({ node }) =>
          node.type === "OUTBOUND" &&
          Date.parse(node.createdAt.iso8601) > Date.parse(event.timestamp),
      )
    ) {
      await options.client.setStatus(event.discussionId, "IDLE");
    }
  }
}

function matchesPlainFilters(event: PlainEvent, filters: CompiledTrigger["filters"]): boolean {
  if (
    Object.keys(filters ?? {}).some(
      (key) => !["from_users", "workspace", "contains", "inputs"].includes(key),
    )
  )
    return false;
  if (filters?.workspace !== undefined && filters.workspace !== event.workspaceId) return false;
  if (!filters?.from_users?.some((user) => user === "*" || user === event.actorId)) return false;
  return filters.contains === undefined || event.text.includes(filters.contains);
}

function isCurrentDiscussion(
  discussion: Pick<PlainDiscussion, "id" | "agent" | "status" | "threadId" | "type">,
  event: PlainEvent,
): boolean {
  return (
    discussion.id === event.discussionId &&
    discussion.agent?.id === event.agentId &&
    discussion.type === "AGENT_SESSION" &&
    discussion.status === "OPEN" &&
    discussion.threadId === event.threadId
  );
}
function assertCurrentDiscussion(discussion: PlainDiscussion, event: PlainEvent): void {
  if (!isCurrentDiscussion(discussion, event)) throw new Error("plain_discussion_unavailable");
}
