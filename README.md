# Antigravity for Buzz

A Buzz plugin that adds an **Antigravity** agent type. Its agents run the local
[Antigravity CLI](https://antigravity.google/docs/cli) (`agy acp`) over the
[Agent Client Protocol](https://agentclientprotocol.com), so they can use Gemini
and the other models agy offers.

- Each Buzz conversation (a thread, or a whole channel if you choose) is one
  continuing agy session. It is loaded again for each turn, so it survives app
  restarts.
- The agent replies with its Buzz tools. Buzz serves them to agy over a loopback
  HTTP MCP server, with a fresh token for every turn.
- You choose the model, thinking level and agy mode for each agent. You can also
  pick a model and effort for one message when you mention the agent.
- Stop and New session work from the conversation.

## Requirements

- Buzz desktop with plugin API 1. The plugin uses the agent harness kit, which
  Buzz marks as a preview API.
- `agy` installed and signed in, and on your login shell's `PATH`:

  ```sh
  curl -fsSL https://antigravity.google/cli/install.sh | bash
  agy acp --login
  ```

## Install

In Buzz, open **Settings → Plugins → Manage plugins → Add**, choose **Browse**
and pick this folder. Review the access it asks for:

- the `agy acp --process-per-session` process
- a loopback MCP server for the Buzz tools
- file reads, so the Buzz tools can attach local files. Relative paths resolve
  in the agent's workspace, but Buzz's file access also accepts absolute paths
  elsewhere on this computer, so it isn't confined to the workspace

Then create an agent with the **Antigravity** type. The new-agent dialog shows
Model, Thinking and Instructions, as for Buzz's built-in harnesses. Workspace,
conversations, mode and permission requests are in the agent's Settings.

## Permissions

Nobody in Buzz is watching to approve a request, so agy's permission requests
are answered by the agent's **Permission requests** setting:

- **Allow Buzz tools, deny anything else agy asks about** (default). Use agy's
  **Mode** (Auto approves edits and safe commands) to decide what it asks about
  at all.
- **Allow everything agy asks about.** Only use this for a workspace you're
  happy for the agent to change freely.

Buzz tools are recognised by agy's `mcp_buzz_<tool>` names. Don't give a
separate MCP server of your own the name `buzz` in agy's config.

## Limits

- Protected agents aren't supported.
- Per-agent environment secrets aren't supported, because Buzz only offers them
  to bundled plugins. agy uses its own cached sign-in.
- There's no Activity transcript or usage view yet.

## Development

The plugin is one hand-written ES module, `plugin.js`, with no build step.

```sh
npm test   # node --test, with a scripted fake agy
```
