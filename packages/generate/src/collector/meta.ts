import path from "path";
import * as ts from "typescript";
import { Collector } from ".";
import type {
    FieldMeta,
    ParameterMeta,
    SchemaMeta,
    TypeMeta,
    OperationMeta,
    CodegenOptions,
    OperationType,
    RESTBinaryKind,
    RESTSpecialType,
} from "./types";
import { HTTP_METHODS, isHttpMethod, isRESTBinaryKind } from "./types";
export {
    type FieldMeta,
    type SchemaMeta,
    type TypeMeta,
    type ParameterMeta,
    type OperationMeta,
    type CodegenOptions,
};

import fs_module from "fs";
import { Glob } from "bun";
import { createProgram } from "./util";
import {
    addNewEntriesOnly,
    parseTypeString,
    type ParsedTypeStringMetadata,
} from "./parser";

const camelCase = (parts: string[]) => {
    return parts
        .flatMap((part) => part.split("-"))
        .flatMap((part) => part.split(" "))
        .map((part, index) =>
            index === 0 ? part : part.charAt(0).toUpperCase() + part.slice(1),
        )
        .join("");
};

const OPERATION_NAMES = [
    "Query",
    "Mutation",
    "Subscription",
    ...HTTP_METHODS,
] as const;

const RE_OPERATION_TYPE = new RegExp(
    `export\\s+(?:async\\s+)?function(?:\\s*\\*)?\\s+(${OPERATION_NAMES.join("|")})\\b(?=\\s*[<(])`,
    "g",
);

const REST_SPECIAL_NAMES = new Set<RESTSpecialType>([
    "File",
    "Blob",
    "Uint8Array",
    "ArrayBuffer",
    "Response",
]);

const BINARY_UNION_PRIORITY: readonly RESTBinaryKind[] = [
    "File",
    "Blob",
    "Uint8Array",
    "ArrayBuffer",
];

const isRestOperationPath = (path: string[]): boolean => {
    const root = path[0] ?? "";
    return HTTP_METHODS.some((m) => root.startsWith(`${m}::`));
};

const detectSingleRESTSpecial = (
    tsType: ts.Type,
    checker: ts.TypeChecker,
    includeVoid: boolean,
): RESTSpecialType | undefined => {
    if (
        includeVoid &&
        (tsType.flags & (ts.TypeFlags.Void | ts.TypeFlags.Undefined)) !== 0
    ) {
        return "void";
    }
    const symName = tsType.symbol?.name ?? tsType.aliasSymbol?.name;
    if (symName && REST_SPECIAL_NAMES.has(symName as RESTSpecialType)) {
        return symName as RESTSpecialType;
    }
    const str = checker.typeToString(tsType);
    if (str === "Uint8Array" || str.startsWith("Uint8Array<")) {
        return "Uint8Array";
    }
    return undefined;
};

const detectRESTSpecialType = (
    tsType: ts.Type,
    checker: ts.TypeChecker,
    includeVoid: boolean,
): { kind: RESTSpecialType; tsTypeName: string } | undefined => {
    const single = detectSingleRESTSpecial(tsType, checker, includeVoid);
    if (single) {
        return { kind: single, tsTypeName: single };
    }
    if (tsType.isUnion() && tsType.types.length > 0) {
        const members = tsType.types.map((t) =>
            detectSingleRESTSpecial(t, checker, false),
        );
        if (members.every((m): m is RESTBinaryKind => isRESTBinaryKind(m))) {
            const unique = [...new Set(members)];
            const preferred =
                BINARY_UNION_PRIORITY.find((k) => unique.includes(k)) ??
                unique[0]!;
            return {
                kind: preferred,
                tsTypeName: unique.join(" | "),
            };
        }
    }
    return undefined;
};

const unwrapExpression = (expr: ts.Expression): ts.Expression => {
    let current = expr;
    while (
        ts.isAsExpression(current) ||
        ts.isSatisfiesExpression(current) ||
        ts.isParenthesizedExpression(current) ||
        ts.isTypeAssertionExpression(current)
    ) {
        current = current.expression;
    }
    return current;
};

const readPropertyName = (name: ts.PropertyName): string | undefined => {
    if (
        ts.isIdentifier(name) ||
        ts.isStringLiteral(name) ||
        ts.isNoSubstitutionTemplateLiteral(name)
    ) {
        return name.text;
    }
    return undefined;
};

const readStaticStringLiteral = (expr: ts.Expression): string | undefined => {
    const unwrapped = unwrapExpression(expr);
    if (
        ts.isStringLiteral(unwrapped) ||
        ts.isNoSubstitutionTemplateLiteral(unwrapped)
    ) {
        const value = unwrapped.text.trim();
        return value || undefined;
    }
    return undefined;
};

const readStaticNumberLiteral = (expr: ts.Expression): number | undefined => {
    const unwrapped = unwrapExpression(expr);
    if (ts.isNumericLiteral(unwrapped)) {
        return Number(unwrapped.text);
    }
    return undefined;
};

const extractContentTypeFromHeadersExpr = (
    expr: ts.Expression,
): string | undefined => {
    const unwrapped = unwrapExpression(expr);

    // `{ "Content-Type": "text/csv; charset=utf-8" }`
    if (ts.isObjectLiteralExpression(unwrapped)) {
        for (const prop of unwrapped.properties) {
            if (!ts.isPropertyAssignment(prop)) continue;
            const key = readPropertyName(prop.name);
            if (key?.toLowerCase() === "content-type") {
                return readStaticStringLiteral(prop.initializer);
            }
        }
        return undefined;
    }

    // `[["Content-Type", "text/csv"]]`
    if (ts.isArrayLiteralExpression(unwrapped)) {
        for (const elem of unwrapped.elements) {
            const pair = unwrapExpression(elem);
            if (
                !ts.isArrayLiteralExpression(pair) ||
                pair.elements.length < 2
            ) {
                continue;
            }
            const k = readStaticStringLiteral(pair.elements[0]!);
            if (k?.toLowerCase() === "content-type") {
                return readStaticStringLiteral(pair.elements[1]!);
            }
        }
        return undefined;
    }

    // `new Headers({ "Content-Type": "..." })` or `new Headers([["Content-Type", "..."]])`
    if (
        ts.isNewExpression(unwrapped) &&
        ts.isIdentifier(unwrapped.expression) &&
        unwrapped.expression.text === "Headers" &&
        unwrapped.arguments?.length
    ) {
        return extractContentTypeFromHeadersExpr(unwrapped.arguments[0]!);
    }

    return undefined;
};

const extractContentTypeFromResponseExpr = (
    expr: ts.Expression,
): { status: number; mediaType?: string } | undefined => {
    const unwrapped = unwrapExpression(expr);
    if (
        !ts.isNewExpression(unwrapped) ||
        !ts.isIdentifier(unwrapped.expression) ||
        unwrapped.expression.text !== "Response"
    ) {
        return undefined;
    }
    const initArg = unwrapped.arguments?.[1];
    if (!initArg) {
        return { status: 200 };
    }
    const init = unwrapExpression(initArg);
    if (!ts.isObjectLiteralExpression(init)) {
        return { status: 200 };
    }
    let status = 200;
    let rawCt: string | undefined;
    for (const prop of init.properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        const key = readPropertyName(prop.name);
        if (key === "status") {
            const parsed = readStaticNumberLiteral(prop.initializer);
            if (parsed !== undefined) status = parsed;
        } else if (key === "headers") {
            rawCt = extractContentTypeFromHeadersExpr(prop.initializer);
        }
    }
    const mediaType = rawCt
        ? rawCt.split(";")[0]!.trim().toLowerCase()
        : undefined;
    return { status, mediaType: mediaType || undefined };
};

/**
 * Inspect an exported REST verb function for 2xx `return new Response(...)`
 * statements with a literal `Content-Type` header so OpenAPI can publish the
 * exact media type without needing a separate `__rest` export.
 */
