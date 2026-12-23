# Learning documentation

The guides for `@nebulr-group/bridge-auth-core` 1.0, for the developer (or the coding agent) integrating it.

- **[An MCP endpoint and a CLI](mcp-and-cli/mcp-and-cli.md)**: protect your MCP endpoint with the guard in MCP mode, and sign in your own command-line tool.
- **[A Capacitor or Ionic phone app](capacitor/capacitor.md)**: sign in on Bridge’s page in the phone’s browser, come back through the app’s own address, keep the session in secure storage.
- **[A sign-in session on your server](server-session/server-session.md)**: for an app whose server builds pages, the server signs the person in, keeps the refresh token sealed in a cookie the page cannot read, and gives the page only 5-minute access tokens.
- **[Hints that reach route rules](hints/hints.md)**: give facts your app knows ("this workspace is in the beta") to the server's and the browser's hints functions, so a route protected by a flag that reads them is decided with them; `setHints` is for things that change on a page.
