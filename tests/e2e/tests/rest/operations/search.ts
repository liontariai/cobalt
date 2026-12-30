export function GET(filter: { name?: string; minAge?: number }) {
    return {
        name: filter.name ?? null,
        minAge: filter.minAge ?? null,
    };
}