const inferResponseContentType = (
    sourceFile: ts.SourceFile,
    operationType: OperationType,
): string | undefined => {
    if (!isHttpMethod(operationType)) return undefined;

    let fnBody: ts.Block | undefined;
    for (const stmt of sourceFile.statements) {
        if (
            ts.isFunctionDeclaration(stmt) &&
            stmt.name?.text === operationType &&
            stmt.modifiers?.some(
                (m) => m.kind === ts.SyntaxKind.ExportKeyword,
            ) &&
            stmt.body
        ) {
            fnBody = stmt.body;
            break;
        }
    }
    if (!fnBody) return undefined;

    const mediaTypes = new Set<string>();
    const visit = (node: ts.Node) => {
        // Do not descend into nested functions / arrows
        if (
            ts.isFunctionDeclaration(node) ||
            ts.isFunctionExpression(node) ||
            ts.isArrowFunction(node) ||
            ts.isMethodDeclaration(node)
        ) {
            return;
        }
        if (ts.isReturnStatement(node) && node.expression) {
            const info = extractContentTypeFromResponseExpr(node.expression);
            if (
                info &&
                info.status >= 200 &&
                info.status < 300 &&
                info.mediaType
            ) {
                mediaTypes.add(info.mediaType);
            }
            return;
        }
        ts.forEachChild(node, visit);
    };
    ts.forEachChild(fnBody, visit);

    return mediaTypes.size === 1 ? [...mediaTypes][0] : undefined;
};

const makeHelperTypes = (
    filename: string,
    operationsDir: string,
    typesDir?: string,
) => {
    const fileIsOperation = filename.startsWith(operationsDir);
    const fileIsType = typesDir && filename.startsWith(typesDir);

    if (fileIsOperation) {
        const opsEntries = OPERATION_NAMES.map(
            (n) =>
                `${n}: Extract<exportedKeys, "${n}"> extends "${n}" ? typeof F["${n}"] : never;`,
        ).join("\n            ");
        const opAliases = OPERATION_NAMES.map(
            (n) =>
                `type ${n}Op = Ops["${n}"];
        type ${n}Args = Parameters<${n}Op>;
        type ${n}Ret = Awaited<ReturnType<${n}Op>> extends AsyncGenerator<infer T, any, any> ? T : Awaited<ReturnType<${n}Op>>;`,
        ).join("\n        ");
        const resolverTypes = OPERATION_NAMES.map(
            (n) =>
                `type ${n}RESOLVER = {
            args: ${n}Args;
            return: ${n}Ret;
            __typename: __typename;
        };`,
        ).join("\n        ");

        return `
        /// <reference types="@cobalt27/runtime" />
        import type * as F from "${filename.replace(
            "._cobalt_generator_types.ts",
            "",
        )}";
        
        type exportedKeys = keyof typeof F;
        type Ops = {
            ${opsEntries}
        }

        ${opAliases}

        type __typename = Extract<exportedKeys, "__typename"> extends "__typename"
            ? typeof F.__typename
            : never;

        ${resolverTypes}
        `;
    } else if (fileIsType) {
        return `
        /// <reference types="@cobalt27/runtime" />
        import type * as F from "${filename.replace(
            "._cobalt_generator_types.ts",
            "",
        )}";
        
        type exportedKeys = keyof typeof F;
        type fieldsFuncs = {
            [f in exportedKeys]: (typeof F)[f] extends (...args: any[]) => any
                ? (typeof F)[f]
                : never;
        };
        type FilterKeysWithNever<T> = {
            [k in keyof T]: T[k] extends never ? never : k;
        }[keyof T];

        type FIELDS = {
            args: {
                [k in FilterKeysWithNever<fieldsFuncs>]: Parameters<fieldsFuncs[k]>;
            };
            returns: {
                [k in FilterKeysWithNever<fieldsFuncs>]: Awaited<ReturnType<fieldsFuncs[k]>>;
            };
        };

        `;
    }
    return "";
};

export const gatherMetaFromOperationsDir = async (
    operationsDir: string,
    options: CodegenOptions,
    collector: Collector,
): Promise<SchemaMeta> => {
    operationsDir = path.resolve(operationsDir);
    const serverDir = path.resolve(operationsDir, "..");
    const typesDir = path.join(serverDir, "types");

    if (
        options.operationFilesGlob &&
        !options.operationFilesGlob.endsWith("*.ts")
    ) {
        console.error(
            `operationFilesGlob must end with *.ts, got: ${options.operationFilesGlob}`,
        );
        process.exit(1);
    }
    if (options.typeFilesGlob && !options.typeFilesGlob.endsWith("*.ts")) {
        console.error(
            `typeFilesGlob must end with *.ts, got: ${options.typeFilesGlob}`,
        );
        process.exit(1);
    }

    const operationFiles = new Glob(
        `${operationsDir}/${options.operationFilesGlob ?? "**/*.ts"}`,
    );
    const files = [...operationFiles.scanSync()].filter(Boolean) as string[];

    const typeFiles = new Glob(
        `${typesDir}/${options.typeFilesGlob ?? "**/*.ts"}`,
    );
    if (fs_module.existsSync(typesDir)) {
        try {
            files.push(...typeFiles.scanSync());
        } catch (e) {}
    }

    const notResolvableModules: {
        moduleName: string;
        fromPath?: string;
    }[] = [];

    const program = createProgram(
        files,
        serverDir,
        (fileName) => makeHelperTypes(fileName, operationsDir, typesDir),
        (error) => {
            const message = error.message;
            if (
                message.includes("Cannot find module") ||
                message.includes("Cannot find package")
            ) {
                const [_, __, ___, moduleName, fromPath]: string[] =
                    message.match(
                        /(.*?)(Cannot find module|Cannot find package) '([^']+)' from '([^']+)(.*)/,
                    ) ?? [];
                if (
                    moduleName &&
                    fromPath &&
                    ![".cobalt/auth/oauth", ".cobalt/auth/sdk"].includes(
                        moduleName,
                    ) &&
                    !fromPath.endsWith("$$types/index.ts") &&
                    !fromPath.includes("node_modules/@types/node") &&
                    !fromPath.includes("node_modules/bun-types")
                ) {
                    notResolvableModules.push({ moduleName, fromPath });
                }
            } else if (message.includes("No such built-in module:")) {
                const [_, __, moduleName]: string[] =
                    message.match(/(.*?)No such built-in module: (.*)$/) ?? [];

                if (moduleName && !moduleName.includes("node:")) {
                    notResolvableModules.push({
                        moduleName,
                    });
                }
            } else {
                console.error(error);
            }
        },
    );

    return await gatherMetaFromFiles(
        files,
        operationsDir,
        typesDir,
        options,
        collector,
        program,
        notResolvableModules,
    );
};

