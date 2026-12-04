# Images in agent prompts

A trigger can send the images people posted in a Slack or Plain conversation to its agent as
native images with the prompt. It is off by default; without it the agent receives exactly the
message it received before.

```yaml
run:
  attachments:
    images: true
```

In a `.paseo` workflow file the same option is `attachments: { images: true }` on a step.

## What the agent receives

Hub downloads the images itself, through the provider's API, and attaches them to the prompt
message. The agent never gets a download URL for them.

- Formats: png, jpeg, gif, and webp. Hub checks the file contents too; other files are not sent.
- Order: the images of the message that started the turn, then earlier messages newest first.
  Slack uses the mention and its thread. Plain uses the discussion messages and the thread
  timeline up to the triggering message (the latest 50 of each), including images pasted into
  an email body.
- Limits: at most 5 images, each up to 5 MB, 15 MB in total. Hub checks the declared size before
  downloading and the actual bytes after. Hub cancels a download that takes longer than 20
  seconds, and all downloads together get at most 45 seconds, or half of the dispatch time if
  that is shorter. The dispatch time is the step's startup timeout or the time left until the
  run's deadline, whichever is shorter.
- Continuations: the first message to a new agent carries the conversation's images. A later
  message to the same agent carries only the images of its own message. When Hub retries a
  dispatch, for example after a lost daemon response, it downloads the images again; the retry of
  an agent's first message still carries the conversation's images.
- Refused images: when the daemon or the agent's provider refuses a message with images, Hub
  sends the message again without them, lists them as `failed` with `delivery_refused`, and says
  so before the prompt. The run continues.

Before the prompt, Hub adds a line that lists each image with its `id`, `filename`, `message`
(the Slack message `ts` or the Plain message or timeline entry ID), and `status`:

- `loaded`: attached to this message, in the listed order.
- `skipped_too_large`: larger than 5 MB.
- `skipped_limit`: over the 5-image or 15 MB limit.
- `failed`: the download failed; `reason` says why, for example `download_url_refused`
  (the Plain key lacks `attachment:download`), `virus_scan_infected`, `download_timeout`, or
  `delivery_refused`.

An image problem never fails the run. When Hub could not read the whole conversation, the line
says so. Ask the agent to say which images it could not see.

## Providers

Slack downloads with the bot token, which needs `files:read`, as attachment links already do.
Plain needs the API key permission `attachment:download` for thread and discussion attachments.
Hub downloads only files whose virus scan is clean, or files in workspaces without virus scanning.
Plain documents its download URL only as a short-lived presigned link and names no storage host,
so Hub does not pin the host. It requires https: it follows at most three redirects itself, each
to an https URL, and refuses any other redirect.
Files staff attach to an agent discussion message are Plain workspace files; Plain documents no
permission for downloading them, so a key that cannot download them lists them as `failed`.
Other trigger providers send no images.
