import type { CobaltAuthConfig } from "@cobalt27/auth";
import { makeExecutableSchema } from "@graphql-tools/schema";
import { createHandler } from "graphql-sse/lib/use/fetch";
import { makeGraphQLHandler } from "./util";
import { corsifyHeaders, corsifyResponse } from "./cors";
import { buildSdkTarball } from "./sdk";
import { readFileSync } from "fs";

import type { IResolvers } from "@graphql-tools/utils";

let _schema: string | undefined;
let _openapi: Record<string, unknown> | undefined;
let _hasGraphQL: boolean | undefined;
let _ctxFile: any;
let _resolversFile: any;
let _cobaltAuth: any;

if (process.env.COMPILE_TIME) {
} else {
    _ctxFile = require(process.env.COBALT_CTX_PATH!);
    _resolversFile = require(process.env.COBALT_RESOLVERS_PATH!);
    _cobaltAuth = require(process.env.COBALT_AUTH_CONFIG_FILEPATH!);
}

if (!_schema && _hasGraphQL !== false && process.env.COBALT_SCHEMA_PATH) {
    _schema = readFileSync(process.env.COBALT_SCHEMA_PATH, "utf8");
}

let cobaltAuth: CobaltAuthConfig["issuer"] | undefined;
if (!_cobaltAuth) {
    console.log("No `auth.ts` found. No authentication configured.");
} else {
    process.env.COBALT_AUTH_DEV = "true";
    process.env.COBALT_AUTH_CONFIG_FILEPATH =
        process.env.COBALT_AUTH_CONFIG_FILEPATH!;
    const authConfig = _cobaltAuth.default as CobaltAuthConfig;

    const {
        issuer: { cobalt },
    } = authConfig;

    cobaltAuth = {
        oauth: undefined,
        cobalt: (await Promise.resolve(cobalt))!,
    };
}

const port = process.env.COBALT_PORT || process.env.PORT || 4000;

const hasRealGraphQLTypeDefs = (schema?: string): boolean => {
    if (!schema) return false;
    const stripped = schema
        .replace(/"""[\s\S]*?"""/g, "")
        .replace(/"(?:\\.|[^"\\])*"/g, "")
        .replace(/#[^\n]*/g, "");
    if (/\b(?:extend\s+)?type\s+(Mutation|Subscription)\b/.test(stripped)) {
        return true;
    }
    if (/\bextend\s+type\s+Query\b/.test(stripped)) {
        return true;
    }
    const queryMatch = /\btype\s+Query\s*\{([^}]*)\}/.exec(stripped);
    if (!queryMatch) return false;
    const body = queryMatch[1].trim();
    return body.length > 0 && !/^_empty\s*:\s*String$/.test(body);
};

const hasGraphQL = _hasGraphQL ?? hasRealGraphQLTypeDefs(_schema);

const gqlSchema =
    hasGraphQL && _schema
        ? makeExecutableSchema({
              typeDefs: _schema,
              resolvers: (() => {
                  const { createRestApp: _createRestApp, ...gqlResolvers } =
                      _resolversFile as Record<string, unknown>;
                  return gqlResolvers;
              })() as IResolvers<any, any>,
          })
        : undefined;

const ctx = _ctxFile.default as CobaltCtxFactory;
const ctxFactory = async (req: Request) => ({
    headers: req.headers,
    __cobalt: {
        auth: cobaltAuth,
    },
    ...(await ctx({
        oauth: cobaltAuth?.cobalt?.oauth,
        headers: req.headers as any,
    })),
});

const sse =
    gqlSchema &&
    createHandler({
        schema: gqlSchema,
        context: ctxFactory as any,
    });
const graphqlHandler =
    gqlSchema && makeGraphQLHandler(gqlSchema, ctxFactory as any);

const restApp = (
    _resolversFile as {
        createRestApp?: (
            ctxFactory: (req: Request) => Promise<any>,
        ) => {
            fetch: (req: Request) => Promise<Response | undefined>;
        };
    }
).createRestApp?.(ctxFactory);

export const startServer = () => {
    return Bun.serve({
        hostname: "0.0.0.0",
        port: +port!,
        reusePort: true,
        idleTimeout: 0,
        fetch: async (req, httpserver) => {
            const path = new URL(req.url).pathname;
            // handle cors
            if (req.method === "OPTIONS") {
                return new Response("OK", {
                    headers: corsifyHeaders(),
                });
            }

            if (
                graphqlHandler &&
                sse &&
                (path === "/graphql" || path === "/cobalt")
            ) {
                // handle non-sse requests
                if (!req.headers.get("accept")?.includes("text/event-stream")) {
                    try {
                        const resp = await graphqlHandler(req);
                        return new Response(resp.body, {
                            status: resp.status || 200,
                            headers: corsifyHeaders(resp.headers),
                        });
                    } catch (e) {
                        console.error("Error in graphqlHandler", e);
                        return new Response("Internal Server Error", {
                            status: 500,
                        });
                    }
                }

                // For SSE requests, directly return the response from the SSE handler
                // which already contains a proper streaming response
                try {
                    const respWithStream = await sse(req);
                    const stream = respWithStream.body as ReadableStream;
                    const sseHeaders = corsifyHeaders(respWithStream.headers);
                    sseHeaders.set("Content-Type", "text/event-stream");

                    return new Response(stream, {
                        headers: sseHeaders,
                        status: respWithStream.status,
                        statusText: respWithStream.statusText,
                    });
                } catch (e) {
                    console.error("Error in sse", e);
                    return new Response("Internal Server Error", {
                        status: 500,
                    });
                }
            }
            if (
                (gqlSchema || _openapi) &&
                process.env.ENABLE_SDK_INSTALL_ENDPOINT &&
                path.startsWith("/cobalt/sdk")
            ) {
                const origin = req.url.slice(
                    0,
                    req.url.indexOf("/cobalt/sdk"),
                );
                return buildSdkTarball({
                    gqlSchema,
                    openapi: _openapi,
                    origin,
                });
            }

            if (restApp) {
                try {
                    const restResp = await restApp.fetch(req);
                    if (restResp) {
                        return corsifyResponse(restResp);
                    }
                } catch (e) {
                    console.error("Error in restApp", e);
                    return new Response("Internal Server Error", {
                        status: 500,
                    });
                }
            }

            if (cobaltAuth?.cobalt?.authserver) {
                try {
                    return await cobaltAuth.cobalt.authserver.fetch(req);
                } catch (e) {
                    console.error("Error in authserver", e);
                    return new Response("Internal Server Error", {
                        status: 500,
                    });
                }
            }

            return new Response("Not Found", { status: 404 });
        },
    });
};
