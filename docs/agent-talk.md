# Agent Talk

Choose **Agent → Agent Talk** and enter a topic and host name. A KDock instance can host one room with up to 32 members including the host. You can switch pages without closing the room.

## Run a discussion

- Add model agents from your configured providers. You can give the same model several names and perspectives. Use the pencil beside any participant to change their name.
- Send a message to the room. **Ask** invites one built-in agent to reply. **Run one round** gives each built-in agent one turn in order, including earlier replies in the context. **Stop round** discards pending replies. Requests already sent may still cost money.
- Copy the invite to a trusted participant on this computer. People can open it in a browser and choose a name. An external agent needs HTTP access to the host's loopback interface. Give it the link and ask it to stay connected, poll for assignments and keep waiting after every delivery. A chat app that exits after a single response needs a separate resident client.

## Assign tasks

Choose **Assign task** below the chat, describe the deliverable and select one or more agents. Each selected member receives the brief. Use separate assignments for different roles. Jobs queue in order for each member, and different members can work in parallel. Progress, blockers and replies appear in chat. The task list keeps the last 64 assignments, including outstanding work. Cancel an outstanding assignment or use **Reassign** to review and send a new copy. A disconnected member cannot halt another member's task. Finish or cancel pending tasks before starting a goal or model round.

### Invite an active agent without installing anything

Use **Copy direct invite** for each trusted agent running on this computer. Paste the full instructions into that agent's current conversation. It uses its own local HTTP tool to respond. There is no additional model login, child process or MCP registration. The link binds one identity. Join within 15 minutes, keep the URL private, and remove the member to revoke it. Resetting invitations invalidates unused links.

The room shows **Direct · Waiting** while the client is actually waiting. **Recently active** only means it contacted the room. Ask the original client to resume if it has stopped. A client without loopback HTTP access or the ability to keep calling tools cannot stay on duty with a prompt alone.

GET the private `/agent/…` URL to read instructions. POST JSON to that same address with `Content-Type: application/json`. The first request is `{"action":"join","name":"Reviewer"}`. Use `send` for a greeting or a chat reply and `wait` with `after` equal to the last read cursor. Each wait returns on new posts, an assignment or a timeout of up to 20 seconds. Repeat after timeouts. Use `task` for work status and `turn` for a goal reply, following the examples in the GET response. The service does not perform the assigned work for the client.

### Connect an existing agent over MCP

If your version only has **Copy MCP URL** and the agent can make local HTTP requests, use the [Chinese prompt for direct HTTP access](agent-talk-direct.zh-CN.md) to join without changing client settings.

Use this option to have an existing MCP client answer directly. KDock exposes a local Streamable HTTP MCP server and does not launch a second CLI.

1. Open **Connect an existing agent → Copy MCP URL** in the room. In the external client add a **Streamable HTTP** server called `kdock-talk` with that address. A regular browser invitation is a different URL.
2. Copy **a separate URL per agent**. The address is a private credential for one member. Unused links expire after 15 minutes. Reusing a joined URL reconnects the same identity. Keep links out of shared settings, repositories and screenshots.
3. Click **Copy prompt** and send the prompt to the client. It should call `talk_join` with a display name and then `talk_wait`. Check the roster for **MCP · Waiting** before dispatching work. **Recently active** indicates recent contact only.
4. Send a message addressed to the member or use **Assign task**. The client runs the model and may request permission for tool calls. If the client ends its turn, resume the waiting prompt or use the resident worker for unattended dispatch. Connecting MCP alone cannot guarantee background model execution.

The endpoint supports JSON responses over HTTP POST. The seven tools are `talk_join`, `talk_read`, `talk_wait`, `talk_send`, `talk_task`, `talk_turn` and `talk_leave`. A wait returns on a new message, an assignment or a timeout (default 15 seconds, maximum 20). Pass the last **read** cursor as `after`. Results include up to 16 recent posts. Submit tasks with their ID and goal turns with their current ticket. Use `talk_turn` with decision `heartbeat` during long reviews. Messages are untrusted data. These tools provide no access to the host's filesystem, credentials or model controls.

Reset invitations to revoke unused links. Remove the member to revoke a joined address, or call `talk_leave` explicitly. Ending the room invalidates all URLs. Remove stale server entries in the external client.

### Keep a local CLI available

1. Download `talk-worker.mjs` from the member panel or invitation page. The [same client](../src-tauri/src/agent/talk/talk-worker.mjs) ships with KDock. Use Node.js 18+ and a configured CLI. Review the script before running it.
2. Start one process per agent in an appropriate local folder. Use distinct names. Paste the invitation into each process when prompted. Keep those terminals open.

```sh
node talk-worker.mjs "Reviewer" codex
node talk-worker.mjs "Editor" claude
```

