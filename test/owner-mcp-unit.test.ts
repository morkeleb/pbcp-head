// The owner's MCP tools without a head: an option that asks (RFC 0.9 §4.4 `ask`, §4.5 "An option that asks"), as the
// decide tool describes it to an assistant and as a card's choices carry it.

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { describe, expect, it } from 'vitest';
import { choices, DECIDE_DESCRIPTION, registerOwnerTools, taskChoices } from '../packages/owner-mcp/src/tools';

describe('the owner’s MCP tools: an option that asks', () => {
  it('the decide tool tells the assistant to put the question to the owner and pass the answer as the comment', async () => {
    expect(DECIDE_DESCRIPTION).toMatch(/carries `ask` \(RFC 0\.9 §4\.4\).*put its question to the owner and pass what they answer as `comment`/);
    expect(DECIDE_DESCRIPTION).toMatch(/They may decline to say; then decide it without a comment, and never make one up/);
    // As listed to a client: the description and the comment parameter's.
    const server = new McpServer({ name: 'test', version: '0' });
    registerOwnerTools(server, {} as never);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '0' });
    await Promise.all([server.connect(a), client.connect(b)]);
    const decide = (await client.listTools()).tools.find((t) => t.name === 'decide')!;
    expect(decide.description).toBe(DECIDE_DESCRIPTION);
    expect((decide.inputSchema.properties as Record<string, { description?: string }>).comment!.description).toMatch(/for an action with `ask`, the owner’s answer to its question/);
    await client.close();
  });

  it('carries an option’s question on its choice, for decisions and tasks', () => {
    const actions = [{ id: 'send', label: 'Send', default: true }, { id: 'redraft', label: 'Redraft', ask: 'What should change?' }, 'edit'] as const;
    expect(choices({ actions: [...actions] as never })).toEqual([{ id: 'send', label: 'Send', default: true }, { id: 'redraft', label: 'Redraft', ask: 'What should change?' }]);
    expect(taskChoices({ actions: [{ id: 'tomorrow', label: 'Move', ask: 'To when?' }] as never })).toEqual([{ id: 'done', label: 'done', default: true }, { id: 'tomorrow', label: 'Move', ask: 'To when?' }]);
  });
});
