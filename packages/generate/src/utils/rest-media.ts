import type {
    OperationMeta,
    ParameterMeta,
    RESTBinaryKind,
    TypeMeta,
} from "../collector/types";
import { isRESTBinaryKind } from "../collector/types";
import { argCoerceKind, type ArgCoerce } from "./coerce";

export type MultipartFieldPlan =
    | {
          kind: "binary";
          binaryKind: RESTBinaryKind;
          isList: boolean;
          required: boolean;
          index: number;
      }
    | {
          kind: "scalar";
          coerce: ArgCoerce;
          required: boolean;
          index: number;
      };

export type RESTRequestPlan =
    | { kind: "none" }
    | { kind: "json"; mediaType: "application/json" }
    | {
          kind: "multipart";
          mediaType: "multipart/form-data";
          fields: Record<string, MultipartFieldPlan>;
      }
    | {
          kind: "binary";
          mediaType: "application/octet-stream";
          argName: string;
          index: number;
          binaryKind: RESTBinaryKind;
          required: boolean;
      }
    | {
          kind: "text";
          mediaType: "text/plain";
          argName: "$body";
          index: number;
          required: boolean;
      };

export type RESTResponsePlan =
    | { kind: "empty" }
    | {
          kind: "response";
          mediaType: string;
          schemaKind: "binary" | "text" | "json";
      }
    | {
          kind: "binary";
          mediaType: "application/octet-stream";
          binaryKind: RESTBinaryKind;
      }
    | {
          kind: "json";
          mediaType: "application/json";
          /** Unwrapped return type when a REST handler returns `Response | T`. */
          payloadType: TypeMeta;
      };

export const normalizeMediaType = (mediaType: string): string =>
    mediaType.split(";")[0]!.trim().toLowerCase();

export const isJsonMediaType = (mediaType: string): boolean => {
    const base = normalizeMediaType(mediaType);
    return base === "application/json" || base.endsWith("+json");
};

export const isTextMediaType = (mediaType: string): boolean =>
    normalizeMediaType(mediaType).startsWith("text/");

export const isBinaryType = (type: TypeMeta): boolean =>
    isRESTBinaryKind(type.restSpecialType);

export const isResponseType = (type: TypeMeta): boolean =>
    type.restSpecialType === "Response";

export const isVoidType = (type: TypeMeta): boolean =>
    type.restSpecialType === "void";

const isStringType = (type: TypeMeta): boolean => {
    if (
        type.isList ||
        type.isObject ||
        type.isInput ||
        type.isTuple ||
        type.isUnion ||
        type.isEnum ||
        type.restSpecialType
    ) {
        return false;
    }
    const raw = (type.scalarTSType ?? type.tsTypeName ?? type.name)
        .replace(/[!\[\]]/g, "")
        .trim()
        .toLowerCase();
    return raw === "string";
};

const findNestedSpecialType = (
    type: TypeMeta | undefined,
    seen = new Set<TypeMeta>(),
): string | undefined => {
    if (!type || seen.has(type)) return undefined;
    seen.add(type);
    if (type.restSpecialType && type.restSpecialType !== "void") {
        return type.restSpecialType;
    }
    for (const field of type.fields ?? []) {
        const hit = findNestedSpecialType(field.type, seen);
        if (hit) return hit;
    }
    for (const field of type.inputFields ?? []) {
        const hit = findNestedSpecialType(field.type, seen);
        if (hit) return hit;
    }
    for (const possible of type.possibleTypes ?? []) {
        const hit = findNestedSpecialType(possible, seen);
        if (hit) return hit;
    }
    if (type.ofType && type.ofType !== type) {
        return findNestedSpecialType(type.ofType, seen);
    }
    return undefined;
};

/**
 * Validate that GraphQL operations never leak REST-only binary/Response types.
 */
export const assertNoRESTTypesInGraphQL = (operations: OperationMeta[]): void => {
    for (const operation of operations) {
        if (operation.rest) continue;
        for (const arg of operation.args) {
            const hit = findNestedSpecialType(arg.type);
            if (hit) {
                throw new Error(
                    `GraphQL ${operation.operation} "${operation.name}" (${operation.file}) cannot use REST-only type "${hit}" in argument "${arg.name}". Use a REST verb export (GET, POST, PUT, PATCH, DELETE) for binary or Response payloads.`,
                );
            }
        }
        const retHit = findNestedSpecialType(operation.type);
        if (retHit) {
            throw new Error(
                `GraphQL ${operation.operation} "${operation.name}" (${operation.file}) cannot return REST-only type "${retHit}". Use a REST verb export (GET, POST, PUT, PATCH, DELETE) for binary or Response payloads.`,
            );
        }
    }
};