export const gatherMetaFromFiles = async (
    files: string[],
    operationsDir: string,
    typesDir: string,
    options: CodegenOptions,
    collector: Collector,
    program?: ts.Program,
    notResolvableModules?: {
        moduleName: string;
        fromPath?: string;
    }[],
    fs?: {
        readFileSync:
            | ((path: string, encoding?: string) => string)
            | typeof fs_module.readFileSync;
        existsSync: (path: string) => boolean | typeof fs_module.existsSync;
    },
): Promise<SchemaMeta> => {
    fs = fs ?? {
        readFileSync: fs_module.readFileSync,
        existsSync: fs_module.existsSync,
    };

    const serverDir = path.resolve(operationsDir, "..");

    notResolvableModules = notResolvableModules ?? [];
    if (!program) {
        program = createProgram(
            files,
            serverDir,
            (fileName) => makeHelperTypes(fileName, operationsDir, typesDir),
            (error) => {
                const message = error.message;
                if (
                    message.includes("Cannot find module") ||
                    message.includes("Cannot find package")
                ) {
                    const [_, __, ___, moduleName, fromPath]: string[] =
                        message.match(
                            /(.*?)(Cannot find module|Cannot find package) '([^']+)' from '([^']+)(.*)/,
                        ) ?? [];
                    if (
                        moduleName &&
                        fromPath &&
                        ![".cobalt/auth/oauth", ".cobalt/auth/sdk"].includes(
                            moduleName,
                        ) &&
                        !fromPath.endsWith("$$types/index.ts") &&
                        !fromPath.includes("node_modules/@types/node") &&
                        !fromPath.includes("node_modules/bun-types")
                    ) {
                        notResolvableModules.push({ moduleName, fromPath });
                    }
                } else if (message.includes("No such built-in module:")) {
                    const [_, __, moduleName]: string[] =
                        message.match(/(.*?)No such built-in module: (.*)$/) ??
                        [];

                    if (moduleName && !moduleName.includes("node:")) {
                        notResolvableModules.push({
                            moduleName,
                        });
                    }
                } else {
                    console.error(error);
                }
            },
        );
    }
    const checker = program.getTypeChecker();

    const meta: SchemaMeta = {
        types: [],
        operations: [],
        customScalars: [],

        extendedTypes: [],
    };
    const collectRenamedTypes = new Map<string, string>();
    const corruptedResolvers: {
        resolverName: string;
        error: string;
    }[] = [];
    const corruptedTypes: {
        typeName: string;
        error: string;
    }[] = [];

    for (const file of files) {
        const originalSourceFile = program.getSourceFile(file);
        if (!originalSourceFile) continue;

        const content = fs.readFileSync(file, "utf-8");

        const fileType: "operation" | "type" | "unknown" = file.startsWith(
            operationsDir,
        )
            ? "operation"
            : file.startsWith(typesDir)
              ? "type"
              : "unknown";

        if (fileType === "unknown") continue;
        if (fileType === "operation") {
            const operationTypes = new Set(
                [...content.matchAll(RE_OPERATION_TYPE)].map(
                    (m) => m[1] as OperationType,
                ),
            );

            if (!operationTypes.size) continue;

            const sourceFile = program.getSourceFile(
                `${file}._cobalt_generator_types.ts`,
            );
            if (!sourceFile) continue;

            const namespacingArray = file
                .replace(operationsDir, "")
                .split("/")
                .slice(0, -1)
                .filter(Boolean);
            const filename = file.split(path.sep).pop()!;

            const symbols = checker.getSymbolsInScope(
                sourceFile!.endOfFileToken,
                ts.SymbolFlags.All,
            );

            for (const operationType of operationTypes) {
                const resolverTypeName = `${operationType}RESOLVER`;
                const resolverName = `${operationType}::${file.replace(".ts", "")}`;
                const resolverSymbol = symbols.find(
                    (s) => s.name === resolverTypeName,
                )!;
                const resolverType =
                    checker.getDeclaredTypeOfSymbol(resolverSymbol);

                let resolverMeta: TypeMeta | undefined;
                try {
                    resolverMeta = gatherMetaForType(
                        "",
                        { type: resolverType, symbol: resolverSymbol },
                        {
                            checker,
                            sourceFile,
                            rawCodeSourceFile: originalSourceFile,
                        },
                        collector,
                        collectRenamedTypes,
                        [`${resolverName}:`],
                    );
                } catch (e) {
                    collector.removeType(resolverTypeName);
                    collector.removeType(`${resolverTypeName}!`);

                    console.error(e);
                    console.error(`${resolverName} is not a valid resolver`);
                    continue;
                }

                collector.removeType(resolverTypeName);
                collector.removeType(`${resolverTypeName}!`);

                resolverMeta.name = resolverName;
                collector.addType(resolverMeta);

                const args = resolverMeta.fields.find((f) => f.name === "args");
                const ret = resolverMeta.fields.find(
                    (f) => f.name === "return",
                );

                if (!args || !ret) {
                    corruptedResolvers.push({
                        resolverName,
                        error: `Resolver ${resolverName} has no args or return type, there's something going veery wrong here!\nYour file '${originalSourceFile.fileName}' has no effect on the schema.`,
                    });
                    continue;
                }

                const __typename = resolverMeta.fields.find(
                    (f) => f.name === "__typename",
                );

                if (__typename && __typename.type.isEnum) {
                    const rawTypeName = __typename.type.enumValues[0].name;

                    const finalTypeName =
                        Array(ret.type.isList).fill("[").join("") +
                        rawTypeName +
                        Array(ret.type.isList).fill("]").join("");

                    const ref = [...resolverMeta.path, "return"].join(".");
                    collector.removeType(__typename.type.name);
                    collector.removeTypeReference(ret.type.name, ref);
                    collector.typeReferences.forEach((refs, typeNames) => {
                        if (refs.includes(ref)) {
                            collector.removeTypeReference(typeNames, ref);
                        }
                    });

                    collectRenamedTypes.set(ret.type.name, finalTypeName);
                    collector.addTypeReference(
                        finalTypeName,
                        [...resolverMeta.path, "return"].join("."),
                    );

                    // collector.removeType(ret.type.name);
                    ret.type.name = finalTypeName;
                    collector.addType(ret.type);

                    if (ret.type.isList) {
                        collector.addType({
                            ...ret.type,
                            isList: 0,
                            name: rawTypeName,
                        });
                    }
                }

                const pathSegments = [
                    ...namespacingArray,
                    filename === "index.ts"
                        ? ""
                        : filename.replace(/\.ts$/, ""),
                ].filter(Boolean);

                const inferredResponseMediaType = isHttpMethod(operationType)
                    ? inferResponseContentType(
                          originalSourceFile,
                          operationType,
                      )
                    : undefined;

                meta.operations.push({
                    file: file,
                    operation: operationType,
                    name: camelCase(pathSegments),
                    description: checker
                        .getSymbolsInScope(
                            originalSourceFile!.endOfFileToken,
                            ts.SymbolFlags.All,
                        )
                        .find((s) => s.name === operationType)!
                        .getDocumentationComment(checker)
                        .map((part) => part.text)
                        .join(""),
                    args: args?.type.fields ?? [],
                    type: ret.type,
                    rest: isHttpMethod(operationType)
                        ? {
                              method: operationType,
                              path: `/${pathSegments.join("/")}`,
                              ...(inferredResponseMediaType
                                  ? { inferredResponseMediaType }
                                  : {}),
                          }
                        : undefined,
                });

                if (options.onFileCollected) {
                    await options.onFileCollected(
                        file,
                        meta.operations[meta.operations.length - 1],
                        "operation",
                    );
                }
            }
        }
        if (fileType === "type") {
            const typeName = file.split(path.sep).pop()!.replace(".ts", "");

            const sourceFile = program.getSourceFile(
                `${file}._cobalt_generator_types.ts`,
            );
            if (!sourceFile) continue;

            const symbols = checker.getSymbolsInScope(
                sourceFile!.endOfFileToken,
                ts.SymbolFlags.All,
            );

            const resolverSymbol = symbols.find((s) => s.name === "FIELDS")!;
            const resolverType =
                checker.getDeclaredTypeOfSymbol(resolverSymbol);
            const resolverMeta = gatherMetaForType(
                "",
                { type: resolverType, symbol: resolverSymbol },
                { checker, sourceFile, rawCodeSourceFile: originalSourceFile },
                collector,
                collectRenamedTypes,
                [`${typeName}:`],
            );

            collector.removeType("FIELDS");
            collector.removeType("FIELDS!");

            const typeMeta = collector.getType(typeName);

            if (!typeMeta) {
                corruptedTypes.push({
                    typeName,
                    error: `Could not find '${typeName}' in collector. Only types can be extended, that were annotated using an 'export const __typename = ....' statement in the operation.\nYour file '${originalSourceFile.fileName}' has no effect on the schema.`,
                });
                continue;
            } else if (!typeMeta.isObject) {
                corruptedTypes.push({
                    typeName,
                    error: `Right now only ObjectTypes can be extended. '${typeName}' is: isScalar=${typeMeta.isScalar}, isEnum=${typeMeta.isEnum}, isUnion=${typeMeta.isUnion}. tsTypeName=${typeMeta.tsTypeName}\nYour file '${originalSourceFile.fileName}' has no effect on the schema.`,
                });
                continue;
            }

            const args = resolverMeta.fields.find((f) => f.name === "args")!;
            const rets = resolverMeta.fields.find((f) => f.name === "returns")!;

            for (const field of rets.type.fields) {
                const fieldName = field.name;

                const argsForField = args.type.inputFields.find(
                    (f) => f.name === fieldName,
                )?.type?.fields;

                if (argsForField?.length) {
                    field.args = argsForField.map((af) => ({
                        name: af.name,
                        description: af.description,
                        type: af.type,
                        index: af.index,
                    }));
                }

                typeMeta.fields.push(field);
            }

            collector.removeType(args.type.name);
            collector.removeType(rets.type.name);

            meta.extendedTypes.push(typeMeta);

            if (options.onFileCollected) {
                await options.onFileCollected(file, typeMeta, "type");
            }
        }
    }

    // ======= post-processing =======
    const makeFriendlyNameWithArray = (
        isList: number,
        name: string,
        nameIsWithoutListBrackets: boolean = false,
    ) => {
        const friendlyNameWithoutListBrackets = nameIsWithoutListBrackets
            ? name
            : makeProtocolFriendlyName(
                  isList ? name.slice(isList, -isList) : name,
                  collectRenamedTypes,
              );
        return `${Array(isList)
            .fill("[")
            .join("")}${friendlyNameWithoutListBrackets}${Array(isList)
            .fill("]")
            .join("")}`;
    };

    for (const [typeName, references] of collector.typeReferences.entries()) {
        const type = collector.getType(typeName);
        if (!type || references.length === 0) continue;

        if (!type.scalarTSType) {
            if (type.isUnion) {
                type.scalarTSType = type.possibleTypes
                    .map((t) =>
                        t.tsType!.aliasSymbol
                            ? `${makeProtocolFriendlyName(
                                  t.name,
                                  collectRenamedTypes,
                                  ["[", "]"],
                              ).replaceAll(
                                  /\[|\]/g,
                                  "",
                              )}${Array(t.isList).fill("[]").join("")}`
                            : t.tsTypeName,
                    )
                    .join(" | ");
            } else if (type.isScalar) {
                type.scalarTSType = type.tsTypeName;
            } else if (type.isEnum && type.enumValues.length === 1) {
                type.scalarTSType = type.enumValues[0].type.tsTypeName;
            } else {
                type.scalarTSType = type.tsType!.aliasSymbol
                    ? makeProtocolFriendlyName(
                          type.tsTypeName!,
                          collectRenamedTypes,
                      )
                    : type.tsTypeName;
            }
        }

        let countReferences = references.length;
        let parentType = type.parentType;
        const pathToRoot = [];
        while (parentType) {
            pathToRoot.push(parentType.name);
            const parentTypeReferences = collector.typeReferences.get(
                parentType.name,
            );
            if (parentTypeReferences) {
                countReferences += parentTypeReferences.length;
            }
            parentType = parentType.parentType;
        }

        const isNotReusedType = countReferences === 1;
        let name: string;
        if (
            isNotReusedType &&
            !type.isScalar &&
            pathToRoot.length <= 2 &&
            false // the renaming causes strange behavior in some cases, it results in many types having the same name
            // maybe because there's a union or so
        ) {
            const makeNameFromReference = (reference: string) => {
                const [operationType, filePathAndTypePath] =
                    reference.split("::");
                const [filePath, typePathStr] = filePathAndTypePath.split(":.");
                const typePath = typePathStr.split(".");
                const resolverName = filePath.split("/").pop()!;
                return `${resolverName}${typePath
                    .slice(0, 2)
                    .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
                    .join("")}`;
            };

            // const fromArgs = makeNameFromReference(
            //     references.find((r) => r.includes(":.args"))!
            // );
            // const fromReturn = makeNameFromReference(
            //     references.find((r) => r.includes(":.return"))!
            // );

            name = makeFriendlyNameWithArray(
                type.isList,
                makeNameFromReference(references[0]),
                true,
            );
        } else {
            name = typeName;
        }

        type.name = collectRenamedTypes.get(typeName) ?? name;

        meta.types.push(type);
    }

    for (const [typeName, typeMeta] of collector.types.entries()) {
        if (typeMeta.isEnum && typeMeta.enumValues.length === 1) {
            typeMeta.name = `Constant_${typeMeta.enumValues[0].name}`;
        } else if (typeMeta.isUnion) {
            if (
                !typeMeta.name ||
                (typeMeta.name &&
                    (typeMeta.name.includes(" ") ||
                        typeMeta.name.includes("|")))
            ) {
                typeMeta.name = `${typeMeta.possibleTypes
                    .map((t) => t.name.replaceAll("!", ""))
                    .join("Or")}`;
            }
        }

        typeMeta.name = makeFriendlyNameWithArray(
            typeMeta.isList,
            typeMeta.name,
        );
    }

    const typeNames = new Set(meta.types.map((t) => t.name));
    // rename types in scalarTSType to match with the renamed types
    for (const type of meta.types) {
        for (const [
            originalTypeName,
            renamedTypeName,
        ] of collectRenamedTypes.entries()) {
            if (
                !type.scalarTSTypeIsFinal &&
                type.scalarTSType?.includes(originalTypeName) &&
                !typeNames.has(originalTypeName)
            ) {
                let replaced = type.scalarTSType!.replaceAll(
                    originalTypeName,
                    `${renamedTypeName}${type.isInput ? "Input" : ""}`,
                );
                type.scalarTSType = replaced;
            }
        }
    }

    // ======= post-processing =======

    if (notResolvableModules.length > 0) {
        const uniqueNotResolvableModules = notResolvableModules.reduce(
            (acc, m) => {
                acc[m.moduleName] = m;
                return acc;
            },
            {} as Record<string, { moduleName: string; fromPath?: string }>,
        );

        const yellow = "\x1b[33m";
        const reset = "\x1b[0m";
        console.warn(`${yellow}--------------------------------${reset}`);

        for (const [moduleName, m] of Object.entries(
            uniqueNotResolvableModules,
        )) {
            console.warn(
                `${yellow}Could not resolve the following module: ${moduleName} from '${m.fromPath?.includes("node_modules") ? m.fromPath.split("node_modules/").pop() : m.fromPath?.replace(path.resolve(serverDir, ".."), "")}'`,
            );
        }
        console.warn(
            `${yellow}You can most likely ignore these, but some types might have defaulted to 'any' instead of the correct type.${reset}`,
        );
        console.warn(`${yellow}--------------------------------${reset}`);
    }

    if (corruptedResolvers.length > 0) {
        const corruptedResolversNames = corruptedResolvers.reduce(
            (acc, r) => {
                acc[r.resolverName] = r;
                return acc;
            },
            {} as Record<string, { resolverName: string; error: string }>,
        );

        const yellow = "\x1b[33m";
        const reset = "\x1b[0m";
        console.warn(`${yellow}--------------------------------${reset}`);

        for (const [resolverName, r] of Object.entries(
            corruptedResolversNames,
        )) {
            console.warn(
                `${yellow}Corrupted resolver: ${resolverName} - ${r.error}`,
            );
        }

        console.warn(`${yellow}--------------------------------${reset}`);
    }
    if (corruptedTypes.length > 0) {
        const corruptedTypesNames = corruptedTypes.reduce(
            (acc, t) => {
                acc[t.typeName] = t;
                return acc;
            },
            {} as Record<string, { typeName: string; error: string }>,
        );

        const red = "\x1b[31m";
        const reset = "\x1b[0m";
        console.warn(`${red}--------------------------------${reset}`);

        for (const [typeName, t] of Object.entries(corruptedTypesNames)) {
            console.warn(`${red}Corrupted type: ${typeName} - ${t.error}`);
        }

        console.warn(`${red}--------------------------------${reset}`);
    }

    return meta;
};