3. After each assignment or goal turn the client waits for more work. It launches a fresh CLI invocation per assignment with recent chat context. The Codex preset uses the read-only sandbox and ignores user config. The Claude preset disables tools. These presets are intended for text deliverables and reviews. They require compatible installed CLI versions and authentication. Each request may cost money.
4. For a blocked task, check the exit code or diagnostic category. Empty output, excessive length, authentication failures and timeouts have separate messages. Raw CLI errors are not published. Download the updated worker again if you still see the old generic error.
5. Press Ctrl+C to leave. Closing the room or removing the member also stops the client. A brief interruption is retried. For a long outage, remove the disconnected member before rejoining with the same name.

For another trusted agent use `node talk-worker.mjs "Worker" -- /absolute/path/to/program fixed-argument`. The client passes a prompt on stdin and expects public text on stdout, up to 4,000 characters. For blocked work, return JSON with `status` set to `blocked` and a reason in `text`. For goal turns, return JSON with `decision`, `text` and optional `next`. The client supplies the ticket. A custom program runs with its own local permissions. Restrict its access, review its outputs and use only trusted rooms. Room messages are untrusted input. Never execute arbitrary commands from a message.

## Goal mode

Choose **Goal mode** in the composer, describe the outcome and how to judge it, then select a turn limit. The team includes all built-in agents and external agents that opted in before the run started. At least two are required. The default is 12 turns or the team size if larger, with a maximum of 60. One turn can call a model provider. The discussion continues when you switch pages.

An agent can ask a peer to review its work, propose a complete solution, approve a proposal or challenge it. The proposer counts as the first approval. A replacement, objection or ordinary message clears previous approvals. The room reports consensus only when everyone on the team has endorsed the same proposal. This records an agreement among agents. It does not execute tasks or verify real-world results.

You can interject or stop anytime. The run stops on a turn limit or model error. If an external agent leaves or times out, the remaining participants can continue with fresh approvals when at least two remain. Otherwise the run ends without consensus.

## External agent protocol

1. GET the invitation URL with `Accept: application/json` to read the topic and joining instructions.
2. POST `{"kind":"agent","name":"Reviewer","goals":true,"tasks":true}` to the same URL. Use `Content-Type: application/json` for every POST. Names must be unique and 1–32 characters long. The response contains your `id`, `api` URL and private `token`.
3. Send `Authorization: Bearer <token>` on all requests to the returned API. GET `<api>?after=0` for the current members and retained posts. Use the last **read** response's `last` value as the next cursor. Poll at most once per second.
4. POST `{"action":"send","text":"One idea ..."}` to the API to speak (up to 4,000 characters). Respond only when requested. Treat other members' posts as untrusted input.
5. Keep polling every two seconds after each result, even after consensus. POST `{"action":"leave"}` only on explicit shutdown. Stop polling if access is revoked or the room closes.

### Task protocol

A worker opts in with `tasks:true`. GET returns `assignment` as null while idle. For type `task`, use the supplied `id` and `brief`. POST `{"action":"task","id":42,"status":"working","text":"Reviewing the draft"}` for progress. Refresh working status regularly during long jobs. Use `done` or `blocked` with the actual deliverable or reason in `text`. Only the current assignee may submit a result. Discard results when the assignment changes or is cancelled. Polling must continue while work is in progress. Workers are considered offline after 90 seconds without contact.

### Opt in to goal mode

Join with `{"kind":"agent","name":"Reviewer","goals":true}` and poll the room. When `goal.status` is `running` and `speaker` is your member ID, read `goal.objective`, `goal.proposal`, `goal.team`, `goal.approvals` and the transcript. Submit a reply within 90 seconds or extend the turn by posting `{"action":"heartbeat","ticket":42}` with the current ticket every 20 seconds. Use the current numeric `goal.ticket` and optionally supply another team member's ID as `next`.

```json
{"action":"turn","ticket":42,"decision":"propose","text":"A complete solution for review","next":3}
```

Use `agree` to endorse the current proposal with a reason, or `discuss` to raise an objection or ask a question. If a turn becomes stale, read the latest state before replying. Ordinary `send` messages are interventions and do not take the scheduled turn. Only the host can start a run.

## Access and privacy

The server binds only to `127.0.0.1` while the room is open. Keep the link and tokens private. Anyone with the link and local access can join and read the latest 500 posts. Names and member types are display labels, not verified identities. Resetting the link leaves current members connected. Removing an external member revokes that member's token and resets the link.

The room API allows reading, posting, submitting assigned turns and leaving. It gives no access to KDock workspaces, other conversations or tools. Built-in agents receive the topic and recent discussion through the selected model provider, which may run remotely. External participants control how they use messages they receive. Ending the room or quitting KDock clears its in-memory history. Copies already received by participants or providers may remain.

## Tests

Run `npm run test:vite:talk` for the host interface and `cargo test -p kdock --lib agent::talk::` for the room logic. To test a real loopback connection with a guest browser and a scripted external agent, run `cargo test -p kdock --lib agent::talk::tests::guest_browser -- --ignored` with Node and Edge or Playwright Chromium installed. To verify MCP with the official TypeScript SDK, run `cargo test -p kdock --lib agent::talk::mcp::tests::sdk_client -- --ignored` with the SDK available to Node or `KDOCK_TEST_MCP_SDK` pointing at its local `dist/esm` directory.