const buildMultipartFields = (
    args: ParameterMeta[],
    operation: OperationMeta,
): Record<string, MultipartFieldPlan> => {
    const fields: Record<string, MultipartFieldPlan> = {};
    for (const arg of args) {
        const index = typeof arg.index === "number" ? arg.index : 0;
        if (isResponseType(arg.type)) {
            throw new Error(
                `REST ${operation.rest!.method} ${operation.rest!.path} (${operation.file}) cannot use "Response" as an argument ("${arg.name}").`,
            );
        }
        if (isBinaryType(arg.type)) {
            if (arg.type.isList > 1) {
                throw new Error(
                    `REST ${operation.rest!.method} ${operation.rest!.path} (${operation.file}) does not support nested arrays of binary type on "${arg.name}".`,
                );
            }
            fields[arg.name] = {
                kind: "binary",
                binaryKind: arg.type.restSpecialType as RESTBinaryKind,
                isList: arg.type.isList === 1,
                required: !arg.type.isOptional,
                index,
            };
        } else {
            const nested = findNestedSpecialType(arg.type);
            if (nested) {
                throw new Error(
                    `REST ${operation.rest!.method} ${operation.rest!.path} (${operation.file}) cannot nest binary type "${nested}" inside object argument "${arg.name}". Pass binary parts as top-level parameters.`,
                );
            }
            fields[arg.name] = {
                kind: "scalar",
                coerce: argCoerceKind(arg.type),
                required: !arg.type.isOptional,
                index,
            };
        }
    }
    return fields;
};

export const resolveRESTRequestPlan = (
    operation: OperationMeta,
): RESTRequestPlan => {
    if (!operation.rest) return { kind: "none" };
    const { method, path } = operation.rest;
    const isQueryMethod = method === "GET" || method === "DELETE";

    for (const arg of operation.args) {
        if (isResponseType(arg.type)) {
            throw new Error(
                `REST ${method} ${path} (${operation.file}) cannot use "Response" as an argument ("${arg.name}").`,
            );
        }
        if (isQueryMethod) {
            const special = findNestedSpecialType(arg.type);
            if (special) {
                throw new Error(
                    `REST ${method} ${path} (${operation.file}) cannot use binary type "${special}" in query parameter "${arg.name}". Use POST, PUT, or PATCH for file uploads.`,
                );
            }
        }
    }

    if (isQueryMethod || operation.args.length === 0) {
        return { kind: "none" };
    }

    // Single raw text body: `POST($body: string)` -> `text/plain`
    if (
        operation.args.length === 1 &&
        operation.args[0]!.name === "$body" &&
        isStringType(operation.args[0]!.type)
    ) {
        const arg = operation.args[0]!;
        return {
            kind: "text",
            mediaType: "text/plain",
            argName: "$body",
            index: typeof arg.index === "number" ? arg.index : 0,
            required: !arg.type.isOptional,
        };
    }

    const hasAnyBinaryArg = operation.args.some(
        (arg) => isBinaryType(arg.type) || !!findNestedSpecialType(arg.type),
    );
    if (!hasAnyBinaryArg) {
        return { kind: "json", mediaType: "application/json" };
    }

    // Single raw binary body: `POST(file: File)` or `POST($body: File)` -> `application/octet-stream`
    if (
        operation.args.length === 1 &&
        isBinaryType(operation.args[0]!.type) &&
        operation.args[0]!.type.isList === 0
    ) {
        const arg = operation.args[0]!;
        return {
            kind: "binary",
            mediaType: "application/octet-stream",
            argName: arg.name,
            index: typeof arg.index === "number" ? arg.index : 0,
            binaryKind: arg.type.restSpecialType as RESTBinaryKind,
            required: !arg.type.isOptional,
        };
    }

    // Multiple args with >=1 binary arg (or binary array arg) -> `multipart/form-data`
    return {
        kind: "multipart",
        mediaType: "multipart/form-data",
        fields: buildMultipartFields(operation.args, operation),
    };
};

export const resolveRESTResponsePlan = (
    operation: OperationMeta,
): RESTResponsePlan => {
    let retType = operation.type;

    // Support `Response | T` (e.g. early `return new Response(..., { status: 404 })` alongside a typed 200 payload).
    if (
        retType.isUnion &&
        retType.possibleTypes.some((pt) => isResponseType(pt))
    ) {
        const nonResponse = retType.possibleTypes.filter(
            (pt) => !isResponseType(pt),
        );
        if (nonResponse.length === 0) {
            retType = retType.possibleTypes[0]!;
        } else if (nonResponse.length === 1) {
            retType = nonResponse[0]!;
        } else {
            retType = {
                ...retType,
                possibleTypes: nonResponse,
            };
        }
    }

    if (isVoidType(retType)) {
        return { kind: "empty" };
    }

    if (isResponseType(retType)) {
        const mediaType =
            operation.rest?.inferredResponseMediaType ??
            "application/octet-stream";
        const schemaKind = isTextMediaType(mediaType)
            ? "text"
            : isJsonMediaType(mediaType)
              ? "json"
              : "binary";
        return { kind: "response", mediaType, schemaKind };
    }

    if (isBinaryType(retType) && retType.isList === 0) {
        return {
            kind: "binary",
            mediaType: "application/octet-stream",
            binaryKind: retType.restSpecialType as RESTBinaryKind,
        };
    }

    return {
        kind: "json",
        mediaType: "application/json",
        payloadType: retType,
    };
};