const renameToProtocolFriendlyName = (
    name: string,
    ignoreChars: string[] = [],
) => {
    const importsRegex = new RegExp(/import\([^)]*\)\./g);

    // remove all ! indicating non-null
    // name = name.replaceAll("!", "");

    const replaceChars = [
        '"',
        "-",
        ".",
        " ",
        "<",
        ">",
        "(",
        "{",
        "}",
        ")",
        "[",
        "]",
        "|",
        ":",
        ",",
        "=",
        "?",
        "&",
        "*",
        "$",
        "~",
        "`",
        "'",
        ";",
        "/",
    ].filter((c) => !ignoreChars.includes(c));
    const regex = new RegExp(
        `${replaceChars.map((c) => `\\${c}`).join("|")}`,
        "g",
    );

    if (!name.match(regex) && !name.match(importsRegex)) return undefined;
    name = name.replaceAll("[]", "Array");

    if (name.matchAll(importsRegex).toArray().length > 0) {
        name = name.replaceAll(importsRegex, "");
    }

    let renamedName = name.replace(regex, "_");
    while (renamedName.includes("__")) {
        renamedName = renamedName.replace("__", "_");
    }
    return renamedName;
};

const makeProtocolFriendlyName = (
    name: string,
    collectRenamedTypes: Map<string, string>,
    ignoreChars: string[] = [],
) => {
    if (collectRenamedTypes.has(name)) {
        return collectRenamedTypes.get(name)!;
    }

    let renamedName = renameToProtocolFriendlyName(name, ignoreChars);
    if (renamedName) {
        // If there are types that have import references, it means that the same type (by name)
        // exists in different locations, that's why typescript adds the import(...).Type prefix.
        // In such cases we need to keep them distinct, so we don't override them with each other
        let idx = 0;
        let otherNamesWithSameRenamed: [name: string, renamed: string][] = [];
        while (
            // we only do this duplicate-renaming if the current name (which is being renamed)
            // includes the import statement. Otherwise it might also be a type that results
            // in the same renamed type if there're for example the same types one time as array
            // and one time without it, or as object literal. the '[' and '{' both become '_'
            // and we might get false duplicates
            name.match(/import\([^)]*\)\./g) &&
            (otherNamesWithSameRenamed = collectRenamedTypes
                .entries()
                .filter(([n, rn]) => rn === renamedName)
                .toArray())?.length
        ) {
            const dupNumber: number = renamedName.match(/_Duplicate(\d+)_/)?.[1]
                ? parseInt(renamedName.match(/_Duplicate(\d+)_/)?.[1]!)
                : 0;

            if (dupNumber) {
                idx = dupNumber + 1;
                renamedName = renamedName.replace(
                    `_Duplicate${dupNumber}_`,
                    `_Duplicate${idx}_`,
                );
            } else {
                renamedName = `_Duplicate${++idx}_${renamedName}`;
            }
        }

        collectRenamedTypes.set(name, renamedName);
        return renamedName;
    }
    return name;
};

