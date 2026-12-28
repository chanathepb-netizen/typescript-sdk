import type { JSONRPCRequest, MessageClassification } from '@modelcontextprotocol/core-internal';
import {
    CLIENT_CAPABILITIES_META_KEY,
    CLIENT_INFO_META_KEY,
    PROTOCOL_VERSION_META_KEY,
    ProtocolError,
    ProtocolErrorCode,
    setNegotiatedProtocolVersion,
    UrlElicitationRequiredError
} from '@modelcontextprotocol/core-internal';
import { describe, expect, it, vi } from 'vitest';
import * as z from 'zod/v4';

import { invoke } from '../../src/server/invoke';
import { McpServer } from '../../src/server/mcp';
import type { Server } from '../../src/server/server';
import { ToolError, type ToolErrorStage } from '../../src/server/toolError';

const MODERN_REVISION = '2026-07-28';
const MODERN: MessageClassification = { era: 'modern', revision: MODERN_REVISION };
const info = { name: 's', version: '1' };

const modernRequest = (method: string, params: Record<string, unknown> = {}): JSONRPCRequest =>
    ({
        jsonrpc: '2.0',
        id: 1,
        method,
        params: {
            ...params,
            _meta: {
                [PROTOCOL_VERSION_META_KEY]: MODERN_REVISION,
                [CLIENT_INFO_META_KEY]: { name: 'test', version: '1.0.0' },
                [CLIENT_CAPABILITIES_META_KEY]: {}
            }
        }
    }) as JSONRPCRequest;

async function exchange(server: Server, request: JSONRPCRequest): Promise<Record<string, unknown>> {
    setNegotiatedProtocolVersion(server, MODERN_REVISION);
    const response = await invoke(server, request, { classification: MODERN });
    return (await response.json()) as Record<string, unknown>;
}

