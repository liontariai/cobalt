import type { OperationMeta, SchemaMeta, TypeMeta } from "../collector/types";
import { isGraphQLOperationType } from "../collector/types";

export const isGraphQLOperation = (op: OperationMeta) =>
    isGraphQLOperationType(op.operation);

export const isRESTOperation = (op: OperationMeta) => !!op.rest;

const visitType = (
    type: TypeMeta | undefined,
    seen: Set<TypeMeta>,
    seenNames: Set<string>,
) => {
    if (!type || seen.has(type)) return;
    seen.add(type);
    if (type.name) seenNames.add(type.name);

    for (const field of type.fields ?? []) {
        visitType(field.type, seen, seenNames);
        for (const arg of field.args ?? []) {
            visitType(arg.type, seen, seenNames);
        }
    }
    for (const field of type.inputFields ?? []) {
        visitType(field.type, seen, seenNames);
    }
    for (const possible of type.possibleTypes ?? []) {
        visitType(possible, seen, seenNames);
    }
    if (type.ofType && type.ofType !== type) {
        visitType(type.ofType, seen, seenNames);
    }
};

const reachableTypes = (
    operations: OperationMeta[],
    allTypes: TypeMeta[],
): TypeMeta[] => {
    const seen = new Set<TypeMeta>();
    const seenNames = new Set<string>();
    for (const operation of operations) {
        for (const arg of operation.args) {
            visitType(arg.type, seen, seenNames);
        }
        visitType(operation.type, seen, seenNames);
    }

    return allTypes.filter(
        (type) =>
            !type.restSpecialType &&
            (seen.has(type) || (type.name ? seenNames.has(type.name) : false)),
    );
};

export const partitionSchemaMeta = (
    schemaMeta: SchemaMeta,
): { graphql: SchemaMeta; rest: SchemaMeta } => {
    const graphqlOperations = schemaMeta.operations.filter(isGraphQLOperation);
    const restOperations = schemaMeta.operations.filter(isRESTOperation);

    const graphqlTypes = reachableTypes(graphqlOperations, schemaMeta.types);
    const restTypes = reachableTypes(restOperations, schemaMeta.types);

    return {
        graphql: {
            types: graphqlTypes,
            operations: graphqlOperations,
            customScalars: schemaMeta.customScalars,
            extendedTypes: schemaMeta.extendedTypes,
        },
        rest: {
            types: restTypes,
            operations: restOperations,
            customScalars: schemaMeta.customScalars,
            extendedTypes: [],
        },
    };
};