const isBooleanLiteralType = (t: ts.Type): boolean =>
    (t.flags & ts.TypeFlags.BooleanLiteral) !== 0 ||
    ("intrinsicName" in t &&
        (t.intrinsicName === "true" || t.intrinsicName === "false"));

const isBooleanType = (t: ts.Type): boolean =>
    (t.flags & ts.TypeFlags.Boolean) !== 0 ||
    isBooleanLiteralType(t) ||
    (t.isUnion() &&
        t.types.length > 0 &&
        t.types.every((m) => isBooleanLiteralType(m)));

const makeIdentifyingTypeName = (
    program: {
        checker: ts.TypeChecker;
        sourceFile: ts.SourceFile;
        rawCodeSourceFile: ts.SourceFile;
    },
    tsTypeAndSymbol: { type: ts.Type; symbol?: ts.Symbol },
    override: {
        isInput?: boolean;
        isNonNull?: boolean;
        removeUndefinedFromTypeNameBcItComesFromOptional?: boolean;
    },
    collectRenamedTypes: Map<string, string>,
): {
    typeName: string;
    identifyingTypeName: string;
    finalScalarTSType?: string;
} => {
    const { type: tsType, symbol } = tsTypeAndSymbol;

    let typeName: string;
    let finalScalarTSType: string | undefined = undefined;
    if (isBooleanType(tsType)) {
        typeName = "boolean";
    } else {
        typeName = program.checker.typeToString(
            tsType,
            program.sourceFile,
            ts.TypeFormatFlags.NoTruncation,
        );

        // If the type is 'any', check for type errors and print them
        if (typeName === "any") {
            try {
                // Try to get more diagnostics by checking both syntactic and semantic diagnostics
                const syntacticDiagnostics =
                    (program.checker as any).getSyntacticDiagnostics?.(
                        program.rawCodeSourceFile,
                    ) || [];
                const semanticDiagnostics =
                    (program.checker as any).getSemanticDiagnostics?.(
                        program.rawCodeSourceFile,
                    ) || [];
                const diagnostics = [
                    ...((program.checker as any).getDiagnostics?.(
                        program.rawCodeSourceFile,
                    ) || []),
                    ...syntacticDiagnostics,
                    ...semanticDiagnostics,
                ];
                // Remove duplicates by diagnostic code and start position
                const seen = new Set();
                const uniqueDiagnostics = diagnostics.filter((diag: any) => {
                    const key = `${diag.code}:${diag.start}`;
                    if (seen.has(key)) return false;
                    seen.add(key);
                    return true;
                });
                if (uniqueDiagnostics.length > 0) {
                    console.error(
                        `TypeScript errors detected in file ${program.rawCodeSourceFile.fileName}:`,
                    );
                    uniqueDiagnostics.forEach((diag: any) => {
                        const message =
                            typeof diag.messageText === "string"
                                ? diag.messageText
                                : diag.messageText.messageText;
                        console.error(
                            `  [${diag.code}] ${message} (at position ${diag.start})`,
                        );
                        console.error(
                            `    at: ${program.rawCodeSourceFile.fileName}:${diag.start}`,
                        );
                    });
                }
            } catch (e) {
                console.error(e);
            }
        }

        if (typeName === "any") {
            typeName = "Record<string | number | symbol, unknown>";
            finalScalarTSType = typeName;
        }
        if (typeName === "object") {
            typeName = "Record<string, any>";
            finalScalarTSType = typeName;
        }
    }

    if (
        override.removeUndefinedFromTypeNameBcItComesFromOptional &&
        (typeName.includes(" | undefined") || typeName.includes(" | null"))
    ) {
        typeName = typeName.replaceAll(" | undefined", "");
        typeName = typeName.replaceAll(" | null", "");
    }

    const isInput = override.isInput ?? false;
    const isNonNull = override.isNonNull;

    // if the type is a primitive type, we don't need to add any suffixes
    if (["string", "number", "boolean"].includes(typeName)) {
        const finalName = isNonNull ? `${typeName}!` : typeName;
        return {
            typeName: finalName,
            identifyingTypeName: finalName,
            finalScalarTSType,
        };
    }

    // let identifyingTypeName = typeName;

    // if (isInput) {
    //     identifyingTypeName = `${typeName}Input`;
    // }

    // if (isNonNull) {
    //     identifyingTypeName = `${identifyingTypeName}!`;
    // }
    // // else {
    // //     identifyingTypeName = `${identifyingTypeName}Nullable`;
    // // }

    if (isNonNull) {
        typeName = `${typeName}!`;
    }
    let identifyingTypeName = `${typeName.slice(
        0,
        isInput && isNonNull ? -1 : undefined,
    )}${isInput ? `${isNonNull ? "Input!" : "Input"}` : ""}`;

    identifyingTypeName = makeProtocolFriendlyName(
        identifyingTypeName,
        collectRenamedTypes,
        ["[", "]"],
    );

    // if (isNonNull) {
    //     identifyingTypeName = `${identifyingTypeName}!`;
    // }

    return {
        typeName,
        identifyingTypeName,
        finalScalarTSType,
    };
};

