import type { CallToolResult, SdkLogger, ServerContext } from '@modelcontextprotocol/core-internal';
import { brandedHasInstance, stampErrorBrands } from '@modelcontextprotocol/core-internal';

/**
 * Pipeline stage in `tools/call` where an error originated.
 *
 * - `'input_validation'`: client-supplied arguments failed the tool's input schema.
 * - `'execution'`: the tool handler itself threw or rejected.
 * - `'output_validation'`: the handler's return value failed the tool's output schema.
 */
export type ToolErrorStage = 'input_validation' | 'execution' | 'output_validation';

/** Default client-facing message when an internal tool error is sanitized. */
export const DEFAULT_SANITIZED_TOOL_ERROR_MESSAGE = 'Internal error';

/**
 * Explicit client-safe error that a tool handler may throw when it intentionally
 * wants its message surfaced to the caller even with `sanitizeToolErrors: true`.
 * Branded, so `instanceof` also matches an instance from another bundled copy of the SDK.
 */
export class ToolError extends Error {
    static {
        Object.defineProperty(this, 'mcpBrand', { value: 'mcp.ToolError' });
    }

    static override [Symbol.hasInstance](value: unknown): boolean {
        return brandedHasInstance(this, value);
    }

    /**
     * Brand-based type guard: equivalent to `value instanceof this`.
     */
    static isInstance<T extends abstract new (...args: never[]) => unknown>(this: T, value: unknown): value is InstanceType<T> {
        if (typeof this !== 'function') {
            throw new TypeError(
                'isInstance must be called on the class (e.g. `ToolError.isInstance(value)`); for callbacks use `v => ToolError.isInstance(v)`'
            );
        }
        return brandedHasInstance(this, value);
    }

    constructor(message: string, options?: ErrorOptions) {
        super(message, options);
        this.name = 'ToolError';
        stampErrorBrands(this, new.target);
    }
}

/**
 * Context passed to {@linkcode ToolErrorHandler} when `tools/call` catches an error.
 */
export interface ToolErrorContext {
    /** The thrown or rejected value. */
    error: unknown;
    /** Name of the invoked tool. */
    toolName: string;
    /** Raw `arguments` payload from the request (may be unvalidated). */
    args: Record<string, unknown> | undefined;
    /** Request context for the `tools/call` invocation. */
    ctx: ServerContext;
    /** Pipeline stage where the error originated. */
    stage: ToolErrorStage;
}

/**
 * Hook invoked when a `tools/call` invocation fails, before `tools/call`
 * middleware receives the resulting `CallToolResult`.
 *
 * If this hook throws or rejects, the server fails closed and returns a generic
 * `'Internal error'` tool result rather than leaking the raw error.
 */
export type ToolErrorHandler = (context: ToolErrorContext) => CallToolResult | Promise<CallToolResult>;

/**
 * Computes the default client-facing message for a tool error.
 *
 * When `sanitize` is `false` (default), preserves the legacy message-only behavior.
 * When `sanitize` is `true`, only explicit {@linkcode ToolError} instances and
 * client-side `'input_validation'` failures keep their message; `'execution'`
 * and `'output_validation'` failures (including handler-thrown `ProtocolError`s
 * that are not rethrown) return {@linkcode DEFAULT_SANITIZED_TOOL_ERROR_MESSAGE}.
 */
export function defaultToolErrorMessage(error: unknown, stage: ToolErrorStage, sanitize: boolean): string {
    const raw = error instanceof Error ? error.message : String(error);
    if (!sanitize) return raw;
    if (error instanceof ToolError) return error.message;
    if (stage === 'input_validation') return raw;
    return DEFAULT_SANITIZED_TOOL_ERROR_MESSAGE;
}

/**
 * Resolves the `CallToolResult` returned for a caught `tools/call` error.
 *
 * Runs `handler` fail-closed inside a `try/catch`; if the hook itself throws or
 * rejects, logs the failure locally and returns a generic `'Internal error'` result.
 */
export async function resolveToolErrorResult(opts: {
    handler: ToolErrorHandler | undefined;
    context: ToolErrorContext;
    sanitize: boolean;
    createToolError: (message: string) => CallToolResult;
    logger?: SdkLogger;
}): Promise<CallToolResult> {
    if (opts.handler) {
        try {
            return await opts.handler(opts.context);
        } catch (hookError) {
            opts.logger?.warn?.(`onToolError hook failed for tool "${opts.context.toolName}" at stage "${opts.context.stage}"`, hookError);
            return opts.createToolError(DEFAULT_SANITIZED_TOOL_ERROR_MESSAGE);
        }
    }
    return opts.createToolError(defaultToolErrorMessage(opts.context.error, opts.context.stage, opts.sanitize));
}
