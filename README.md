# Roblox Studio Connector for Claude

A local MCP server and Roblox Studio plugin that let Claude inspect and make
explicit changes to the open Studio project. The server communicates with the
plugin over an authenticated HTTP bridge bound to `127.0.0.1`.

## Requirements

- Node.js 20 or newer
- Claude Desktop (or another MCP client using stdio)
- Roblox Studio with **Allow HTTP Requests** enabled

## Configure

1. Generate a private bridge token, for example with `openssl rand -hex 32`.
2. Set `ROBLOX_BRIDGE_TOKEN` to that value in the MCP client's server
   configuration. Set `ROBLOX_BRIDGE_PORT` only if you need a port other than
   `38271`.
3. Add the server to Claude Desktop's `claude_desktop_config.json`, replacing
   the paths and token:

   ```json
   {
     "mcpServers": {
       "roblox-studio": {
         "command": "node",
         "args": ["/absolute/path/to/roblox-claude-connector/src/server.js"],
         "env": {
           "ROBLOX_BRIDGE_TOKEN": "your-private-token"
         }
       }
     }
   }
   ```

4. Restart Claude Desktop.
5. In Roblox Studio, enable **Game Settings > Security > Allow HTTP Requests**.
6. Create a local plugin in Studio's plugin manager, replace its generated
   script with the contents of `plugin/ClaudeConnector.lua`, and save it.
   Open the **Claude Studio Connector** toolbar widget, paste the same token,
   and select **Save & Connect**.

The token is stored in the local plugin's settings. Do not share it. The bridge
only listens on loopback; requests without the token are rejected.

## Available tools

- `get_selection`: get the current Studio selection.
- `get_instance_tree`: inspect an instance hierarchy, with a bounded depth.
- `read_script`: read a Script, LocalScript, or ModuleScript's source.
- `write_script`: replace a script's source; Studio records an undo waypoint.
- `create_instance`: create a Part, Folder, Model, or Attachment.

The connector does not execute scripts, delete instances, or expose a general
remote-code-execution tool. Script edits are source changes only.

## Development

```sh
npm test
```

The project has no third-party runtime dependencies. MCP messages use stdio;
diagnostics are written to stderr.