export const gatherMetaForType = (
    name: string,
    tsTypeAndSymbol: {
        type: ts.Type;
        symbol?: ts.Symbol;
        overrideIsNonNull?: boolean;
    },
    program: {
        checker: ts.TypeChecker;
        sourceFile: ts.SourceFile;
        rawCodeSourceFile: ts.SourceFile;
    },
    collector: Collector,
    collectRenamedTypes: Map<string, string>,
    path: string[],
    parentType?: TypeMeta,
    collectOuterTypeMetadata?: Map<string, ParsedTypeStringMetadata>,
): TypeMeta => {
    const { type: _tsType, symbol } = tsTypeAndSymbol;

    let tsType = _tsType;
    const declaration =
        symbol?.valueDeclaration ??
        (symbol?.declarations && symbol?.declarations[0]) ??
        // some properties are not declared, but are inferred from the type (<- this is cursor's idea why that is)
        // but anyways, it is how it is: sometime theres [NodeObject] in declarations and there is no valueDeclaration
        // so we can get the valueDeclaration from the symbol of the NodeObject in declarations[0]
        (symbol?.declarations?.[0] as unknown as ts.Type)?.symbol
            ?.valueDeclaration;
    const callerMarkedOptional = tsTypeAndSymbol.overrideIsNonNull === false;
    let overrideIsNonNull = tsTypeAndSymbol.overrideIsNonNull ?? undefined;
    let sawNull = (_tsType.flags & ts.TypeFlags.Null) !== 0;
    let sawUndefined =
        (_tsType.flags & ts.TypeFlags.Undefined) !== 0 || callerMarkedOptional;
    if (_tsType.isUnion()) {
        let hasNonNullMember = false;
        for (const t of _tsType.types) {
            const isNull = (t.flags & ts.TypeFlags.Null) !== 0;
            const isUndefined = (t.flags & ts.TypeFlags.Undefined) !== 0;
            if (isNull) sawNull = true;
            if (isUndefined) sawUndefined = true;
            if (!isNull && !isUndefined) hasNonNullMember = true;
            if (isNull || isUndefined) overrideIsNonNull = false;
        }

        if (hasNonNullMember && (sawNull || sawUndefined)) {
            tsType = _tsType.getNonNullableType();
        }
    }

    let removeUndefinedFromTypeNameBcItComesFromOptional = false;
    if (
        tsTypeAndSymbol.overrideIsNonNull === undefined &&
        declaration &&
        "questionToken" in declaration &&
        declaration.questionToken
    ) {
        overrideIsNonNull = false;
        sawUndefined = true;
        removeUndefinedFromTypeNameBcItComesFromOptional = true;
    }
    if (symbol && (symbol.flags & ts.SymbolFlags.Optional) !== 0) {
        sawUndefined = true;
    }

    let meta: TypeMeta = {
        name,

        description: symbol
            ? symbol
                  .getDocumentationComment(program.checker)
                  .map((part) => part.text)
                  .join("")
            : undefined,

        isObject: false,
        fields: [],

        isUnion: false,
        possibleTypes: [],

        isTuple: false,
        isList: 0,
        isNonNull:
            overrideIsNonNull ??
            (!((tsType.flags & ts.TypeFlags.Undefined) !== 0) &&
                !((tsType.flags & ts.TypeFlags.Null) !== 0)) ??
            (symbol ? !((symbol.flags & ts.SymbolFlags.Optional) !== 0) : true),
        isOptional: sawUndefined,
        isNullable: sawNull,

        isScalar: false,
        scalarTSType: undefined,
        scalarTSTypeIsFinal: false,

        isEnum: false,

        enumValues: [],

        isInput: path.at(1) === "args",

        inputFields: [],

        ofType: undefined,
        parentType,

        tsType,
        tsTypeName: "",
        path,
    };

    const specialType = detectRESTSpecialType(
        tsType,
        program.checker,
        isRestOperationPath(path),
    );
    if (specialType) {
        meta.isScalar = true;
        meta.isInput = false;
        meta.restSpecialType = specialType.kind;
        meta.tsTypeName = specialType.tsTypeName;
        meta.scalarTSType = specialType.tsTypeName;
        meta.scalarTSTypeIsFinal = true;
        meta.name = meta.isNonNull ? `${specialType.kind}!` : specialType.kind;
        meta.ofType = meta;
        return meta;
    }

    const { identifyingTypeName, typeName, finalScalarTSType } =
        makeIdentifyingTypeName(
            program,
            { type: tsType, symbol },
            {
                isInput: meta.isInput,
                isNonNull: meta.isNonNull,
                removeUndefinedFromTypeNameBcItComesFromOptional,
            },
            collectRenamedTypes,
        );
    meta.tsTypeName =
        meta.isNonNull && typeName.endsWith("!")
            ? typeName.slice(0, -1)
            : typeName;

    if (finalScalarTSType) {
        meta.scalarTSType = finalScalarTSType;
        meta.scalarTSTypeIsFinal = true;
    }

    collector.addTypeReference(identifyingTypeName, path.join("."));

    // Handle already processed types. Flags are per use: `string | null` and
    // `string?` share a name but must not share nullability.
    if (collector.hasType(identifyingTypeName)) {
        const existing = collector.getType(identifyingTypeName);
        if (
            existing.isOptional === meta.isOptional &&
            existing.isNullable === meta.isNullable
        ) {
            return existing;
        }
        return {
            ...existing,
            isOptional: meta.isOptional,
            isNullable: meta.isNullable,
        };
    } else {
        meta.name = identifyingTypeName;
        collector.addType(meta);
    }

    meta.ofType = meta;

    // Handle different type kinds
    if (program.checker.isArrayType(tsType)) {
        // Resolve array element type
        const elementType = (tsType as ts.TypeReference).typeArguments?.[0];
        if (elementType) {
            // the name added up until now can in no way be the final name, because
            // it will either be something not existing and having it in the collector
            // will prevent it from being collected in the next step
            // or it will not reflect the final name anyways because we will add the
            // array brackets to the name
            collector.removeType(identifyingTypeName);
            collector.removeTypeReference(identifyingTypeName, path.join("."));

            meta.isList++;
            const arraymeta = gatherMetaForType(
                [...path].join("."),
                { type: elementType, symbol: elementType.symbol },
                program,
                collector,
                collectRenamedTypes,
                [...path],
                undefined,
                collectOuterTypeMetadata,
            );
            const depth = (meta.isList += arraymeta?.isList ?? 0);
            const listIsOptional = meta.isOptional;
            const listIsNullable = meta.isNullable;
            const newmeta = {
                ...arraymeta,
                isList: depth,
                name: `${Array(depth).fill("[").join("")}${arraymeta.name.replaceAll("[", "").replaceAll("]", "")}${Array(depth).fill("]").join("")}`,
                tsTypeName: `${arraymeta.tsTypeName?.replaceAll("[]", "")}${Array(depth).fill("[]").join("")}`,
                isOptional: listIsOptional,
                isNullable: listIsNullable,
            };
            newmeta.ofType = {
                ...arraymeta,
            };
            meta = newmeta;

            if (!arraymeta.restSpecialType) {
                collector.addTypeReference(meta.name, path.join("."));
            }
        }
    } else if (tsType.isUnion() && !isBooleanType(tsType)) {
        meta.isUnion = true;
        meta.isObject = true;

        if (
            !tsType.types.some(isBooleanLiteralType) &&
            (tsType.types.some((t) => t.isStringLiteral()) ||
                tsType.types.some((t) => t.isNumberLiteral()))
        ) {
            meta.isEnum = true;
            let enumValues: {
                name: string;
                description: string;
                type: TypeMeta;
            }[] = [];

            for (const t of tsType.types) {
                const literalMetaPath = [
                    ...path,
                    t.aliasSymbol?.escapedName ?? t.symbol?.name,
                ].filter(Boolean) as string[];

                const literalMeta = gatherMetaForType(
                    literalMetaPath.join("."),
                    { type: t, symbol: t.symbol },
                    program,
                    collector,
                    collectRenamedTypes,
                    literalMetaPath,
                    meta,
                    collectOuterTypeMetadata,
                );
                collector.removeType(literalMeta.name);
                collector.removeTypeReference(
                    literalMeta.name,
                    literalMetaPath.join("."),
                );

                let name = (literalMeta.tsType! as ts.StringLiteralType).value;

                if (!isNaN(parseFloat(name))) {
                    // if one string literal is a number, let's use a custom scalar instead
                    // because enum member names cannot start with a digit and we would break
                    // the enum value if we prefix it with an underscore or such
                    enumValues = [];
                    meta.isEnum = false;

                    meta.isScalar = true;
                    meta.scalarTSType = tsType.types
                        .map((_t) =>
                            _t.isStringLiteral()
                                ? `"${_t.value}"`
                                : _t.isNumberLiteral()
                                  ? _t.value
                                  : () => {
                                        const unionMeta = gatherMetaForType(
                                            [
                                                ...path,
                                                t.aliasSymbol?.escapedName ??
                                                    t.symbol?.name,
                                            ].join("."),
                                            { type: t, symbol: t.symbol },
                                            program,
                                            collector,
                                            collectRenamedTypes,
                                            [
                                                ...path,
                                                t.aliasSymbol?.escapedName ??
                                                    t.symbol?.name,
                                            ].filter(Boolean) as string[],
                                            meta,
                                            collectOuterTypeMetadata,
                                        );

                                        return unionMeta.tsTypeName;
                                    },
                        )
                        .filter(Boolean)
                        .join(" | ");
                    meta.scalarTSTypeIsFinal = true;

                    break;
                }

                let description = `The value of the string literal ${literalMeta.tsTypeName}`;

                // check if the union type comes from using an enum
                // if so, we need to check if the key === value
                // because if it doesn't, not only have to take the value
                // as enum-member in graphql but also note the key name
                // so that we can recreate the enum in samarium's typegen
                if (t.symbol && "parent" in t.symbol) {
                    const parentEnum = (t.symbol as any).parent as ts.Symbol;

                    if (parentEnum && parentEnum.exports) {
                        const [exportName, exportVal] =
                            parentEnum.exports
                                .entries()
                                .find(
                                    ([k, v]) => k.toString() === t.symbol.name,
                                ) ?? [];

                        if (
                            exportVal &&
                            exportVal.valueDeclaration?.parent &&
                            "members" in exportVal.valueDeclaration?.parent
                        ) {
                            const members = exportVal.valueDeclaration?.parent
                                .members as any[];

                            const kvPair = members?.find(
                                (a) => a.symbol?.name === exportName,
                            );

                            const keyName = kvPair.symbol?.name;
                            const val = (
                                program.checker.getTypeAtLocation(
                                    kvPair.initializer as ts.Node,
                                ) as ts.StringLiteralType
                            ).value;

                            if (keyName !== val) {
                                // console.log(
                                //     `Enum needs typedef comment, key is different from value: ${keyName} = ${val}`,
                                // );
                                name = val;
                                description = `@property {"${val}"} ${keyName}`;
                            }
                        }
                    }
                }

                enumValues.push({
                    name,
                    description,
                    type: literalMeta,
                });
            }
            meta.enumValues = enumValues;

            meta.isUnion = false;
            meta.isObject = false;
            meta.possibleTypes = [];
        } else {
            let unionTypeIsList = 0;
            const unionTypes: TypeMeta[] = [];
            let unionTypeNeedsScalar = false;
            let sawBooleanMember = false;

            for (const t of tsType.types) {
                if (isBooleanLiteralType(t)) {
                    if (sawBooleanMember) continue;
                    sawBooleanMember = true;
                }
                const unionMeta = gatherMetaForType(
                    [
                        ...path,
                        t.aliasSymbol?.escapedName ?? t.symbol?.name,
                    ].join("."),
                    { type: t, symbol: t.symbol },
                    program,
                    collector,
                    collectRenamedTypes,
                    [
                        ...path,
                        t.aliasSymbol?.escapedName ?? t.symbol?.name,
                    ].filter(Boolean) as string[],
                    meta,
                    collectOuterTypeMetadata,
                );

                if (unionTypeIsList && unionMeta.isList !== unionTypeIsList) {
                    unionTypeNeedsScalar = true;
                } else if (!unionTypeIsList && unionMeta.isList) {
                    unionTypeIsList = unionMeta.isList;
                }

                unionTypes.push(unionMeta);
            }

            if (unionTypeNeedsScalar) {
                meta.isUnion = false;
                meta.isObject = false;
                meta.possibleTypes = [];

                meta.isScalar = true;
                meta.scalarTSType = unionTypes.map((t) => t.name).join(" | ");
                meta.scalarTSTypeIsFinal = true;
            } else {
                if (unionTypeIsList) {
                    meta.isList = unionTypeIsList;
                }
                meta.possibleTypes = unionTypes;
            }

            if (tsType.types.length === 1) {
                collector.removeType(identifyingTypeName);

                const singleTypeNameArr = [
                    ...path,
                    tsType.types[0].aliasSymbol?.escapedName ??
                        tsType.types[0].symbol?.name,
                ];
                collector.removeTypeReference(
                    identifyingTypeName,
                    singleTypeNameArr.join("."),
                );

                const singleType = gatherMetaForType(
                    singleTypeNameArr.join("."),
                    {
                        type: tsType.types[0],
                        symbol: tsType.types[0].symbol,
                    },
                    program,
                    collector,
                    collectRenamedTypes,
                    singleTypeNameArr.filter(Boolean),
                    undefined,
                    collectOuterTypeMetadata,
                );

                meta.name = singleType.name;
                meta.tsType = singleType.tsType;
                meta.isUnion = false;
                meta.isObject = false;
                meta.possibleTypes = [];

                collector.addTypeReference(
                    meta.name,
                    singleTypeNameArr.join("."),
                );
            }
        }
    } else if (tsType.isIntersection()) {
        // Resolve intersection type members
        tsType.types.forEach((t) => {
            gatherMetaForType(
                [...path, t.aliasSymbol?.escapedName ?? t.symbol?.name].join(
                    ".",
                ),
                { type: t, symbol: t.symbol },
                program,
                collector,
                collectRenamedTypes,
                [...path, t.aliasSymbol?.escapedName ?? t.symbol?.name].filter(
                    Boolean,
                ) as string[],
                meta,
                collectOuterTypeMetadata,
            );
        });
    } else if (tsType.isClassOrInterface()) {
        // Handle type arguments if it's a generic type
        if ((tsType as unknown as ts.TypeReference).typeArguments) {
            (tsType as unknown as ts.TypeReference).typeArguments?.forEach(
                (t) => {
                    gatherMetaForType(
                        [
                            ...path,
                            t.aliasSymbol?.escapedName ?? t.symbol?.name,
                        ].join("."),
                        { type: t, symbol: t.symbol },
                        program,
                        collector,
                        collectRenamedTypes,
                        [
                            ...path,
                            t.aliasSymbol?.escapedName ?? t.symbol?.name,
                        ].filter(Boolean) as string[],
                        meta,
                        collectOuterTypeMetadata,
                    );
                },
            );
        }
    } else if (program.checker.isTupleType(tsType)) {
        // Handle tuple types
        const tupleType = tsType as ts.TupleType;
        const tupleTypeTarget = tupleType.target as ts.TupleType;
        tupleType.typeArguments?.forEach((t, i) => {
            let tupleMeta = gatherMetaForType(
                [...path, i.toString()].join("."),
                { type: t, symbol: t.symbol },
                program,
                collector,
                collectRenamedTypes,
                [...path, i.toString()].filter(Boolean) as string[],
                meta,
                collectOuterTypeMetadata,
            );

            if ("labeledElementDeclarations" in tupleTypeTarget) {
                const isOptional =
                    !!tupleTypeTarget.labeledElementDeclarations?.[i]
                        ?.questionToken;

                if (isOptional) {
                    tupleMeta = {
                        ...tupleMeta,
                        isOptional: true,
                        ...(tupleMeta.isNonNull
                            ? {
                                  name: tupleMeta.name.endsWith("!")
                                      ? tupleMeta.name.slice(0, -1)
                                      : tupleMeta.name,
                                  isNonNull: false,
                              }
                            : {}),
                    };
                }

                meta.fields.push({
                    name:
                        tupleTypeTarget.labeledElementDeclarations?.[
                            i
                        ]?.name.getText() ?? `_idx_${i}`,
                    index: i,
                    description: t.symbol
                        ?.getDocumentationComment(program.checker)
                        .map((part) => part.text)
                        .join(""),
                    type: tupleMeta,
                });
            }
        });
        meta.isTuple = true;
    } else if ((tsType.flags & ts.TypeFlags.Object) !== 0) {
        // Handle object type properties
        meta.isObject = !meta.isInput;
        const fields: FieldMeta[] = [];

        const outerTypeMetadata = addNewEntriesOnly(
            collectOuterTypeMetadata ?? new Map(),
            parseTypeString(
                program.checker.typeToString(
                    tsType,
                    undefined,
                    ts.TypeFormatFlags.InTypeAlias |
                        ts.TypeFormatFlags.NoTruncation,
                ),
                `${path.length === 1 ? path.join(".") : name}.`,
            ),
        );

        // Get properties including those from base types
        const properties = tsType.getProperties();
        properties.forEach((prop) => {
            // Get the type of the property
            const declaration =
                prop.valueDeclaration ??
                (prop.declarations && prop.declarations[0]) ??
                // some properties are not declared, but are inferred from the type (<- this is cursor's idea why that is)
                // but anyways, it is how it is: sometime theres [NodeObject] in declarations and there is no valueDeclaration
                // so we can get the valueDeclaration from the symbol of the NodeObject in declarations[0]
                (prop.declarations?.[0] as unknown as ts.Type)?.symbol
                    ?.valueDeclaration;

            let propType: ts.Type;
            if (!declaration) {
                if (
                    "links" in prop &&
                    "type" in (prop as any).links &&
                    (prop as any).links.type
                ) {
                    propType = program.checker.getTypeOfSymbol(prop);
                } else {
                    console.warn(
                        `No declaration found for property ${prop.name}`,
                    );
                    return;
                }
            } else {
                propType = program.checker.getTypeOfSymbolAtLocation(
                    prop,
                    declaration!,
                );
            }

            let overrideIsNonNull = undefined;
            const metadataFromOuterType = outerTypeMetadata.get(
                `${path.length === 1 ? path.join(".") : name}.${prop.name}`,
            );
            if (metadataFromOuterType) {
                if (
                    metadataFromOuterType.isOptional ||
                    metadataFromOuterType.canBeUndefined
                ) {
                    overrideIsNonNull = false;
                }
            }

            fields.push(
                gatherMetaForField(
                    makeProtocolFriendlyName(prop.name, collectRenamedTypes),
                    { type: propType, symbol: prop, overrideIsNonNull },
                    program,
                    collector,
                    collectRenamedTypes,
                    [...path, prop.name],
                    meta,
                    outerTypeMetadata,
                ),
            );

            // If it's a method, also process parameter types and return type
            if (prop.flags & ts.SymbolFlags.Method) {
                const signatures = program.checker.getSignaturesOfType(
                    propType,
                    ts.SignatureKind.Call,
                );
                signatures.forEach((sig) => {
                    // Process return type
                    const returnType =
                        program.checker.getReturnTypeOfSignature(sig);
                    gatherMetaForType(
                        [...path, prop.name].join("."),
                        {
                            type: returnType,
                            symbol: sig.declaration
                                ? program.checker.getSymbolAtLocation(
                                      sig.declaration,
                                  )
                                : undefined,
                        },
                        program,
                        collector,
                        collectRenamedTypes,
                        [...path, prop.name],
                        meta,
                        collectOuterTypeMetadata,
                    );

                    // Process parameter types
                    sig.parameters.forEach((param) => {
                        const paramType =
                            program.checker.getTypeOfSymbol(param);
                        gatherMetaForType(
                            [...path, prop.name, param.name].join("."),
                            {
                                type: paramType,
                                symbol: param,
                            },
                            program,
                            collector,
                            collectRenamedTypes,
                            [...path, prop.name],
                            meta,
                            collectOuterTypeMetadata,
                        );
                    });

                    // Process type parameters if any
                    sig.typeParameters?.forEach((typeParam) => {
                        gatherMetaForType(
                            [...path, prop.name].join("."),
                            {
                                type: typeParam,
                                symbol: typeParam.symbol,
                            },
                            program,
                            collector,
                            collectRenamedTypes,
                            [...path, prop.name],
                            meta,
                            collectOuterTypeMetadata,
                        );
                    });
                });
            }
        });

        if (meta.isInput) {
            meta.inputFields = fields;
        } else {
            meta.fields = fields;
        }

        // Handle index signatures if any
        const numberIndexType = program.checker.getIndexTypeOfType(
            tsType,
            ts.IndexKind.Number,
        );
        if (numberIndexType) {
            gatherMetaForType(
                [...path, "[number]"].join("."),
                {
                    type: numberIndexType,
                    symbol: numberIndexType.symbol,
                },
                program,
                collector,
                collectRenamedTypes,
                [...path, "[number]"],
                meta,
                collectOuterTypeMetadata,
            );
        }

        const stringIndexType = program.checker.getIndexTypeOfType(
            tsType,
            ts.IndexKind.String,
        );
        if (stringIndexType) {
            gatherMetaForType(
                [...path, "[string]"].join("."),
                {
                    type: stringIndexType,
                    symbol: stringIndexType.symbol,
                },
                program,
                collector,
                collectRenamedTypes,
                [...path, "[string]"],
                meta,
                collectOuterTypeMetadata,
            );
        }

        // Handle call signatures if any
        const callSignatures = tsType.getCallSignatures();
        callSignatures.forEach((sig) => {
            const returnType = program.checker.getReturnTypeOfSignature(sig);
            gatherMetaForType(
                [...path, "(call)"].join("."),
                {
                    type: returnType,
                    symbol: sig.declaration
                        ? program.checker.getSymbolAtLocation(sig.declaration)
                        : undefined,
                },
                program,
                collector,
                collectRenamedTypes,
                [...path, "(call)"],
                meta,
                collectOuterTypeMetadata,
            );

            sig.parameters.forEach((param) => {
                const paramType = program.checker.getTypeOfSymbol(param);
                gatherMetaForType(
                    [...path, "(call)", param.name].join("."),
                    {
                        type: paramType,
                        symbol: param,
                    },
                    program,
                    collector,
                    collectRenamedTypes,
                    [...path, "(call)", param.name],
                    meta,
                    collectOuterTypeMetadata,
                );
            });
        });

        // Handle construct signatures if any
        const constructSignatures = tsType.getConstructSignatures();
        constructSignatures.forEach((sig) => {
            const returnType = program.checker.getReturnTypeOfSignature(sig);
            gatherMetaForType(
                [...path, "(construct)"].join("."),
                {
                    type: returnType,
                    symbol: sig.declaration
                        ? program.checker.getSymbolAtLocation(sig.declaration)
                        : undefined,
                },
                program,
                collector,
                collectRenamedTypes,
                [...path, "(construct)"],
                meta,
                collectOuterTypeMetadata,
            );

            sig.parameters.forEach((param) => {
                const paramType = program.checker.getTypeOfSymbol(param);
                gatherMetaForType(
                    [...path, "(construct)", param.name].join("."),
                    {
                        type: paramType,
                        symbol: param,
                    },
                    program,
                    collector,
                    collectRenamedTypes,
                    [...path, "(construct)", param.name],
                    meta,
                    collectOuterTypeMetadata,
                );
            });
        });
    } else if (tsType.isStringLiteral()) {
        const name = tsType.value;

        const renamedName = renameToProtocolFriendlyName(name);
        if (renamedName) {
            // if the name had to be renamed, it's not valid as an enum member name
            // so we'll use a custom scalar instead
            meta.isEnum = false;
            meta.isScalar = true;
            meta.scalarTSType = `"${name}"`;
            meta.scalarTSTypeIsFinal = true;
        } else {
            meta.isEnum = true;
            meta.enumValues = [
                {
                    name,
                    description: `The value of the string literal ${meta.tsTypeName}`,
                    type: meta,
                },
            ];
        }
    }

    meta.isScalar =
        !meta.isObject && !meta.isUnion && !meta.isEnum && !meta.isTuple;

    if (meta.isScalar && meta.inputFields.length > 0) {
        meta.isScalar = false;
    } else if (meta.isObject && meta.fields.length === 0 && !meta.isUnion) {
        meta.isObject = false;
        meta.isScalar = true;
        meta.scalarTSTypeIsFinal = true;
    } else if (
        meta.isScalar ||
        (meta.isObject && !meta.isUnion) ||
        // meta.isUnion || // keep this for now, because it's used for custom scalars
        meta.isEnum ||
        meta.isTuple
    ) {
        meta.isInput = false;
    }

    collector.addType(meta);

    return meta;
};

export const gatherMetaForField = (
    name: string,
    fieldTypeAndSymbol: {
        type: ts.Type;
        symbol?: ts.Symbol;
        overrideIsNonNull?: boolean;
    },
    program: {
        checker: ts.TypeChecker;
        sourceFile: ts.SourceFile;
        rawCodeSourceFile: ts.SourceFile;
    },
    collector: Collector,
    collectRenamedTypes: Map<string, string>,
    path: string[],
    parentType?: TypeMeta,
    collectOuterTypeMetadata?: Map<string, ParsedTypeStringMetadata>,
): FieldMeta => {
    const { type: fieldType } = fieldTypeAndSymbol;
    return {
        name,
        description: (fieldType.aliasSymbol ?? fieldType.symbol)
            ?.getDocumentationComment(program.checker)
            .map((part) => part.text)
            .join(""),
        type: gatherMetaForType(
            name,
            fieldTypeAndSymbol,
            program,
            collector,
            collectRenamedTypes,
            path,
            parentType,
            collectOuterTypeMetadata,
        ),
    };
};
