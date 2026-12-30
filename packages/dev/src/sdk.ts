import type { GraphQLSchema } from "graphql";
import ts from "typescript";
import tar from "tar-stream";

export const createCombinedSdkEntry = (
    graphqlImportPath: string,
    restImportPath: string,
): string => `import graphqlSdk from "${graphqlImportPath}";
import restSdk from "${restImportPath}";
export * from "${graphqlImportPath}";

type GraphQLSdk = typeof graphqlSdk;
type RestSdk = typeof restSdk;
type RestShortcuts = Omit<RestSdk, "init">;
type GraphQLInitOptions = Parameters<GraphQLSdk["init"]>[0];
type RestInitOptions = Parameters<RestSdk["init"]>[0];

export type CombinedInitOptions = Omit<
    GraphQLInitOptions & RestInitOptions,
    "scalars" | "sseFetchTransform"
> & {
    sseFetchTransform?: GraphQLInitOptions["sseFetchTransform"];
    scalars?: GraphQLInitOptions["scalars"] & RestInitOptions["scalars"];
};

const init = (options: CombinedInitOptions) => {
    graphqlSdk.init(options as GraphQLInitOptions);
    restSdk.init(options as RestInitOptions);
};

const base = ((...args: unknown[]) =>
    (graphqlSdk as (...a: unknown[]) => unknown)(...args)) as unknown as GraphQLSdk;

const sdk = new Proxy(base, {
    get(_target, prop) {
        if (prop === "init") return init;
        if (prop === "rest") return restSdk;
        if (prop === "graphql") return graphqlSdk;
        if (prop in graphqlSdk) {
            return Reflect.get(graphqlSdk, prop, graphqlSdk);
        }
        if (prop in restSdk) {
            return Reflect.get(restSdk, prop, restSdk);
        }
        return undefined;
    },
    has(_target, prop) {
        return (
            prop === "init" ||
            prop === "rest" ||
            prop === "graphql" ||
            prop in graphqlSdk ||
            prop in restSdk
        );
    },
}) as GraphQLSdk &
    RestShortcuts & {
        init: typeof init;
        readonly graphql: GraphQLSdk;
        readonly rest: RestSdk;
    };

export default sdk;
`;

