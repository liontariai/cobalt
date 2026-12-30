export type CodegenOptions = {
    operationFilesGlob?: string;
    typeFilesGlob?: string;
    onFileCollected?: (
        file: string,
        meta: OperationMeta | TypeMeta,
        fileType: "operation" | "type" | "union",
    ) => Promise<void>;
    $$typesSymbol?: string;
};

export interface SchemaMeta {
    types: TypeMeta[];
    operations: OperationMeta[];
    customScalars: TypeMeta[];

    extendedTypes: TypeMeta[];
}

export const HTTP_METHODS = [
    "GET",
    "POST",
    "PUT",
    "PATCH",
    "DELETE",
] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

export const GRAPHQL_OPERATIONS = [
    "Query",
    "Mutation",
    "Subscription",
] as const;
export type GraphQLOperationType = (typeof GRAPHQL_OPERATIONS)[number];

export type OperationType = GraphQLOperationType | HttpMethod;

export const isHttpMethod = (operation: OperationType): operation is HttpMethod =>
    (HTTP_METHODS as readonly string[]).includes(operation);

export const isGraphQLOperationType = (
    operation: OperationType,
): operation is GraphQLOperationType =>
    (GRAPHQL_OPERATIONS as readonly string[]).includes(operation);

export type RESTBinaryKind = "File" | "Blob" | "Uint8Array" | "ArrayBuffer";
export type RESTSpecialType = RESTBinaryKind | "Response" | "void";

export const REST_BINARY_KINDS: readonly RESTBinaryKind[] = [
    "File",
    "Blob",
    "Uint8Array",
    "ArrayBuffer",
];

export const isRESTBinaryKind = (
    kind: RESTSpecialType | undefined,
): kind is RESTBinaryKind =>
    kind !== undefined && (REST_BINARY_KINDS as readonly string[]).includes(kind);

export interface OperationMeta {
    file: string;
    operation: OperationType;
    name: string;
    description: string | undefined;
    args: ParameterMeta[];
    type: TypeMeta;
    rest?: {
        method: HttpMethod;
        path: string;
        /** Media type statically inferred from a 2xx `return new Response(..., { headers: { "Content-Type": "..." } })`. */
        inferredResponseMediaType?: string;
    };
}

export interface ParameterMeta {
    name: string;
    description: string | undefined;
    type: TypeMeta;
    index?: number | string;
}

export interface TypeMeta {
    name: string;
    description: string | undefined;

    isTuple: boolean;
    isList: number;
    isNonNull: boolean;
    /** May be omitted (`?` or `| undefined`). Distinct from `isNullable`. */
    isOptional: boolean;
    /** Value may be JSON null (`| null`). Distinct from `isOptional`. */
    isNullable: boolean;
    isScalar: boolean; // type with "format"
    scalarTSType?: string;
    scalarTSTypeIsFinal?: boolean;

    isObject: boolean;
    fields: FieldMeta[];

    isUnion: boolean; // is anyOf / oneOf
    possibleTypes: TypeMeta[];

    isEnum: boolean;
    enumValues: EnumValueMeta[];

    isInput: boolean; // is used in post body somewhere
    inputFields: ParameterMeta[];

    ofType?: TypeMeta;
    parentType?: TypeMeta;

    tsType?: import("typescript").Type;
    tsTypeName?: string;

    /** Recognized REST-only raw/binary/void host type (`File`, `Blob`, `Uint8Array`, `ArrayBuffer`, `Response`, `void`). */
    restSpecialType?: RESTSpecialType;

    path: string[];
}

export interface FieldMeta {
    name: string;
    description: string | undefined;
    type: TypeMeta;
    args?: ParameterMeta[];
    index?: number | string;
}

export interface EnumValueMeta {
    name: string;
    description: string | undefined;
    type: TypeMeta;
}
