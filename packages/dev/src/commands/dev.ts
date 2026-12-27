/// <reference types="@cobalt27/runtime/types/runtime.d.ts" />

import { Command } from "commander";
import type { AuthorizationState } from "@openauthjs/openauth/issuer";
import { createHandler } from "graphql-sse/lib/use/fetch";
import type { Server } from "bun";
import type { BunWebSocketData } from "hono/bun";

// strange work around
import { makeGraphQLHandler } from "../util-2";
import { corsifyHeaders, corsifyResponse } from "../cors";
import { buildSdkTarball } from "../sdk";

import { findOperationsDir, initializeAndCompile } from "./shared";
import path from "path";
import { watch } from "fs/promises";

type CobaltAuthConfig = import("@cobalt27/auth").CobaltAuthConfig;

export const devCommand = (program: Command) => {
    const devCmd = program
        .command("dev")
        .description("Start the development server")
        .option("--dir <dir>", "Directory to search for operation endpoints")
        .option("--sdk-out <path>", "Custom path to save the samarium-sdk to")
        .option("-p, --port <port>", "Port to run the server on", "4000")
        .option("--pretty", "Format the output graphql/openapi schema", true)
        .action(async (options) => {
            const dir = findOperationsDir(options.dir);
            if (!dir) {
                console.error(
                    `Directory (${options.dir}) not found, could not find operations.`,
                );
                process.exit(1);
            }

            const serverDir = path.resolve(dir!, "..");

            const startDev = async (prevServer?: Server<BunWebSocketData>) => {
                let authserver:
                    | import("hono/tiny").Hono<
                        {
                            Variables: {
                                authorization: AuthorizationState;
                            };
                        },
                        {},
                        "/auth"
                    >
                    | undefined;
                let cobaltAuth: CobaltAuthConfig["issuer"];

                let {
                    ctxFile,
                    gqlSchema,
                    openapi,
                    resolversPath,
                    writeGqlSchemaOut,
                    writeOpenapiSchemaOut,
                    writeTypesOut,
                    writeSdkOut,
                    writeRestSdkOut,
                } = await initializeAndCompile(
                    options,
                    async (authConfigFile) => {
                        process.env.COBALT_AUTH_DEV = "true";
                        process.env.COBALT_AUTH_CONFIG_FILEPATH =
                            authConfigFile!;

                        if (require.cache[authConfigFile!]) {
                            delete require.cache[authConfigFile!];
                        }
                        const authConfig = (
                            require(authConfigFile!) as {
                                default: CobaltAuthConfig;
                            }
                        ).default;

                        const {
                            issuer: { cobalt },
                        } = authConfig;

                        cobaltAuth = {
                            oauth: undefined,
                            cobalt: (await Promise.resolve(cobalt))!,
                        };
                        authserver = cobaltAuth?.cobalt?.authserver;
                    },
                );

                await Promise.all([
                    writeGqlSchemaOut(),
                    writeOpenapiSchemaOut(),
                    writeTypesOut(),
                    writeSdkOut(),
                    writeRestSdkOut(),
                ]);

                if (require.cache[ctxFile]) {
                    delete require.cache[ctxFile];
                }
                const ctx = (
                    require(ctxFile) as {
                        default: CobaltCtxFactory;
                    }
                ).default;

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
                    gqlSchema &&
                    makeGraphQLHandler(gqlSchema, ctxFactory as any);

                if (require.cache[resolversPath]) {
                    delete require.cache[resolversPath];
                }
                const resolvers = require(resolversPath) as {
                    createRestApp?: (
                        ctxFactory: (req: Request) => Promise<any>,
                    ) => {
                        fetch: (req: Request) => Promise<Response | undefined>;
                    };
                };
                const restApp = resolvers.createRestApp?.(ctxFactory);

                const fetchFn: (
                    this: Server<BunWebSocketData>,
                    req: Request,
                ) => Promise<Response> = async (req) => {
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
                        if (
                            !req.headers
                                .get("accept")
                                ?.includes("text/event-stream")
                        ) {
                            const resp = await graphqlHandler(req);
                            return new Response(resp.body, {
                                status: resp.status || 200,
                                headers: corsifyHeaders(resp.headers),
                            });
                        }

                        // For SSE requests, directly return the response from the SSE handler
                        // which already contains a proper streaming response
                        const respWithStream = await sse(req);
                        const stream = respWithStream.body as ReadableStream;
                        const sseHeaders = corsifyHeaders(
                            respWithStream.headers,
                        );
                        sseHeaders.set("Content-Type", "text/event-stream");

                        return new Response(stream, {
                            headers: sseHeaders,
                            status: respWithStream.status,
                            statusText: respWithStream.statusText,
                        });
                    }

                    if (
                        (gqlSchema || openapi) &&
                        path.startsWith("/cobalt/sdk")
                    ) {
                        const origin = req.url.slice(
                            0,
                            req.url.indexOf("/cobalt/sdk"),
                        );
                        return buildSdkTarball({
                            gqlSchema,
                            openapi,
                            origin,
                        });
                    }

                    if (restApp) {
                        const restResp = await restApp.fetch(req);
                        if (restResp) {
                            return corsifyResponse(restResp);
                        }
                    }

                    if (authserver) {
                        return await authserver.fetch(req);
                    }

                    return new Response("Not Found", { status: 404 });
                };

                if (prevServer) {
                    prevServer.reload({
                        fetch: fetchFn,
                    });
                } else {
                    const httpServer = Bun.serve({
                        port: +options.port,
                        idleTimeout: 0,
                        fetch: fetchFn,
                        reusePort: true,
                    });
                    console.log(`🚀  Server ready at: ${httpServer.url}`);
                    return httpServer;
                }

                return prevServer;
            };

            let httpServer: Server<BunWebSocketData> | undefined;
            httpServer = await startDev();
            console.log("🔍 Watching for changes...");

            const watcher = watch(serverDir, { recursive: true });
            const md5hashes = new Map<string, string>();
            for await (const event of watcher) {
                if (event.filename) {
                    const changedFile = Bun.resolveSync(
                        `./${event.filename}`,
                        serverDir,
                    );
                    const fileContent = await Bun.file(changedFile).text();
                    const md5hash = (
                        await Bun.MD5.hash(fileContent)
                    ).toString();
                    if (md5hash !== md5hashes.get(changedFile)) {
                        md5hashes.set(changedFile, md5hash);
                        console.log(
                            `🔍 Detected ${event.eventType} in ${event.filename}`,
                        );
                    } else {
                        continue;
                    }

                    if (require.cache[changedFile]) {
                        delete require.cache[changedFile];
                    }
                    httpServer = await startDev(httpServer);
                }
            }
        });

    return devCmd;
};