const normalizeMemPath = (filePath: string) => filePath.replace(/^\.?\//, "");

export const compileSdkFilesInMemory = (
    sources: Record<string, string>,
    options: ts.CompilerOptions = {},
) => {
    const memoryFiles = new Map<string, string>();
    const entryFiles: string[] = [];

    for (const [fileName, source] of Object.entries(sources)) {
        const normalized = normalizeMemPath(fileName);
        memoryFiles.set(normalized, source);
        entryFiles.push(normalized);
    }

    const compilerOptions: ts.CompilerOptions = {
        ...options,
        lib: ["lib.dom.d.ts", "lib.dom.iterable.d.ts", "lib.es2022.d.ts"],
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ES2022,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        esModuleInterop: true,
        verbatimModuleSyntax: true,
        resolveJsonModule: true,
        skipLibCheck: true,
        strict: true,
        noImplicitThis: false,
        declaration: true,
        noEmitOnError: false,
    };

    const baseHost = ts.createCompilerHost(compilerOptions);
    const host: ts.CompilerHost = {
        ...baseHost,
        getSourceFile: (fName: string, languageVersion: ts.ScriptTarget) => {
            const content =
                memoryFiles.get(fName) ??
                memoryFiles.get(normalizeMemPath(fName));
            if (content !== undefined) {
                return ts.createSourceFile(fName, content, languageVersion);
            }
            return baseHost.getSourceFile(fName, languageVersion);
        },
        writeFile: (fName, content) => {
            memoryFiles.set(normalizeMemPath(fName), content);
        },
        getCurrentDirectory: () => "",
        directoryExists: (dir) =>
            dir === "" ||
            dir === "/" ||
            dir === "." ||
            (baseHost.directoryExists?.(dir) ?? true),
        fileExists: (fName) =>
            memoryFiles.has(fName) ||
            memoryFiles.has(normalizeMemPath(fName)) ||
            baseHost.fileExists(fName),
        readFile: (fName) =>
            memoryFiles.get(fName) ??
            memoryFiles.get(normalizeMemPath(fName)) ??
            baseHost.readFile(fName),
    };

    const program = ts.createProgram(entryFiles, compilerOptions, host);
    const preEmitDiagnostics = ts.getPreEmitDiagnostics(program);
    const emitResult = program.emit();
    const diagnostics = [...preEmitDiagnostics, ...emitResult.diagnostics];

    const outputs = new Map<string, string>();
    for (const fileName of entryFiles) {
        const jsFileName = fileName.replace(/\.ts$/, ".js");
        const dtsFileName = fileName.replace(/\.ts$/, ".d.ts");
        const js = memoryFiles.get(jsFileName);
        const dts = memoryFiles.get(dtsFileName);
        if (js !== undefined) outputs.set(jsFileName, js);
        if (dts !== undefined) outputs.set(dtsFileName, dts);
    }

    const tsconfig = JSON.stringify(
        {
            include: ["*.ts"],
            compilerOptions: {
                ...compilerOptions,
                lib: ["DOM", "DOM.Iterable", "ES2022"],
                target: Object.entries(ts.ScriptTarget).find(
                    ([, value]) => value === compilerOptions.target!,
                )?.[0],
                module: Object.entries(ts.ModuleKind).find(
                    ([, value]) => value === compilerOptions.module!,
                )?.[0],
                moduleResolution: Object.entries(
                    ts.ModuleResolutionKind,
                ).find(
                    ([, value]) =>
                        value === compilerOptions.moduleResolution!,
                )?.[0],
            },
        },
        null,
        2,
    );

    return { outputs, tsconfig, diagnostics };
};

export const buildSdkTarball = async ({
    gqlSchema,
    openapi,
    origin,
}: {
    gqlSchema?: GraphQLSchema;
    openapi?: Record<string, unknown>;
    origin: string;
}): Promise<Response> => {
    const Samarium = await import("@samarium.sdk/make");

    let gqlSdkContent: string | undefined;
    if (gqlSchema) {
        const sdk = await new Samarium.GraphQLGenerator.Generator(
            Samarium.Flavors.GraphQL.default,
        ).generate({
            schema: gqlSchema,
            options: {},
            authConfig: {
                headerName: "Authorization",
            },
        });
        gqlSdkContent = sdk
            .replaceAll("[AUTH_HEADER_NAME]", "Authorization")
            .replaceAll("[ENDPOINT]", `${origin}/cobalt`);
    }

    let restSdkContent: string | undefined;
    if (openapi) {
        const restSdk = await new Samarium.OpenAPIGenerator.Generator(
            Samarium.Flavors.OpenAPI.default,
        ).generate({
            schema: openapi as any,
            options: {},
            authConfig: {
                headerName: "Authorization",
            },
        });
        restSdkContent = restSdk
            .replaceAll("[AUTH_HEADER_NAME]", "Authorization")
            .replaceAll("[ENDPOINT]", origin);
    }

    const sources: Record<string, string> = {};
    if (gqlSdkContent && restSdkContent) {
        sources["sdk.graphql.ts"] = gqlSdkContent;
        sources["sdk.rest.ts"] = restSdkContent;
        sources["index.ts"] = createCombinedSdkEntry(
            "./sdk.graphql.js",
            "./sdk.rest.js",
        );
    } else if (gqlSdkContent) {
        sources["index.ts"] = gqlSdkContent;
    } else if (restSdkContent) {
        sources["index.ts"] = restSdkContent;
    } else {
        return new Response("Not Found", { status: 404 });
    }

    const { outputs, tsconfig } = compileSdkFilesInMemory(sources);

    const files = new Map<string, Uint8Array>();
    const encoder = new TextEncoder();
    files.set(
        "package/package.json",
        encoder.encode(
            JSON.stringify(
                {
                    name: "cobalt-sdk",
                    version: "1.1.0",
                    type: "module",
                    main: "index.js",
                    types: "index.d.ts",
                },
                null,
                2,
            ),
        ),
    );
    for (const [fileName, content] of outputs.entries()) {
        files.set(`package/${fileName}`, encoder.encode(content));
    }
    files.set("package/tsconfig.json", encoder.encode(tsconfig));

    const pack = tar.pack();
    const chunks: Buffer[] = [];

    pack.on("data", (chunk: unknown) => {
        chunks.push(Buffer.from(chunk as Uint8Array));
    });

    await new Promise<void>((resolve, reject) => {
        pack.on("end", resolve);
        pack.on("error", reject);

        for (const [filePath, content] of files.entries()) {
            const entry = pack.entry(
                {
                    name: filePath,
                    size: content.length,
                },
                (err?: Error | null) => {
                    if (err) {
                        reject(err);
                    }
                },
            );
            if (entry) {
                entry.end(Buffer.from(content));
            }
        }

        pack.finalize();
    });

    const tarballBuffer = Buffer.concat(chunks);
    const gzippedBuffer = Bun.gzipSync(tarballBuffer);

    return new Response(gzippedBuffer, {
        headers: {
            "Content-Type": "application/gzip",
            "Content-Disposition": `attachment; filename="cobalt-sdk-1.0.0.tar.gz"`,
            "Content-Length": gzippedBuffer.length.toString(),
        },
    });
};
