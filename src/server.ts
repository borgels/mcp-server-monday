import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { MondayClient, type MondayClientOptions } from './monday/client.js';
import { registerTools } from './tools/monday.js';
import { PACKAGE_VERSION } from './version.js';

export interface CreateServerOptions {
  client?: MondayClient;
  clientOptions?: MondayClientOptions;
}

let defaultClient: MondayClient | undefined;

/**
 * Process-wide client built from the environment. Sharing it means the
 * outbound concurrency limit applies across all sessions, also when a server
 * instance is created per HTTP request.
 */
export function getDefaultClient(): MondayClient {
  defaultClient ??= new MondayClient();
  return defaultClient;
}

export function createServer(options: CreateServerOptions = {}): McpServer {
  const server = new McpServer({
    name: 'monday',
    version: PACKAGE_VERSION,
  });

  const client =
    options.client ?? (options.clientOptions ? new MondayClient(options.clientOptions) : getDefaultClient());
  registerTools(server, client);

  return server;
}