describe('McpServer tool error sanitization and onToolError hook', () => {
    it('keeps existing message-only behavior when options are unset', async () => {
        const mcp = new McpServer(info);
        mcp.registerTool('boom', {}, async () => {
            throw new Error('Internal services not reachable');
        });

        const body = await exchange(mcp.server, modernRequest('tools/call', { name: 'boom', arguments: {} }));
        expect(body['result']).toMatchObject({
            content: [{ type: 'text', text: 'Internal services not reachable' }],
            isError: true
        });
    });

    it('sanitizes unexpected execution errors when sanitizeToolErrors is true', async () => {
        const mcp = new McpServer(info, { sanitizeToolErrors: true });
        mcp.registerTool('boom', {}, async () => {
            throw new Error('ECONNREFUSED postgres://admin:secret@db.internal:5432');
        });

        const body = await exchange(mcp.server, modernRequest('tools/call', { name: 'boom', arguments: {} }));
        expect(body['result']).toMatchObject({
            content: [{ type: 'text', text: 'Internal error' }],
            isError: true
        });
    });

    it('sanitizes handler-thrown ProtocolError when sanitizeToolErrors is true', async () => {
        const mcp = new McpServer(info, { sanitizeToolErrors: true });
        mcp.registerTool('proto', {}, async () => {
            throw new ProtocolError(ProtocolErrorCode.InternalError, 'secret-stack-detail');
        });

        const body = await exchange(mcp.server, modernRequest('tools/call', { name: 'proto', arguments: {} }));
        expect(body['result']).toMatchObject({
            content: [{ type: 'text', text: 'Internal error' }],
            isError: true
        });
    });

    it('sanitizes output validation errors so server-side data is not echoed', async () => {
        const mcp = new McpServer(info, { sanitizeToolErrors: true });
        mcp.registerTool(
            'out_fail',
            {
                outputSchema: {
                    secret: z.string().refine(() => false, { message: 'leaked-server-value' })
                }
            },
            async () => ({ structuredContent: { secret: 'db-token-123' }, content: [] })
        );

        const body = await exchange(mcp.server, modernRequest('tools/call', { name: 'out_fail', arguments: {} }));
        const serialized = JSON.stringify(body);
        expect(serialized).not.toContain('leaked-server-value');
        expect(serialized).not.toContain('db-token-123');
        expect(body['result']).toMatchObject({
            content: [{ type: 'text', text: 'Internal error' }],
            isError: true
        });
    });

    it('preserves explicit ToolError and client input_validation messages when sanitizeToolErrors is true', async () => {
        const mcp = new McpServer(info, { sanitizeToolErrors: true });
        mcp.registerTool('explicit', {}, async () => {
            throw new ToolError('Item not found.');
        });
        mcp.registerTool('typed', { inputSchema: { count: z.number() } }, async ({ count }) => ({
            content: [{ type: 'text', text: String(count) }]
        }));

        const explicitBody = await exchange(mcp.server, modernRequest('tools/call', { name: 'explicit', arguments: {} }));
        expect(explicitBody['result']).toMatchObject({
            content: [{ type: 'text', text: 'Item not found.' }],
            isError: true
        });

        const inputBody = await exchange(mcp.server, modernRequest('tools/call', { name: 'typed', arguments: { count: 'bad' } }));
        expect(inputBody['result']).toMatchObject({
            content: [{ type: 'text', text: expect.stringContaining('Input validation error') }],
            isError: true
        });
    });

    it('passes stage to onToolError and shapes the result before tools/call middleware sees it', async () => {
        const seenStages: ToolErrorStage[] = [];
        const middlewareSeen: unknown[] = [];

        const mcp = new McpServer(info, {
            onToolError: async ({ error, toolName, args, stage }) => {
                seenStages.push(stage);
                expect(args).toBeDefined();
                return {
                    content: [{ type: 'text', text: `${stage}:${toolName}:${error instanceof ToolError ? error.message : 'redacted'}` }],
                    isError: true
                };
            }
        });
        mcp.server.use('tools/call', async (request, ctx, next) => {
            const result = await next(request, ctx);
            middlewareSeen.push(result);
            return result;
        });

        mcp.registerTool(
            'multi',
            {
                inputSchema: { mode: z.enum(['exec', 'out']) },
                outputSchema: { ok: z.boolean() }
            },
            async ({ mode }) => {
                if (mode === 'exec') throw new ToolError('bad-item');
                return { structuredContent: { ok: 'nope' as unknown as boolean }, content: [] };
            }
        );

        await exchange(mcp.server, modernRequest('tools/call', { name: 'multi', arguments: { mode: 'invalid' } }));
        const execBody = await exchange(mcp.server, modernRequest('tools/call', { name: 'multi', arguments: { mode: 'exec' } }));
        await exchange(mcp.server, modernRequest('tools/call', { name: 'multi', arguments: { mode: 'out' } }));

        expect(seenStages).toEqual(['input_validation', 'execution', 'output_validation']);
        expect(execBody['result']).toMatchObject({
            content: [{ type: 'text', text: 'execution:multi:bad-item' }],
            isError: true
        });
        expect(middlewareSeen).toHaveLength(3);
        expect(middlewareSeen[1]).toMatchObject({
            content: [{ type: 'text', text: 'execution:multi:bad-item' }],
            isError: true
        });
    });

    it('fails closed to Internal error when onToolError throws or rejects', async () => {
        const logger = { warn: vi.fn(), debug: vi.fn() };
        const mcp = new McpServer(info, {
            logger,
            onToolError: async () => {
                throw new Error('hook-exploded-with-secret-dsn');
            }
        });
        mcp.registerTool('boom', {}, async () => {
            throw new Error('original-db-password');
        });

        const body = await exchange(mcp.server, modernRequest('tools/call', { name: 'boom', arguments: {} }));
        const serialized = JSON.stringify(body);
        expect(serialized).not.toContain('hook-exploded-with-secret-dsn');
        expect(serialized).not.toContain('original-db-password');
        expect(body['result']).toMatchObject({
            content: [{ type: 'text', text: 'Internal error' }],
            isError: true
        });
        expect(logger.warn).toHaveBeenCalledTimes(1);
    });

    it('still rethrows UrlElicitationRequiredError even with sanitizeToolErrors and onToolError set', async () => {
        const onToolError = vi.fn();
        const mcp = new McpServer(info, { sanitizeToolErrors: true, onToolError });
        mcp.registerTool('elicit', {}, async () => {
            throw new UrlElicitationRequiredError([
                { mode: 'url', elicitationId: 'e-1', message: 'Complete sign-in', url: 'https://example.invalid/auth' }
            ]);
        });

        const body = await exchange(mcp.server, modernRequest('tools/call', { name: 'elicit', arguments: {} }));
        // On the modern 2026-07-28 era the wire codec converts rethrown UrlElicitationRequiredError
        // to a protocol error (-32603); critically, it is not wrapped into a CallToolResult and
        // onToolError is bypassed.
        expect(body['error']).toBeDefined();
        expect(body['result']).toBeUndefined();
        expect(onToolError).not.toHaveBeenCalled();
    });
});
