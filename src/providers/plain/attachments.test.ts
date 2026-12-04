import { z } from "zod";
import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { ImageUnavailableError, loadImages } from "../../attachments/images.js";
import { createPlainAttachmentResolver } from "./attachments.js";
import { createPlainClient, type PlainClient, type PlainFileMessage } from "./client.js";
import { createPlainProvider } from "./provider.js";
import { fixture } from "./test-utils.js";

const SIGNED_URL = "https://files.plain.example/a/screen.png?signature=secret-signature";
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]);

function clientAnswering(answer: (query: string) => unknown) {
  const queries: { query: string; variables: unknown }[] = [];
  const client = createPlainClient({
    apiKey: "test-only-key",
    fetch: async (_url, init) => {
      const body = z
        .object({ query: z.string(), variables: z.unknown() })
        .parse(JSON.parse(typeof init?.body === "string" ? init.body : ""));
      queries.push(body);
      return Response.json(answer(body.query));
    },
  });
  return { client, queries };
}

const downloadAnswer = (output: Record<string, unknown>) => ({
  data: { createAttachmentDownloadUrl: output },
});

describe("Plain image downloads", () => {
  it("asks Plain for a short-lived URL and accepts only a clean or unscanned file", async () => {
    const cases: [unknown, unknown][] = [
      [
        downloadAnswer({
          attachmentDownloadUrl: { downloadUrl: SIGNED_URL },
          attachmentVirusScanResult: "CLEAN",
          error: null,
        }),
        { status: "available", url: SIGNED_URL },
      ],
      [
        downloadAnswer({
          attachmentDownloadUrl: { downloadUrl: SIGNED_URL },
          attachmentVirusScanResult: null,
          error: null,
        }),
        { status: "available", url: SIGNED_URL },
      ],
      [
        downloadAnswer({
          attachmentDownloadUrl: { downloadUrl: SIGNED_URL },
          attachmentVirusScanResult: "INFECTED",
          error: null,
        }),
        { status: "virus_scan", result: "INFECTED" },
      ],
      [
        downloadAnswer({
          attachmentDownloadUrl: null,
          attachmentVirusScanResult: "FAILED",
          error: null,
        }),
        { status: "virus_scan", result: "FAILED" },
      ],
      // A key without attachment:download is refused by Plain.
      [{ errors: [{ message: "Missing permission attachment:download" }] }, { status: "refused" }],
      [
        downloadAnswer({
          attachmentDownloadUrl: null,
          attachmentVirusScanResult: null,
          error: { code: "forbidden" },
        }),
        { status: "refused" },
      ],
    ];
    for (const [answer, expected] of cases) {
      const { client, queries } = clientAnswering(() => answer);
      assert.deepEqual(await client.fileDownloadUrl("attachment", "att_1"), expected);
      assert.deepEqual(queries[0]?.variables, { input: { attachmentId: "att_1" } });
    }
    const { client, queries } = clientAnswering(() => ({
      data: {
        createWorkspaceFileDownloadUrl: {
          workspaceFileDownloadUrl: { downloadUrl: SIGNED_URL },
          error: null,
        },
      },
    }));
    assert.deepEqual(await client.fileDownloadUrl("workspaceFile", "wf_1"), {
      status: "available",
      url: SIGNED_URL,
    });
    assert.match(queries[0]?.query ?? "", /createWorkspaceFileDownloadUrl/u);
    assert.deepEqual(queries[0]?.variables, { input: { workspaceFileId: "wf_1" } });
  });

  it("downloads through the resolver and degrades every refusal to a failed image", async () => {
    const answers: Record<string, Awaited<ReturnType<PlainClient["fileDownloadUrl"]>>> = {
      ok: { status: "available", url: SIGNED_URL },
      denied: { status: "refused" },
      infected: { status: "virus_scan", result: "INFECTED" },
      insecure: { status: "available", url: "http://files.plain.example/x.png" },
      offline: { status: "available", url: "https://offline.plain.example/x.png" },
    };
    const fetched: string[] = [];
    const resolver = createPlainAttachmentResolver(
      { fileDownloadUrl: async (_kind, id) => answers[id]! },
      async (url) => {
        const href = new URL(url instanceof Request ? url.url : url).href;
        fetched.push(href);
        if (href.includes("offline")) throw new Error(`connect failed ${href}`);
        return new Response(PNG);
      },
    );
    const candidate = (id: string) => ({
      id,
      filename: `${id}.png`,
      contentType: "image/png",
      size: PNG.byteLength,
      message: "entry_1",
      origin: "history" as const,
      locator: { kind: "attachment", id },
    });
    const { images, report } = await loadImages(
      ["denied", "infected", "insecure", "offline", "ok"].map(candidate),
      (image) => resolver({ organizationId: "org", connectionId: "", locator: image.locator }),
      { executionId: "execution" },
    );
    assert.deepEqual(
      report.map(({ id, status, reason }) => [id, status, reason]),
      [
        ["denied", "failed", "download_url_refused"],
        ["infected", "failed", "virus_scan_infected"],
        ["insecure", "failed", "download_url_invalid"],
        ["offline", "failed", "download_failed"],
        ["ok", "loaded", undefined],
      ],
    );
    assert.equal(images.length, 1);
    assert.deepEqual(fetched, ["https://offline.plain.example/x.png", SIGNED_URL]);
    assert.equal(JSON.stringify(report).includes("plain.example"), false);
    await assert.rejects(
      resolver({ organizationId: "org", connectionId: "", locator: { kind: "other", id: "x" } }),
      (error) => error instanceof ImageUnavailableError && error.reason === "invalid_locator",
    );
  });

  it("follows only https redirects and passes the abort signal to both requests", async () => {
    const hops: Record<string, Response> = {
      "https://files.plain.example/start": new Response(null, {
        status: 302,
        headers: { location: "/next" },
      }),
      "https://files.plain.example/next": new Response(null, {
        status: 307,
        headers: { location: "https://storage.example/object.png" },
      }),
      "https://storage.example/object.png": new Response(PNG),
      "https://files.plain.example/downgrade": new Response(null, {
        status: 302,
        headers: { location: "http://storage.example/object.png" },
      }),
      "https://files.plain.example/loop": new Response(null, {
        status: 302,
        headers: { location: "https://files.plain.example/loop" },
      }),
    };
    const requests: { url: string; redirect: unknown; signal: AbortSignal | undefined }[] = [];
    const urlSignals: (AbortSignal | undefined)[] = [];
    const resolver = createPlainAttachmentResolver(
      {
        fileDownloadUrl: async (_kind, id, signal) => {
          urlSignals.push(signal);
          return { status: "available", url: `https://files.plain.example/${id}` };
        },
      },
      async (url, init) => {
        const href = new URL(url instanceof Request ? url.url : url).href;
        requests.push({ url: href, redirect: init?.redirect, signal: init?.signal ?? undefined });
        return hops[href]?.clone() ?? new Response(null, { status: 404 });
      },
    );
    const controller = new AbortController();
    const resolve = (id: string) =>
      resolver({
        organizationId: "org",
        connectionId: "",
        locator: { kind: "attachment", id },
        signal: controller.signal,
      });

    const response = await resolve("start");
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), PNG);
    assert.deepEqual(
      requests.map(({ url, redirect }) => [url, redirect]),
      [
        ["https://files.plain.example/start", "manual"],
        ["https://files.plain.example/next", "manual"],
        ["https://storage.example/object.png", "manual"],
      ],
    );
    for (const [id, reason] of [
      ["downgrade", "download_url_invalid"],
      ["loop", "download_redirect_refused"],
    ] as const)
      await assert.rejects(
        resolve(id),
        (error) => error instanceof ImageUnavailableError && error.reason === reason,
      );
    assert.equal(requests.filter(({ url }) => url.endsWith("/loop")).length, 4);
    assert.ok(urlSignals.every((signal) => signal === controller.signal));
    assert.ok(requests.every(({ signal }) => signal?.aborted === false));
    controller.abort();
    assert.ok(requests.every(({ signal }) => signal?.aborted === true));
  });

  it("reads file metadata of discussion messages and thread timeline entries", async () => {
    const file = (id: string, mime = "image/png") => ({
      id,
      fileName: `${id}.png`,
      fileMimeType: mime,
      fileSize: { bytes: 10 },
    });
    const { client, queries } = clientAnswering((query) =>
      query.includes("discussion(")
        ? {
            data: {
              discussion: {
                messages: {
                  edges: [
                    {
                      node: {
                        id: "dm_1",
                        createdAt: { iso8601: "2026-10-22T09:00:00Z" },
                        attachments: [],
                        workspaceFiles: [file("wf_1")],
                      },
                    },
                  ],
                  pageInfo: { hasPreviousPage: false },
                },
              },
            },
          }
        : {
            data: {
              thread: {
                timelineEntries: {
                  edges: [
                    {
                      node: {
                        id: "te_1",
                        timestamp: { iso8601: "2026-10-22T08:00:00Z" },
                        // An email whose pasted screenshot is also listed as an attachment.
                        entry: {
                          attachments: [file("att_1")],
                          inlineAttachments: [file("inline_1"), file("att_1")],
                        },
                      },
                    },
                    {
                      node: {
                        id: "te_2",
                        timestamp: { iso8601: "2026-10-22T08:30:00Z" },
                        entry: { noteId: "note_1", attachments: [] },
                      },
                    },
                    {
                      node: {
                        id: "te_3",
                        timestamp: { iso8601: "2026-10-22T08:40:00Z" },
                        entry: {},
                      },
                    },
                  ],
                  pageInfo: { hasPreviousPage: true },
                },
              },
            },
          },
    );
    const result = await client.messageFiles({ discussionId: "d_1", threadId: "t_1" });
    assert.match(
      queries.find(({ query }) => query.includes("thread("))?.query ?? "",
      /\.\.\. on EmailEntry \{ attachments \{ [^}]+\{ bytes \} \} inlineAttachments \{ id fileName/u,
    );
    assert.equal(result.complete, false);
    assert.deepEqual(result.messages, [
      {
        id: "dm_1",
        noteId: null,
        at: "2026-10-22T09:00:00Z",
        files: [
          {
            kind: "workspaceFile",
            id: "wf_1",
            fileName: "wf_1.png",
            mimeType: "image/png",
            bytes: 10,
          },
        ],
      },
      {
        id: "te_1",
        noteId: null,
        at: "2026-10-22T08:00:00Z",
        files: [
          {
            kind: "attachment",
            id: "att_1",
            fileName: "att_1.png",
            mimeType: "image/png",
            bytes: 10,
          },
          {
            kind: "attachment",
            id: "inline_1",
            fileName: "inline_1.png",
            mimeType: "image/png",
            bytes: 10,
          },
        ],
      },
      { id: "te_2", noteId: "note_1", at: "2026-10-22T08:30:00Z", files: [] },
      { id: "te_3", noteId: null, at: "2026-10-22T08:40:00Z", files: [] },
    ]);
  });

  it("lists the triggering message's images first, then earlier ones newest first", async () => {
    const f = await fixture();
    const image = (id: string, mimeType = "image/png") => ({
      kind: "attachment" as const,
      id,
      fileName: `${id}.png`,
      mimeType,
      bytes: 10,
    });
    const messages: PlainFileMessage[] = [
      { id: "te_old", noteId: null, at: "2026-10-22T08:00:00Z", files: [image("att_old")] },
      {
        id: "te_new",
        noteId: null,
        at: "2026-10-22T09:00:00Z",
        files: [image("att_pdf", "application/pdf"), image("att_new")],
      },
      { id: "te_later", noteId: null, at: "2026-10-22T11:00:00Z", files: [image("att_later")] },
      {
        id: "m_one",
        noteId: null,
        at: "2026-10-22T10:00:00Z",
        files: [{ ...image("wf_trigger"), kind: "workspaceFile" }],
      },
    ];
    const provider = createPlainProvider({
      ...f,
      client: { ...f.client, messageFiles: async () => ({ messages, complete: true }) },
      configurationStoreForProject: () => f.store,
      connectionsForProject: () => {
        throw new Error("not needed");
      },
    });
    const triggerContext = {
      provider: "plain" as const,
      event: { plain: f.event },
      target: { provider: "plain" as const, ...f.binding, event: f.event },
    };
    const collection = await provider.materializeImages!({
      images: true,
      executionId: "execution",
      ...f.external,
      triggerContext,
    });
    assert.deepEqual(
      collection.candidates.map(({ id, origin, message, locator }) => [
        id,
        origin,
        message,
        locator,
      ]),
      [
        ["wf_trigger", "trigger", "m_one", { kind: "workspaceFile", id: "wf_trigger" }],
        ["att_new", "history", "te_new", { kind: "attachment", id: "att_new" }],
        ["att_old", "history", "te_old", { kind: "attachment", id: "att_old" }],
      ],
    );
    const context = z.object({ contextLimits: z.object({ attachmentContents: z.string() }) }).parse(
      await provider.materializeContext!({
        images: true,
        executionId: "execution",
        ...f.external,
        triggerContext,
      }),
    );
    assert.equal(context.contextLimits.attachmentContents, "images_with_prompt");
  });
});
